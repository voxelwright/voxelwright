use super::*;

mod aux_systems;
mod batches;
mod gather;
mod islands;
mod post_solve;
#[cfg(test)]
mod rest_seat;

#[cfg(test)]
use batches::island_solver_schedule;

pub(super) struct StepTimer {
    #[cfg(test)]
    lap: std::time::Instant,
}

impl StepTimer {
    #[inline(always)]
    fn new() -> Self {
        Self {
            #[cfg(test)]
            lap: std::time::Instant::now(),
        }
    }

    #[inline(always)]
    pub(super) fn mark(&mut self, _k: usize) {
        #[cfg(test)]
        {
            SPENT.with(|s| s.borrow_mut()[_k] += self.lap.elapsed().as_secs_f64());
            self.lap = std::time::Instant::now();
        }
    }
}

struct StepBudget {
    steps: u32,
    world: f32,
    pose: f32,
}

impl Bodies {
    fn step_budget(&self) -> StepBudget {
        // In the streamed city even an ordinary 30 Hz frame needs four steps.
        // Match the bridge's 100 ms catch-up limit for both the solver and its
        // draw horizon. Leave the smaller mobile and procedural-world budgets intact.
        if self.tier == Tier::Desktop && crate::bay::on() {
            return StepBudget { steps: 12, world: 0.1, pose: 0.1 };
        }
        // Single owner for the simulation step cap (#334): compute one shared clamped `world_dt`
        // and feed it to coupled subsystems (queues, ballistics, fire, water, cooling), while capping rigid-body
        // substeps to `FEW_STEPS = 5` whenever vehicles or >= 3 bodies are awake (or `STEPS = 3` past `MANY`) so
        // frame hitches during multi-car crashes never cascade into 150–240 ms substep death spirals. A lone
        // non-vehicle actor (e.g. a walking pedestrian at 15 fps) retains up to 8 substeps (1/15 s).
        let awake_count = self.list.iter().filter(|b| !b.asleep).take(MANY + 1).count();
        let has_vehicles = self.list.iter().any(|b| !b.asleep && b.live.as_ref().is_some_and(|l| l.rides()));
        let most = if awake_count > MANY {
            STEPS
        } else if has_vehicles || awake_count > 2 {
            FEW_STEPS
        } else {
            8.0
        };
        let world_cap = if awake_count > MANY { STEP * STEPS } else { 0.1 };
        StepBudget { steps: most as u32, world: world_cap, pose: (STEP * most - self.owed).max(0.0) }
    }

    /// Furthest a single reply can advance from this sample with the current
    /// awake set. Longer predictions snap back on the next capped frame.
    pub fn pose_horizon(&self) -> f32 {
        self.step_budget().pose
    }

