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
//! whatever it lay on or leant against being taken away or put somewhere else (`lets_go`, `take_out`, `moved`), and
//! the ground under it coming to be known cell by cell (`ground_came`: a fine pack of the Bay that arrives; a
//! coarser one, and one that leaves, wake nothing, see there). Every path that takes a body out of the list goes through `take_out`.
//!
//! `asleep_unsupported` is the check on all of this, and shares none of it: it looks at where each sleeper is and
//! what is under it, as the soaks' detector of the same name does.
use super::living::{QUIET, ray_unpredicted};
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

/// Outcome of attempting to retire one loose debris body to free a body slot (#477).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum RetireOutcome {
    None,
    Awake,
    Asleep,
}

/// One ghost movement queued between `place()` and `stir_about_moved()` (#477).
#[derive(Clone, Copy, Debug)]
pub(crate) struct GhostMove {
    id: u32,
    from: Aabb,
    to: Aabb,
    from_pos: V,
    to_pos: V,
    from_rot: Q,
    to_rot: Q,
}

/// Visit-count telemetry for wake propagation benchmarks and regression checks (#1687, test-only).
#[cfg(test)]
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct WakeStats {
    pub body_visits: usize,
    pub edge_visits: usize,
    pub index_builds: usize,
}

/// Reusable scratch buffers owned by `Bodies` for `sleep.rs` (zero per-step heap allocation, no artificial 32-body cap).
#[derive(Default)]
pub(crate) struct SleepScratch {
    /// Queue / island list for `propagate_wakes`, `wake_body_and_island`, `lets_go`, and `wake_against`.
    wake: Vec<u32>,
    /// Queue of waking body indices for linear-time indexed wake propagation (#1687).
    wake_idx: Vec<usize>,
    /// Sleeping non-ghost body indices that hold `on`/`beside` references (#1687).
    propped: Vec<usize>,
    /// Flat CSR reverse-dependent graph (`supporter_idx -> dependent_idx`) reused across wake calls (#1687).
    dep_head: Vec<usize>,
    dep_to: Vec<usize>,
    dep_next: Vec<usize>,
    /// Flat CSR island-membership index (`island_id -> member_idx`) reused across wake calls (#1687).
    isl_head: Map<u32, usize>,
    isl_to: Vec<usize>,
    isl_next: Vec<usize>,
    #[cfg(test)]
    pub(crate) wake_stats: WakeStats,
    /// Collected sleeper ids to wake during `stir_about_moved` (kept separate from `wake`).
    ghost_wake: Vec<u32>,
    /// Reusable dependency-propagation scratch for `pick_retire_debris` (#477).
    retire_no_wake: Vec<bool>,
    retire_supports: Vec<bool>,
    retire_queue: Vec<usize>,
    /// Queue and O(1) stamp table for `lies()`.
    lies_queue: Vec<usize>,
    lies_seen: Vec<u32>,
    lies_stamp: u32,
    /// O(V+E) support-graph reachability buffers for `asleep_unsupported` / `asleep_unsupported_some`.
    memo: Vec<u8>,
    memo_touched: Vec<usize>,
    slot: Vec<usize>,
    nodes: Vec<usize>,
    status: Vec<Under>,
    has_joints: Vec<bool>,
    rev_head: Vec<usize>,
    rev_to: Vec<usize>,
    rev_next: Vec<usize>,
    rev_is_body: Vec<bool>,
    work: Vec<usize>,
    in_work: Vec<bool>,
    under_neighbors: Vec<usize>,
}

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
    /// Sum of horizontal world-wall contact normals pushing this body this step (for wall-hook rope equilibrium, #477).
    wall_push: [f32; 2],
    /// Water buoyancy/drag state recorded when this body settled in water so steady flow does not thrash sleep/wake (#477).
    water_settled: bool,
    water_lift: f32,
    water_push: f32,
    /// How long it has been as slow as what hangs must be to be at rest.
    calm: f32,
    /// For a ghost: where it was, and how turned, when it last woke what slept against it.
    at: V,
    faced: Q,
}

impl Default for Hold {
    fn default() -> Self {
        Hold {
            ground: false,
            aloft: false,
            on: [0; ON],
            beside: [0; ON],
            wall_push: [0.0; 2],
            water_settled: false,
            water_lift: 0.0,
            water_push: 0.0,
            calm: 0.0,
            at: [f32::MAX; 3],
            faced: [0.0, 0.0, 0.0, 1.0],
        }
    }
}

impl Hold {
    /// Whether the standing world pushes it up.
    pub(super) fn is_on_ground(&self) -> bool {
        self.ground
    }

    /// Whether the world or a body pushes it up.
    fn any(&self) -> bool {
        self.ground || self.on[0] != 0
    }

    /// Whether it lies on a body or leans against it: whether that body going takes anything from it.
    pub(super) fn is_against(&self, id: u32) -> bool {
        id != 0 && (self.on.contains(&id) || self.beside.contains(&id))
    }

    /// Whether any `on` or `beside` slot references another body (branchless across all `ON` slots).
    #[inline]
    fn has_body_ref(&self) -> bool {
        (self.on[0] | self.on[1] | self.on[2] | self.on[3] | self.beside[0] | self.beside[1] | self.beside[2] | self.beside[3]) != 0
    }

    fn rest_on(&mut self, id: u32) {
        keep(&mut self.on, id);
    }

    #[cfg(test)]
    pub(super) fn rest_on_for_test(&mut self, id: u32) {
        self.rest_on(id);
    }

    #[cfg(test)]
    pub(super) fn set_beside_slot_for_test(&mut self, slot: usize, id: u32) {
        self.beside[slot] = id;
    }

    pub(super) fn lean_on(&mut self, id: u32) {
        keep(&mut self.beside, id);
    }

    /// Nothing is known to hold it: asked afresh in its next step.
    fn let_go(&mut self) {
        self.ground = false;
        self.aloft = false;
        self.on = [0; ON];
        self.beside = [0; ON];
        self.wall_push = [0.0; 2];
        self.water_settled = false;
        self.water_lift = 0.0;
        self.water_push = 0.0;
        self.calm = 0.0;
    }
}

impl Body {
    /// Whether it stands for a body moved elsewhere (`Live::ghost`): it is where it is put, and counts as held.
    pub(crate) fn ghostly(&self) -> bool {
        self.live.as_ref().is_some_and(|live| live.ghost)
    }

    /// Whether shots, blasts, blades and fire pass it by (`Live::spared`).
    pub(crate) fn spared(&self) -> bool {
        self.spares() == living::Spared::Yes
    }

    pub(in crate::bodies) fn spares(&self) -> living::Spared {
        self.live.as_ref().map_or(living::Spared::No, |live| live.spared)
    }

    /// Whether the boxes round it and `other` overlap.
    pub(in crate::bodies) fn amid(&self, other: &Body) -> bool {
        let (one, two) = (self.aabb(), other.aabb());
        (0..3).all(|k| one.min[k] <= two.max[k] && one.max[k] >= two.min[k])
    }

    /// Whether it and `other` pass through each other: a thing nothing touches, or whoever a ghost stands for and what rolls.
    pub(in crate::bodies) fn passes(&self, other: &Body) -> bool {
        match self.spares() {
            living::Spared::No => false,
            living::Spared::Yes => !self.ghostly() || other.live.as_ref().is_some_and(|live| live.rides()),
            living::Spared::Leaving => self.live.as_ref().is_some_and(|live| live.within.contains(&other.id)),
        }
    }

