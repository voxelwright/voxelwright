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
use super::living::{QUIET, ray};
use super::*;

/// How much of a touch's push must be upward for it to hold a body up: within sixty degrees of straight up.
const UP: f32 = 0.5;
/// How many bodies under it a body keeps the names of. Of more, the rest are not counted as holding it.
const ON: usize = 4;
/// Maximum hops/bodies walked along `Hold::on` / `Hold::beside` chains in `lies`, `lets_go`, and `propagate_wakes`
/// (#477): bounds every transitive walk with fixed stack storage and no per-call allocation.
const CHAIN_CAP: usize = 32;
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

    /// Wakes a body and everything that sleeps with it, and transitively what sleeps on or leaning against them
    /// (bounded by `CHAIN_CAP`, no allocation). Note: rouses `idx` even if it is a ghost, because `step()` relies on
    /// `b.asleep = false` on a struck ghost to zero its velocity and emit `TOOK` (`bodies.rs`).
    pub(super) fn wake_body_and_island(&mut self, idx: usize) {
        let Some(b) = self.list.get(idx) else { return };
        let (was_asleep, id, island) = (b.asleep, b.id, b.island_id);
        self.list[idx].rouse();
        self.list[idx].island_id = 0;
        if !(was_asleep || island != 0) {
            return;
        }
        let mut queue = [0u32; CHAIN_CAP];
        let mut tail = 0usize;
        push_id(&mut queue, &mut tail, id);
        if island != 0 {
            for other in &mut self.list {
                if other.island_id == island {
                    other.rouse();
                    other.island_id = 0;
                    push_id(&mut queue, &mut tail, other.id);
                }
            }
        }
        self.wake_against(&mut queue, tail);
    }

    /// Wakes every non-ghost sleeper that rests or leans against any body id in `queue[..tail]`, cascading through
    /// islands and further `Hold::on` / `Hold::beside` links up to `CHAIN_CAP` bodies (zero allocation).
    fn wake_against(&mut self, queue: &mut [u32; CHAIN_CAP], mut tail: usize) {
        let mut head = 0usize;
        while head < tail {
            let gone = queue[head];
            head += 1;
            let mut k = 0;
            while k < self.list.len() {
                if self.list[k].asleep && !self.list[k].ghostly() && self.list[k].hold.is_against(gone) {
                    let kid = self.list[k].id;
                    let island = self.list[k].island_id;
                    self.list[k].rouse();
                    self.list[k].island_id = 0;
                    push_id(queue, &mut tail, kid);
                    if island != 0 {
                        for other in &mut self.list {
                            if other.island_id == island {
                                other.rouse();
                                other.island_id = 0;
                                push_id(queue, &mut tail, other.id);
                            }
                        }
                    }
                }
                k += 1;
            }
        }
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
    pub(super) fn propagate_wakes(&mut self) {
        let mut woken = [0u32; CHAIN_CAP];
        let mut wn = 0usize;
        for b in &mut self.list {
            if !b.asleep && b.island_id != 0 {
                if wn < CHAIN_CAP && !woken[..wn].contains(&b.island_id) {
                    woken[wn] = b.island_id;
                    wn += 1;
                }
                b.island_id = 0;
                b.still = 0.0;
            }
        }
        for &id in &woken[..wn] {
            self.wake_island_id(id);
        }
        // Also cascade to sleepers whose `Hold::on` or `Hold::beside` names an awake body (e.g. a restored stack
        // whose `island_id` is 0 when its bottom is kicked or driven).
        let any_awake = self.list.iter().any(|b| !b.asleep && !b.ghostly());
        let any_propped_sleeper = any_awake && self.list.iter().any(|b| b.asleep && !b.ghostly() && (b.hold.on[0] != 0 || b.hold.beside[0] != 0));
        if !any_propped_sleeper {
            return;
        }
        self.index();
        for _ in 0..CHAIN_CAP {
            let mut woke_any = false;
            for k in 0..self.list.len() {
                if !self.list[k].asleep || self.list[k].ghostly() {
                    continue;
                }
                let on_awake = self.list[k].hold.on.iter().chain(&self.list[k].hold.beside).any(|&id| {
                    id != 0 && self.id_to_idx.get(&id).is_some_and(|&u| !self.list[u].asleep && !self.list[u].ghostly())
                });
                if on_awake {
                    let island = self.list[k].island_id;
                    self.list[k].rouse();
                    self.list[k].island_id = 0;
                    self.wake_island_id(island);
                    woke_any = true;
                }
            }
            if !woke_any {
                break;
            }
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

    /// Wakes sleepers (and sleeping ragdolls) whose boxes gain water this step (`Water::take_gained`, #477).
    /// Bounded to sleepers returned by the broadphase inside `boxes` (at most `water::DIRTY_CAP` merged boxes),
    /// checking that water actually reaches each sleeper's box so a merged dirty box does not wake dry sleepers.
    pub(crate) fn wake_in_water(&mut self, boxes: &[crate::water::DirtyBox]) {
        if boxes.is_empty() {
            return;
        }
        let o = self.origin;
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            let (rlo, rhi) = r.bounds();
            let hit = boxes.iter().any(|d| {
                let (lo, hi) = (o.corner([d.min[0] - 1, d.min[1] - 1, d.min[2] - 1]), o.corner([d.max[0] + 1, d.max[1] + 1, d.max[2] + 1]));
                (0..3).all(|a| rlo[a] <= hi[a] && rhi[a] >= lo[a])
            });
            if hit {
                r.stir();
            }
        }
        if self.list.is_empty() || !self.list.iter().any(|b| b.asleep && !b.ghostly()) {
            return;
        }
        if self.broadphase_stale || self.broadphase.len() != self.list.len() {
            self.rebuild_broadphase();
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
                if self.water_reaches_body(idx, d) {
                    self.lets_go(idx);
                }
            }
        }
        self.query_buf = hits;
    }

    /// Whether shallow water inside `d` actually reaches body `idx`'s box, striding the XZ overlap in `water::COL`
    /// column steps (at most an 8×8 probe grid for giant bodies) so cost stays O(1) per candidate.
    fn water_reaches_body(&self, idx: usize, d: &crate::water::DirtyBox) -> bool {
        let r = self.list[idx].aabb();
        let (lo, hi) = (self.origin.told(r.min), self.origin.told(r.max));
        let x0 = (lo[0].floor() as i32).max(d.min[0]);
        let x1 = (hi[0].ceil() as i32).min(d.max[0]);
        let z0 = (lo[2].floor() as i32).max(d.min[2]);
        let z1 = (hi[2].ceil() as i32).min(d.max[2]);
        if x0 >= x1 || z0 >= z1 {
            return false;
        }
        let step_x = ((x1 - x0) / 8).max(crate::water::COL).max(1);
        let step_z = ((z1 - z0) / 8).max(crate::water::COL).max(1);
        let mut z = z0;
        while z < z1 {
            let mut x = x0;
            while x < x1 {
                if let Some((floor, depth, _)) = self.water.shallow_near(x as f32 + 0.5, hi[1] + 2.0, z as f32 + 0.5) {
                    if lo[1] < floor + depth && hi[1] >= floor - 1.0 {
                        return true;
                    }
                }
                x += step_x;
            }
            z += step_z;
        }
        false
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
    /// whatever sleeps on it or leaning against it (up to `CHAIN_CAP` bodies, zero allocation). (Only on a sleeper or
    /// a ghost does anything sleep: what is awake keeps awake all it touches.)
    pub(super) fn lets_go(&mut self, idx: usize) {
        let Some(b) = self.list.get(idx) else { return };
        if !(b.asleep || b.island_id != 0 || b.ghostly()) {
            return;
        }
        let mut queue = [0u32; CHAIN_CAP];
        let mut tail = 0usize;
        let (first_id, ghost, island) = (b.id, b.ghostly(), b.island_id);
        push_id(&mut queue, &mut tail, first_id);
        if !ghost {
            self.list[idx].rouse();
            self.list[idx].island_id = 0;
            if island != 0 {
                for other in &mut self.list {
                    if other.island_id == island {
                        other.rouse();
                        other.island_id = 0;
                        push_id(&mut queue, &mut tail, other.id);
                    }
                }
            }
        }
        self.wake_against(&mut queue, tail);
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

    /// The joints that hold: the two bodies of each (0 is the world), whether it is pulling (a winch running,
    /// a motor, a drive), and for a unilateral rope its local anchors and taut length (`max_dist`) so `settle`
    /// counts it as holding only when taut and plumb (#477).
    fn ties(&self) -> Vec<Tie> {
        if self.joints.active_count() == 0 {
            return Vec::new();
        }
        self.joints.joints().iter().filter(|j| !j.broken).map(|j| {
            let (pulls, rope) = match j.kind {
                crate::joints::JointKind::Distance(d) => (
                    d.winch_speed != 0.0,
                    (d.min_dist == 0.0).then_some((j.local_a, j.local_b, d.max_dist)),
                ),
                crate::joints::JointKind::Hinge(h) => (h.motor.max_effort > 0.0, None),
                crate::joints::JointKind::Slider(s) => (s.motor.max_effort > 0.0, None),
                crate::joints::JointKind::Ball(b) => (b.drive.is_some(), None),
                _ => (false, None),
            };
            Tie { a: j.body_a, b: j.body_b, pulls, rope }
        }).collect()
    }

    /// Whether any non-pulling joint to the world or a held body holds `b` up against gravity: welds and non-rope
    /// joints hold directly; unilateral ropes hold only when taut and hung plumb (or when several taut upward ropes
    /// horizontally bracket `b`'s centre of mass), never while slack or off-plumb (#477).
    fn held_by_ties(&self, b: &Body, ties: &[Tie], held: &[bool]) -> bool {
        let mut taut = [[0.0f32; 3]; 8];
        let mut taut_n = 0usize;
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
            let Some((local_a, local_b, max_dist)) = t.rope else {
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
            if long >= max_dist - 1.0 && taut_n < taut.len() {
                taut[taut_n] = there;
                taut_n += 1;
            }
        }
        if taut_n == 1 {
            rope_plumb(b.pos, taut[0])
        } else if taut_n >= 2 {
            let mut up = [[0.0f32; 3]; 8];
            let mut un = 0usize;
            for &anchor in &taut[..taut_n] {
                if anchor[1] > b.pos[1] {
                    up[un] = anchor;
                    un += 1;
                }
            }
            (un >= 2 && anchors_bracket(b.pos, &up[..un])) || (un == 1 && rope_plumb(b.pos, up[0]))
        } else {
            false
        }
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
        let tied = |id: u32| ties.iter().any(|t| t.a == id || t.b == id);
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
        for t in &ties {
            if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&t.a), self.id_to_idx.get(&t.b)) {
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
                let hung = b.hold.calm >= HUNG_FOR && self.held_by_ties(b, &ties, &held);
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
        if self.broadphase_stale || self.broadphase.len() != self.list.len() {
            self.rebuild_broadphase();
        }
        let mut hits = std::mem::take(&mut self.query_buf);
        let mut w = self.watch;
        let mut looked = 0;
        while w.next < self.list.len() && looked < most {
            let i = w.next;
            w.next += 1;
            let b = &self.list[i];
            if !b.asleep || b.ghostly() || b.live.as_ref().is_some_and(|live| live.holds_itself_up()) {
                continue;
            }
            looked += 1;
            match self.under(i, &mut hits) {
                Under::Held => {}
                Under::Unjudged => w.unjudged += 1,
                Under::Hangs => {
                    w.hanging += 1;
                    if w.first.is_none() {
                        w.first = Some((self.list[i].id, self.place_of(&self.list[i])));
                    }
                }
            }
        }
        if w.next >= self.list.len() {
            w = Watch { last: (w.hanging, w.unjudged, w.first), ..Watch::default() };
        }
        self.query_buf = hits;
        self.watch = w;
        self.unsupported_at = w.first.or(w.last.2);
        self.unjudged = w.unjudged.max(w.last.1);
    }

    /// What is under one sleeper: walks body-on-body and joint support transitively with cycle detection (`chain`),
    /// so mutual-support cycles in mid-air and unsupported sleepers on slack or free off-plumb joints are reported
    /// rather than hidden (#477).
    fn under(&mut self, i: usize, hits: &mut Vec<usize>) -> Under {
        let mut chain = [0u32; CHAIN_CAP];
        self.under_rec(i, &mut chain, 0, hits)
    }

    fn under_rec(&mut self, i: usize, chain: &mut [u32; CHAIN_CAP], depth: usize, hits: &mut Vec<usize>) -> Under {
        let b = &self.list[i];
        if b.ghostly() || b.live.as_ref().is_some_and(|live| live.holds_itself_up()) {
            return Under::Held;
        }
        // In a Bay that comes in tiles, over a column whose fine pack is not held (let go behind whoever drove
        // off): the ground it sleeps on is not what this core now reads there, a coarser pack's or the seabed. Not
        // asked first, the ground under it was made from that pack and kept, and stood on when the pack came (#424
        // review).
        if crate::bay::on() {
            let c = self.origin.cell(self.list[i].pos);
            if !crate::bay::has_fine_pack(c[0], c[2]) {
                return Under::Unjudged;
            }
        }
        if self.stands_on_world(i) {
            return Under::Held;
        }
        if depth >= CHAIN_CAP {
            return Under::Unjudged;
        }
        let id = self.list[i].id;
        chain[depth] = id;
        let next_depth = depth + 1;

        let mut found = Under::Hangs;
        // Bodies under `i` (copied to a fixed stack array before recursing because `query_aabb` reuses `hits`).
        let (under_bodies, un) = self.bodies_under(i, &chain[..next_depth], hits);
        for &k in &under_bodies[..un] {
            match self.under_rec(k, chain, next_depth, hits) {
                Under::Held => return Under::Held,
                Under::Unjudged => found = Under::Unjudged,
                Under::Hangs => {}
            }
        }
        if self.joints.active_count() > 0 {
            match self.hung(i, chain, next_depth, hits) {
                Under::Held => return Under::Held,
                Under::Unjudged => found = Under::Unjudged,
                Under::Hangs => {}
            }
        }
        found
    }

    /// Whether a body has the standing world under one of its underside points or under a foot. Checking the
    /// underside (`b.pos[1] > p[1] - 0.5`, matching body-on-body `lifted`) prevents a ceiling grazing only the top
    /// corners from reading as support, while a sleeper genuinely buried in solid world cells has solid cells
    /// beneath its underside and reads as held (#477; stuck-in-solid is a separate recorder anomaly).
    fn stands_on_world(&mut self, i: usize) -> bool {
        let origin = self.origin;
        let b = &self.list[i];
        let ground = &mut self.ground;
        let mut solid = |p: V| {
            let c = origin.cell(p);
            ground.solid(c[0], c[1], c[2])
        };
        if b.points.iter().any(|&p| {
            let p = add(b.pos, turn(b.rot, p));
            b.pos[1] > p[1] - 0.5 && (solid(p) || solid([p[0], p[1] - 0.75, p[2]]))
        }) {
            return true;
        }
        if let Some(live) = &b.live {
            if live.foot_rays(b).iter().any(|&(from, way, reach)| ray(ground, origin, from, way, reach + 0.5).is_some()) {
                return true;
            }
        }
        false
    }

    /// Up to 8 bodies whose cells lie under `i` (or have a point up in `i`'s underside), excluding any id in `but`.
    fn bodies_under(&mut self, i: usize, but: &[u32], hits: &mut Vec<usize>) -> ([usize; 8], usize) {
        let b = &self.list[i];
        // (`over` has a point in `under`'s cells, or just over them: on its own underside, or `under`'s top)
        let lifted = |points_of: &Body, cells_of: &Body, over: &Body, under: &Body, by: f32| points_of.points.iter().any(|&p| {
            let p = add(points_of.pos, turn(points_of.rot, p));
            over.pos[1] > p[1] - 0.5 && under.pos[1] < p[1] + 0.5 && (cells_of.solid(cells_of.cell_at(p).0) || cells_of.solid(cells_of.cell_at([p[0], p[1] + by, p[2]]).0))
        });
        // Only what is near is asked: asked of every other body, 1,200 sleepers cost 6 ms a look (#370 review).
        let reach = b.aabb().expand(1.0);
        self.broadphase.query_aabb(reach, hits);
        let mut out = [0usize; 8];
        let mut n = 0usize;
        for &k in hits.iter() {
            if n >= out.len() {
                break;
            }
            let Some(c) = self.list.get(k).filter(|c| k != i && !but.contains(&c.id)) else { continue };
            if reach.intersects(&c.aabb()) && (lifted(b, c, b, c, -0.75) || lifted(c, b, b, c, 0.75)) {
                out[n] = k;
                n += 1;
            }
        }
        (out, n)
    }

    /// Whether a sleeper that stands on nothing hangs at rest from a joint, told from where things are alone. What
    /// is at the joint's other end must itself be held (or unjudged, passed on only when this joint itself could
    /// hold): the world, or a body that stands on something or hangs held in its turn (`chain[..depth]` holds those
    /// asked already, so cycles hold neither). Welds hold; taut unilateral ropes hold when one hangs plumb under
    /// its hook or several pull upward and horizontally bracket the centre of mass (all-slack ropes always hang);
    /// free non-vertical hinges off-plumb, free ball joints off-plumb, and free non-horizontal sliders hang (#477).
    fn hung(&mut self, i: usize, chain: &mut [u32; CHAIN_CAP], depth: usize, hits: &mut Vec<usize>) -> Under {
        let (id, pos, rot) = (self.list[i].id, self.list[i].pos, self.list[i].rot);
        let mine: Vec<(u32, bool, V, V, crate::joints::JointKind)> = self
            .joints
            .joints()
            .iter()
            .filter(|j| !j.broken && (j.body_a == id || j.body_b == id) && j.body_a != j.body_b)
            .map(|j| {
                let is_a = j.body_a == id;
                let (here, other, there) = if is_a { (j.local_a, j.body_b, j.local_b) } else { (j.local_b, j.body_a, j.local_a) };
                (other, is_a, add(pos, turn(rot, here)), there, j.kind)
            })
            .collect();
        let mut found = Under::Hangs;
        let mut taut_ropes = [([0.0f32; 3], Under::Hangs); 8];
        let mut taut_n = 0usize;
        for &(other, is_a, here, there_local, kind) in &mine {
            // Where the joint holds at its other end, if what is there is held or unjudged.
            let (other_under, there, other_rot) = if other == 0 {
                (Under::Held, there_local, [0.0, 0.0, 0.0, 1.0])
            } else if chain[..depth].contains(&other) || depth >= CHAIN_CAP {
                continue;
            } else {
                let Some(k) = self.list.iter().position(|b| b.id == other) else { continue };
                let u = self.under_rec(k, chain, depth, hits);
                if u == Under::Hangs {
                    continue;
                }
                let o = &self.list[k];
                (u, add(o.pos, turn(o.rot, there_local)), o.rot)
            };
            let says = match kind {
                crate::joints::JointKind::Fixed(_) => other_under,
                crate::joints::JointKind::Distance(d) => {
                    let long = dot(sub(there, here), sub(there, here)).sqrt();
                    let active = long >= d.max_dist - 1.0 || (d.min_dist > 0.0 && long <= d.min_dist + 1.0);
                    if active && taut_n < taut_ropes.len() {
                        taut_ropes[taut_n] = (there, other_under);
                        taut_n += 1;
                    }
                    Under::Hangs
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
            match says {
                Under::Held => return Under::Held,
                Under::Unjudged => found = Under::Unjudged,
                Under::Hangs => {}
            }
        }
        // Judge all taut distance joints together: one must hang plumb, two or more must pull upward and
        // horizontally bracket the centre of mass. All-slack ropes leave `taut_n == 0` -> `Under::Hangs`.
        let rope_says = if taut_n == 1 {
            if rope_plumb(pos, taut_ropes[0].0) { taut_ropes[0].1 } else { Under::Hangs }
        } else if taut_n >= 2 {
            let mut up_anchors = [[0.0f32; 3]; 8];
            let mut un = 0usize;
            let mut all_held = true;
            for &(anchor, u) in &taut_ropes[..taut_n] {
                if anchor[1] > pos[1] {
                    up_anchors[un] = anchor;
                    un += 1;
                    all_held &= u == Under::Held;
                }
            }
            if un >= 2 && anchors_bracket(pos, &up_anchors[..un]) {
                if all_held { Under::Held } else { Under::Unjudged }
            } else if un == 1 && rope_plumb(pos, up_anchors[0]) {
                if all_held { Under::Held } else { Under::Unjudged }
            } else {
                Under::Hangs
            }
        } else {
            Under::Hangs
        };
        match rope_says {
            Under::Held => Under::Held,
            Under::Unjudged => Under::Unjudged,
            Under::Hangs => found,
        }
    }
}

/// Whether a single taut rope anchor `there` hangs `pos` plumb within `PLUMB`.
#[inline]
fn rope_plumb(pos: V, there: V) -> bool {
    let drop = there[1] - pos[1];
    let aside = ((there[0] - pos[0]).powi(2) + (there[2] - pos[2]).powi(2)).sqrt();
    drop > 0.0 && aside <= PLUMB * (drop / G).sqrt() + 0.25
}

/// Whether two or more upward taut-rope anchors horizontally bracket `pos` within a half-cell margin.
#[inline]
fn anchors_bracket(pos: V, anchors: &[V]) -> bool {
    let (mut min_x, mut max_x, mut min_z, mut max_z) = (f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY);
    for &a in anchors {
        min_x = min_x.min(a[0]);
        max_x = max_x.max(a[0]);
        min_z = min_z.min(a[2]);
        max_z = max_z.max(a[2]);
    }
    min_x <= pos[0] + 0.5 && max_x >= pos[0] - 0.5 && min_z <= pos[2] + 0.5 && max_z >= pos[2] - 0.5
}

/// How far under a living thing's box its legs may reach (cells): the longest a foot is let be (`Live::motor`), and
/// the half cell `stands` looks past it.
const LEGS: f32 = 24.5;

/// How far off straight below its hook what hangs on a rope may be and be at rest (`Bodies::hung`), as the speed
/// (cells a second) it would swing through the bottom at from there: on `l` cells of rope that is `PLUMB * sqrt(l /
/// G)` cells aside, to which a quarter of a cell is added. A little more than `settle` lets sleep (`HUNG_SPEED`),
/// and less than half of what a living thing may swing at and count as quiet.
const PLUMB: f32 = 0.625;

/// What `Bodies::asleep_unsupported` finds of one sleeper.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Under {
    Held,
    Hangs,
    Unjudged,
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
    /// For unilateral ropes (`Distance` with `min_dist == 0`): `(local_a, local_b, max_dist)`.
    rope: Option<(V, V, f32)>,
}

/// Whether a loose piece lies on the world and on nothing that may move off, and leans against nothing that may:
/// only then is it put down as cells. Walks `Hold::on` and `Hold::beside` transitively up to `CHAIN_CAP` bodies
/// with fixed stack storage (no recursion, no per-call allocation): a loose plank propped on another loose plank
/// that rests on a parked car or movable crate is not baked into static world cells (#477).
fn lies(list: &[Body], id_to_idx: &Map<u32, usize>, b: &Body, ties: &[Tie]) -> bool {
    if !b.hold.ground {
        return false;
    }
    let mut queue = [0usize; CHAIN_CAP];
    let mut seen = [0u32; CHAIN_CAP];
    let (mut head, mut tail, mut seen_len) = (0usize, 0usize, 1usize);
    seen[0] = b.id;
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
            if !seen[..seen_len].contains(&id) {
                if tail >= CHAIN_CAP || seen_len >= CHAIN_CAP {
                    return false;
                }
                seen[seen_len] = id;
                seen_len += 1;
                queue[tail] = k;
                tail += 1;
            }
        }
        if head >= tail {
            return true;
        }
        cur_body = &list[queue[head]];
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

fn push_id(queue: &mut [u32; CHAIN_CAP], tail: &mut usize, id: u32) {
    if id != 0 && *tail < CHAIN_CAP && !queue[..*tail].contains(&id) {
        queue[*tail] = id;
        *tail += 1;
    }
}

/// Whether any of one body's points is in a cell of another's.
fn in_each_other(a: &Body, b: &Body) -> bool {
    a.points.iter().any(|&p| b.solid(b.cell_at(add(a.pos, turn(a.rot, p))).0))
}