    /// Moves every body on by `dt` seconds, in whole steps; what is left over is owed to the next call.
    pub fn advance(&mut self, dt: f32) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("advance, the rest");
        stats::begin();
        if anomalies::enabled() {
            anomalies::bump_tick();
        }
        if !dt.is_finite() || dt < 0.0 {
            self.last_dt = 0.0;
            self.last_dropped_dt = 0.0;
            self.last_pose_dt = 0.0;
            return;
        }
        if dt == 0.0 {
            self.last_dropped_dt = 0.0;
            self.flush();
            return;
        }
        let (born_from, builds_from, edits_from) = (self.next, (stats::sector_builds(), stats::column_builds()), self.ground.edits.len());
        // Apply any queued O(1) `RegionHandle` detaches and flush deferred SBV wakes/rests (#1777).
        self.flush_pending_sbv_work();
        if self.regions.pending_count() > 0 {
            let pending = self.regions.drain_pending();
            for p in pending {
                if self.detach_region(p.handle, p.vel, p.spin).is_none() && self.regions.can_detach(p.handle) {
                    self.regions.requeue_pending(p);
                }
            }
            self.flush_pending_sbv_work();
        }
        let budget = self.step_budget();
        let world_dt = dt.min(budget.world);
        let dropped_dt = (dt - world_dt).max(0.0);
        self.last_dt = world_dt;
        self.last_dropped_dt = dropped_dt;
        self.dropped_seconds += f64::from(dropped_dt);
        let prev_owed = self.owed;
        // The city accepts up to 12 new steps. A fraction already earned
        // must survive a full 100 ms request without adding a thirteenth.
        self.owed += dt.min(budget.pose);
        // Queued work runs in 60 Hz slices of simulated time, at most `QUEUE_SLICES` a call so a slow frame never
        // multiplies sector and support cost on a phone; what a call owes beyond that is carried, so 30 frames a second
        // keep pace and a sped-up clock catches up over the next calls.
        self.queue_owed = (self.queue_owed + world_dt).min(QUEUE_BACKLOG);
        let mut slices = 0u32;
        while self.queue_owed >= QUEUE_TICK && slices < QUEUE_SLICES {
            self.queue_owed -= QUEUE_TICK;
            slices += 1;
        }
        self.steps = 0;
        self.tried = 0;
        self.paired = 0;
        if !self.ground.predicted.is_empty() {
            self.record_predict_safe_poses();
        }
        if !self.display_locals.is_empty() { self.resume_display_locals(); }
        stats::tally(|t| t.support_jobs = stats::count(self.support_jobs.len()));
        for waiting in &mut self.far {
            waiting.wait -= world_dt;
        }
        // One call does one heavy thing (#1924). A wide box all gathered as the call began is decided in it, and one
        // decided is let go in the next; the support jobs wait each of those calls out, two calls in a row at most,
        // and then the wide boxes wait a call for them.
        let far_due = slices > 0 && self.far_is_gathered() && (self.support_jobs.is_empty() || self.support_waited < 2);
        self.support_waited = if far_due && !self.support_jobs.is_empty() { self.support_waited + 1 } else { 0 };
        // And a support job that let a building's worth go has the rest of the queued work wait for the next call:
        // a wide box at most `FAR_HELD` calls in a row (`far_held`).
        let mut let_go = false;
        let mut cold_bay_used = 0usize;
        // Time-sliced structural support jobs (#259, #332): gather sectors lazily in column-major order,
        // advance the pruned support solver within a per-slice budget, revalidate against live ground edits,
        // and hand detached pieces to `take()` with the original blast shove and body cap.
        // Slices follow frame world time `dt` via a fractional 60 Hz accumulator (`support_owed`, clamped to
        // `0.1 s` per call and capped at `6` desktop/tablet, `4` phone, `3` Bay) so routine
        // 59.9 Hz jitter never doubles per-frame work while 20 Hz / 10 Hz still release within ~0.2 s.
        if self.support_jobs.is_empty() {
            self.support_owed = 0.0;
        } else {
            let bay_on = crate::bay::on();
            let phone = self.tier == Tier::Phone;
            let queued_pressure = self.support_jobs.len() >= 2;
            let support_ops = if phone {
                250_000
            } else if bay_on {
                if queued_pressure { 640_000 } else { 480_000 }
            } else {
                550_000
            };
            let gather_cold = if bay_on {
                if phone {
                    if queued_pressure { 2 } else { 1 }
                } else if queued_pressure {
                    3
                } else {
                    2
                }
            } else if phone {
                4
            } else {
                6
            };
            let gather_fast = 24usize;
            let support_cap: u32 = if bay_on {
                if phone { 3 } else { 5 }
            } else if phone {
                4
            } else {
                6
            };
            let frame_dt = dt.min(0.1);
            let support_backlog = QUEUE_TICK * (support_cap as f32 + 1.0);
            self.support_owed = (self.support_owed + frame_dt).min(support_backlog);
            let mut support_slices = 0u32;
            while !far_due && self.support_owed + 1e-4 >= QUEUE_TICK && support_slices < support_cap {
                self.support_owed = (self.support_owed - QUEUE_TICK).max(0.0);
                support_slices += 1;
            }
            let cold_bay_cap: usize = if bay_on {
                if phone {
                    if queued_pressure {
                        (support_slices as usize + 1).min(3)
                    } else {
                        (support_slices as usize).clamp(1, 2)
                    }
                } else if queued_pressure {
                    (support_slices as usize + 2).min(4)
                } else {
                    (support_slices as usize).clamp(1, 2)
                }
            } else {
                usize::MAX
            };
            let bay_solve_cap: usize = if phone || !queued_pressure { 2 } else { 3 };
            let mut bay_solve_used = 0usize;
            for slice in 0..support_slices {
                if self.support_jobs.is_empty() {
                    break;
                }
                if self.support_jobs[0].needs_gather() {
                    if bay_on && cold_bay_used >= cold_bay_cap {
                        break;
                    }
                    let slice_cold = if bay_on {
                        gather_cold.min(cold_bay_cap - cold_bay_used)
                    } else {
                        gather_cold
                    };
                    let avoid_evict = self.support_jobs.len() >= 2;
                    #[cfg(test)]
                    let tg = std::time::Instant::now();
                    let (gather_done, did_cold, cold_n) = Self::gather_support_job_slice(
                        &mut self.support_jobs[0],
                        &mut self.ground,
                        slice_cold,
                        gather_fast,
                        false,
                        avoid_evict,
                    );
                    #[cfg(test)]
                    {
                        let gms = tg.elapsed().as_secs_f64() * 1e3;
                        tests::SF_PROF.with(|p| {
                            let mut p = p.borrow_mut();
                            p.gather_ms += gms;
                            p.gather_max_ms = p.gather_max_ms.max(gms);
                            p.gather_cold_sectors += cold_n;
                            p.gather_slices += 1;
                        });
                    }
                    stats::tally(|t| t.gather_slices += 1);
                    stats::tally(|t| t.cold_sectors += stats::count(cold_n));
                    if did_cold && bay_on {
                        cold_bay_used += cold_n.max(1);
                        if cold_bay_used >= cold_bay_cap {
                            break;
                        }
                        continue;
                    }
                    if !gather_done || did_cold {
                        continue;
                    }
                }
                // In Bay mode, keep phone/calm ticks from mixing cold `bay::make` builds with solve slices,
                // while letting desktop/tablet queue pressure finish a 1-cold-sector tail and start solving so
                // barrages drain without forced flushes (#2855).
                let bay_blocks_solve = if phone || !queued_pressure { cold_bay_used > 0 } else { cold_bay_used > 1 };
                if bay_on && (bay_blocks_solve || bay_solve_used >= bay_solve_cap) {
                    break;
                }
                if self.refresh_display_gather() { continue; }
                #[cfg(test)]
                let phase_before = self.support_jobs[0].phase_name();
                #[cfg(test)]
                let ts = std::time::Instant::now();
                let [nx, ny, nz] = self.support_jobs[0].size();
                stats::tally(|t| t.solve_cells = t.solve_cells.max(stats::count(nx * ny * nz)));
                stats::tally(|t| t.solve_slices += 1);
                let done = self.support_jobs[0].step(support_ops);
                bay_solve_used += 1;
                #[cfg(test)]
                {
                    let sms = ts.elapsed().as_secs_f64() * 1e3;
                    let phase_after = self.support_jobs[0].phase_name();
                    tests::SF_PROF.with(|p| {
                        let mut p = p.borrow_mut();
                        p.solve_ms += sms;
                        if sms > p.solve_max_ms {
                            p.solve_max_ms = sms;
                            p.solve_max_phase = (phase_before, phase_after);
                        }
                        p.solve_slices += 1;
                    });
                }
                if done {
                    let job = self.support_jobs.remove(0);
                    stats::tally(|t| t.support_done += 1);
                    if self.take_finished_support_job(job) >= HEAVY_RELEASE {
                        let_go = true;
                        // The slices it did not use are still owed.
                        self.support_owed += (support_slices - 1 - slice) as f32 * QUEUE_TICK;
                        break;
                    }
                }
            }
            if self.support_jobs.is_empty() {
                self.support_owed = 0.0;
            }
            self.prune_ground_mutations();
        }
        // Sweeping a new slab costs more than scattered crumbs. Give it a
        // fixed budget per simulated slice, including on 30 Hz callers.
        let heap_cells = if self.pours.is_empty() { HEAPS } else { HEAPS / 2 };
        self.lay_spilt(heap_cells * slices as usize);
        self.recentre();
        // Pin sectors touching or immediately under live bodies before `far()` or `step()` so small phone caps never
        // evict collision sectors mid-use (#255).
        self.ground.pin_body_sectors(&self.list, self.origin);
        // Countdown delay timers by simulated time every call, and pump the queues once a slice (#334).
        // Cleave gathering (`lift_step`/`cleave_box`) lives on the wall clock in `hang_tick(real_dt)`.
        for waiting in &mut self.tall_far {
            waiting.wait -= world_dt;
        }
        for fuse in &mut self.fuses {
            fuse.2 -= world_dt;
        }
        let far_held = let_go && self.far_held();
        for slice in 0..slices {
            // A crowded frame already has a full contact pass. Spread the
            // wider structural checks over replies even during catch-up. So does one whose support jobs built
            // sectors of the Bay already: a sector is what a slow step is slow at.
            // A call that decides or lets a box go gathers no next one, so the support jobs wait two calls at most.
            if !far_held && (slice == 0 || (!far_due && self.list.len() <= 100 && cold_bay_used == 0)) {
                self.far_slice(if self.list.len() > 100 { 1 } else { 2 }, far_due && slice == 0);
            }
            // One coarse 64 m skyscraper collapse box (`TallFar`) advances per tick.
            if self.tall_far_step(1) > 0 {
                // Avoid stacking a world-crush `release_box` onto the same frame a skyscraper collapse wave fires.
                self.since_crush = 0.0;
            }
            // The first fuse that has run out goes off (at most one per tick).
            if let Some(due) = self.fuses.iter().position(|f| f.2 <= 0.0) {
                let (at, radius, _) = self.fuses.remove(due);
                stats::tally(|t| t.fuses_fired += 1);
                self.went_off(at, radius);
            }
            self.let_out();
        }
        self.tend_the_fallen();
        // Wake sleeping bodies attached to an active winch, motorized joint, thruster, or cable before stepping.
        if self.joints.active_count() > 0
            || !self.joints.thrusters().is_empty()
            || !self.joints.cables().is_empty()
        {
            let mut wake_ids: Vec<u32> = Vec::new();
            for j in self.joints.joints() {
                if j.broken {
                    continue;
                }
                let motorized = match j.kind {
                    crate::joints::JointKind::Distance(d) => d.winch_speed != 0.0,
                    crate::joints::JointKind::Hinge(h) => h.motor.max_effort > 0.0,
                    crate::joints::JointKind::Slider(s) => s.motor.max_effort > 0.0,
                    crate::joints::JointKind::Ball(b) => b.drive.is_some(),
                    _ => false,
                };
                if motorized {
                    if j.body_a != 0 {
                        wake_ids.push(j.body_a);
                    }
                    if j.body_b != 0 {
                        wake_ids.push(j.body_b);
                    }
                }
            }
            for t in self.joints.thrusters() {
                if t.active && t.throttle > 0.0 && t.fuel_seconds > 0.0 && t.body_id != 0 {
                    wake_ids.push(t.body_id);
                }
            }
            for bid in wake_ids {
                self.wake_body_id(bid);
            }
        }
        let rest_per_tick: usize = if self.tier != Tier::Desktop {
            if self.list.len() > 160 { 2 } else { 3 }
        } else if self.list.len() > 160 {
            3
        } else {
            6
        };
        if slices > 0 {
            self.rest_budget = rest_per_tick * slices as usize;
        }
        // What is held (hung by the Cleave, in something's grip) is out of the solver while it steps.
        let held = self.take_held();
        if !held.is_empty() {
            self.sync_broadphase_incremental(STEP);
        }
        // A ghost put somewhere else wakes what slept on it and what it is now in (sleep.rs, #370).
        self.stir_about_moved();
        let max_steps = budget.steps;
        let mut rest_budget = self.rest_budget;
        let has_cables_or_sensors = !self.joints.cables().is_empty() || self.has_enabled_sensor();
        self.step_drawn(world_dt);
        while self.owed >= STEP && self.steps < max_steps && (has_cables_or_sensors || self.list.iter().any(|b| !b.asleep)) {
            self.owed -= STEP;
            self.step(STEP, &mut rest_budget);
            self.steps += 1;
        }
        self.rest_budget = rest_budget;
        if self.steps == max_steps && self.owed >= STEP {
            self.owed = 0.0;
        }
        if !has_cables_or_sensors && !self.list.iter().any(|b| !b.asleep) {
            self.owed = 0.0;
        }
        // Draw poses sample one step behind the solver plus its fractional remainder.
        // The cap can discard part of the previous remainder. Going idle clears it.
        self.last_pose_dt = (self.steps as f32 * STEP + (self.owed - prev_owed)).max(0.0);
        let any_held = !held.is_empty();
        self.put_held(held);
        if any_held {
            self.sync_broadphase_incremental(STEP);
        }
        self.step_ballistics(world_dt);
        self.step_ragdolls(world_dt);
        if self.beams.warm() > 0 {
            self.beams.cool(world_dt);
        }
        self.tell_struck();
        let was_burning = !self.fire.alight.is_empty() || !self.fire.dynamic_flames.is_empty();
        self.step_dynamic_fire(world_dt);
        if was_burning && self.fire.alight.is_empty() && self.fire.dynamic_flames.is_empty() {
            self.tell_fire();
        }
        self.burn(world_dt);
        // A fire beside something that goes up sets it off: asked five times a second, of some of what burns, and only
        // once a sector has been made that holds any such thing.
        self.since_lit += world_dt;
        if self.ground.charged && self.since_lit >= 0.2 && !self.fire.alight.is_empty() {
            self.since_lit = 0.0;
            let lit: Vec<[i32; 3]> = self.fire.alight.keys().take(600).copied().collect();
            let mut seeds = Vec::new();
            for c in lit {
                for d in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + d[0], c[1] + d[1], c[2] + d[2]];
                    if self.ground.solid(n[0], n[1], n[2]) && !self.ground.fuel(n[0], n[1], n[2]) && charged(self.ground.kind(n[0], n[1], n[2])) {
                        seeds.push(n);
                    }
                }
            }
            self.go_up(&seeds);
        }
        self.flow(world_dt);
        self.emit_poses();
        if self.tier == Tier::Phone
            && self.support_jobs.is_empty()
            && self.far.is_empty()
            && self.tall_far.is_empty()
        {
            crate::support::trim_phone_scratch();
        }
        let has_awake = self.list.iter().any(|b| !b.asleep);
        if !has_awake
            && self.support_jobs.is_empty()
            && self.far.is_empty()
            && self.tall_far.is_empty()
            && self.fuses.is_empty()
            && self.outgoing.is_empty()
            && self.pours.is_empty()
            && self.spilt.is_empty()
            && self.spilt_sbv.is_empty()
        {
            self.queue_owed = 0.0;
            self.rest_budget = 0;
        }
        self.tally_step(self.steps, slices, born_from, builds_from, edits_from);
    }

    /// Counts a call that moves no time on (a blast, a release, a cut, a shot) as `advance` counts its own, and
    /// publishes what it did in place of the last step's (#1924): a slow answer to one of them says where it went.
    /// What is counted is the same few numbers `advance` keeps; nothing is timed.
    /// Its voxel queries and pair points are its own: the last step's are let go (`advance` starts them at 0 too).
    pub fn counted<R>(&mut self, call: impl FnOnce(&mut Self) -> R) -> R {
        stats::begin();
        stats::tally(|t| t.support_jobs = stats::count(self.support_jobs.len()));
        let (born_from, builds_from, edits_from) = (self.next, (stats::sector_builds(), stats::column_builds()), self.ground.edits.len());
        (self.tried, self.paired) = (0, 0);
        let said = call(self);
        self.tally_step(0, 0, born_from, builds_from, edits_from);
        said
    }

    /// Adds to the tally what is read off the world as the call leaves it, and publishes it as `stats`.
    fn tally_step(&self, substeps: u32, slices: u32, born_from: u32, builds_from: (u32, u32), edits_from: usize) {
        let mut s = StepStats::default();
        stats::tally(|t| s = *t);
        s.substeps = substeps;
        s.slices = slices;
        s.bodies = stats::count(self.list.len());
        s.awake = stats::count(self.list.iter().filter(|b| !b.asleep).count());
        s.ragdolls = stats::count(self.ragdolls.len());
        s.born = self.next.wrapping_sub(born_from);
        s.voxel_queries = self.tried;
        s.pair_points = self.paired;
        s.sector_builds = stats::sector_builds().wrapping_sub(builds_from.0);
        s.bay_columns = stats::column_builds().wrapping_sub(builds_from.1);
        s.edits = stats::count(self.ground.edits.len().saturating_sub(edits_from));
        s.support_left = stats::count(self.support_jobs.len());
        s.far_left = stats::count(self.far.len() + self.tall_far.len());
        s.rubble_left = stats::count(self.spilt.len() + self.spilt_sbv.len() + self.pours.iter().map(Pour::left).sum::<usize>());
        s.fire_cells = stats::count(self.fire.burning());
        s.body_flames = stats::count(self.fire.dynamic_flames.len());
        s.water_cells = stats::count(self.water.wet());
        stats::tally(|t| *t = s);
        stats::publish();
    }


    pub(super) fn step(&mut self, h: f32, rest_budget: &mut usize) {
        self.stepping = true;
        let mut timer = StepTimer::new();
        // Propagate any external wake (direct `asleep = false`, `kick`, `drive`, `stir`, `shove`) to its entire island.
        self.solver_step = self.solver_step.wrapping_add(1);
        self.propagate_wakes();
        for b in &mut self.list {
            if !b.asleep {
                b.prev_pose = Some((b.pos, b.rot));
            }
        }
        self.recent_contacts.retain(|_, met| {
            met.left = met.left.saturating_sub(1);
            met.left > 0
        });
        // What lives is moved by its motor; then what pulls and what touches. A wheel or a foot feeling for the ground
        // may be the first to ask for a sector.
        let _asking = stats::asking(stats::Asker::Contacts);
        self.motors(h);
        self.knock_down(h);
        self.meet_trunks(h);
        self.step_breakaway_supports(h);
        self.touches.clear();
        self.parted.clear();
        let elec_active = !self.water.live_wires().is_empty();
        let mut sc = std::mem::take(&mut self.step_scratch);
        let mut joint_bodies = std::mem::take(&mut self.joint_bodies_buf);
        self.gather_step_contacts(h, elec_active, &mut sc, &mut joint_bodies, &mut timer);
        let gaps = self.break_through(h);
        stats::tally(|t| t.contacts = t.contacts.saturating_add(stats::count(self.touches.len())));
        self.solve_step_islands(h, &mut sc, &mut joint_bodies);
        self.finish_step_post_solve(h, elec_active, sc, &mut joint_bodies, rest_budget, &mut timer);
        self.open_breaches(gaps);
        self.joint_bodies_buf = joint_bodies;
        self.stepping = false;
        timer.mark(5);
    }

    /// One touch's turn inside a substep of the unified TGS-Soft/XPBD solver (#1496):
    /// - Speculative (`sep > 0`): hard non-penetration bound `vn >= -sep / h_sub` (zero ghost push-back),
    ///   gliding smoothly to the surface before firing restitution on contact (or on the final substep if arriving).
    /// - Active (`sep <= 0`): exact zero-bias non-penetration velocity constraint (`vn >= rebound`) paired with
    ///   isotropic Coulomb circle friction clamped to `rub * next_jn`; penetration is resolved without phantom
    ///   bounce in the substep XPBD position projection pass.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn push_touch_tgs(
        list: &mut [Body],
        t: &Touch,
        st: &mut SubTouch,
        way: &Way,
        rub: f32,
        rebound: f32,
        hull: bool,
        h_sub: f32,
        last_substep: bool,
    ) -> f32 {
        let (a, b) = (t.a, t.b);
        let (ds, weights, spins_a, spins_b) = way;
        let push = |list: &mut [Body], k: usize, by: f32| {
            list[a].vel = add(list[a].vel, scale(ds[k], by * list[a].inv_mass));
            list[a].spin = add(list[a].spin, scale(spins_a[k], by));
            if b != NONE {
                list[b].vel = sub(list[b].vel, scale(ds[k], by * list[b].inv_mass));
                list[b].spin = sub(list[b].spin, scale(spins_b[k], by));
            }
        };
        let rel = |list: &[Body]| {
            let va = list[a].speed_at(t.ra);
            if b == NONE { va } else { sub(va, list[b].speed_at(t.rb)) }
        };
        let vn = dot(rel(list), t.n);
        let was = st.sub_jn;
        let now = if weights[0] > 0.0 {
            let is_spec = st.sep > 0.0 && (st.speculative || st.sep > 0.01);
            let target = if is_spec {
                let spec_target = -st.sep / h_sub;
                // Only fire restitution on a speculative contact once within `CONTACT_SLOP` (5 mm) of the surface;
                // at larger gaps strictly glide to the surface (`spec_target`) so bodies never bounce in mid-air.
                if rebound > 0.0 && last_substep && st.sep <= CONTACT_SLOP && t.closing < spec_target {
                    rebound.max(spec_target)
                } else {
                    spec_target
                }
            } else {
                rebound
            };
            let raw = was - (vn - target) / weights[0];
            if raw.is_finite() { raw.max(0.0) } else { was }
        } else {
            was
        };
        st.sub_jn = now;
        let djn = now - was;
        if djn != 0.0 {
            push(list, 0, djn);
            if hull {
                for (who, by) in [(a, djn), (b, -djn)] {
                    let given = scale(t.n, by * list[who].inv_mass);
                    let live = list[who].live.as_mut().unwrap();
                    live.given = add(live.given, given);
                }
            }
        }
        // Coulomb circle friction bounded by `rub * now` (isotropic, rigid-bodies Rule 9).
        let sliding = rel(list);
        let most = rub * now;
        let rubbed = st.sub_jt;
        let mut next = [
            if weights[1] > 0.0 { rubbed[0] - dot(sliding, ds[1]) / weights[1] } else { rubbed[0] },
            if weights[2] > 0.0 { rubbed[1] - dot(sliding, ds[2]) / weights[2] } else { rubbed[1] },
        ];
        if !next[0].is_finite() || !next[1].is_finite() {
            next = rubbed;
        }
        let long = (next[0] * next[0] + next[1] * next[1]).sqrt();
        if long > most {
            let k = if long > 0.0 { most / long } else { 0.0 };
            next = [next[0] * k, next[1] * k];
        }
        st.sub_jt = next;
        let djt0 = next[0] - rubbed[0];
        let djt1 = next[1] - rubbed[1];
        if djt0 != 0.0 {
            push(list, 1, djt0);
        }
        if djt1 != 0.0 {
            push(list, 2, djt1);
        }
        (djn.abs() * weights[0])
            .max(djt0.abs() * weights[1])
            .max(djt1.abs() * weights[2])
    }

    /// Legacy hard-impulse wrapper over [`Self::push_touch_tgs`] retained for zero-weight guard unit tests.
    #[cfg(test)]
    pub(super) fn push_touch(list: &mut [Body], t: &mut Touch, way: &Way, rub: f32, rebound: f32, hull: bool) -> f32 {
        let mut st = SubTouch {
            sep: 0.0,
            sub_jn: t.pushed,
            sub_jt: t.rubbed,
            max_pen: t.depth.max(0.0),
            speculative: false,
            bounced: false,
        };
        let dv = Self::push_touch_tgs(
            list,
            t,
            &mut st,
            way,
            rub,
            rebound,
            hull,
            STEP,
            true,
        );
        t.pushed = st.sub_jn;
        t.rubbed = st.sub_jt;
        dv
    }

    /// A body that has come to rest is cells of the world again, as it lies. One lying nearly square to the world is
    /// put down square, cell for cell, provided snapping does not push it into solid ground or cost a stiff body its
    /// support; one lying askew is cut along the world's cells, which changes how many it is.
    pub(super) fn rest(&mut self, mut body: Body) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("rest");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Rest);
        stats::tally(|t| t.rested += 1);
        let is_sbv = body.is_sbv_tracked();
        // What passes leaves nothing where it stops but a little dust.
        if body.passing {
            self.detach_removed_body(body.id);
            let words = self.origin.placed(&body);
            let at = self.origin.words(body.pos);
            self.record(DUST, &[at[0], at[1], at[2], body.stuff as u32, (body.count as u32).min(6)]);
            self.record(GONE, &words);
            return;
        }
        #[cfg(test)]
        let snap = stats::stages::stage("rest: snap");
        let (snap_rot, mut square) = squared(body.rot);
        let big = body.broken == 0 && body.count >= BREAKS;
        let big_stiff = big && !mostly_masonry(&body);
        let mut stiff_whole = false;
        if square {
            // Its own low corner lands on a whole cell.
            let corner = sub(body.pos, turn(snap_rot, body.com));
            let snapped = [corner[0].round(), corner[1].round(), corner[2].round()];
            let snap_pos = add(body.pos, sub(snapped, corner));
            let max_rot_shift = (0..8).fold(0.0f32, |m, d| {
                let c = [
                    if d & 1 == 0 { 0.0 } else { body.size[0] as f32 },
                    if d & 2 == 0 { 0.0 } else { body.size[1] as f32 },
                    if d & 4 == 0 { 0.0 } else { body.size[2] as f32 },
                ];
                let r = sub(c, body.com);
                let diff = sub(turn(snap_rot, r), turn(body.rot, r));
                m.max(dot(diff, diff).sqrt())
            });
            if max_rot_shift >= 0.25 {
                let (orig_pos, orig_rot) = (body.pos, body.rot);
                let (snap_lo, snap_hi) = body_cell_bounds(self.origin, &body, snap_pos, snap_rot);
                let (orig_lo, orig_hi) = body_cell_bounds(self.origin, &body, orig_pos, orig_rot);
                (body.pos, body.rot) = (snap_pos, snap_rot);
                let snapped_buried = self.buried_cells(&body, snap_lo, snap_hi, usize::MAX);
                if snapped_buried > 0 {
                    (body.pos, body.rot) = (orig_pos, orig_rot);
                    let orig_buried = self.buried_cells(&body, orig_lo, orig_hi, snapped_buried);
                    if snapped_buried > orig_buried {
                        square = false;
                    } else {
                        (body.pos, body.rot) = (snap_pos, snap_rot);
                    }
                }
                if square && big_stiff {
                    if self.stiff_stays_whole(&body, snap_lo, snap_hi, false) {
                        stiff_whole = true;
                    } else {
                        (body.pos, body.rot) = (orig_pos, orig_rot);
                        if self.stiff_stays_whole(&body, orig_lo, orig_hi, false) {
                            square = false;
                            stiff_whole = true;
                        } else {
                            (body.pos, body.rot) = (snap_pos, snap_rot);
                        }
                    }
                }
            } else {
                (body.pos, body.rot) = (snap_pos, snap_rot);
            }
        }
        #[cfg(test)]
        drop(snap);
        // Transfer any dynamic fire on `body` BEFORE `detach_removed_body` clears its fire state.
        self.keep_burning_at_rest(&body);
        self.detach_removed_body(body.id);
        // The box round it in the world (as cells of the world, from here on).
        let (lo, hi) = body_cell_bounds(self.origin, &body, body.pos, body.rot);
        // Every big piece that has stopped is asked what holds it up, whatever it is made of (`sitting`): a house comes
        // loose in pieces of four storeys, of masonry or of wood, and those were put back whole, upright or leaning,
        // with nothing under most of them (#420). What it is made of decides only whether it is one stiff thing.
        let stays = if big && !stiff_whole {
            let (stays, spill) = self.sitting(&body, lo, hi, big_stiff, !square);
            // What of it does not sit and could not be a body again is rubble, laid over the next calls (`lay_spilt`).
            // Into an empty queue it goes as it is, not copied into a second list of its size (#1924), unless it has room
            // to spare that the queue would then keep.
            let queue = if is_sbv { &mut self.spilt_sbv } else { &mut self.spilt };
            if queue.is_empty() && queue.capacity() < spill.len() && spill.capacity() == spill.len() {
                *queue = spill;
            } else {
                queue.extend(spill);
            }
            stays
        } else {
            None
        };
        let across = (hi[0] - lo[0]) as usize;
        let deep = (hi[2] - lo[2]) as usize;
        if !square && pours(body.stuff) {
            let prev_capture = self.capturing_sbv_rubble;
            self.capturing_sbv_rubble = prev_capture || is_sbv;
            self.pour(&body, lo, hi, stays.as_deref());
            self.capturing_sbv_rubble = prev_capture;
            self.fire_laid(None);
            let words = self.origin.placed(&body);
            self.record(GONE, &words);
            return;
        }
        let mut runs: Vec<Run> = Vec::new();
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                let mut open: Option<Run> = None;
                for x in lo[0]..hi[0] {
                    let kind = if let Some(stays) = &stays {
                        stays[(x - lo[0]) as usize + across * ((z - lo[2]) as usize + deep * (y - lo[1]) as usize)]
                    } else {
                        let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                        if body.solid(cell) { body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] } else { 0 }
                    };
                    let kind = if kind != 0 && self.ground.stops(x, y, z) { 0 } else { kind };
                    match &mut open {
                        Some(r) if r.kind == kind && kind != 0 => r.x1 = x + 1,
                        _ => {
                            if let Some(r) = open.take() {
                                runs.push(r);
                            }
                            if kind != 0 {
                                open = Some(Run { x0: x, x1: x + 1, y, z, kind });
                            }
                        }
                    }
                }
                if let Some(r) = open {
                    runs.push(r);
                }
            }
        }
        // What goes up when hit, thrown and come to rest, goes up where it lies: a drum blown across the street by the
        // one beside it was otherwise a drum lying in the street, and the row of them stopped there.
        // Only what a blast threw: a drum that rolls over when it is set down does not.
        let lit: Vec<[i32; 3]> = runs.iter().filter(|r| body.thrown && charged(r.kind)).take(1).map(|r| [r.x0, r.y, r.z]).collect();
        // A blast lump can span several unconnected pieces. After sampling and clipping, only
        // face-connected cells share a foot. A touch against a wall cannot hold up a splinter.
        let mut spill = Vec::new();
        let mut spill_fire = Vec::new();
        if body.lump && body.thrown && body.count < SMALL && !is_sbv && !pours(body.stuff) && lit.is_empty() {
            let mut loose = crate::hash::FastSet::default();
            let mut held = Vec::new();
            for r in &runs {
                for x in r.x0..r.x1 {
                    let cell = [x, r.y, r.z];
                    if self.ground.stops(x, r.y - 1, r.z) {
                        held.push(cell);
                    } else {
                        loose.insert(cell);
                    }
                }
            }
            while let Some(c) = held.pop() {
                if loose.is_empty() { break; }
                for axis in 0..3 {
                    for d in [-1, 1] {
                        let mut next = c;
                        next[axis] += d;
                        if loose.remove(&next) {
                            held.push(next);
                        }
                    }
                }
            }
            // A contiguous run belongs to just one component. Preserve bottom-up order for heap.
            if !loose.is_empty() {
                runs.retain(|r| {
                    if !loose.contains(&[r.x0, r.y, r.z]) { return true; }
                    spill.extend((r.x0..r.x1).map(|x| ([x, r.y, r.z], r.kind)));
                    false
                });
                spill_fire = self.fire.laying.extract_if(.., |c| loose.contains(c)).collect();
            }
        }
        self.fire_laid(Some(&runs));
        self.deliver_settled_runs(runs, is_sbv);
        // Lay the supported siblings first so falling bits cannot occupy their cells.
        if !spill.is_empty() {
            self.fire.laying = spill_fire;
            self.heap(&spill);
            self.fire_laid(None);
        }
        self.go_up(&lit);
        // Where it lies is told once more, so that it is drawn there until the cells are in the picture.
        let words = self.origin.placed(&body);
        self.record(GONE, &words);
    }
}