    /// Awake, with nothing counted towards sleeping again and nothing known to hold it. The rest of its island is
    /// woken as the next step begins (`propagate_wakes`).
    pub(crate) fn rouse(&mut self) {
        if self.asleep {
            self.prev_pose = None;
            // What a car was told before it slept is over, however long that was: no step counted it.
            if let Some(live) = self.live.as_mut().filter(|l| l.vehicle().is_some()) {
                live.heard = super::living::HOLD;
            }
        }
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
    #[cfg(test)]
    pub(crate) fn reset_wake_stats(&mut self) {
        self.sleep_scratch.wake_stats = WakeStats::default();
    }

    #[cfg(test)]
    pub(crate) fn wake_stats(&self) -> WakeStats {
        self.sleep_scratch.wake_stats
    }

    #[cfg(test)]
    pub(crate) fn wake_scratch_caps(&self) -> [usize; 8] {
        let s = &self.sleep_scratch;
        [
            s.wake.capacity(),
            s.wake_idx.capacity(),
            s.propped.capacity(),
            s.dep_head.capacity(),
            s.dep_to.capacity(),
            s.dep_next.capacity(),
            s.isl_to.capacity(),
            s.isl_next.capacity(),
        ]
    }

    /// Linear-time O(N + E) wake propagation over reusable CSR reverse-dependent and island-membership indices (#1687).
    ///
    /// Preconditions on `scratch`:
    /// - `scratch.wake_idx`: body indices already woken (or a departing ghost) whose `Hold::on`/`beside` dependents must wake.
    /// - `scratch.wake`: non-zero `island_id`s whose remaining members must wake and propagate.
    /// - `scratch.propped`: candidate sleeping non-ghost body indices with `hold.has_body_ref()`.
    /// - `has_indexed_ids`: true if `self.id_to_idx` is already up to date for `self.list`.
    /// - `has_remaining_islands`: true if any body in `self.list` still has `island_id != 0`.
    fn propagate_indexed(&mut self, mut scratch: SleepScratch, has_indexed_ids: bool, has_remaining_islands: bool) {
        let n = self.list.len();
        let need_deps = !scratch.propped.is_empty();
        let need_islands = has_remaining_islands && (!scratch.wake.is_empty() || need_deps);

        // Fast path: islands to wake, no propped sleepers anywhere -> wake matching islands in one linear scan.
        if !need_deps {
            if !scratch.wake.is_empty() && has_remaining_islands {
                if scratch.wake.len() == 1 {
                    let target = scratch.wake[0];
                    for b in &mut self.list {
                        #[cfg(test)]
                        {
                            scratch.wake_stats.body_visits += 1;
                        }
                        if b.island_id == target {
                            b.rouse();
                            b.island_id = 0;
                        }
                    }
                } else {
                    scratch.wake.sort_unstable();
                    scratch.wake.dedup();
                    for b in &mut self.list {
                        #[cfg(test)]
                        {
                            scratch.wake_stats.body_visits += 1;
                        }
                        if b.island_id != 0 && scratch.wake.binary_search(&b.island_id).is_ok() {
                            b.rouse();
                            b.island_id = 0;
                        }
                    }
                }
            }
            self.sleep_scratch = scratch;
            return;
        }

        // Build `id_to_idx` once if not already built for this propagation.
        if !has_indexed_ids {
            #[cfg(test)]
            {
                scratch.wake_stats.index_builds += 1;
            }
            self.index();
        }

        // Build flat CSR reverse-dependent graph: supporter index `u` -> sleeping non-ghost dependent `k`.
        scratch.dep_head.clear();
        scratch.dep_head.resize(n, usize::MAX);
        scratch.dep_to.clear();
        scratch.dep_next.clear();
        for &k in &scratch.propped {
            #[cfg(test)]
            {
                scratch.wake_stats.body_visits += 1;
            }
            let b = &self.list[k];
            if !b.asleep || b.ghostly() {
                continue;
            }
            for &sup_id in b.hold.on.iter().chain(&b.hold.beside) {
                if sup_id == 0 {
                    continue;
                }
                if let Some(&u) = self.id_to_idx.get(&sup_id) {
                    let e = scratch.dep_to.len();
                    scratch.dep_to.push(k);
                    scratch.dep_next.push(scratch.dep_head[u]);
                    scratch.dep_head[u] = e;
                }
            }
        }

        // Build flat CSR island-membership index once if any body still carries a non-zero `island_id`.
        if need_islands {
            scratch.isl_head.clear();
            scratch.isl_to.clear();
            scratch.isl_next.clear();
            for (k, b) in self.list.iter().enumerate() {
                #[cfg(test)]
                {
                    scratch.wake_stats.body_visits += 1;
                }
                let isl = b.island_id;
                if isl != 0 {
                    let e = scratch.isl_to.len();
                    scratch.isl_to.push(k);
                    let prev = scratch.isl_head.insert(isl, e).unwrap_or(usize::MAX);
                    scratch.isl_next.push(prev);
                }
            }
        }

        // Single O(V + E) BFS draining waking islands and waking bodies until fixed point.
        let mut idx_head = 0usize;
        let mut isl_q_head = 0usize;
        while isl_q_head < scratch.wake.len() || idx_head < scratch.wake_idx.len() {
            while isl_q_head < scratch.wake.len() {
                let isl = scratch.wake[isl_q_head];
                isl_q_head += 1;
                if !need_islands {
                    continue;
                }
                if let Some(mut e) = scratch.isl_head.remove(&isl) {
                    while e != usize::MAX {
                        let m = scratch.isl_to[e];
                        e = scratch.isl_next[e];
                        #[cfg(test)]
                        {
                            scratch.wake_stats.edge_visits += 1;
                        }
                        let b = &mut self.list[m];
                        if b.island_id == isl {
                            let mid = b.id;
                            b.rouse();
                            b.island_id = 0;
                            if mid != 0 {
                                scratch.wake_idx.push(m);
                            }
                        }
                    }
                }
            }
            while idx_head < scratch.wake_idx.len() {
                let u = scratch.wake_idx[idx_head];
                idx_head += 1;
                let mut e = scratch.dep_head[u];
                scratch.dep_head[u] = usize::MAX;
                while e != usize::MAX {
                    let k = scratch.dep_to[e];
                    e = scratch.dep_next[e];
                    #[cfg(test)]
                    {
                        scratch.wake_stats.edge_visits += 1;
                    }
                    let b = &mut self.list[k];
                    if b.asleep && !b.ghostly() {
                        let kid = b.id;
                        let k_isl = b.island_id;
                        b.rouse();
                        b.island_id = 0;
                        if kid != 0 {
                            scratch.wake_idx.push(k);
                        }
                        if k_isl != 0 {
                            scratch.wake.push(k_isl);
                        }
                    }
                }
            }
        }
        self.sleep_scratch = scratch;
    }

    /// Wakes all members of `seed_island` (if non-zero) and transitively every non-ghost sleeper resting on or
    /// leaning against `seed_idx` (and any woken island/dependent), in O(N + E) worst-case with zero per-call heap
    /// churn and a single-pass fast exit when no dependents remain (#1687).
    fn wake_from_seed(&mut self, seed_idx: usize, seed_id: u32, seed_island: u32) {
        let mut scratch = std::mem::take(&mut self.sleep_scratch);
        scratch.wake.clear();
        scratch.wake_idx.clear();
        scratch.propped.clear();
        let mut has_other_islands = false;

        if seed_island != 0 {
            if seed_id != 0 {
                scratch.wake_idx.push(seed_idx);
            }
            for k in 0..self.list.len() {
                #[cfg(test)]
                {
                    scratch.wake_stats.body_visits += 1;
                }
                let b = &mut self.list[k];
                if b.island_id == seed_island {
                    let kid = b.id;
                    b.rouse();
                    b.island_id = 0;
                    if kid != 0 {
                        scratch.wake_idx.push(k);
                    }
                } else {
                    if b.island_id != 0 {
                        has_other_islands = true;
                    }
                    if b.asleep && !b.ghostly() && b.hold.has_body_ref() {
                        scratch.propped.push(k);
                    }
                }
            }
        } else {
            for k in 0..self.list.len() {
                #[cfg(test)]
                {
                    scratch.wake_stats.body_visits += 1;
                }
                let b = &mut self.list[k];
                if seed_id != 0 && b.asleep && !b.ghostly() && b.hold.is_against(seed_id) {
                    let kid = b.id;
                    let k_isl = b.island_id;
                    b.rouse();
                    b.island_id = 0;
                    if kid != 0 {
                        scratch.wake_idx.push(k);
                    }
                    if k_isl != 0 {
                        scratch.wake.push(k_isl);
                    }
                } else {
                    if b.island_id != 0 {
                        has_other_islands = true;
                    }
                    if b.asleep && !b.ghostly() && b.hold.has_body_ref() {
                        scratch.propped.push(k);
                    }
                }
            }
        }

        if scratch.wake.is_empty() && (scratch.wake_idx.is_empty() || scratch.propped.is_empty()) {
            self.sleep_scratch = scratch;
            return;
        }
        // Fast path for small woken islands (<= 4 bodies, e.g. a single parked car bumped in normal traffic):
        // check `propped` directly against the <= 4 woken ids so unrelated propped sleepers never trigger `self.index()`
        // or CSR graph construction.
        if seed_island != 0 && scratch.wake.is_empty() && scratch.wake_idx.len() <= 4 {
            let mut ids = [0u32; 4];
            let count = scratch.wake_idx.len();
            for j in 0..count {
                ids[j] = self.list[scratch.wake_idx[j]].id;
            }
            let id_slice = &ids[..count];
            scratch.wake_idx.clear();
            for pi in 0..scratch.propped.len() {
                let k = scratch.propped[pi];
                #[cfg(test)]
                {
                    scratch.wake_stats.body_visits += 1;
                }
                let b = &mut self.list[k];
                let matches = b.hold.on.iter().chain(&b.hold.beside).any(|&id| id != 0 && id_slice.contains(&id));
                if matches {
                    let kid = b.id;
                    let k_isl = b.island_id;
                    b.rouse();
                    b.island_id = 0;
                    if kid != 0 {
                        scratch.wake_idx.push(k);
                    }
                    if k_isl != 0 {
                        scratch.wake.push(k_isl);
                    }
                }
            }
            if scratch.wake.is_empty() && (scratch.wake_idx.is_empty() || scratch.wake_idx.len() == scratch.propped.len()) {
                self.sleep_scratch = scratch;
                return;
            }
        }
        self.propagate_indexed(scratch, false, has_other_islands);
    }

    /// Wakes a body and everything that sleeps with it, and transitively what sleeps on or leaning against them
    /// (unbounded reusable scratch buffers, O(N + E) worst-case, no per-call allocation). Note: rouses `idx` even if
    /// it is a ghost, because `step()` relies on `b.asleep = false` on a struck ghost to zero its velocity and emit
    /// `TOOK` (`bodies.rs`).
    pub(super) fn wake_body_and_island(&mut self, idx: usize) {
        let Some(b) = self.list.get(idx) else { return };
        let (was_asleep, id, island) = (b.asleep, b.id, b.island_id);
        self.list[idx].rouse();
        self.list[idx].island_id = 0;
        if !(was_asleep || island != 0) {
            return;
        }
        self.wake_from_seed(idx, id, island);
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
    /// it, and anything sleeping on or leaning against an awake body, before the step runs.
    ///
    /// Runs in a single O(N) pass on quiet traffic frames and strictly O(N + E) worst-case on reversed stacks,
    /// wide islands, and >32-island wakes via reusable CSR scratch storage (#1687).
    pub(super) fn propagate_wakes(&mut self) {
        let mut scratch = std::mem::take(&mut self.sleep_scratch);
        scratch.wake.clear();
        scratch.wake_idx.clear();
        scratch.propped.clear();
        let mut awake_count = 0usize;
        let mut first_awake_ids = [0u32; 4];
        let mut has_remaining_islands = false;

        for i in 0..self.list.len() {
            #[cfg(test)]
            {
                scratch.wake_stats.body_visits += 1;
            }
            let b = &mut self.list[i];
            if !b.asleep {
                if b.island_id != 0 {
                    scratch.wake.push(b.island_id);
                    b.island_id = 0;
                    b.still = 0.0;
                }
                if !b.ghostly() {
                    if awake_count < 4 {
                        first_awake_ids[awake_count] = b.id;
                    }
                    awake_count += 1;
                }
            } else {
                if b.island_id != 0 {
                    has_remaining_islands = true;
                }
                if !b.ghostly() && b.hold.has_body_ref() {
                    scratch.propped.push(i);
                }
            }
        }

        // Fast exit: no woken islands and either nothing awake or no propped sleepers.
        if scratch.wake.is_empty() && (awake_count == 0 || scratch.propped.is_empty()) {
            self.sleep_scratch = scratch;
            return;
        }

        // Fast path when no island was woken yet: check only propped sleepers against awake non-ghost bodies so
        // steady-state traffic with unrelated propped sleepers avoids building the reverse-dependent CSR graph.
        if scratch.wake.is_empty() {
            let mut has_indexed_ids = false;
            if awake_count <= 4 {
                let awake_slice = &first_awake_ids[..awake_count];
                for pi in 0..scratch.propped.len() {
                    let k = scratch.propped[pi];
                    #[cfg(test)]
                    {
                        scratch.wake_stats.body_visits += 1;
                    }
                    let b = &mut self.list[k];
                    let on_awake = b.hold.on.iter().chain(&b.hold.beside).any(|&id| id != 0 && awake_slice.contains(&id));
                    if on_awake {
                        let kid = b.id;
                        let k_isl = b.island_id;
                        b.rouse();
                        b.island_id = 0;
                        if kid != 0 {
                            scratch.wake_idx.push(k);
                        }
                        if k_isl != 0 {
                            scratch.wake.push(k_isl);
                        }
                    }
                }
            } else {
                #[cfg(test)]
                {
                    scratch.wake_stats.index_builds += 1;
                }
                self.index();
                has_indexed_ids = true;
                for pi in 0..scratch.propped.len() {
                    let k = scratch.propped[pi];
                    #[cfg(test)]
                    {
                        scratch.wake_stats.body_visits += 1;
                    }
                    let on_awake = self.list[k].hold.on.iter().chain(&self.list[k].hold.beside).any(|&id| {
                        id != 0 && self.id_to_idx.get(&id).is_some_and(|&u| !self.list[u].asleep && !self.list[u].ghostly())
                    });
                    if on_awake {
                        let kid = self.list[k].id;
                        let k_isl = self.list[k].island_id;
                        self.list[k].rouse();
                        self.list[k].island_id = 0;
                        if kid != 0 {
                            scratch.wake_idx.push(k);
                        }
                        if k_isl != 0 {
                            scratch.wake.push(k_isl);
                        }
                    }
                }
            }
            if scratch.wake.is_empty() && scratch.wake_idx.is_empty() {
                self.sleep_scratch = scratch;
                return;
            }
            // If all propped sleepers already woke and no islands queued, we are done without building CSR.
            if scratch.wake.is_empty() && scratch.wake_idx.len() == scratch.propped.len() {
                self.sleep_scratch = scratch;
                return;
            }
            self.propagate_indexed(scratch, has_indexed_ids, has_remaining_islands);
            return;
        }

        // One or more islands woke: if propped sleepers exist, seed all awake non-ghost bodies so both
        // already-awake supporters and newly-woken island members propagate through the single CSR pass.
        if !scratch.propped.is_empty() {
            for (i, b) in self.list.iter().enumerate() {
                if !b.asleep && !b.ghostly() && b.id != 0 {
                    scratch.wake_idx.push(i);
                }
            }
        }
        self.propagate_indexed(scratch, false, has_remaining_islands);
    }

    /// Wakes what sleeps within `pad` cells of a box of the world's cells (`lo` to `hi`, the high corner outside).
    pub fn wake_in_cells(&mut self, lo: [i32; 3], hi: [i32; 3], pad: i32) {
        if lo[0] >= hi[0] || lo[1] >= hi[1] || lo[2] >= hi[2] {
            return;
        }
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
        if self.broadphase_stale || self.broadphase.bvh.len() != self.list.len() {
            self.sync_broadphase_incremental(STEP);
        }
        let mut hits = std::mem::take(&mut self.query_buf);
        self.broadphase.query_aabb(Aabb::new(lo, hi), &mut hits);
        for &idx in &hits {
            if self.list.get(idx).is_some_and(|b| (b.asleep || b.island_id != 0) && !b.ghostly()) {
                self.wake_body_and_island(idx);
            }
        }
        // And what stands on legs over the box, as far down as its legs reach (`stands`): someone asleep standing on
        // a walkway a cell thick has their box four cells over it, and slept on in the air when it burnt away (#424
        // review).
        self.broadphase.query_aabb(Aabb::new(lo, [hi[0], hi[1] + LEGS, hi[2]]), &mut hits);
        for &idx in &hits {
            let Some(b) = self.list.get(idx).filter(|b| b.asleep && !b.ghostly()) else { continue };
            let Some(live) = &b.live else { continue };
            let (r, low) = (b.aabb(), live.foot_rays(b).iter().map(|&(from, way, reach)| from[1] + way[1] * (reach + 0.5)).fold(f32::MAX, f32::min));
            if (0..3).all(|a| r.min[a].min(if a == 1 { low } else { f32::MAX }) <= hi[a] && r.max[a] >= lo[a]) {
                self.wake_body_and_island(idx);
            }
        }
        self.query_buf = hits;
    }

    /// Wakes sleepers (and sleeping ragdolls) whose boxes gained water in generation `epoch` (`Water::take_gained`,
    /// #477). Verifies per-column/per-layer `gained_gen == epoch` and vertical span overlap (so merged `DirtyBox`es
    /// and overhead roof puddles never cause false wakes or hide ground-floor floods), and skips sleepers that water
    /// cannot materially disturb (avoiding sleep↔wake thrashing on sunken heavy bodies in continuous flow).
    pub(crate) fn wake_in_water(&mut self, boxes: &[crate::water::DirtyBox], epoch: u32) {
        if boxes.is_empty() {
            return;
        }
        let o = self.origin;
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            let (rlo, rhi) = r.bounds();
            let (wlo, whi) = (o.told(rlo), o.told(rhi));
            if boxes.iter().any(|d| self.water.gained_in_aabb(wlo, whi, d, epoch)) {
                r.stir();
            }
        }
        if self.list.is_empty() || !self.list.iter().any(|b| b.asleep && !b.ghostly()) {
            return;
        }
        if self.broadphase_stale || self.broadphase.bvh.len() != self.list.len() {
            self.sync_broadphase_incremental(STEP);
        }
        let mut hits = std::mem::take(&mut self.query_buf);
        for d in boxes {
            let lo = o.corner([d.min[0] - 1, d.min[1] - 1, d.min[2] - 1]);
            let hi = o.corner([d.max[0] + 1, d.max[1] + 1, d.max[2] + 1]);
            self.broadphase.query_aabb(Aabb::new(lo, hi), &mut hits);
            for &idx in &hits {
                if !self.list.get(idx).is_some_and(|b| b.asleep && !b.ghostly()) {
                    continue;
                }
                if self.water_wakes_body(idx, d, epoch) {
                    self.lets_go(idx);
                }
            }
        }
        self.query_buf = hits;
    }

    /// Whether water that gained depth in generation `epoch` inside `d` actually intersects body `idx` and can
    /// lift, slide, or tip it without re-waking stationary sunken bodies in steady flow (#477).
    fn water_wakes_body(&self, idx: usize, d: &crate::water::DirtyBox, epoch: u32) -> bool {
        let b = &self.list[idx];
        if b.inv_mass <= 0.0 {
            return false;
        }
        let r = b.aabb();
        let (lo, hi) = (self.origin.told(r.min), self.origin.told(r.max));
        if !self.water.gained_in_aabb(lo, hi, d, epoch) {
            return false;
        }
        let buoy = float::at_rest(&self.water, self.origin, self.sea_level, b);
        if buoy.submerged_cells == 0 {
            return false;
        }
        let weight = G / b.inv_mass;
        let lift = buoy.force[1];
        let push = crate::math::fast_hypot(buoy.force[0], buoy.force[2]);
        // Anything buoyant enough to float (e.g. wood crate, hollow car cabin) always wakes as water rises to lift it.
        if lift >= 0.85 * weight {
            return true;
        }
        // Hanging/ungrounded sleeper in water has no floor friction holding it horizontally.
        if !b.hold.ground && b.hold.on[0] == 0 {
            let hang_thresh = 0.05 * weight;
            if lift <= hang_thresh && push <= hang_thresh {
                return false;
            }
            if b.hold.water_settled
                && push <= b.hold.water_push + 0.5 * hang_thresh
                && lift <= b.hold.water_lift + 0.5 * hang_thresh
            {
                return false;
            }
            return true;
        }
        // Ground/body-supported sleeper: compute static slip and tipping thresholds from the rotated footprint first
        // so `water_settled` hysteresis scales with the body's real wake threshold and never hides tipping wakes.
        let mu = if b.live.as_ref().is_some_and(|l| l.figure) {
            0.03
        } else if b.live.as_ref().is_some_and(|l| l.hull.is_some()) {
            0.24
        } else {
            0.7
        };
        let n_eff = (weight - lift).max(0.0);
        let half_base = (0.5 * (hi[0] - lo[0]).min(hi[2] - lo[2])).max(0.5);
        let torque_xz = crate::math::fast_hypot(buoy.torque[0], buoy.torque[2]);
        if torque_xz > n_eff * half_base * 0.8 {
            return true;
        }
        let slip_threshold = mu * n_eff * 0.9;
        if push <= slip_threshold {
            return false;
        }
        if b.hold.water_settled {
            let push_hyst = (0.08 * weight).min(0.5 * slip_threshold);
            let lift_hyst = (0.08 * weight).min(0.5 * (0.85 * weight - b.hold.water_lift).max(0.0));
            if push <= b.hold.water_push + push_hyst && lift <= b.hold.water_lift + lift_hyst {
                return false;
            }
        }
        true
    }

    /// The ground of a box of columns (from `lo`, up to but not at `hi`) is known anew: a pack of the Bay came there
    /// (`bay_load`, with how far apart its samples are), or the solver is to make its cells there again
    /// (`world_regrow`, with none, which also has it forget what it kept of them). What sleeps over those columns
    /// wakes to stand on the ground as it now is, and sleeps again where it lies if nothing changed under it.
    ///
    /// Only where the fine pack is held, the one that tells the ground cell by cell. A coarser pack that comes tells
    /// nothing a sleeper should stand by, and a pack that leaves (`bay_drop`) wakes nothing: the ground a sleeper
    /// came to rest on is there yet, and only no longer known here. Woken by either, a parked car fell to whatever
    /// coarser pack answered (two metres down in the test world, and it was 43 cells under the road when its tile
    /// came back), or with no pack left fell out of the world. It sleeps on where it is, counted apart by the check
    /// (`unjudged`), until its fine pack comes again. So an island is woken only when the box of every one of it
    /// stands wholly over columns whose fine pack is held: a car across the seam of a tile that came and one that
    /// did not, or one asleep in an island with a car over the tile that came, fell to the coarse ground where its
    /// own pack was not (#424 review). What the solver made of those columns is forgotten whatever pack comes: a
    /// sector made from a coarse pack and kept was what a sleeper woken there stood on, nine cells in the road.
    pub fn ground_came(&mut self, lo: [i32; 2], hi: [i32; 2], gstep: Option<i32>) {
        if gstep.is_some_and(|g| g >= crate::bay::least_step(16)) {
            return;
        }
        self.ground.forget_columns(lo[0], lo[1], hi[0], hi[1]);
        self.invalidate_far_found_columns(lo, hi);
        let o = self.origin;
        let (low, high) = (o.corner([lo[0], i32::MIN / 2, lo[1]]), o.corner([hi[0], i32::MAX / 2, hi[1]]));
        let over = |min: V, max: V| min[0] < high[0] && max[0] >= low[0] && min[2] < high[2] && max[2] >= low[2];
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            let (min, max) = r.bounds();
            if over(min, max) && known_under(o, min, max) {
                r.stir();
            }
        }
        // The islands one of which is not wholly over held fine packs.
        let short: Vec<u32> = self.list.iter().filter(|b| b.island_id != 0 && !b.ghostly() && { let r = b.aabb(); !known_under(o, r.min, r.max) }).map(|b| b.island_id).collect();
        let mut k = 0;
        while k < self.list.len() {
            let b = &self.list[k];
            let reach = b.aabb();
            if (b.asleep || b.island_id != 0) && !b.ghostly() && over(reach.min, reach.max) && !short.contains(&b.island_id) && known_under(o, reach.min, reach.max) {
                self.wake_body_and_island(k);
            }
            k += 1;
        }
    }

    /// Before a body is taken out of the world or put somewhere else: all that sleeps with it wakes, and transitively
    /// whatever sleeps on it or leaning against it (unbounded reusable scratch buffers, O(N + E) worst-case, no
    /// per-call allocation). (Only on a sleeper or a ghost does anything sleep: what is awake keeps awake all it touches.)
    pub(super) fn lets_go(&mut self, idx: usize) {
        let Some(b) = self.list.get(idx) else { return };
        if !(b.asleep || b.island_id != 0 || b.ghostly()) {
            return;
        }
        let (first_id, ghost, island) = (b.id, b.ghostly(), b.island_id);
        if !ghost {
            self.list[idx].rouse();
            self.list[idx].island_id = 0;
        }
        self.wake_from_seed(idx, first_id, if ghost { 0 } else { island });
    }

    /// Takes a body out of the list: the one way out of it. What slept with it or on it is woken first. `in_order`
    /// keeps the rest of the list in its order.
    pub(super) fn take_out(&mut self, idx: usize, in_order: bool) -> Body {
        self.lets_go(idx);
        let mut removed = if in_order { self.list.remove(idx) } else { self.list.swap_remove(idx) };
        if removed.bvh_proxy != crate::broadphase::NO_PROXY {
            self.broadphase.bvh.destroy_proxy(removed.bvh_proxy);
            removed.bvh_proxy = crate::broadphase::NO_PROXY;
            if in_order {
                for (k, b) in self.list.iter().enumerate().skip(idx) {
                    if b.bvh_proxy != crate::broadphase::NO_PROXY {
                        self.broadphase.bvh.update_user_index(b.bvh_proxy, k);
                    }
                }
            } else if let Some(swapped) = self.list.get(idx) {
                if swapped.bvh_proxy != crate::broadphase::NO_PROXY {
                    self.broadphase.bvh.update_user_index(swapped.bvh_proxy, idx);
                }
            }
        } else {
            self.broadphase_stale = true;
        }
        self.on_body_removed_sbv(&removed, idx, in_order);
        if removed.sbv_region_handle != 0 {
            self.regions.mark_settled(crate::sbv::RegionHandle(removed.sbv_region_handle));
        }
        removed
    }

    /// Selects the next loose debris body to retire to dust when freeing a body slot (#477):
    /// 1. Eligible **sleeping** loose debris (`live.is_none()`, `!persist_sleep`, not spared/cutting/held/jointed/burning,
    ///    and not directly or transitively supporting any living, awake/waking, persistent, jointed, held, burning,
    ///    spared/cutting, or evicted-Bay-tile body). Ranked deterministically (no HashMap order dependence, `PROBE_SHIFT`
    ///    invariant via 32-cell world-coordinate distance buckets): leaf sleepers first (zero wakes, keeping parked cars
    ///    asleep even over evicted Bay tiles), then furthest 32-cell band from `focus`, then oldest (`smallest id`).
    /// 2. Fallback when no sleeping loose debris is eligible: oldest (`smallest id`) eligible **awake** loose debris.
    ///
    /// Returns `(list_index, is_sleeping)`.
    pub(super) fn pick_retire_debris(&mut self, spared: &[u32], focus: Option<[i32; 3]>) -> Option<(usize, bool)> {
        let n = self.list.len();
        if n == 0 {
            return None;
        }
        let cutting = self.cutting.as_deref().unwrap_or(&[]);
        let persist_protected = |b: &Body| b.persist_sleep && b.skin_parent == 0;
        let any_sleeping_loose = self.list.iter().any(|b| b.asleep && b.live.is_none() && !persist_protected(b));
        if any_sleeping_loose {
            let bay_on = crate::bay::on();
            let mut scratch = std::mem::take(&mut self.sleep_scratch);
            scratch.retire_no_wake.clear();
            scratch.retire_no_wake.resize(n, false);
            scratch.retire_supports.clear();
            scratch.retire_supports.resize(n, false);
            scratch.retire_queue.clear();

            for i in 0..n {
                let b = &self.list[i];
                if b.ghostly() {
                    continue;
                }
                let protected = !b.asleep
                    || b.live.is_some()
                    || persist_protected(b)
                    || spared.contains(&b.id)
                    || cutting.contains(&b.id)
                    || self.held(b.id)
                    || self.jointed(b.id)
                    || self.fire.body_fire(b.id).is_some()
                    || (bay_on && {
                        let r = b.aabb();
                        !known_under(self.origin, r.min, r.max)
                    });
                if protected {
                    scratch.retire_no_wake[i] = true;
                    scratch.retire_queue.push(i);
                }
            }

            // Propagate backwards along `body_depends_on`: any body directly or transitively supporting a `no_wake`
            // body cannot be retired without dropping or waking it.
            let mut head = 0usize;
            while head < scratch.retire_queue.len() {
                let u = scratch.retire_queue[head];
                head += 1;
                for v in 0..n {
                    if v != u && !scratch.retire_supports[v] && body_depends_on(&self.list[u], &self.list[v]) {
                        scratch.retire_supports[v] = true;
                        scratch.retire_queue.push(v);
                    }
                }
            }

            let mut best: Option<((u8, std::cmp::Reverse<i64>, u32), usize)> = None;
            for v in 0..n {
                let b = &self.list[v];
                if !b.asleep
                    || b.live.is_some()
                    || persist_protected(b)
                    || scratch.retire_supports[v]
                    || spared.contains(&b.id)
                    || cutting.contains(&b.id)
                    || self.held(b.id)
                    || self.jointed(b.id)
                    || self.fire.body_fire(b.id).is_some()
                {
                    continue;
                }
                let has_dep = (0..n).any(|u| u != v && body_depends_on(&self.list[u], b));
                let tier_rank: u8 = if has_dep { 2 } else if b.skin_parent != 0 { 1 } else { 0 };
                let dist_bucket: i64 = if let Some(fc) = focus {
                    let wp = self.origin.world(b.pos);
                    let dx = wp[0] - fc[0] as f64;
                    let dy = wp[1] - fc[1] as f64;
                    let dz = wp[2] - fc[2] as f64;
                    ((dx * dx + dy * dy + dz * dz).sqrt() / 32.0).floor() as i64
                } else {
                    0
                };
                let key = (tier_rank, std::cmp::Reverse(dist_bucket), b.id);
                if best.is_none_or(|(bk, _)| key < bk) {
                    best = Some((key, v));
                }
            }

            self.sleep_scratch = scratch;
            if let Some((_, idx)) = best {
                return Some((idx, true));
            }
        }

        // Fallback: oldest eligible awake loose debris body (`persist_sleep` non-vehicle props stay protected awake too).
        self.list
            .iter()
            .enumerate()
            .filter(|(_, b)| {
                b.live.is_none()
                    && !b.asleep
                    && !persist_protected(b)
                    && !spared.contains(&b.id)
                    && !cutting.contains(&b.id)
                    && !self.held(b.id)
                    && !self.jointed(b.id)
                    && self.fire.body_fire(b.id).is_none()
            })
            .min_by_key(|(_, b)| b.id)
            .map(|(idx, _)| (idx, false))
    }

    /// Takes out a sleeping loose debris body retired for cap budget (`retire_oldest_debris_for`, #477).
    /// Does NOT wake unrelated lower supporting bodies in the same `island_id` (such as a parked car underneath it,
    /// even over an evicted Bay tile); wakes only sleepers resting on or leaning against it (`body_depends_on`),
    /// cascading transitively across dependents so `asleep_unsupported` stays 0.
    pub(super) fn take_out_retired_sleeper(&mut self, idx: usize, in_order: bool) -> Body {
        let mut queue = std::mem::take(&mut self.sleep_scratch.wake);
        queue.clear();
        if let Some(removed) = self.list.get(idx) {
            let removed_id = removed.id;
            if removed_id != 0 {
                queue.push(removed_id);
            }
            for k in 0..self.list.len() {
                if k != idx && self.list[k].asleep && !self.list[k].ghostly() && body_depends_on(&self.list[k], &self.list[idx]) {
                    let kid = self.list[k].id;
                    self.list[k].rouse();
                    self.list[k].island_id = 0;
                    if kid != 0 {
                        queue.push(kid);
                    }
                }
            }
        }
        let mut body = if in_order { self.list.remove(idx) } else { self.list.swap_remove(idx) };
        if body.bvh_proxy != crate::broadphase::NO_PROXY {
            self.broadphase.bvh.destroy_proxy(body.bvh_proxy);
            body.bvh_proxy = crate::broadphase::NO_PROXY;
            if in_order {
                for (k, b) in self.list.iter().enumerate().skip(idx) {
                    if b.bvh_proxy != crate::broadphase::NO_PROXY {
                        self.broadphase.bvh.update_user_index(b.bvh_proxy, k);
                    }
                }
            } else if let Some(swapped) = self.list.get(idx) {
                if swapped.bvh_proxy != crate::broadphase::NO_PROXY {
                    self.broadphase.bvh.update_user_index(swapped.bvh_proxy, idx);
                }
            }
        } else {
            self.broadphase_stale = true;
        }
        self.on_body_removed_sbv(&body, idx, in_order);
        let mut head = 1usize;
        while head < queue.len() {
            let woken_id = queue[head];
            head += 1;
            let Some(u_idx) = self.list.iter().position(|b| b.id == woken_id) else { continue };
            for k in 0..self.list.len() {
                if k != u_idx && self.list[k].asleep && !self.list[k].ghostly() && body_depends_on(&self.list[k], &self.list[u_idx]) {
                    let kid = self.list[k].id;
                    self.list[k].rouse();
                    self.list[k].island_id = 0;
                    if kid != 0 {
                        queue.push(kid);
                    }
                }
            }
        }
        self.sleep_scratch.wake = queue;
        if body.sbv_region_handle != 0 {
            self.regions.mark_settled(crate::sbv::RegionHandle(body.sbv_region_handle));
        }
        body
    }