#[cfg(test)]
mod step_guard_tests {
    use super::*;
    use crate::kinds::{CONCRETE, OWN, kind};

    #[test]
    fn parted_guards_zero_mass_and_ghost_bodies() {
        let mut bodies = Bodies::new();
        let y = crate::city::ground(700, 4070) + 120;
        let cells = vec![kind(CONCRETE, OWN); 6 * 6 * 6];
        let id_a = bodies.spawn(cells.clone(), [6, 6, 6], [700, y, 4070], false);
        let id_b = bodies.spawn(cells, [6, 6, 6], [702, y, 4070], false);
        assert!(id_a > 0 && id_b > 0);
        for b in &mut bodies.list {
            let mut live = Live::new();
            live.hull = Some(Box::new(hull::Hull::of(b)));
            b.live = Some(Box::new(live));
            b.asleep = false;
        }

        // Case 1: both bodies have zero inv_mass -> parted separation must not divide by 0 -> NaN.
        bodies.list[0].inv_mass = 0.0;
        bodies.list[1].inv_mass = 0.0;
        let mut budget = 0usize;
        bodies.step(STEP, &mut budget);
        assert!(!bodies.parted.is_empty(), "overlapping hulls must produce a parted pair");
        for b in &bodies.list {
            assert!(b.pos.iter().all(|v| v.is_finite()), "zero-mass parted body poisoned pos: {:?}", b.pos);
        }

        // Case 2: one body is a ghost -> parted separation must not move the ghost and must ease the other body out.
        bodies.list[0].inv_mass = 0.01;
        bodies.list[1].inv_mass = 0.01;
        bodies.list[1].live.as_mut().unwrap().ghost = true;
        bodies.list[0].pos = [0.0, 20.0, 0.0];
        bodies.list[1].pos = [2.0, 20.0, 0.0];
        bodies.list[0].vel = [0.0; 3];
        bodies.list[1].vel = [0.0; 3];
        let ghost_before = bodies.list[1].pos;
        bodies.step(STEP, &mut budget);
        assert!(!bodies.parted.is_empty(), "overlapping body + ghost hull must produce a parted pair");
        let ghost = bodies.list.iter().find(|b| b.id == id_b).unwrap();
        let dyn_body = bodies.list.iter().find(|b| b.id == id_a).unwrap();
        assert_eq!(ghost.pos, ghost_before, "ghost body must stay put during hull separation");
        assert!(dyn_body.pos[0] < 0.0, "dynamic body must be eased away from ghost, got {:?}", dyn_body.pos);
        assert!(dyn_body.pos.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn push_touch_guards_zero_weights() {
        let mut bodies = Bodies::new();
        let cells = vec![kind(CONCRETE, OWN); 4 * 4 * 4];
        bodies.spawn(cells, [4, 4, 4], [700, 120, 4070], false);
        bodies.list[0].inv_mass = 0.0;
        bodies.list[0].vel = [5.0, -10.0, 3.0];
        let mut t = Touch {
            a: 0,
            b: NONE,
            ra: [0.0; 3],
            rb: [0.0; 3],
            n: [0.0, 1.0, 0.0],
            depth: 0.5,
            ahead: None,
            pushed: 0.0,
            rubbed: [0.0, 0.0],
            closing: -10.0,
        };
        let way: Way = (
            [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            [0.0, 0.0, 0.0],
            [[0.0; 3]; 3],
            [[0.0; 3]; 3],
        );
        let delta = Bodies::push_touch(&mut bodies.list, &mut t, &way, 0.7, 0.0, false);
        assert!(delta.is_finite(), "push_touch delta must be finite on zero weights, got {delta}");
        assert!(t.pushed.is_finite(), "t.pushed must be finite, got {}", t.pushed);
        assert!(t.rubbed.iter().all(|v| v.is_finite()), "t.rubbed must be finite, got {:?}", t.rubbed);
        assert!(bodies.list[0].vel.iter().all(|v| v.is_finite()), "vel must be finite, got {:?}", bodies.list[0].vel);
    }

    #[test]
    fn island_solver_schedule_keeps_eight_vel_iters_for_speculative_only_islands() {
        // Speculative-only CCD island (no joints, no big body-body, no hull) keeps 8 velocity iterations.
        let (substeps, vel_iters) = island_solver_schedule(4, 3.0, 1.0, false, false, false, true);
        assert!(substeps >= 4, "fast speculative island must substep, got {substeps}");
        assert_eq!(vel_iters, 8, "speculative-only island must retain 8 velocity iterations");
        // Coupled large big-bb island (> 48 touches) drops to 4 velocity iterations.
        let (_, big_iters) = island_solver_schedule(64, 0.5, 1.0, false, true, false, false);
        assert_eq!(big_iters, 4);
    }
}