    /// A ghost has been put somewhere (`place`), having been at `from`: if that is anywhere else than where it
    /// last woke anything, what slept on it there and what lies anywhere along the swept path to its new pose are
    /// woken before the next step, or before anyone is told whether there is to be one (`stir_about_moved`, #477).
    /// Nothing is looked for here: a world of people is so many of these a frame.
    pub(super) fn moved(&mut self, idx: usize, from: Aabb) {
        let b = &mut self.list[idx];
        let by = sub(b.pos, b.hold.at);
        let turned = (0..4).map(|k| b.rot[k] * b.hold.faced[k]).sum::<f32>().abs();
        if dot(by, by) < GHOST_MOVED * GHOST_MOVED && turned > GHOST_TURNED {
            return;
        }
        let (from_pos, from_rot, from_box) = if b.hold.at[0] != f32::MAX {
            let prev_box = aabb_at(b, b.hold.at, b.hold.faced);
            (b.hold.at, b.hold.faced, from.union(&prev_box))
        } else {
            let c = [
                (from.min[0] + from.max[0]) * 0.5,
                (from.min[1] + from.max[1]) * 0.5,
                (from.min[2] + from.max[2]) * 0.5,
            ];
            (c, b.hold.faced, from)
        };
        let to = b.aabb();
        let (to_pos, to_rot) = (b.pos, b.rot);
        (b.hold.at, b.hold.faced) = (to_pos, to_rot);
        self.ghosts_moved.push(GhostMove {
            id: b.id,
            from: from_box,
            to,
            from_pos,
            to_pos,
            from_rot,
            to_rot,
        });
    }

    /// Every place kept here of where a ghost was, for `recentre_on` to count from somewhere else: where each last
    /// woke anything (`Hold::at`; one that never has is nowhere, and stays there), and every queued ghost move's
    /// boxes and endpoints.
    pub(super) fn each_place_a_ghost_was(&mut self, mut each: impl FnMut(&mut V)) {
        for b in self.list.iter_mut().filter(|b| b.hold.at[0] != f32::MAX) {
            each(&mut b.hold.at);
        }
        for m in &mut self.ghosts_moved {
            each(&mut m.from.min);
            each(&mut m.from.max);
            each(&mut m.to.min);
            each(&mut m.to.max);
            each(&mut m.from_pos);
            each(&mut m.to_pos);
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
    /// once for a call of `advance` before its steps: for each ghost put somewhere else, what slept on it where it
    /// was wakes, and every sleeper overlapping the swept path from its old pose to its new pose wakes to meet it
    /// (segment-stepped broadphase + Minkowski slab cull + gap-free solid-cell sweep, #477).
    pub(super) fn stir_about_moved(&mut self) {
        if self.ghosts_moved.is_empty() {
            return;
        }
        let moved = std::mem::take(&mut self.ghosts_moved);
        let any_sleeper = self.list.iter().any(|b| b.asleep && !b.ghostly());
        let any_ragdoll = self.ragdolls.iter().any(|r| r.asleep);
        if any_sleeper || any_ragdoll {
            if any_sleeper && (self.broadphase_stale || self.broadphase.bvh.len() != self.list.len()) {
                self.sync_broadphase_incremental(STEP);
            }
            let mut hits = std::mem::take(&mut self.query_buf);
            let mut wake = std::mem::take(&mut self.sleep_scratch.ghost_wake);
            wake.clear();
            for &m in &moved {
                let Some(g) = self.list.iter().position(|b| b.id == m.id) else { continue };
                let ghost = &self.list[g];
                let d = sub(m.to_pos, m.from_pos);
                let dist = dot(d, d).sqrt();
                let turned = (0..4).map(|k| m.from_rot[k] * m.to_rot[k]).sum::<f32>().abs();
                let he = if turned > GHOST_TURNED {
                    [
                        (m.to.max[0] - m.to.min[0]) * 0.5,
                        (m.to.max[1] - m.to.min[1]) * 0.5,
                        (m.to.max[2] - m.to.min[2]) * 0.5,
                    ]
                } else {
                    let r = ghost.radius + 0.05;
                    [r, r, r]
                };
                if any_ragdoll {
                    for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
                        let (rlo, rhi) = r.bounds();
                        let min_m = [rlo[0] - he[0], rlo[1] - he[1], rlo[2] - he[2]];
                        let max_m = [rhi[0] + he[0], rhi[1] + he[1], rhi[2] + he[2]];
                        if segment_aabb_interval(m.from_pos, m.to_pos, min_m, max_m).is_some() {
                            r.stir();
                        }
                    }
                }
                if !any_sleeper {
                    continue;
                }
                // 1. Anything resting on or leaning against the ghost where it was wakes.
                self.broadphase.query_aabb(m.from.expand(1.0), &mut hits);
                for &k in &hits {
                    let other = &self.list[k];
                    if other.asleep && !other.ghostly() && other.hold.is_against(m.id) && !wake.contains(&other.id) {
                        wake.push(other.id);
                    }
                }
                // 2. Swept path `from_pos -> to_pos` in bounded sub-segment AABBs (so a fast diagonal move never
                // queries an entire city block) with exact swept solid-cell narrowphase (`ghost_sweep_hits`).
                let segs = if dist <= 16.0 { 1usize } else { ((dist / 16.0).ceil() as usize).clamp(1, 32) };
                for s in 0..segs {
                    let t0 = s as f32 / segs as f32;
                    let t1 = (s + 1) as f32 / segs as f32;
                    let pa = add(m.from_pos, scale(d, t0));
                    let pb = add(m.from_pos, scale(d, t1));
                    let sub_box = Aabb::new(
                        [pa[0].min(pb[0]) - he[0], pa[1].min(pb[1]) - he[1], pa[2].min(pb[2]) - he[2]],
                        [pa[0].max(pb[0]) + he[0], pa[1].max(pb[1]) + he[1], pa[2].max(pb[2]) + he[2]],
                    );
                    self.broadphase.query_aabb(sub_box, &mut hits);
                    for &k in &hits {
                        if k == g {
                            continue;
                        }
                        let other = &self.list[k];
                        if !other.asleep || other.ghostly() || wake.contains(&other.id) {
                            continue;
                        }
                        // (The car they are getting out of does not feel them.)
                        if ghost.live.as_ref().is_some_and(|live| live.through == other.id) {
                            continue;
                        }
                        if ghost_sweep_hits(ghost, &m, he, dist, other) {
                            wake.push(other.id);
                        }
                    }
                }
            }
            self.query_buf = hits;
            for &id in &wake {
                self.wake_body_id(id);
            }
            self.sleep_scratch.ghost_wake = wake;
        }
        self.ghosts_moved = moved;
        self.ghosts_moved.clear();
    }

    /// What holds each body that is awake, from this step's touches and feet. Asked once the touches are found.
    pub(super) fn holds(&mut self) {
        for b in &mut self.list {
            if !b.asleep {
                (b.hold.ground, b.hold.aloft, b.hold.on, b.hold.beside, b.hold.wall_push) =
                    (false, false, [0; ON], [0; ON], [0.0; 2]);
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
                // From the side: neither holds the other up. Record world-wall side push (for wall-hook rope
                // equilibrium, #477), and each leans against the other if that may move off. (What lies on top of a
                // body is not something the body leans against: someone standing on a block does not keep it from
                // being put down.)
                if t.b == NONE && t.a != NONE && !self.list[t.a].asleep {
                    let wp = &mut self.list[t.a].hold.wall_push;
                    wp[0] += t.n[0];
                    wp[1] += t.n[2];
                } else if t.a == NONE && t.b != NONE && !self.list[t.b].asleep {
                    let wp = &mut self.list[t.b].hold.wall_push;
                    wp[0] -= t.n[0];
                    wp[1] -= t.n[2];
                } else if t.a != NONE && t.b != NONE {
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
                let (ground, decks) = live.stands_on();
                (b.hold.ground, b.hold.aloft) = (b.hold.ground || ground, live.holds_itself_up());
                for id in decks {
                    b.hold.rest_on(id);
                }
            }
        }
        // What rests on top of a body is not something that body leans against: a stepped edge contact under
        // a crate/person standing on loose rubble must not freeze the rubble into permanent sleep (#1496).
        for i in 0..self.list.len() {
            if self.list[i].asleep {
                continue;
            }
            let my_id = self.list[i].id;
            let mut beside = self.list[i].hold.beside;
            let mut changed = false;
            for slot in &mut beside {
                if *slot == 0 {
                    continue;
                }
                let other_on_me = self
                    .id_to_idx
                    .get(slot)
                    .is_some_and(|&oi| self.list[oi].hold.on.contains(&my_id));
                if other_on_me {
                    *slot = 0;
                    changed = true;
                }
            }
            if changed {
                self.list[i].hold.beside = beside;
            }
        }
    }

    /// The joints that hold: the two bodies of each (0 is the world), whether it is pulling (a winch running,
    /// a motor, a drive), and for a distance joint its local anchors and `[min_dist, max_dist]` so `settle` counts
    /// unilateral ropes (`min_dist == 0`) only when taut and plumb/bracketed/wall-opposed and rods (`min_dist > 0`)
    /// when active (#477).
    fn ties(&self) -> Vec<Tie> {
        if self.joints.active_count() == 0 {
            return Vec::new();
        }
        self.joints.joints().iter().filter(|j| !j.broken).map(|j| {
            let (pulls, dist) = match j.kind {
                crate::joints::JointKind::Distance(d) => (
                    d.winch_speed != 0.0,
                    Some((j.local_a, j.local_b, d.min_dist, d.max_dist)),
                ),
                crate::joints::JointKind::Hinge(h) => (h.motor.max_effort > 0.0, None),
                crate::joints::JointKind::Slider(s) => (s.motor.max_effort > 0.0, None),
                crate::joints::JointKind::Ball(b) => (b.drive.is_some(), None),
                _ => (false, None),
            };
            Tie { a: j.body_a, b: j.body_b, pulls, dist }
        }).collect()
    }

    /// Whether any non-pulling joint to the world or a held body holds `b` up against gravity: welds and non-distance
    /// joints hold directly; rigid rods (`min_dist > 0`) hold when active; unilateral ropes (`min_dist == 0`) hold
    /// only when taut and hung plumb, bracketed by upward anchors, or resting against a wall opposing the rope pull
    /// (#477).
    fn held_by_ties(&self, b: &Body, ties: &[Tie], held: &[bool]) -> bool {
        let mut up = [[0.0f32; 3]; 8];
        let mut un = 0usize;
        for t in ties {
            if t.pulls {
                continue;
            }
            let (is_a, other) = if t.a == b.id {
                (true, t.b)
            } else if t.b == b.id {
                (false, t.a)
            } else {
                continue;
            };
            if other != 0 && !self.id_to_idx.get(&other).is_some_and(|&k| held[k]) {
                continue;
            }
            let Some((local_a, local_b, min_dist, max_dist)) = t.dist else {
                return true;
            };
            let (here_local, there_local) = if is_a { (local_a, local_b) } else { (local_b, local_a) };
            let here = add(b.pos, turn(b.rot, here_local));
            let there = if other == 0 {
                there_local
            } else {
                let o = &self.list[self.id_to_idx[&other]];
                add(o.pos, turn(o.rot, there_local))
            };
            let long = dot(sub(there, here), sub(there, here)).sqrt();
            if min_dist > 0.0 {
                if long <= min_dist + 1.0 || long >= max_dist - 1.0 {
                    return true;
                }
                continue;
            }
            if long >= max_dist - 1.0 && there[1] > b.pos[1] && un < up.len() {
                up[un] = there;
                un += 1;
            }
        }
        if un == 1 {
            rope_plumb(b.pos, up[0]) || wall_opposes(b.hold.wall_push, [up[0][0] - b.pos[0], up[0][2] - b.pos[2]])
        } else if un >= 2 {
            anchors_bracket(b.pos, &up[..un])
                || up[..un].iter().any(|&a| rope_plumb(b.pos, a))
                || wall_opposes(b.hold.wall_push, rope_pull_xz(b.pos, &up[..un]))
        } else {
            false
        }
    }

    pub(super) fn index(&mut self) {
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
        let tied = |id: u32| ties.iter().any(|t| t.a == id || t.b == id);
        self.index();
        // Loose pieces first: put down where they lie on the world, or gone.
        let mut down: Vec<(u32, bool)> = Vec::new();
        let mut scratch = std::mem::take(&mut self.sleep_scratch);
        for b in &self.list {
            if b.asleep || !b.loose(tied(b.id)) {
                continue;
            }
            // Old and still on its way (a chimney going over takes its time) is left to it, up to a point.
            let stuck = b.age >= OLD && dot(b.vel, b.vel) < 400.0 && dot(b.spin, b.spin) < 0.25;
            // Leaves torn loose (#1447) fall through other leaves and can catch in a crown's forks, where nothing is under
            // them to lie on: what gives way is shed as falling leaves once it is old, not left about for three times that.
            let shed = if crate::kinds::gives_way(b.stuff) > 0.0 { OLD } else { OLD * 3.0 };
            let (rested, old) = (b.still >= STILL_FOR || stuck, b.age >= shed);
            // (what passes leaves nothing where it stops, whatever it stops on)
            if b.passing || lies(&self.list, &self.id_to_idx, b, &ties, &mut scratch) {
                if rested || old {
                    down.push((b.id, false));
                }
            } else if old || b.still >= OLD {
                // An ungrounded loose piece that neither slept nor moved for `OLD` (6 s) is wedged
                // against walls with `n[1] <= 0.5`; shed it as dust rather than keeping it awake for 18 s (#2855).
                down.push((b.id, true));
            }
        }
        self.sleep_scratch = scratch;
        for (id, as_dust) in down {
            if *rest_budget == 0 {
                break;
            }
            let Some(idx) = self.list.iter().position(|b| b.id == id) else { continue };
            let big_sitting = !as_dust && !self.list[idx].passing && self.list[idx].broken == 0 && self.list[idx].count >= BREAKS;
            *rest_budget = if big_sitting { 0 } else { rest_budget.saturating_sub(if self.list[idx].count >= BREAKS { 4 } else { 1 }) };
            let mut body = self.take_out(idx, false);
            body.passing |= as_dust;
            #[cfg(test)]
            self.rested.push((body.age * 10.0) as u32);
            #[cfg(not(test))]
            if self.rested.len() < 256 {
                self.rested.push((body.age * 10.0) as u32);
            }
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
        for t in &ties {
            if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&t.a), self.id_to_idx.get(&t.b)) {
                self.islands.union(ia, ib);
            }
        }
        // Who is held: by the world; by a body under it that is held; by a joint at rest to the world or to a body
        // that is held. Found from the world up, until nothing more is.
        // Verify `b.hold.ground` against `direct_under` for quiet awake candidates so a grazing wall/ledge contact
        // (`n[1] > 0.5`) can never freeze a body in mid-air and violate `asleep_unsupported == 0` (#2855).
        let mut held = std::mem::take(&mut self.held_buf);
        held.clear();
        held.resize(n, false);
        let mut check_ground: Vec<usize> = Vec::new();
        for i in 0..n {
            let b = &self.list[i];
            if b.ghostly() || b.asleep || b.hold.aloft {
                held[i] = true;
            } else if b.hold.ground {
                let quiet = match &b.live {
                    Some(live) => live.quiet >= QUIET,
                    None => b.still >= STILL_FOR || (tied(b.id) && b.hold.calm >= HUNG_FOR),
                };
                if quiet {
                    check_ground.push(i);
                } else {
                    held[i] = true;
                }
            }
        }
        for i in check_ground {
            if self.direct_under(i).is_some() {
                held[i] = true;
            }
        }
        loop {
            let mut more = false;
            for i in 0..n {
                if held[i] {
                    continue;
                }
                let b = &self.list[i];
                let by = |id: u32| id == 0 || self.id_to_idx.get(&id).is_some_and(|&k| held[k]);
                let on = b.hold.on.iter().any(|&id| id != 0 && by(id));
                let wall_pinned = b.hold.wall_push[0] != 0.0 || b.hold.wall_push[1] != 0.0;
                let hung = (b.hold.calm >= HUNG_FOR || (wall_pinned && b.still >= HUNG_FOR)) && self.held_by_ties(b, &ties, &held);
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
        let water_present = self.sea_level.is_some() || self.water.wet() > 0;
        let mut scratch = std::mem::take(&mut self.sleep_scratch);
        let mut hits = std::mem::take(&mut self.query_buf);
        let mut islands = std::mem::replace(&mut self.islands, IslandSolver::new());
        let mut under_ready = false;
        for island in islands.build_islands(n) {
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
                let waits = b.loose(jointed) && (b.passing || crate::kinds::gives_way(b.stuff) > 0.0 || lies(&self.list, &self.id_to_idx, b, &ties, &mut scratch));
                // (one that sleeps already is ready, whether or not it has been counted into an island yet)
                all_ready &= b.asleep || (held[m] && quiet && !waits);
            }
            if !any || all_asleep {
                continue;
            }
            // Verify every newly-sleeping body against the exact geometric support check (`under`)
            // so `b.hold.on` / `hung` / multi-body edge contacts can never freeze an unsupported body (#2855).
            if all_ready {
                let needs_check = island.members.iter().any(|&m| {
                    let b = &self.list[m];
                    !b.asleep && !b.ghostly() && !b.live.as_ref().is_some_and(|live| live.holds_itself_up())
                });
                if needs_check {
                    if !under_ready {
                        if self.broadphase_stale || self.broadphase.bvh.len() != self.list.len() {
                            self.sync_broadphase_incremental(STEP);
                        }
                        if scratch.memo.len() < n {
                            scratch.memo.resize(n, 0);
                        }
                        if scratch.slot.len() < n {
                            scratch.slot.resize(n, usize::MAX);
                        }
                        under_ready = true;
                    }
                    for &m in &island.members {
                        let b = &self.list[m];
                        if b.asleep || b.ghostly() || b.live.as_ref().is_some_and(|live| live.holds_itself_up()) {
                            continue;
                        }
                        if self.under(m, &mut hits, &mut scratch) == Under::Hangs {
                            all_ready = false;
                            break;
                        }
                    }
                }
            }
            if all_ready {
                let island_id = next_island;
                next_island = next_island.wrapping_add(1).max(1);
                for &m in &island.members {
                    let was_asleep = self.list[m].asleep;
                    if self.list[m].ghostly() {
                        continue;
                    }
                    let (mut w_settled, mut w_lift, mut w_push) = (
                        self.list[m].hold.water_settled,
                        self.list[m].hold.water_lift,
                        self.list[m].hold.water_push,
                    );
                    if !was_asleep {
                        (w_settled, w_lift, w_push) = (false, 0.0, 0.0);
                        if water_present && self.list[m].inv_mass > 0.0 {
                            let r = self.list[m].aabb();
                            let (lo, hi) = (self.origin.told(r.min), self.origin.told(r.max));
                            if self.sea_level.is_some_and(|sea| lo[1] < sea) || self.water.wet_in_aabb(lo, hi) {
                                let b = &self.list[m];
                                let buoy = float::at_rest(&self.water, self.origin, self.sea_level, b);
                                if buoy.submerged_cells > 0 {
                                    w_settled = true;
                                    w_lift = buoy.force[1];
                                    w_push = crate::math::fast_hypot(buoy.force[0], buoy.force[2]);
                                }
                            }
                        }
                    }
                    let b = &mut self.list[m];
                    (b.asleep, b.vel, b.spin, b.still, b.island_id) = (true, [0.0; 3], [0.0; 3], 0.0, island_id);
                    (b.hold.water_settled, b.hold.water_lift, b.hold.water_push) = (w_settled, w_lift, w_push);
                    if let Some(live) = &mut b.live {
                        live.on_sleep();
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
        for idx in scratch.memo_touched.drain(..) {
            scratch.memo[idx] = 0;
        }
        self.islands = islands;
        self.query_buf = hits;
        self.sleep_scratch = scratch;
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

    /// How many bodies sleep with nothing under them, of all of them. The check on everything above, and it shares
    /// none of it: it looks only at where things are. A sleeper is held by the standing world under one of its
    /// points or its feet, by another body's cells under or against it, or by a joint it hangs at rest from (`hung`).
    /// Those it cannot tell of are counted apart (`unjudged`): one whose joint may or may not be at rest, and one
    /// over a column of the Bay whose fine pack is not held, which lies on ground this core no longer knows. The
    /// first it found is kept (`unsupported_at`). For the tests and for a scene that has just come to rest; what
    /// asks while things move asks of a few at a time (`asleep_unsupported_some`).
    pub fn asleep_unsupported(&mut self) -> usize {
        self.watch = Watch::default();
        self.look_under(usize::MAX);
        self.watch.last.0
    }

    /// The same, of at most `most` sleepers a call, going on from where the last call stopped: a pass over all of
    /// them takes as many calls as it takes, and what a call costs does not grow with how many sleep. Returns the
    /// more of what the last whole pass found and what this one has found so far, so that one found is not lost
    /// to the next call's none (and `unsupported_at`, `unjudged` likewise).
    pub fn asleep_unsupported_some(&mut self, most: usize) -> usize {
        self.look_under(most.max(1));
        self.watch.hanging.max(self.watch.last.0)
    }

    fn look_under(&mut self, most: usize) {
        if self.broadphase_stale || self.broadphase.bvh.len() != self.list.len() {
            self.sync_broadphase_incremental(STEP);
        }
        if self.joints.active_count() > 0 {
            self.index();
        }
        let n = self.list.len();
        let mut hits = std::mem::take(&mut self.query_buf);
        let mut scratch = std::mem::take(&mut self.sleep_scratch);
        if scratch.memo.len() < n {
            scratch.memo.resize(n, 0);
        }
        if scratch.slot.len() < n {
            scratch.slot.resize(n, usize::MAX);
        }
        let mut w = self.watch;
        let mut looked = 0;
        while w.next < n && looked < most {
            let i = w.next;
            w.next += 1;
            let b = &self.list[i];
            if !b.asleep || b.ghostly() || b.live.as_ref().is_some_and(|live| live.holds_itself_up()) {
                continue;
            }
            looked += 1;
            match self.under(i, &mut hits, &mut scratch) {
                Under::Held => {}
                Under::Unjudged => w.unjudged += 1,
                Under::Hangs => {
                    w.hanging += 1;
                    if anomalies::enabled() {
                        let b = &self.list[i];
                        let _cause = anomalies::scope_cause(anomalies::CAUSE_SLEEP_CHECK, b.id, 0);
                        anomalies::record(anomalies::EVENT_ASLEEP_UNSUPPORTED, b.id, 0, super::stats::count(b.count));
                    }
                    if w.first.is_none() {
                        w.first = Some((self.list[i].id, self.place_of(&self.list[i])));
                    }
                }
            }
        }
        for idx in scratch.memo_touched.drain(..) {
            scratch.memo[idx] = 0;
        }
        if w.next >= n {
            w = Watch { last: (w.hanging, w.unjudged, w.first), ..Watch::default() };
        }
        self.sleep_scratch = scratch;
        self.query_buf = hits;
        self.watch = w;
        self.unsupported_at = w.first.or(w.last.2);
        self.unjudged = w.unjudged.max(w.last.1);
    }

    /// Direct non-graph support verdict for body `i` (O(1) fast path for grounded, ghostly, flying, or unjudged
    /// Bay-tile sleepers). Returns `None` when body-on-body or joint support must be inspected.
    fn direct_under(&mut self, i: usize) -> Option<Under> {
        let b = &self.list[i];
        if b.ghostly() || b.live.as_ref().is_some_and(|live| live.holds_itself_up()) {
            return Some(Under::Held);
        }
        // In a Bay that comes in tiles, over a column whose fine pack is not held (let go behind whoever drove
        // off): the ground it sleeps on is not what this core now reads there, a coarser pack's or the seabed. Not
        // asked first, the ground under it was made from that pack and kept, and stood on when the pack came (#424
        // review).
        if crate::bay::on() {
            let c = self.origin.cell(self.list[i].pos);
            if !crate::bay::has_fine_pack(c[0], c[2]) {
                return Some(Under::Unjudged);
            }
        }
        if self.stands_on_world(i) {
            return Some(Under::Held);
        }
        None
    }

    /// What is under one sleeper: O(V + E) component BFS + monotone least-fixed-point propagation over the lattice
    /// `Hangs < Unjudged < Held` (#477). Cycles with no external support stay at the least fixed point (`Hangs`),
    /// while any valid path to `Held` wins over `Unjudged`, and every node in the out-closed component is memoized
    /// for the rest of this `look_under` call.
    fn under(&mut self, start: usize, hits: &mut Vec<usize>, scratch: &mut SleepScratch) -> Under {
        if let Some(cached) = decode_under(scratch.memo[start]) {
            return cached;
        }
        if let Some(direct) = self.direct_under(start) {
            scratch.memo[start] = encode_under(direct);
            scratch.memo_touched.push(start);
            return direct;
        }

        scratch.nodes.clear();
        scratch.status.clear();
        scratch.has_joints.clear();
        scratch.rev_head.clear();
        scratch.rev_to.clear();
        scratch.rev_next.clear();
        scratch.rev_is_body.clear();
        scratch.work.clear();
        scratch.in_work.clear();

        let add_node = |idx: usize, scratch: &mut SleepScratch| -> usize {
            let s = scratch.slot[idx];
            if s != usize::MAX {
                return s;
            }
            let local = scratch.nodes.len();
            scratch.slot[idx] = local;
            scratch.nodes.push(idx);
            scratch.status.push(Under::Hangs);
            scratch.has_joints.push(false);
            scratch.rev_head.push(usize::MAX);
            local
        };
        let add_rev = |from_v: usize, to_u: usize, is_body: bool, scratch: &mut SleepScratch| {
            let e = scratch.rev_to.len();
            scratch.rev_to.push(to_u);
            scratch.rev_is_body.push(is_body);
            scratch.rev_next.push(scratch.rev_head[from_v]);
            scratch.rev_head[from_v] = e;
        };

        add_node(start, scratch);
        let has_any_joints = self.joints.active_count() > 0;
        let mut bfs = 0usize;
        while bfs < scratch.nodes.len() {
            let lu = bfs;
            bfs += 1;
            let u = scratch.nodes[lu];
            if lu > 0 {
                if let Some(cached) = decode_under(scratch.memo[u]) {
                    scratch.status[lu] = cached;
                    continue;
                }
                if let Some(direct) = self.direct_under(u) {
                    scratch.status[lu] = direct;
                    continue;
                }
            }
            self.bodies_under(u, hits, &mut scratch.under_neighbors);
            for ni in 0..scratch.under_neighbors.len() {
                let k = scratch.under_neighbors[ni];
                let lv = add_node(k, scratch);
                add_rev(lv, lu, true, scratch);
            }
            if has_any_joints {
                let uid = self.list[u].id;
                let mut any_joint = false;
                for j in self.joints.joints() {
                    if j.broken || j.body_a == j.body_b || (j.body_a != uid && j.body_b != uid) {
                        continue;
                    }
                    any_joint = true;
                    let other = if j.body_a == uid { j.body_b } else { j.body_a };
                    if other != 0 {
                        if let Some(&k) = self.id_to_idx.get(&other) {
                            let lv = add_node(k, scratch);
                            add_rev(lv, lu, false, scratch);
                        }
                    }
                }
                scratch.has_joints[lu] = any_joint;
            }
        }

        let vcount = scratch.nodes.len();
        scratch.in_work.resize(vcount, false);
        for lu in 0..vcount {
            if scratch.has_joints[lu] && scratch.status[lu] != Under::Held {
                let j_says = self.eval_joints(scratch.nodes[lu], &scratch.slot, &scratch.status);
                if j_says > scratch.status[lu] {
                    scratch.status[lu] = j_says;
                }
            }
            if scratch.status[lu] != Under::Hangs {
                scratch.work.push(lu);
                scratch.in_work[lu] = true;
            }
        }

        let mut wh = 0usize;
        while wh < scratch.work.len() {
            let lv = scratch.work[wh];
            wh += 1;
            scratch.in_work[lv] = false;
            let sv = scratch.status[lv];
            let mut e = scratch.rev_head[lv];
            while e != usize::MAX {
                let lu = scratch.rev_to[e];
                if scratch.status[lu] != Under::Held {
                    let cand = if scratch.rev_is_body[e] {
                        sv
                    } else {
                        self.eval_joints(scratch.nodes[lu], &scratch.slot, &scratch.status)
                    };
                    if cand > scratch.status[lu] {
                        scratch.status[lu] = cand;
                        if !scratch.in_work[lu] {
                            scratch.in_work[lu] = true;
                            scratch.work.push(lu);
                        }
                    }
                }
                e = scratch.rev_next[e];
            }
        }

        let result = scratch.status[0];
        for lu in 0..vcount {
            let idx = scratch.nodes[lu];
            scratch.slot[idx] = usize::MAX;
            if scratch.memo[idx] == 0 {
                scratch.memo[idx] = encode_under(scratch.status[lu]);
                scratch.memo_touched.push(idx);
            }
        }
        result
    }

    /// Whether a body has the standing world under one of its underside/lower-face points or under a foot.
    /// Checks each exposed face meeting a corner individually (`corner_down_inward_local`, keeping 45..59-degree
    /// tilted ledge sleepers and top-flange ledges supported while rejecting ceiling-only top faces) and verifies
    /// solid world directly underneath the corner rather than grazing a vertical wall with air below (#477).
    fn stands_on_world(&mut self, i: usize) -> bool {
        let origin = self.origin;
        let b = &self.list[i];
        let ground = &mut self.ground;
        let up_local = back(b.rot, [0.0, 1.0, 0.0]);
        if b.points.iter().any(|&p_local| {
            let Some(inward_local) = corner_down_inward_local(b, p_local, up_local) else {
                return false;
            };
            let p = add(b.pos, turn(b.rot, p_local));
            let iw = turn(b.rot, inward_local);
            let ilen = dot(iw, iw).sqrt();
            let (ix, iz) = if ilen > 1e-6 { (iw[0] / ilen, iw[2] / ilen) } else { (0.0, 0.0) };
            // Probe slightly inward horizontally (0.08 cells) to clear exact-face floor() bias and <= 0.02 wall
            // slop, and require an exposed horizontal top surface directly beneath (solid below, air above it) so
            // grazing a vertical wall with air underneath never counts as ground support. Check both `-0.25`
            // (thin 1-cell horizontal ledges) and `-0.75` (settled clearance above thicker floors).
            let q0 = [p[0] + ix * 0.08, p[1] - 0.25, p[2] + iz * 0.08];
            let c0 = origin.cell(q0);
            if ground.stops_unpredicted(c0[0], c0[1], c0[2]) && !ground.stops_unpredicted(c0[0], c0[1] + 1, c0[2]) {
                return true;
            }
            let q1 = [p[0] + ix * 0.08, p[1] - 0.75, p[2] + iz * 0.08];
            let c1 = origin.cell(q1);
            if ground.stops_unpredicted(c1[0], c1[1], c1[2]) && !ground.stops_unpredicted(c1[0], c1[1] + 1, c1[2]) {
                return true;
            }
            // Buried sleeper fallback: solid world directly beneath the corner stepped well inside the body's own
            // footprint (0.35 cells inward horizontally), so a vertical wall grazed from outside cannot match.
            let q2 = [p[0] + ix * 0.35, p[1] - 0.75, p[2] + iz * 0.35];
            let c2 = origin.cell(q2);
            ground.stops_unpredicted(c2[0], c2[1], c2[2])
        }) {
            return true;
        }
        if let Some(live) = &b.live {
            if live.foot_rays(b).iter().any(|&(from, way, reach)| ray_unpredicted(ground, origin, from, way, reach + 0.5).is_some()) {
                return true;
            }
        }
        false
    }

    /// All bodies whose cells lie under `i` (or have a point up in `i`'s underside), written into `out`.
    fn bodies_under(&mut self, i: usize, hits: &mut Vec<usize>, out: &mut Vec<usize>) {
        out.clear();
        let b = &self.list[i];
        // (`over` has a point in `under`'s cells, or just over them: on its own underside, or `under`'s top)
        let lifted = |points_of: &Body, cells_of: &Body, over: &Body, under: &Body, by: f32| points_of.points.iter().any(|&p| {
            let p = add(points_of.pos, turn(points_of.rot, p));
            over.pos[1] > p[1] - 0.5 && under.pos[1] < p[1] + 0.5 && (cells_of.solid(cells_of.cell_at(p).0) || cells_of.solid(cells_of.cell_at([p[0], p[1] + by, p[2]]).0))
        });
        // Only what is near is asked: asked of every other body, 1,200 sleepers cost 6 ms a look (#370 review).
        let reach = b.aabb().expand(1.0);
        self.broadphase.query_aabb(reach, hits);
        for &k in hits.iter() {
            let Some(c) = self.list.get(k).filter(|_| k != i) else { continue };
            if reach.intersects(&c.aabb()) && (lifted(b, c, b, c, -0.75) || lifted(c, b, b, c, 0.75)) {
                out.push(k);
            }
        }
        // And what somebody stands on by their legs, their box being clear of it (`living/decks.rs`).
        let Some(live) = b.live.as_ref().filter(|live| live.figure) else { return };
        let mut below = reach;
        below.min[1] -= LEGS;
        self.broadphase.query_aabb(below, hits);
        for &k in hits.iter() {
            let Some(c) = self.list.get(k).filter(|c| k != i && !c.ghostly()) else { continue };
            if !out.contains(&k) && live.foot_rays(b).iter().any(|&(from, _, reach)| super::living::decks::top_of(c, from, reach + 0.5).is_some_and(|far| far <= reach + 0.5)) {
                out.push(k);
            }
        }
    }

    /// Monotone joint-support evaluation for body `i` given current neighbor statuses in `slot`/`status` (#477).
    /// Welds inherit `other_under`; active rigid rods (`Distance` with `min_dist > 0`) return `Unjudged` (matching
    /// `ties()`); unilateral ropes (`min_dist == 0`) hold when taut and plumb, bracketed by upward anchors, or
    /// resting against a wall opposing the rope pull; free non-vertical hinges off-plumb, free ball joints
    /// off-plumb, and free non-horizontal sliders return `Hangs`.
    fn eval_joints(&mut self, i: usize, slot: &[usize], status: &[Under]) -> Under {
        let (id, pos, rot) = (self.list[i].id, self.list[i].pos, self.list[i].rot);
        let mut found = Under::Hangs;
        let mut taut_ropes = [([0.0f32; 3], Under::Hangs); 8];
        let mut taut_n = 0usize;
        for j in self.joints.joints() {
            if j.broken || j.body_a == j.body_b || (j.body_a != id && j.body_b != id) {
                continue;
            }
            let is_a = j.body_a == id;
            let (here_local, other, there_local) = if is_a { (j.local_a, j.body_b, j.local_b) } else { (j.local_b, j.body_a, j.local_a) };
            let here = add(pos, turn(rot, here_local));
            let (other_under, there, other_rot) = if other == 0 {
                (Under::Held, there_local, [0.0, 0.0, 0.0, 1.0])
            } else {
                let Some(&k) = self.id_to_idx.get(&other) else { continue };
                let lv = slot[k];
                if lv == usize::MAX {
                    continue;
                }
                let u = status[lv];
                if u == Under::Hangs {
                    continue;
                }
                let o = &self.list[k];
                (u, add(o.pos, turn(o.rot, there_local)), o.rot)
            };
            let says = match j.kind {
                crate::joints::JointKind::Fixed(_) => other_under,
                crate::joints::JointKind::Distance(d) => {
                    let long = dot(sub(there, here), sub(there, here)).sqrt();
                    if d.min_dist > 0.0 {
                        if long <= d.min_dist + 1.0 || long >= d.max_dist - 1.0 {
                            Under::Unjudged
                        } else {
                            Under::Hangs
                        }
                    } else {
                        if long >= d.max_dist - 1.0 && there[1] > pos[1] && taut_n < taut_ropes.len() {
                            taut_ropes[taut_n] = (there, other_under);
                            taut_n += 1;
                        }
                        Under::Hangs
                    }
                }
                crate::joints::JointKind::Hinge(h) => {
                    let axis_w = turn(rot, if is_a { h.axis_a } else { h.axis_b });
                    if h.limits.is_none() && h.motor.max_effort <= 0.0 && axis_w[1].abs() < 0.985 {
                        let r = sub(pos, there);
                        let r_perp = sub(r, scale(axis_w, dot(r, axis_w)));
                        let r_len = dot(r_perp, r_perp).sqrt();
                        let tau = dot(cross(r_perp, [0.0, -1.0, 0.0]), axis_w).abs();
                        if r_len > 0.25 && tau > PLUMB * (r_len / G).sqrt() + 0.25 {
                            Under::Hangs
                        } else {
                            Under::Unjudged
                        }
                    } else {
                        Under::Unjudged
                    }
                }
                crate::joints::JointKind::Slider(s) => {
                    let axis_w = turn(if is_a { rot } else { other_rot }, s.axis_a);
                    if s.limits.is_none() && s.friction <= 0.0 && s.motor.max_effort <= 0.0 && axis_w[1].abs() > 0.05 {
                        Under::Hangs
                    } else {
                        Under::Unjudged
                    }
                }
                crate::joints::JointKind::Ball(b) => {
                    if b.swing_cone.is_none() && b.drive.is_none() {
                        let r = sub(pos, there);
                        let r_len = dot(r, r).sqrt();
                        if r_len <= 0.25 || rope_plumb(pos, there) {
                            other_under
                        } else {
                            Under::Hangs
                        }
                    } else {
                        Under::Unjudged
                    }
                }
                crate::joints::JointKind::Spring6Dof(_) => Under::Unjudged,
            };
            if says == Under::Held {
                return Under::Held;
            }
            if says > found {
                found = says;
            }
        }
        // Judge taut upward ropes monotonically: check Held-only ropes first (so an extra Unjudged rope never
        // downgrades a Held support), then Held | Unjudged combined.
        if taut_n > 0 {
            let mut held_up = [[0.0f32; 3]; 8];
            let mut hn = 0usize;
            for &(anchor, u) in &taut_ropes[..taut_n] {
                if u == Under::Held {
                    held_up[hn] = anchor;
                    hn += 1;
                }
            }
            if hn > 0 && self.upward_ropes_hold(i, pos, &held_up[..hn]) {
                return Under::Held;
            }
            if found < Under::Unjudged && hn < taut_n {
                let mut all_up = [[0.0f32; 3]; 8];
                for (k, &(anchor, _)) in taut_ropes[..taut_n].iter().enumerate() {
                    all_up[k] = anchor;
                }
                if self.upward_ropes_hold(i, pos, &all_up[..taut_n]) {
                    found = Under::Unjudged;
                }
            }
        }
        found
    }

    /// Whether a non-empty set of taut upward rope anchors holds sleeper `i` at `pos`: plumb, convex-hull bracketed,
    /// or resting against a solid world wall opposing the horizontal rope pull (#477).
    fn upward_ropes_hold(&mut self, i: usize, pos: V, anchors: &[V]) -> bool {
        if anchors.len() == 1 {
            rope_plumb(pos, anchors[0])
                || self.wall_opposes_pull(i, [anchors[0][0] - pos[0], anchors[0][2] - pos[2]])
        } else {
            anchors_bracket(pos, anchors)
                || anchors.iter().any(|&a| rope_plumb(pos, a))
                || self.wall_opposes_pull(i, rope_pull_xz(pos, anchors))
        }
    }

    /// Whether solid world cells laterally block sleeper `i` on its pull-facing side along horizontal pull `pull_xz`
    /// (#477). Probes horizontally outward at a height shifted slightly inward along the corner's inward normal so a
    /// ceiling strictly above the body's top face (or a floor below its bottom face) cannot masquerade as a wall.
    fn wall_opposes_pull(&mut self, i: usize, pull_xz: [f32; 2]) -> bool {
        let len2 = pull_xz[0] * pull_xz[0] + pull_xz[1] * pull_xz[1];
        if len2 <= 1e-6 {
            return false;
        }
        let inv = 1.0 / len2.sqrt();
        let (ux, uz) = (pull_xz[0] * inv, pull_xz[1] * inv);
        let origin = self.origin;
        let b = &self.list[i];
        let ground = &mut self.ground;
        b.points.iter().any(|&p_local| {
            let r = turn(b.rot, p_local);
            if r[0] * ux + r[2] * uz <= 0.0 {
                return false;
            }
            let p = add(b.pos, r);
            let iw = turn(b.rot, point_inward_local(b, p_local));
            let ilen = dot(iw, iw).sqrt();
            let iy = if ilen > 1e-6 { iw[1] / ilen } else { 0.0 };
            let py = p[1] + iy * 0.25;
            let c_near = origin.cell([p[0] + ux * 0.15, py, p[2] + uz * 0.15]);
            let c_far = origin.cell([p[0] + ux * 0.75, py, p[2] + uz * 0.75]);
            ground.stops(c_near[0], c_near[1], c_near[2]) || ground.stops(c_far[0], c_far[1], c_far[2])
        })
    }
}

/// Inward normal of body `b` at grid-corner point `p_local` (pointing into `b`'s solid cells).
#[inline]
fn point_inward_local(b: &Body, p_local: V) -> V {
    let ix = (p_local[0] + b.com[0]).round() as i32;
    let iy = (p_local[1] + b.com[1]).round() as i32;
    let iz = (p_local[2] + b.com[2]).round() as i32;
    let mut n = [0.0f32; 3];
    for dx in -1..=0 {
        for dy in -1..=0 {
            for dz in -1..=0 {
                if b.solid([ix + dx, iy + dy, iz + dz]) {
                    n[0] += dx as f32 + 0.5;
                    n[1] += dy as f32 + 0.5;
                    n[2] += dz as f32 + 0.5;
                }
            }
        }
    }
    n
}

/// If any exposed voxel face meeting grid-corner point `p_local` has its inward normal pointing upward in world
/// space (`dot(face_inward_local, up_local) > 1e-3`), returns the corner's inward vector in body space (#477).
/// Checking each incident exposed face individually (rather than averaging perpendicular faces into a 45-degree
/// diagonal) keeps 45..59-degree tilted ledge sleepers supported while rejecting ceiling-only top-face contacts.
#[inline]
fn corner_down_inward_local(b: &Body, p_local: V, up_local: V) -> Option<V> {
    let ix = (p_local[0] + b.com[0]).round() as i32;
    let iy = (p_local[1] + b.com[1]).round() as i32;
    let iz = (p_local[2] + b.com[2]).round() as i32;
    let mut occ = 0u8;
    let mut n = [0.0f32; 3];
    for dz in 0..2 {
        for dy in 0..2 {
            for dx in 0..2 {
                if b.solid([ix + dx - 1, iy + dy - 1, iz + dz - 1]) {
                    occ |= 1u8 << (dx + (dy << 1) + (dz << 2));
                    n[0] += dx as f32 - 0.5;
                    n[1] += dy as f32 - 0.5;
                    n[2] += dz as f32 - 0.5;
                }
            }
        }
    }
    let (mut px, mut nx, mut py, mut ny, mut pz, mut nz) = (false, false, false, false, false, false);
    for a in 0..2 {
        for c in 0..2 {
            let x0 = (occ >> ((a << 1) + (c << 2))) & 1 != 0;
            let x1 = (occ >> (1 + (a << 1) + (c << 2))) & 1 != 0;
            px |= x1 && !x0;
            nx |= x0 && !x1;
            let y0 = (occ >> (a + (c << 2))) & 1 != 0;
            let y1 = (occ >> (a + (1 << 1) + (c << 2))) & 1 != 0;
            py |= y1 && !y0;
            ny |= y0 && !y1;
            let z0 = (occ >> (a + (c << 1))) & 1 != 0;
            let z1 = (occ >> (a + (c << 1) + (1 << 2))) & 1 != 0;
            pz |= z1 && !z0;
            nz |= z0 && !z1;
        }
    }
    const EPS: f32 = 1e-3;
    let has_down_face = (px && up_local[0] > EPS)
        || (nx && -up_local[0] > EPS)
        || (py && up_local[1] > EPS)
        || (ny && -up_local[1] > EPS)
        || (pz && up_local[2] > EPS)
        || (nz && -up_local[2] > EPS);
    has_down_face.then_some(n)
}

/// Whether accumulated horizontal world-wall contact normal `wall_push` opposes horizontal rope pull `pull_xz`
/// within 60 degrees (matching `UP = 0.5`, #477).
#[inline]
fn wall_opposes(wall_push: [f32; 2], pull_xz: [f32; 2]) -> bool {
    let wl2 = wall_push[0] * wall_push[0] + wall_push[1] * wall_push[1];
    let pl2 = pull_xz[0] * pull_xz[0] + pull_xz[1] * pull_xz[1];
    if wl2 <= 1e-6 || pl2 <= 1e-6 {
        return false;
    }
    wall_push[0] * pull_xz[0] + wall_push[1] * pull_xz[1] < -0.5 * (wl2 * pl2).sqrt()
}

/// Whether a single taut rope anchor `there` hangs `pos` plumb within `PLUMB`.
#[inline]
fn rope_plumb(pos: V, there: V) -> bool {
    let drop = there[1] - pos[1];
    let aside = ((there[0] - pos[0]).powi(2) + (there[2] - pos[2]).powi(2)).sqrt();
    drop > 0.0 && aside <= PLUMB * (drop / G).sqrt() + 0.25
}

#[inline]
fn closest_on_segment_xz(p: [f32; 2], a: [f32; 2], b: [f32; 2]) -> [f32; 2] {
    let ab = [b[0] - a[0], b[1] - a[1]];
    let ab2 = ab[0] * ab[0] + ab[1] * ab[1];
    if ab2 <= 1e-12 {
        return a;
    }
    let t = (((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / ab2).clamp(0.0, 1.0);
    [a[0] + ab[0] * t, a[1] + ab[1] * t]
}

#[inline]
fn orient_xz(a: [f32; 2], b: [f32; 2], c: [f32; 2]) -> f32 {
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

/// Vector in XZ from `pos` to the closest point on the 2D convex hull of `anchors` (`[0.0, 0.0]` when `pos` lies
/// inside the hull, #477). Exact for any `anchors.len() <= 8` via Carathéodory triangle containment + edge distance.
fn rope_pull_xz(pos: V, anchors: &[V]) -> [f32; 2] {
    let p = [pos[0], pos[2]];
    let n = anchors.len();
    if n == 0 {
        return [0.0, 0.0];
    }
    if n == 1 {
        return [anchors[0][0] - p[0], anchors[0][2] - p[1]];
    }
    // Inside the convex hull iff inside some non-degenerate triangle of three anchors (2D Carathéodory).
    if n >= 3 {
        for i in 0..n {
            let a = [anchors[i][0], anchors[i][2]];
            for j in i + 1..n {
                let b = [anchors[j][0], anchors[j][2]];
                let ab = crate::math::fast_hypot(b[0] - a[0], b[1] - a[1]);
                if ab < 1e-3 {
                    continue;
                }
                for k in j + 1..n {
                    let c = [anchors[k][0], anchors[k][2]];
                    let bc = crate::math::fast_hypot(c[0] - b[0], c[1] - b[1]);
                    let ca = crate::math::fast_hypot(a[0] - c[0], a[1] - c[1]);
                    if bc < 1e-3 || ca < 1e-3 {
                        continue;
                    }
                    let area = orient_xz(a, b, c);
                    if area.abs() <= 1e-6 * ab.max(bc).max(ca) {
                        continue;
                    }
                    let (o1, o2, o3) = (orient_xz(a, b, p), orient_xz(b, c, p), orient_xz(c, a, p));
                    let (t1, t2, t3) = (1e-4 * ab, 1e-4 * bc, 1e-4 * ca);
                    if (area > 0.0 && o1 >= -t1 && o2 >= -t2 && o3 >= -t3)
                        || (area < 0.0 && o1 <= t1 && o2 <= t2 && o3 <= t3)
                    {
                        return [0.0, 0.0];
                    }
                }
            }
        }
    }
    let mut best_d = [anchors[0][0] - p[0], anchors[0][2] - p[1]];
    let mut best_d2 = best_d[0] * best_d[0] + best_d[1] * best_d[1];
    for i in 0..n {
        let a = [anchors[i][0], anchors[i][2]];
        for j in i + 1..n {
            let b = [anchors[j][0], anchors[j][2]];
            let q = closest_on_segment_xz(p, a, b);
            let d = [q[0] - p[0], q[1] - p[1]];
            let d2 = d[0] * d[0] + d[1] * d[1];
            if d2 < best_d2 {
                best_d2 = d2;
                best_d = d;
            }
        }
    }
    best_d
}

/// Whether two or more upward taut-rope anchors horizontally bracket `pos` within settling tolerance of their XZ
/// segment (for 2 anchors) or 2D convex hull (for 3+, #477).
#[inline]
fn anchors_bracket(pos: V, anchors: &[V]) -> bool {
    if anchors.len() < 2 {
        return false;
    }
    let max_drop = anchors.iter().map(|a| a[1] - pos[1]).fold(0.0f32, f32::max);
    let margin = (PLUMB * (max_drop / G).sqrt() + 0.25).max(0.5);
    let d = rope_pull_xz(pos, anchors);
    d[0] * d[0] + d[1] * d[1] <= margin * margin
}

/// How far under a living thing's box its legs may reach (cells): the longest a foot is let be (`Live::motor`), and
/// the half cell `stands` looks past it.
const LEGS: f32 = 24.5;

/// How far off straight below its hook what hangs on a rope may be and be at rest (`Bodies::hung`), as the speed
/// (cells a second) it would swing through the bottom at from there: on `l` cells of rope that is `PLUMB * sqrt(l /
/// G)` cells aside, to which a quarter of a cell is added. A little more than `settle` lets sleep (`HUNG_SPEED`),
/// and less than half of what a living thing may swing at and count as quiet.
const PLUMB: f32 = 0.625;

/// What `Bodies::asleep_unsupported` finds of one sleeper (ordered as the monotone lattice `Hangs < Unjudged < Held`).
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Under {
    Hangs,
    Unjudged,
    Held,
}

#[inline]
fn encode_under(u: Under) -> u8 {
    match u {
        Under::Hangs => 1,
        Under::Unjudged => 2,
        Under::Held => 3,
    }
}

#[inline]
fn decode_under(v: u8) -> Option<Under> {
    match v {
        1 => Some(Under::Hangs),
        2 => Some(Under::Unjudged),
        3 => Some(Under::Held),
        _ => None,
    }
}

/// Where `Bodies::asleep_unsupported_some` has got to: the body it looks at next, what this pass over the list has
/// found so far (how many hang, how many it could not judge, the first that hangs), and what the last whole pass
/// found.
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct Watch {
    next: usize,
    hanging: usize,
    unjudged: usize,
    first: Option<(u32, [f64; 3])>,
    last: (usize, usize, Option<(u32, [f64; 3])>),
}

/// One active joint snapshot for `settle` and `lies`.
struct Tie {
    a: u32,
    b: u32,
    pulls: bool,
    /// For distance joints: `(local_a, local_b, min_dist, max_dist)` (`min_dist == 0` is a unilateral rope).
    dist: Option<(V, V, f32, f32)>,
}

/// Whether a loose piece lies on the world and on nothing that may move off, and leans against nothing that may:
/// only then is it put down as cells. Walks `Hold::on` and `Hold::beside` transitively with an O(1) stamp table and
/// reusable scratch queue (no 32-hop cap, no per-call allocation): a loose plank propped on another loose plank that
/// rests on a parked car or movable crate is not baked into static world cells (#477).
fn lies(list: &[Body], id_to_idx: &Map<u32, usize>, b: &Body, ties: &[Tie], scratch: &mut SleepScratch) -> bool {
    if !b.hold.ground {
        return false;
    }
    if b.hold.on[0] == 0 && b.hold.beside[0] == 0 {
        return true;
    }
    let n = list.len();
    if scratch.lies_seen.len() < n {
        scratch.lies_seen.resize(n, 0);
    }
    scratch.lies_stamp = scratch.lies_stamp.wrapping_add(1);
    if scratch.lies_stamp == 0 {
        scratch.lies_seen.fill(0);
        scratch.lies_stamp = 1;
    }
    let stamp = scratch.lies_stamp;
    scratch.lies_queue.clear();
    if let Some(&start_idx) = id_to_idx.get(&b.id) {
        scratch.lies_seen[start_idx] = stamp;
    }
    let mut head = 0usize;
    let mut cur_body = b;
    loop {
        for &id in cur_body.hold.on.iter().chain(&cur_body.hold.beside) {
            if id == 0 {
                continue;
            }
            let Some(&k) = id_to_idx.get(&id) else { continue };
            if !list[k].loose(ties.iter().any(|t| t.a == id || t.b == id)) {
                return false;
            }
            if scratch.lies_seen[k] != stamp {
                scratch.lies_seen[k] = stamp;
                scratch.lies_queue.push(k);
            }
        }
        if head >= scratch.lies_queue.len() {
            return true;
        }
        cur_body = &list[scratch.lies_queue[head]];
        head += 1;
    }
}

/// Whether every corner of a box (places) stands over a column whose fine pack of the Bay is held, or the world is
/// not the Bay's: only then is the ground under it known cell by cell (`Bodies::ground_came`).
fn known_under(o: Origin, min: V, max: V) -> bool {
    !crate::bay::on() || [[min[0], min[2]], [max[0], min[2]], [min[0], max[2]], [max[0], max[2]]].iter().all(|&[x, z]| {
        let c = o.cell([x, min[1], z]);
        crate::bay::has_fine_pack(c[0], c[2])
    })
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

/// Whether body `u` rests on, leans against, or stands directly on top of body `v` (#477).
/// Covers `Hold::on`/`Hold::beside`, `ON`-cap overflow fallback, and awake living/waking bodies whose `Hold`
/// may have been cleared by `rouse()`.
fn body_depends_on(u: &Body, v: &Body) -> bool {
    if u.id == v.id || u.ghostly() {
        return false;
    }
    if u.hold.is_against(v.id) {
        return true;
    }
    let (ua, va) = (u.aabb(), v.aabb());
    if !ua.expand(1.0).intersects(&va) {
        if !u.asleep && u.live.is_some() && !u.hold.ground {
            let horiz = ua.min[0] <= va.max[0] + 1.0
                && ua.max[0] >= va.min[0] - 1.0
                && ua.min[2] <= va.max[2] + 1.0
                && ua.max[2] >= va.min[2] - 1.0;
            if horiz && ua.min[1] >= va.min[1] && ua.min[1] <= va.max[1] + LEGS {
                return true;
            }
        }
        return false;
    }
    if u.hold.on[ON - 1] != 0 && u.pos[1] > v.pos[1] - 0.5 {
        return true;
    }
    if u.hold.beside[ON - 1] != 0 && u.live.is_none() {
        return true;
    }
    if !u.asleep && ua.min[1] >= va.min[1] - 0.5 && ua.min[1] <= va.max[1] + 1.5 && u.pos[1] > v.pos[1] {
        return true;
    }
    // A body touching `v` laterally or from above may lean against `v` even without `Hold::beside` (which `holds()`
    // only records against non-loose bodies). Exclude bodies strictly beneath `v` (such as a floor pad or lower
    // crate supporting `v`) and upright grounded living bodies (such as a parked car with debris on its hood or
    // against its door) so lateral leaners on loose debris are protected or woken on retirement (#477).
    if ua.max[1] > va.min[1] + 0.5 && ua.expand(0.45).intersects(&va) {
        let upright_grounded_live =
            u.live.is_some() && u.hold.ground && turn(u.rot, [0.0, 1.0, 0.0])[1] > 0.85;
        if !upright_grounded_live && bodies_touch_near(u, v, 0.45) {
            return true;
        }
    }
    false
}

/// Whether any of `a`'s sampled surface points lies within `slop` cells of a solid cell of `b`, using `a.pos - b.pos`
/// so `Origin` shifts cancel before rotation.
fn point_near_body(a: &Body, b: &Body, slop: f32) -> bool {
    let rel = sub(a.pos, b.pos);
    let (sx, sy, sz) = (b.size[0] as f32, b.size[1] as f32, b.size[2] as f32);
    for &p in &a.points {
        let q = add(back(b.rot, add(rel, turn(a.rot, p))), b.com);
        if q[0] < -slop || q[0] > sx + slop || q[1] < -slop || q[1] > sy + slop || q[2] < -slop || q[2] > sz + slop {
            continue;
        }
        let x0 = (q[0] - slop).floor() as i32;
        let x1 = (q[0] + slop).floor() as i32;
        let y0 = (q[1] - slop).floor() as i32;
        let y1 = (q[1] + slop).floor() as i32;
        let z0 = (q[2] - slop).floor() as i32;
        let z1 = (q[2] + slop).floor() as i32;
        for y in y0..=y1 {
            for z in z0..=z1 {
                for x in x0..=x1 {
                    if b.solid([x, y, z]) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

/// Whether bodies `a` and `b` are in (or within `slop` cells of) point-vs-cell contact in either direction.
fn bodies_touch_near(a: &Body, b: &Body, slop: f32) -> bool {
    point_near_body(a, b, slop) || point_near_body(b, a, slop)
}

/// World-space AABB of `b` placed at `(pos, rot)` in the solver's `Origin`-relative frame.
fn aabb_at(b: &Body, pos: V, rot: Q) -> Aabb {
    let half = [b.size[0] as f32 * 0.5, b.size[1] as f32 * 0.5, b.size[2] as f32 * 0.5];
    let local_mid = [half[0] - b.com[0], half[1] - b.com[1], half[2] - b.com[2]];
    let mid = add(pos, turn(rot, local_mid));
    let ax = turn(rot, [half[0], 0.0, 0.0]);
    let ay = turn(rot, [0.0, half[1], 0.0]);
    let az = turn(rot, [0.0, 0.0, half[2]]);
    let ext = [
        ax[0].abs() + ay[0].abs() + az[0].abs() + 0.05,
        ax[1].abs() + ay[1].abs() + az[1].abs() + 0.05,
        ax[2].abs() + ay[2].abs() + az[2].abs() + 0.05,
    ];
    Aabb::new(
        [mid[0] - ext[0], mid[1] - ext[1], mid[2] - ext[2]],
        [mid[0] + ext[0], mid[1] + ext[1], mid[2] + ext[2]],
    )
}

/// Shortest-arc normalized linear interpolation between two unit quaternions.
#[inline]
pub(super) fn nlerp_short(qa: Q, qb: Q, t: f32) -> Q {
    let sign = if qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3] < 0.0 { -1.0 } else { 1.0 };
    let q = [
        qa[0] + (qb[0] * sign - qa[0]) * t,
        qa[1] + (qb[1] * sign - qa[1]) * t,
        qa[2] + (qb[2] * sign - qa[2]) * t,
        qa[3] + (qb[3] * sign - qa[3]) * t,
    ];
    let len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if len > 1e-9 && len.is_finite() {
        [q[0] / len, q[1] / len, q[2] / len, q[3] / len]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}

/// Kay-Kajiya segment-vs-AABB slab overlap interval `(t_enter, t_exit) ⊆ [0, 1]` for `p(t) = p0 + t*(p1 - p0)`.
#[inline]
fn segment_aabb_interval(p0: V, p1: V, min: V, max: V) -> Option<(f32, f32)> {
    let mut t0 = 0.0f32;
    let mut t1 = 1.0f32;
    for a in 0..3 {
        let d = p1[a] - p0[a];
        if d.abs() < 1e-8 {
            if !(p0[a] >= min[a] && p0[a] <= max[a]) {
                return None;
            }
        } else {
            let inv = 1.0 / d;
            let mut ta = (min[a] - p0[a]) * inv;
            let mut tb = (max[a] - p0[a]) * inv;
            if ta > tb {
                std::mem::swap(&mut ta, &mut tb);
            }
            if !ta.is_finite() || !tb.is_finite() {
                return None;
            }
            t0 = t0.max(ta);
            t1 = t1.min(tb);
            if t0.is_nan() || t1.is_nan() || t0 > t1 {
                return None;
            }
        }
    }
    Some((t0, t1))
}

/// Whether any of body `a`'s points (at `(a_pos, a_rot)`) lies in a solid cell of body `b` (at `(b_pos, b_rot)`),
/// evaluated via relative position `a_pos - b_pos` so `Origin` shifts cancel before rotation.
fn in_each_other_at(a: &Body, a_pos: V, a_rot: Q, b: &Body, b_pos: V, b_rot: Q) -> bool {
    let rel = sub(a_pos, b_pos);
    a.points.iter().any(|&p| {
        let q = add(back(b_rot, add(rel, turn(a_rot, p))), b.com);
        b.solid([q[0].floor() as i32, q[1].floor() as i32, q[2].floor() as i32])
    })
}

/// Exact swept solid-cell overlap test between ghost `ghost` moving along `m` and sleeping body `other` (#477).
/// Rejects off-path sleepers in O(1) via Minkowski segment-AABB slab test, then steps across `[t_enter, t_exit]`
/// at `<= 0.5`-cell spacing so fast moves cannot skip thin sleepers while fidgeting outside `other`'s cells
/// (inside its AABB) still leaves `other` asleep.
fn ghost_sweep_hits(ghost: &Body, m: &GhostMove, he: V, dist: f32, other: &Body) -> bool {
    let oa = other.aabb();
    let min_m = [oa.min[0] - he[0], oa.min[1] - he[1], oa.min[2] - he[2]];
    let max_m = [oa.max[0] + he[0], oa.max[1] + he[1], oa.max[2] + he[2]];
    let Some((t_enter, t_exit)) = segment_aabb_interval(m.from_pos, m.to_pos, min_m, max_m) else {
        return false;
    };
    let d = sub(m.to_pos, m.from_pos);
    let overlap_dist = (t_exit - t_enter) * dist;
    let cos_half = (0..4).map(|k| m.from_rot[k] * m.to_rot[k]).sum::<f32>().abs().clamp(0.0, 1.0);
    let rot_span = if dist < 1e-4 { 1.0 } else { (t_exit - t_enter).max(0.0) };
    let rot_arc = 2.0 * crate::math::fast_acos(cos_half) * ghost.radius * rot_span;
    let steps = ((overlap_dist / 0.5).max(rot_arc / 0.5).ceil() as usize).clamp(1, 256);
    for i in 0..=steps {
        let u = i as f32 / steps as f32;
        let t = t_enter + (t_exit - t_enter) * u;
        let g_pos = add(m.from_pos, scale(d, t));
        let g_rot = if cos_half > GHOST_TURNED {
            m.to_rot
        } else {
            nlerp_short(m.from_rot, m.to_rot, t)
        };
        if in_each_other_at(ghost, g_pos, g_rot, other, other.pos, other.rot)
            || in_each_other_at(other, other.pos, other.rot, ghost, g_pos, g_rot)
        {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::super::contacts::{ROAD, X, Z, body, of};
    use super::super::living::tests::level;
    use super::*;

    /// Flag 8 (#477 review): `lies()` walks chains longer than 32 hops without truncating, returning `true` for a
    /// 35-hop grounded loose-only chain and `false` when ungrounded or when hop 35 is movable (`persist_sleep`).
    #[test]
    fn lies_walks_past_32_hop_loose_chains() {
        let mut bodies = Bodies::new();
        level(&mut bodies);
        let hops = 35usize;
        let ids: Vec<u32> = (0..=hops).map(|k| body(&mut bodies, [2, 2, 2], crate::kinds::STEEL, [X + 3 * k as i32, ROAD, Z])).collect();
        for k in 0..=hops {
            let next = if k < hops { ids[k + 1] } else { 0 };
            let b = of(&mut bodies, ids[k]);
            b.hold.ground = true;
            b.hold.on = [next, 0, 0, 0];
        }
        bodies.index();
        let mut scratch = SleepScratch::default();
        assert!(
            lies(&bodies.list, &bodies.id_to_idx, &bodies.list[bodies.id_to_idx[&ids[0]]], &[], &mut scratch),
            "35-hop grounded loose-only chain must lie on the world"
        );
        // Make the tail body movable (`persist_sleep`): must walk all 35 hops and return false.
        of(&mut bodies, ids[hops]).persist_sleep = true;
        assert!(
            !lies(&bodies.list, &bodies.id_to_idx, &bodies.list[bodies.id_to_idx[&ids[0]]], &[], &mut scratch),
            "35-hop chain terminating in a movable body must not bake"
        );
        // Restore loose tail, unground the head: must return false.
        of(&mut bodies, ids[hops]).persist_sleep = false;
        of(&mut bodies, ids[0]).hold.ground = false;
        assert!(
            !lies(&bodies.list, &bodies.id_to_idx, &bodies.list[bodies.id_to_idx[&ids[0]]], &[], &mut scratch),
            "35-hop ungrounded chain must return false"
        );
    }

    /// Fix 4 (#477 round-2): `water_settled` hysteresis scales with the body's real wake threshold (so a settled
    /// `person` with `mu = 0.03` wakes in `v = 10` flow), and tipping uses the body's rotated XZ AABB half-base
    /// (so a `[10, 2, 10]` slab standing on its 2-cell edge uses ~1.0-cell half-base instead of unrotated 5.0).
    #[test]
    fn water_settled_hysteresis_scales_with_threshold_and_tipping_uses_rotated_half_base() {
        use super::super::living::tests::person;

        // Part A: `person` (`water_settled = true`, `water_push = 0`) in `v = 10` flow wakes.
        {
            let mut bodies = Bodies::new();
            level(&mut bodies);
            let p_id = person(&mut bodies, [X, ROAD, Z], 45.0);
            let idx = bodies.list.iter().position(|b| b.id == p_id).unwrap();
            let r = bodies.list[idx].aabb();
            let (lo, hi) = (bodies.origin.told(r.min), bodies.origin.told(r.max));
            let y0 = lo[1].floor();
            let depth = (hi[1] - lo[1]).max(6.0);
            for gz in ((lo[2].floor() as i32) - 2..=(hi[2].ceil() as i32) + 2).step_by(2) {
                for gx in ((lo[0].floor() as i32) - 2..=(hi[0].ceil() as i32) + 2).step_by(2) {
                    bodies.water.seed_gained_column(gx, gz, y0, depth, [10.0, 0.0]);
                }
            }
            let (boxes, n, epoch) = bodies.water.take_gained();
            assert!(n > 0);
            let b = &mut bodies.list[idx];
            b.asleep = true;
            b.hold.ground = true;
            b.hold.water_settled = true;
            b.hold.water_push = 0.0;
            b.hold.water_lift = 0.0;
            assert!(
                bodies.water_wakes_body(idx, &boxes[0], epoch),
                "water_settled person (mu=0.03, water_push=0) must wake in v=10 flow"
            );
        }

        // Part B: `[10, 2, 10]` steel slab rotated 90 deg around Z (standing on its 2-cell edge) in shallow water
        // pushing its bottom cells: `push` stays below static friction (`mu=0.7`), while `torque_xz` exceeds the
        // rotated ~1.05-cell half-base tipping limit (and stays well below the old unrotated 5.0-cell limit).
        {
            let mut bodies = Bodies::new();
            level(&mut bodies);
            let id = body(&mut bodies, [10, 2, 10], crate::kinds::STEEL, [X, ROAD, Z]);
            let idx = bodies.list.iter().position(|b| b.id == id).unwrap();
            let s = std::f32::consts::FRAC_1_SQRT_2;
            bodies.list[idx].rot = [0.0, 0.0, s, s]; // 90 deg around Z: 2 cells along X, 10 cells tall along Y
            let r = bodies.list[idx].aabb();
            let (lo, hi) = (bodies.origin.told(r.min), bodies.origin.told(r.max));
            let rot_half_base = (0.5 * (hi[0] - lo[0]).min(hi[2] - lo[2])).max(0.5);
            assert!(rot_half_base < 1.2, "rotated slab half_base should be ~1.05, got {rot_half_base:.2}");
            // Submerge only the bottom 2 cells of the 10-cell-tall upright slab so drag acts ~4 cells below COM,
            // creating large tipping torque with moderate total push (< static friction).
            let floor_y = lo[1].floor();
            let flow_v = 125.0;
            for gz in ((lo[2].floor() as i32) - 2..=(hi[2].ceil() as i32) + 2).step_by(2) {
                for gx in ((lo[0].floor() as i32) - 2..=(hi[0].ceil() as i32) + 2).step_by(2) {
                    bodies.water.seed_gained_column(gx, gz, floor_y, 2.2, [flow_v, 0.0]);
                }
            }
            let (boxes, n, epoch) = bodies.water.take_gained();
            assert!(n > 0);
            let b = &bodies.list[idx];
            let buoy = bodies.water.compute_buoyancy(
                bodies.origin.told(b.pos),
                b.rot,
                b.com,
                b.size,
                &b.cells,
                [0.0; 3],
                [0.0; 3],
                bodies.sea_level,
                b.enclosed_air(),
            );
            let weight = G / b.inv_mass;
            let n_eff = (weight - buoy.force[1]).max(0.0);
            let push = crate::math::fast_hypot(buoy.force[0], buoy.force[2]);
            let torque_xz = crate::math::fast_hypot(buoy.torque[0], buoy.torque[2]);
            assert!(push <= 0.7 * n_eff * 0.9, "test must exercise tipping, not sliding (push={push:.1}, slip={:.1})", 0.7 * n_eff * 0.9);
            assert!(
                torque_xz > n_eff * rot_half_base * 0.8 && torque_xz < n_eff * 5.0 * 0.8,
                "torque ({torque_xz:.1}) must sit between rotated ({:.1}) and unrotated ({:.1}) tipping thresholds",
                n_eff * rot_half_base * 0.8,
                n_eff * 5.0 * 0.8,
            );
            let b = &mut bodies.list[idx];
            b.asleep = true;
            b.hold.ground = true;
            b.hold.water_settled = true;
            b.hold.water_push = push;
            b.hold.water_lift = buoy.force[1];
            assert!(
                bodies.water_wakes_body(idx, &boxes[0], epoch),
                "rotated [10,2,10] upright slab must wake to tip using its rotated ~1.05-cell half_base"
            );
        }
    }

    /// Fix 7 (#477 round-2): `rope_pull_xz` normalizes edge tolerance by edge length and skips degenerate skinny
    /// triangles so near-coincident anchors `(0,0)`, `(1e-6,0)` plus distant `(0,1000)` reject `pos = (0, 0, -9)`.
    #[test]
    fn rope_pull_xz_rejects_skinny_degenerate_triangle_outside_hull() {
        let anchors = [[0.0, 100.0, 0.0], [1e-6, 100.0, 0.0], [0.0, 100.0, 1000.0]];
        let pos = [0.0, 0.0, -9.0];
        let pull = rope_pull_xz(pos, &anchors);
        let dist = pull[0].hypot(pull[1]);
        assert!(!anchors_bracket(pos, &anchors), "point 9 cells outside skinny triangle must not bracket");
        assert!(dist > 8.5, "rope_pull_xz must return nonzero pull toward hull (got {pull:?}, len={dist:.3})");
    }
}
