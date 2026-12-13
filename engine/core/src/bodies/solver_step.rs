use super::*;

impl Bodies {
    /// Moves every body on by `dt` seconds, in whole steps; what is left over is owed to the next call.
    pub fn advance(&mut self, dt: f32) {
        if !dt.is_finite() || dt < 0.0 {
            self.last_dt = 0.0;
            return;
        }
        if dt == 0.0 {
            self.flush();
            return;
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
        let step_cap = STEP * most;
        let world_dt = dt.min(world_cap);
        self.last_dt = world_dt;
        self.owed = (self.owed + dt.min(step_cap)).min(step_cap);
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
        if !self.display_locals.is_empty() { self.resume_display_locals(); }
        // Time-sliced structural support jobs (#259, #332): gather sectors lazily in column-major order,
        // advance the pruned support solver within a per-slice budget, revalidate against live ground edits,
        // and hand detached pieces to `take()` with the original blast shove and body cap.
        // Slices follow frame world time `dt` via a fractional 60 Hz accumulator (`support_owed`, clamped to
        // `STEP * FEW_STEPS = 0.1 s` per call and capped at `6` desktop/tablet, `4` phone, `3` Bay) so routine
        // 59.9 Hz jitter never doubles per-frame work while 20 Hz / 10 Hz still release within ~0.2 s.
        if self.support_jobs.is_empty() {
            self.support_owed = 0.0;
        } else {
            let bay_on = crate::bay::on();
            let support_ops = if self.tier == Tier::Phone { 250_000 } else if bay_on { 800_000 } else { 550_000 };
            let queued_pressure = self.support_jobs.len() >= 2;
            let gather_cold = if bay_on {
                if queued_pressure { 2 } else { 1 }
            } else if self.tier == Tier::Phone {
                4
            } else {
                6
            };
            let gather_fast = 24usize;
            let support_cap: u32 = if bay_on { 3 } else if self.tier == Tier::Phone { 4 } else { 6 };
            let frame_dt = dt.min(0.1);
            let support_backlog = QUEUE_TICK * (support_cap as f32 + 1.0);
            self.support_owed = (self.support_owed + frame_dt).min(support_backlog);
            let mut support_slices = 0u32;
            while self.support_owed + 1e-4 >= QUEUE_TICK && support_slices < support_cap {
                self.support_owed = (self.support_owed - QUEUE_TICK).max(0.0);
                support_slices += 1;
            }
            let cold_bay_cap: usize = if bay_on {
                if queued_pressure {
                    (support_slices as usize + 1).min(3)
                } else {
                    (support_slices as usize).clamp(1, 2)
                }
            } else {
                usize::MAX
            };
            let mut cold_bay_used = 0usize;
            let mut bay_solve_used = 0usize;
            for _ in 0..support_slices {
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
                // In Bay mode, never stack solve slices onto a call that already paid for cold `bay::make`
                // builds, and cap pure-solve Bay calls at 2 slices so low-FPS calls never stack 2.4M ops.
                if bay_on && (cold_bay_used > 0 || bay_solve_used >= 2) {
                    break;
                }
                if self.refresh_display_gather() { continue; }
                #[cfg(test)]
                let phase_before = self.support_jobs[0].phase_name();
                #[cfg(test)]
                let ts = std::time::Instant::now();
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
                    self.take_finished_support_job(job);
                }
            }
            if self.support_jobs.is_empty() {
                self.support_owed = 0.0;
            }
            self.prune_ground_mutations();
        }
        self.lay_spilt(HEAPS * slices as usize);
        self.recentre();
        // Pin sectors touching or immediately under live bodies before `far()` or `step()` so small phone caps never
        // evict collision sectors mid-use (#255).
        self.ground.pin_body_sectors(&self.list, self.origin);
        // Countdown delay timers by simulated time every call, and pump the queues once a slice (#334).
        // Cleave gathering (`lift_step`/`cleave_box`) lives on the wall clock in `hang_tick(real_dt)`.
        for waiting in &mut self.far {
            waiting.wait -= world_dt;
        }
        for waiting in &mut self.tall_far {
            waiting.wait -= world_dt;
        }
        for fuse in &mut self.fuses {
            fuse.2 -= world_dt;
        }
        for _ in 0..slices {
            self.far(if self.list.len() > 100 { 1 } else { 2 });
            // One coarse 64 m skyscraper collapse box (`TallFar`) advances per tick.
            if self.tall_far_step(1) > 0 {
                // Avoid stacking a world-crush `release_box` onto the same frame a skyscraper collapse wave fires.
                self.since_crush = 0.0;
            }
            // The first fuse that has run out goes off (at most one per tick).
            if let Some(due) = self.fuses.iter().position(|f| f.2 <= 0.0) {
                let (at, radius, _) = self.fuses.remove(due);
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
            self.rebuild_broadphase();
        }
        // A ghost put somewhere else wakes what slept on it and what it is now in (sleep.rs, #370).
        self.stir_about_moved();
        let max_steps = most as u32;
        let mut rest_budget = self.rest_budget;
        let has_cables = !self.joints.cables().is_empty();
        while self.owed >= STEP && self.steps < max_steps && (has_cables || self.list.iter().any(|b| !b.asleep)) {
            self.owed -= STEP;
            self.step(STEP, &mut rest_budget);
            self.steps += 1;
        }
        self.rest_budget = rest_budget;
        if self.steps == max_steps && self.owed >= STEP {
            self.owed = 0.0;
        }
        if !has_cables && !self.list.iter().any(|b| !b.asleep) {
            self.owed = 0.0;
        }
        let any_held = !held.is_empty();
        self.put_held(held);
        if self.steps > 0 || any_held {
            self.rebuild_broadphase();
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
            && self.spilt.is_empty()
        {
            self.queue_owed = 0.0;
            self.rest_budget = 0;
        }
    }

    pub(super) fn step_dynamic_fire(&mut self, dt: f32) {
        let steam_kind = crate::kinds::kind(WATER, crate::kinds::WHITE) as u32;
        // (Rain and water put out the standing world's fire once a turn of it, in `burn`: asked here, once a call, a
        // fire in the rain went out ten times faster at 120 frames a second than at 30, #334.)
        if self.list.is_empty() {
            self.fire.dynamic.clear();
            self.fire.dynamic_flames.clear();
            return;
        }
        if self.fire.dynamic.is_empty() && self.fire.alight.is_empty() {
            // (Its last burning cells gone, the flames go with them: `burn` told them every call after, #332.)
            self.fire.dynamic_flames.clear();
            return;
        }
        let report = {
            // (the fire is worked out in the world's own cells, where what burns in the standing world is: `Origin`)
            // A person, and whoever stands for one elsewhere, is no fuel: their box is of wood cells nobody draws, and
            // is never cut as cells are (`carve_body`), so a fire on it never ended. Left out here, any fire on them
            // goes out at once and none catches (#332).
            let o = self.origin;
            let views: Vec<crate::fire::DynamicFireBodyView<'_>> = self
                .list
                .iter()
                .filter(|b| !b.live.as_ref().is_some_and(|l| l.figure || l.ghost))
                .map(|b| crate::fire::DynamicFireBodyView { pos: o.told(b.pos), ..crate::fire::DynamicFireBodyView::from_body(b) })
                .collect();
            self.fire.step_dynamic_bodies(dt, &views, self.sea_level, &self.water, self.rain_intensity)
        };
        for p in &report.steam_puffs {
            let evap = self.water.evaporate_at(p[0], p[1], p[2], 0.35);
            self.fire.record_steam(*p, 0.85, evap);
            self.record(DUST, &[p[0].to_bits(), p[1].to_bits(), p[2].to_bits(), steam_kind, 4]);
        }
        if !report.burnt_out.is_empty() {
            // What burnt out of a body is carved out of it (#332, #335): it is weighed again, woken, split where it
            // burnt through, gone when nothing is left, and told to the page. Charred cells alone are told as born.
            let mut by_body: Vec<(u32, Vec<([usize; 3], Kind)>)> = Vec::new();
            for burnt in &report.burnt_out {
                match by_body.iter_mut().find(|(id, _)| *id == burnt.body_id) {
                    Some((_, cells)) => cells.push((burnt.cell, burnt.replacement)),
                    None => by_body.push((burnt.body_id, vec![(burnt.cell, burnt.replacement)])),
                }
            }
            for (id, cells) in by_body {
                let Some(before) = self.list.iter().find(|b| b.id == id).map(|b| b.cells.clone()) else { continue };
                if self.carve_body(id, |b, next| carve::burn_cells(b, &cells, next)) > 0 {
                    continue;
                }
                // Only charred: the same cells, of another kind. Weighed again, its middle moves: its joints are kept
                // on the cells they held, and the pairs asked again. Told as born again for its new look; where it is,
                // the step tells after this, so the page draws it on as it went (main.ts keeps its way across).
                let Some(idx) = self.list.iter().position(|b| b.id == id) else { continue };
                if self.list[idx].cells != before {
                    let (old_born, old_com) = (self.list[idx].born, self.list[idx].com);
                    carve::reweigh(&mut self.list[idx]);
                    self.keep_joints_on(idx, old_born, old_com);
                    self.broadphase_stale = true;
                    self.list[idx].rouse();
                    let b = &self.list[idx];
                    let faces = carve::rebuild_faces(b);
                    self.emit_born(b.id, b.count, b.size, b.com, b.born, faces);
                }
            }
        }
        if !report.ignite_ground.is_empty() {
            self.ignite_ground_cells(&report.ignite_ground);
        }
    }

    pub(super) fn step_ragdolls(&mut self, dt: f32) {
        if self.ragdolls.is_empty() {
            self.ragdoll_owed = 0.0;
            return;
        }
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        const H: f32 = crate::ragdoll::RAGDOLL_STEP;
        const MAX_SUBSTEPS: usize = 24;
        let step_dt = dt.min(STEP * FEW_STEPS);
        // Vehicles are solid to a ragdoll's bones (#704): someone a car strikes is thrown off it or lies on it, never
        // across its boot inside it. Each ragdoll reads only the cars near its box, as they stand after this step's
        // bodies moved, and one lying on a car that moves off wakes, as it would if the ground under it went.
        let mut sc = std::mem::take(&mut self.step_scratch);
        sc.ragdoll_cars.clear();
        sc.ragdoll_cars.extend((0..self.list.len()).filter(|&i| {
            let b = &self.list[i];
            b.count > 0 && b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost)
        }));
        let cars = &sc.ragdoll_cars;
        let near_cars = |list: &[Body], r: &ActiveRagdoll, out: &mut Vec<usize>| {
            out.clear();
            let (lo, hi) = r.bounds();
            for &i in cars {
                let a = list[i].aabb();
                if (0..3).all(|k| a.min[k] <= hi[k] + RAGDOLL_CAR_REACH && a.max[k] >= lo[k] - RAGDOLL_CAR_REACH) { out.push(i) }
            }
        };
        let near = &mut sc.ragdoll_near;
        near.clear();
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            near_cars(&self.list, r, near);
            let pelvis = r.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
            let now: Vec<(u32, V)> = near.iter().map(|&i| (self.list[i].id, sub(self.list[i].pos, pelvis))).collect();
            let moving = near.iter().any(|&i| { let b = &self.list[i]; dot(b.vel, b.vel) > RAGDOLL_CAR_STIRS * RAGDOLL_CAR_STIRS || dot(b.spin, b.spin) > 0.0025 });
            let changed = r.under.as_ref().is_some_and(|was| was.len() != now.len() || was.iter().zip(&now).any(|(a, b)| a.0 != b.0 || dot(sub(a.1, b.1), sub(a.1, b.1)) > 0.25));
            if moving || changed { r.stir() } else if r.under.is_none() { r.under = Some(now) }
        }
        // When every ragdoll is asleep, clear any leftover substep debt (no stale debt carried into a later strike)
        // while advancing retirement clocks so resting ragdolls still retire after `RAGDOLL_RETIRE`.
        if !self.ragdolls.iter().any(|r| !r.asleep) {
            self.ragdoll_owed = 0.0;
            for active in &mut self.ragdolls {
                active.quiet += step_dt;
                active.since_struck += step_dt;
            }
            let gone: Vec<(V, V)> = self.ragdolls.iter().filter(|r| r.since_struck >= RAGDOLL_RETIRE).map(|r| r.bounds()).collect();
            self.ragdolls.retain(|r| r.since_struck < RAGDOLL_RETIRE);
            for (lo, hi) in gone {
                self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
            }
            self.step_scratch = sc;
            return;
        }
        // Ceil-accumulator at fixed 240 Hz (`H`): keep `ragdoll_owed` in `(-H, 0.0]` so `emit_poses` interpolates
        // smoothly between `prev` and `curr` at `alpha = 1 + ragdoll_owed / H`. Eliminates 144 Hz 2:1 judder,
        // eliminates the 67 ms startup freeze in 0.05x slow-mo, collides on every substep, and caps at 24 substeps.
        self.ragdoll_owed = (self.ragdoll_owed + step_dt).min(STEP * FEW_STEPS);
        let mut substeps = 0usize;
        while self.ragdoll_owed > 1e-6 && substeps < MAX_SUBSTEPS {
            self.ragdoll_owed -= H;
            substeps += 1;
            let (ragdolls, ground, o, list) = (&mut self.ragdolls, &mut self.ground, self.origin, &self.list);
            for active in ragdolls.iter_mut() {
                active.quiet += H;
                active.since_struck += H;
                // What is at rest is left as it lies, as a body asleep is: counted from far off, its bones would
                // be stepped as coarsely as an `f32` holds them there, and stir.
                if active.asleep {
                    continue;
                }
                active.snapshot_prev();
                near_cars(list, active, near);
                let mut solid = |c: [i32; 3]| {
                    let [x, y, z] = o.out(c);
                    ground.stops(x, y, z) || near.iter().any(|&i| list[i].holds_place([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5]))
                };
                active.ragdoll.step_substep(H, &mut solid);
                for limb in &mut active.detached {
                    limb.step_substep(H, &mut solid);
                }
                active.watch(H);
            }
            sc.ragdoll_touching.clear();
            for i in 0..self.ragdolls.len() {
                let (left, right) = self.ragdolls.split_at_mut(i + 1);
                for (k, other) in right.iter_mut().enumerate() {
                    let a = &mut left[i];
                    if a.asleep && other.asleep {
                        continue;
                    }
                    if crate::ragdoll::Ragdoll::collide_ragdolls(&mut a.ragdoll, &mut other.ragdoll) > 0 {
                        // One at rest that is pushed wakes (its bones were moved), and the two rest together.
                        if a.asleep { a.stir() }
                        if other.asleep { other.stir() }
                        sc.ragdoll_touching.push((i, i + 1 + k));
                    }
                }
            }
            // Ragdolls that touched rest when every one of them may: one by one, a heap would wake itself forever.
            let n = self.ragdolls.len();
            sc.ragdoll_group.clear();
            sc.ragdoll_group.extend(0..n);
            let top = |g: &[usize], mut i: usize| { while g[i] != i { i = g[i] } i };
            for &(a, b) in &sc.ragdoll_touching {
                let (ta, tb) = (top(&sc.ragdoll_group, a), top(&sc.ragdoll_group, b));
                sc.ragdoll_group[ta] = tb;
            }
            sc.ragdoll_tops.clear();
            sc.ragdoll_tops.extend((0..n).map(|i| top(&sc.ragdoll_group, i)));
            sc.ragdoll_unready.clear();
            sc.ragdoll_unready.resize(n, false);
            for (i, r) in self.ragdolls.iter().enumerate() {
                sc.ragdoll_unready[sc.ragdoll_tops[i]] |= !r.asleep && !r.ready();
            }
            for (i, r) in self.ragdolls.iter_mut().enumerate() {
                if !sc.ragdoll_unready[sc.ragdoll_tops[i]] && !r.asleep {
                    r.asleep = true;
                    for b in r.ragdoll.bones.iter_mut().chain(r.detached.iter_mut().flat_map(|l| l.bones.iter_mut())) {
                        (b.vel, b.ang_vel) = ([0.0; 3], [0.0; 3]);
                    }
                    r.snapshot_prev();
                }
            }
            // Nobody draws a ragdoll this long after it was struck, and nothing else is kept of it. What rests on it or
            // against it wakes, as it would if the ground under it were dug out: it may have held up someone it stood under.
            let gone: Vec<(V, V)> = self.ragdolls.iter().filter(|r| r.since_struck >= RAGDOLL_RETIRE).map(|r| r.bounds()).collect();
            self.ragdolls.retain(|r| r.since_struck < RAGDOLL_RETIRE);
            for (lo, hi) in gone {
                self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
            }
            if !self.ragdolls.iter().any(|r| !r.asleep) {
                self.ragdoll_owed = 0.0;
                break;
            }
        }
        if substeps == MAX_SUBSTEPS && self.ragdoll_owed > 0.0 {
            self.ragdoll_owed = 0.0;
        }
        self.step_scratch = sc;
    }

    pub(super) fn step_ballistics(&mut self, dt: f32) {
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        let has_projectiles = !self.ballistics.projectiles.is_empty();
        let has_sim_waves = self.ballistics.shockwaves.active_waves() > 0
            || self.ballistics.shockwaves.active_shrapnel() > 0;
        let has_waves = self.shockwaves.active_waves() > 0 || self.shockwaves.active_shrapnel() > 0;
        if !has_projectiles && !has_sim_waves && !has_waves && self.ballistics.events.is_empty() {
            return;
        }

        let mut proj_targets = std::mem::take(&mut self.ballistic_targets_buf);
        let mut shock_targets = std::mem::take(&mut self.shock_targets_buf);
        let mut events = std::mem::take(&mut self.ballistic_events_buf);
        proj_targets.clear();
        shock_targets.clear();
        events.clear();
        events.extend(self.ballistics.events.drain(..));

        // Shots and shockwaves fly in the world's own cells (`Origin`): what they may hit is told to them there.
        let o = self.origin;
        for b in &self.list {
            if b.live.as_ref().is_some_and(|l| l.ghost) || b.count == 0 {
                continue;
            }
            let aabb = b.aabb();
            let tgt = crate::ballistics::DynamicTarget {
                id: b.id,
                min: o.told(aabb.min),
                max: o.told(aabb.max),
                material: b.stuff,
                mass: if b.inv_mass > 0.0 { 1.0 / b.inv_mass } else { 1e9 },
            };
            proj_targets.push(tgt);
            shock_targets.push(tgt);
        }
        for r in &self.ragdolls {
            let (rlo, rhi) = r.ragdoll.aabb();
            shock_targets.push(crate::ballistics::DynamicTarget {
                id: encode_ragdoll_target(r.id, crate::ragdoll::BoneId::Chest),
                min: o.told(rlo),
                max: o.told(rhi),
                material: WOOD,
                mass: r.ragdoll.active_mass().max(1.0),
            });
            for bone in crate::ragdoll::BoneId::ALL {
                if r.ragdoll.is_missing(bone) {
                    continue;
                }
                let bs = &r.ragdoll.bones[bone.index()];
                let (min, max) = bs.aabb();
                proj_targets.push(crate::ballistics::DynamicTarget {
                    id: encode_ragdoll_target(r.id, bone),
                    min: o.told(min),
                    max: o.told(max),
                    material: WOOD,
                    mass: bs.mass,
                });
            }
        }

        let mut detonations: Vec<([f32; 3], crate::ballistics::ProjectileSpec)> = Vec::new();
        if has_projectiles {
            let (ballistics, ground) = (&mut self.ballistics, &mut self.ground);
            for proj in &mut ballistics.projectiles {
                if let Some(det) = crate::ballistics::step_projectile(
                    proj,
                    dt,
                    &proj_targets,
                    &mut |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
                    &mut events,
                ) {
                    detonations.push(det);
                }
            }
            ballistics.projectiles.retain(|p| p.alive);
        }
        for (pos, spec) in detonations {
            let (shockwaves, ground) = (&mut self.shockwaves, &mut self.ground);
            shockwaves.spawn_blast(
                pos,
                spec.blast_radius,
                spec.blast_pressure,
                spec.blast_shrapnel,
                |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
            );
        }
        if has_sim_waves {
            self.ballistics.shockwaves.step(dt, &shock_targets, &mut events);
        }
        if self.shockwaves.active_waves() > 0 || self.shockwaves.active_shrapnel() > 0 {
            self.shockwaves.step(dt, &shock_targets, &mut events);
        }

        let ballistic_dust_amount = |mat: u8| -> u32 {
            match mat {
                crate::kinds::GLASS => 5,
                crate::kinds::LAMP => 4,
                crate::kinds::WOOD | crate::kinds::PLASTER | crate::kinds::LEAVES => 4,
                crate::kinds::BRICK
                | crate::kinds::CONCRETE
                | crate::kinds::ROCK
                | crate::kinds::ASPHALT
                | crate::kinds::ROOFING => 3,
                crate::kinds::STEEL => 3,
                _ => 2,
            }
        };

        let mut chip_runs: Vec<Run> = Vec::new();
        for ev in events.drain(..) {
            match ev {
                crate::ballistics::BallisticEvent::VoxelChip { cell, kind, .. } => {
                    chip_runs.push(Run { x0: cell[0], x1: cell[0] + 1, y: cell[1], z: cell[2], kind: 0 });
                    self.record(
                        DUST,
                        &[
                            (cell[0] as f32 + 0.5).to_bits(),
                            (cell[1] as f32 + 0.5).to_bits(),
                            (cell[2] as f32 + 0.5).to_bits(),
                            kind as u32,
                            ballistic_dust_amount(material(kind)),
                        ],
                    );
                }
                crate::ballistics::BallisticEvent::Ricochet { pos, material, .. } => {
                    self.record(
                        DUST,
                        &[
                            pos[0].to_bits(),
                            pos[1].to_bits(),
                            pos[2].to_bits(),
                            material as u32,
                            ballistic_dust_amount(material),
                        ],
                    );
                }
                crate::ballistics::BallisticEvent::BodyHit { body_id, pos, dir, impulse, energy, is_pierce } => {
                    let pos = self.origin.heard(pos);
                    if let Some((rid, bone)) = decode_ragdoll_target(body_id) {
                        if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                            active.hit(bone, pos, impulse, 0.0, false);
                        }
                    } else if let Some(idx) = self.list.iter().position(|b| b.id == body_id) {
                        self.wake_body_and_island(idx);
                        // Refine AABB entry point to the exact struck local voxel via `Body::ray_cell` (#862).
                        let ray_dir = if dot(dir, dir) > 1e-8 {
                            unit(dir)
                        } else if dot(impulse, impulse) > 1e-8 {
                            unit(impulse)
                        } else {
                            [0.0, 0.0, 0.0]
                        };
                        let refined = if dot(ray_dir, ray_dir) > 0.5 {
                            let b = &self.list[idx];
                            let ray_origin = sub(pos, scale(ray_dir, 0.75));
                            let max_t = (b.radius * 2.0 + 3.0).max(6.0);
                            b.ray_cell(ray_origin, ray_dir, 0.0, max_t)
                                .map(|(t, cell, kind, _)| (add(ray_origin, scale(ray_dir, t)), cell, kind))
                        } else {
                            None
                        };
                        let hit_pos = refined.map(|(p, _, _)| p).unwrap_or(pos);
                        {
                            let b = &mut self.list[idx];
                            if b.inv_mass > 0.0 {
                                // Exact `dp = m * dv` for vehicles and heavy bodies; for light loose props
                                // (< 240 kg), couple at most 3% of deposited kinetic energy into a bounded
                                // spall/ejecta kick along `ray_dir` (strictly capped under 85 cells/s so
                                // bullets never tunnel a prop through a 1-cell wall at 120 Hz).
                                const MAX_PROP_DV: f32 = 85.0;
                                const MAX_PROP_DSPIN: f32 = 12.0;
                                let eff_impulse = if b.live.is_none() && energy.is_finite() && energy > 0.0 {
                                    let mass = 1.0 / b.inv_mass;
                                    let light_t = 1.0 - (mass / 240.0).clamp(0.0, 1.0);
                                    if light_t > 0.0 && dot(ray_dir, ray_dir) > 0.5 {
                                        let spall_mag = (2.0 * mass * 0.03 * light_t * energy).sqrt() * 10.0;
                                        let base_mag = dot(impulse, impulse).sqrt();
                                        if spall_mag > base_mag {
                                            scale(ray_dir, spall_mag)
                                        } else {
                                            impulse
                                        }
                                    } else {
                                        impulse
                                    }
                                } else {
                                    impulse
                                };
                                let mut dv = scale(eff_impulse, b.inv_mass);
                                let dv_len = dot(dv, dv).sqrt();
                                if b.live.is_none() && dv_len > MAX_PROP_DV {
                                    dv = scale(dv, MAX_PROP_DV / dv_len);
                                }
                                let r = sub(hit_pos, b.pos);
                                let mut dspin = b.turn_resist(cross(r, eff_impulse));
                                if b.live.is_none() {
                                    let ds_len = dot(dspin, dspin).sqrt();
                                    if ds_len > MAX_PROP_DSPIN {
                                        dspin = scale(dspin, MAX_PROP_DSPIN / ds_len);
                                    }
                                }
                                b.vel = add(b.vel, dv);
                                b.spin = add(b.spin, dspin);
                                b.still = 0.0;
                                // Only heavy anti-materiel / shaped-charge hits (>= 90 kg*cells/s & >= 5 kJ)
                                // or hits imparting a real velocity jolt (>= 0.5 cells/s) disarm vehicle assists.
                                let imp_mag = dot(eff_impulse, eff_impulse).sqrt();
                                let heavy_ballistic = (imp_mag >= 90.0 && energy >= 5_000.0) || dv_len >= 0.5;
                                if heavy_ballistic {
                                    if let Some(live) = &mut b.live {
                                        if live.rides() { live.impact_cool = live.impact_cool.max(0.45); }
                                    }
                                }
                            }
                        }
                        if let Some((hit_world, local_cell, hit_kind)) = refined {
                            let carved = self.carve_body(body_id, |b, next| {
                                carve::carve_bullet_cells(b, local_cell, hit_kind, energy, is_pierce, next)
                            });
                            if carved == 0 {
                                let wpos = self.origin.words(hit_world);
                                self.record(
                                    DUST,
                                    &[
                                        wpos[0],
                                        wpos[1],
                                        wpos[2],
                                        hit_kind as u32,
                                        ballistic_dust_amount(material(hit_kind)),
                                    ],
                                );
                            }
                        }
                    }
                }
                crate::ballistics::BallisticEvent::RocketDetonate { pos, radius, jet_cells, .. } => {
                    self.record(
                        BURST,
                        &[pos[0].to_bits(), pos[1].to_bits(), pos[2].to_bits(), radius.round() as u32],
                    );
                    for c in jet_cells {
                        chip_runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 });
                    }
                    let pos = o.heard(pos);
                    self.wake_in_aabb(
                        [pos[0] - radius, pos[1] - radius, pos[2] - radius],
                        [pos[0] + radius, pos[1] + radius, pos[2] + radius],
                    );
                }
                crate::ballistics::BallisticEvent::ShockwaveHit { target_id, impulse, .. } => {
                    if let Some((rid, bone)) = decode_ragdoll_target(target_id) {
                        if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                            let at = active.ragdoll.bones[bone.index()].pos;
                            active.hit(bone, at, impulse, 0.0, false);
                        }
                    } else if let Some(idx) = self.list.iter().position(|b| b.id == target_id) {
                        self.wake_body_and_island(idx);
                        let b = &mut self.list[idx];
                        if b.inv_mass > 0.0 {
                            b.vel = add(b.vel, scale(impulse, b.inv_mass));
                            b.still = 0.0;
                            if let Some(live) = &mut b.live {
                                if live.rides() { live.impact_cool = live.impact_cool.max(0.5); }
                            }
                        }
                    }
                }
            }
        }

        if !chip_runs.is_empty() {
            chip_runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
            chip_runs.dedup_by_key(|r| (r.x0, r.y, r.z));
            self.change(chip_runs);
        }

        self.ballistic_targets_buf = proj_targets;
        self.shock_targets_buf = shock_targets;
        self.ballistic_events_buf = events;
    }

    pub(super) fn step(&mut self, h: f32, rest_budget: &mut usize) {
        self.stepping = true;
        #[cfg(test)]
        let mut lap = std::time::Instant::now();
        #[cfg(test)]
        let mut mark = |k: usize| { SPENT.with(|s| s.borrow_mut()[k] += lap.elapsed().as_secs_f64()); lap = std::time::Instant::now(); };
        // Propagate any external wake (direct `asleep = false`, `kick`, `drive`, `stir`, `shove`) to its entire island.
        self.solver_step = self.solver_step.wrapping_add(1);
        self.propagate_wakes();
        self.recent_contacts.retain(|_, ttl| {
            *ttl = ttl.saturating_sub(1);
            *ttl > 0
        });
        // What lives is moved by its motor; then what pulls and what touches.
        self.motors(h);
        self.knock_down(h);
        self.touches.clear();
        self.parted.clear();
        let water_active = self.sea_level.is_some() || self.water.wet() > 0 || self.water.flowing();
        let elec_active = !self.water.live_wires().is_empty();
        let thermal_plumes = if self.fire.burning() > 0 {
            self.fire.thermal_plumes()
        } else {
            Vec::new()
        };
        let mut sc = std::mem::take(&mut self.step_scratch);
        sc.found.clear();
        let found = &mut sc.found;
        let mut ploughed: Vec<[i32; 3]> = Vec::new();
        // What may still be torn this step, across every time through for what woke (`TORN`).
        // Each body's are an edit of their own (`torn_ends`): one edit round two cars far apart woke all that slept between.
        let (mut torn, mut torn_ends, mut tear_left): (Vec<[i32; 3]>, Vec<usize>, usize) = (Vec::new(), Vec::new(), TORN);
        let origin = self.origin;
        // Body against body via spatial broadphase (#166): eliminates O(N*M) scanning while preserving exact filters
        // (small against small, sleeping pairs, living hull checks, deterministic ordering).
        let is_big = |b: &Body| ((b.count >= SMALL || b.persist_sleep) && !b.lump) || b.live.is_some();
        self.rebuild_broadphase_hash();
        let mut pairs = std::mem::take(&mut self.pairs);
        self.broadphase.query_pairs(&mut pairs);
        // A sleeper that something awake touches wakes, with all that sleeps with it (sleep.rs), and has its turn in
        // this same step: its own pull, its touches on the world, and its touches on the rest of its island. So
        // the two that follow are gone through again for whatever the last time through woke (`turn`), until
        // nothing more wakes. Woken with no turn, a crate struck from above had nothing under it for that step and
        // was driven into the road, and the one on its roof into it (#335, #370).
        sc.turn_of.clear();
        sc.turn_of.extend(self.list.iter().map(|b| !b.asleep));
        let turn_of = &mut sc.turn_of;
        sc.tried_pair.clear();
        sc.tried_pair.resize(pairs.len(), false);
        let tried_pair = &mut sc.tried_pair;
        let slept = &mut sc.slept;
        const MAX_WAKE_PASSES: usize = 3;
        for wake_pass in 0..MAX_WAKE_PASSES {
        // (who sleeps as this time through begins: whoever of them is awake at its end was woken in it)
        slept.clear();
        slept.extend(self.list.iter().map(|b| b.asleep && !b.ghostly()));
        for i in 0..self.list.len() {
            let b = &mut self.list[i];
            // What sleeps is not stepped; and a ghost (living.rs) is where it is put, and meets bodies only.
            if !turn_of[i] || b.asleep || b.ghostly() {
                continue;
            }
            b.vel[1] -= G * h;
            b.spin = scale(b.spin, 1.0 - 0.4 * h);
            if water_active && b.inv_mass > 0.0 {
                let wpos = origin.told(b.pos);
                let buoy = self.water.compute_buoyancy(
                    wpos,
                    b.rot,
                    b.com,
                    b.size,
                    &b.cells,
                    b.vel,
                    b.spin,
                    self.sea_level,
                    b.enclosed_air(),
                );
                if buoy.submerged_cells > 0 {
                    b.vel = add(b.vel, scale(buoy.force, b.inv_mass * h));
                    let other_torque = sub(buoy.torque, buoy.rot_drag_torque);
                    let d_rot = b.turn_resist(scale(buoy.rot_drag_torque, h));
                    // Implicit Rayleigh damping factor p / (p + q) guarantees strict energy dissipation against
                    // the body's real inertia tensor even for slender beams or strided hollow shells (#334).
                    let p = -dot(b.spin, buoy.rot_drag_torque);
                    let q = dot(d_rot, buoy.rot_drag_torque);
                    let spin_drag = if p > 1e-12 && q > 0.0 && p.is_finite() && q.is_finite() {
                        scale(d_rot, p / (p + q))
                    } else {
                        [0.0; 3]
                    };
                    b.spin = add(b.spin, add(b.turn_resist(scale(other_torque, h)), spin_drag));
                    // Two-way hydrodynamic splash displacement when a moving body plunges into shallow water (#601).
                    if self.water.wet() > 0 && (b.vel[1] < -10.0 || dot(b.vel, b.vel) > 256.0) {
                        let disp = (buoy.submerged_cells as f32 * 0.025).clamp(0.15, 2.0);
                        let _ = self.water.displace(wpos[0], wpos[1], wpos[2], disp);
                    }
                }
            }
            // Thermal updraft impulse columns rising above blazing static fires (#601).
            // Never self-levitate a burning body off its own flames, and keep heavy grounded solids able to settle.
            if !thermal_plumes.is_empty()
                && !self.fire.alight.is_empty()
                && b.inv_mass > 0.0
                && !b.live.as_ref().is_some_and(|l| l.figure || l.ghost)
                && !self.fire.dynamic.iter().any(|bf| bf.body_id == b.id)
                && !(b.apart < 0.1 && b.count >= 16)
            {
                let wpos = origin.told(b.pos);
                let updraft = crate::fire::Fire::updraft_at(&thermal_plumes, wpos);
                if updraft[1] > 0.0 {
                    let mat_rho = weighs(b.stuff).max(0.15);
                    let size_factor = (16.0 / (b.count.max(4) as f32).cbrt()).clamp(0.15, 2.5);
                    let lift_scale = (0.55 / mat_rho).clamp(0.05, 2.2) * size_factor;
                    let mut acc = scale(updraft, lift_scale);
                    // Only very light foliage/small embers can exceed gravity; heavier solid debris feels bounded lift.
                    let max_ay = if b.stuff == LEAVES && b.count <= 24 { G * 1.6 } else { G * 0.35 };
                    if acc[1] > max_ay {
                        let s = max_ay / acc[1];
                        acc = scale(acc, s);
                    }
                    b.vel = add(b.vel, scale(acc, h));
                }
            }
            // Conductive shallow water & live wire electrical hazard stalling rolling vehicles (#601).
            if elec_active && b.live.as_ref().is_some_and(|l| l.rides()) {
                let wpos = origin.told(b.pos);
                let wheel_y = wpos[1] - b.com[1] - 1.5;
                let s_com = self.water.electricity_sample(wpos[0], wpos[1], wpos[2], self.sea_level);
                let s_wheel = self.water.electricity_sample(wpos[0], wheel_y, wpos[2], self.sea_level);
                let (charge, via_water, wire_id) = if s_wheel.0 >= s_com.0 { s_wheel } else { s_com };
                if charge > 0.15 {
                    let already_stalled = b.live.as_ref().is_some_and(|l| l.is_stalled());
                    if let Some(live) = b.live.as_mut() {
                        live.apply_electrical_shock(charge, 2.5);
                    }
                    if !already_stalled {
                        self.water.record_electric_arc(crate::water::ElectricArcEvent {
                            source_id: wire_id,
                            pos: [wpos[0], wheel_y.max(wpos[1] - b.com[1]), wpos[2]],
                            intensity: charge,
                            water_conducted: via_water,
                            target_body_id: b.id,
                        });
                    }
                }
            }

            b.age += h;
            b.apart += h;
            b.knock = 0.0;
            b.footing = [f32::MAX, f32::MIN, f32::MAX, f32::MIN];
            let (pos, rot) = (b.pos, b.rot);
            self.list[i].turned.clear();
            // Its points in what gives way to it (kinds.rs `gives_way`, leaves): how much they take, where they are,
            // and one of the cells, for the rustle's colour. A car fast enough tears what it goes through (`TEARS`).
            let (mut give, mut brushed, mut brush_at, mut brush_kind) = (0.0f32, 0u32, [0.0f32; 3], 0);
            let tears = self.list[i].live.as_ref().is_some_and(|live| live.rides() && !live.figure) && dot(self.list[i].vel, self.list[i].vel) > TEARS * TEARS;
            for k in 0..self.list[i].points.len() {
                let r = turn(rot, self.list[i].points[k]);
                self.list[i].turned.push(r);
                let p = add(pos, r);
                // The cell the point is in, counted as the point is (the way out of it is worked out so), and the
                // cell of the world that is.
                let cell = [p[0].floor() as i32, p[1].floor() as i32, p[2].floor() as i32];
                let at = origin.out(cell);
                self.tried += 1;
                if !self.ground.solid(at[0], at[1], at[2]) {
                    continue;
                }
                // Leaves are gone through, not touched (#1447): no push out of them, only the drag they make below.
                let gives = self.ground.yields(at[0], at[1], at[2]);
                if gives > 0.0 {
                    give += gives;
                    brushed += 1;
                    brush_at = add(brush_at, p);
                    if brush_kind == 0 {
                        brush_kind = self.ground.kind(at[0], at[1], at[2]);
                    }
                    // Torn round the point, not at it alone: a car's points are a few cells apart, and the hedge
                    // between them stood as a lattice of the car's shape.
                    if tears {
                        for d in 0..27 {
                            let c = [at[0] + d % 3 - 1, at[1] + d / 3 % 3 - 1, at[2] + d / 9 - 1];
                            if tear_left > 0 && self.ground.yields(c[0], c[1], c[2]) > 0.0 {
                                torn.push(c);
                                tear_left -= 1;
                            }
                        }
                    }
                    continue;
                }
                // A living thing that is told to go ploughs through loose rubble, from standing too: a car that broke a wall sat on the heap
                // with its belly caught on it, and could go neither on nor back.
                if self.list[i].live.as_ref().is_some_and(|live| live.going() && !live.figure) && ploughed.len() < 48 && rubble(self.ground.kind(at[0], at[1], at[2])) {
                    ploughed.push(at);
                    continue;
                }
                // What rides on feet goes up over the top of a step it meets low down, as a wheel would: pushed back
                // out of the riser's face, a car at 190 km/h that grazed one with a corner was stopped dead and broke.
                let rides = self.list[i].live.as_ref().is_some_and(|live| live.rides());
                if r[1] < 0.0 && rides && !self.ground.stops(at[0], at[1] + 1, at[2]) {
                    found.push((r, [0.0; 3], [0.0, 1.0, 0.0], (cell[1] + 1) as f32 - p[1]));
                    continue;
                }
                // Sloped voxel terrain (hills and ramps): use the continuous surface normal rather than a 90° riser
                // or a deeply-buried radial `unit(-r)` wedge pinch (#364).
                // A lamp or a sign that a car sweeps off its foot too (#1450): on a street of 10% its foot caught on the
                // next riser, spun it round as it stood and kept it on the bonnet for a second.
                if (rides || self.list[i].felled.is_some())
                    && let Some((n, deep)) = ride_slope_contact(p, cell, r, origin, &mut self.ground)
                {
                    // (Its foot, that is: what lies rolls on its sides.)
                    let r = if turn(rot, [0.0, 1.0, 0.0])[1] > 0.5 { self.list[i].on_its_line(r) } else { r };
                    found.push((r, [0.0; 3], n, deep));
                    continue;
                }
                if rides {
                    // A wall beside it (a kerb's face, a walkway, a building) drawn off the grid: its own face, not
                    // a riser of its staircase, so a graze scrapes and is not a head-on stop (#704).
                    if let Some((n, deep)) = ride_wall_contact(p, cell, r, origin, &mut self.ground) {
                        found.push((r, [0.0; 3], n, deep));
                        continue;
                    }
                }
                // Shut in deep: search up to 3 cells, then 4..=8 for fast vehicles; if still buried, push coherent
                // opposite velocity for moving vehicles so symmetric corners never pinch inward along Z (#364).
                let vel = self.list[i].vel;
                let ground = &mut self.ground;
                let out_of = if self.list[i].live.is_some() { r } else { [0.0; 3] };
                let (n, deep) = way_back(p, cell, out_of, |c| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) })
                    .or_else(|| rides.then(|| way_deep(p, cell, out_of, |c| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) })).flatten())
                    .unwrap_or_else(|| {
                        let fallback = if rides && dot(vel, vel) > 100.0 && dot(r, vel) > 0.0 {
                            unit(scale(vel, -1.0))
                        } else if rides {
                            let a = if r[0].abs() >= r[1].abs() && r[0].abs() >= r[2].abs() { 0 } else if r[1].abs() >= r[2].abs() { 1 } else { 2 };
                            let mut n = [0.0f32; 3];
                            n[a] = if r[a] > 0.0 { -1.0 } else { 1.0 };
                            n
                        } else {
                            unit(scale(r, -1.0))
                        };
                        (fallback, 1.0)
                    });
                found.push((r, [0.0; 3], n, deep));
            }
            self.held_off(i, found);
            if torn.len() > torn_ends.last().copied().unwrap_or(0) {
                torn_ends.push(torn.len());
            }
            let held = give / self.list[i].points.len().max(1) as f32;
            if let Some(live) = self.list[i].live.as_mut() {
                live.brush = held;
            }
            if brushed > 0 {
                // What gives way slows a body by the share of it that is in it: a brick in a crown falls at a third
                // of a metre a second for each unit of `gives_way`'s rate, a car with its nose in a hedge loses a little.
                let b = &mut self.list[i];
                let keep = (1.0 - held * h).max(0.0);
                b.vel = scale(b.vel, keep);
                b.spin = scale(b.spin, keep);
                // A rustle and a few leaves thrown, every `RUSTLE` seconds of its own while it moves through them.
                let fast = dot(b.vel, b.vel);
                if fast > 4.0 * 4.0 && (b.age / RUSTLE).floor() != ((b.age - h) / RUSTLE).floor() {
                    let c = origin.told(scale(brush_at, 1.0 / brushed as f32));
                    let amount = (brushed as f32 * fast.sqrt() / 60.0).clamp(1.0, 24.0) as u32;
                    self.record(DUST, &[c[0].to_bits(), c[1].to_bits(), c[2].to_bits(), brush_kind as u32, amount]);
                }
            }
            if !found.is_empty() {
                self.list[i].apart = 0.0;
            }
            keep(found, i, NONE, rot, &mut self.touches);
        }
        if !torn.is_empty() {
            let mut from = 0;
            for &end in &torn_ends {
                let one = &mut torn[from..end];
                one.sort_unstable();
                let runs: Vec<Run> = one.iter().enumerate().filter(|&(k, c)| k == 0 || one[k - 1] != *c).map(|(_, c)| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect();
                self.change(runs);
                from = end;
            }
            torn.clear();
            torn_ends.clear();
        }
        if !ploughed.is_empty() {
            ploughed.sort_unstable();
            ploughed.dedup();
            for c in ploughed.iter().step_by(6) {
                let kind = self.ground.kind(c[0], c[1], c[2]);
                self.record(DUST, &[(c[0] as f32 + 0.5).to_bits(), (c[1] as f32 + 0.5).to_bits(), (c[2] as f32 + 0.5).to_bits(), kind as u32, 6]);
            }
            self.change(ploughed.iter().map(|c| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect());
            ploughed.clear();
        }
        #[cfg(test)]
        mark(0);
        for (at, &(p, q)) in pairs.iter().enumerate() {
            if tried_pair[at] {
                continue;
            }
            let big_p = is_big(&self.list[p]);
            let big_q = is_big(&self.list[q]);
            // Small against small is not tried (`SMALL`): a lump lands on the world and on big things.
            if !big_p && !big_q {
                continue;
            }
            // Which of a pair is first: the big one if only one is big; of two big ones, the one with the lower id,
            // whatever their places in the list. Those change when another body is taken out of it, and with them
            // went which was first, the key its touches were kept under, and so the pushes kept for them.
            let (i, j) = if big_p && big_q { if self.list[p].id <= self.list[q].id { (p, q) } else { (q, p) } } else if big_p { (p, q) } else { (q, p) };
            // (a ghost waits where it is put: against a sleeper it is one more sleeper, struck or not)
            if (self.list[i].asleep || self.list[i].ghostly()) && (self.list[j].asleep || self.list[j].ghostly()) {
                continue;
            }
            tried_pair[at] = true;
            let (a, b) = (&self.list[i], &self.list[j]);
            // A detached panel/lump copied from a vehicle's own skin must not self-collide with its parent
            // or sibling hulk/chunks sharing the same root `skin_parent` (#584).
            if (b.lump && b.skin_parent != 0 && (b.skin_parent == a.id || b.skin_parent == a.skin_parent))
                || (a.lump && a.skin_parent != 0 && (a.skin_parent == b.id || a.skin_parent == b.skin_parent))
            {
                continue;
            }
            let apart = sub(b.pos, a.pos);
            let reach = a.radius + b.radius;
            if dot(apart, apart) > reach * reach {
                continue;
            }
            // Two rolling vehicles meet as whole hulls, parted one way (hull.rs): cell by cell a car in another's
            // hollow cabin touched nothing, and its shell was pushed the short way, into the cabin or up over the roof.
            // When a living vehicle (`hull`) meets a non-hulled living body (`figure` / `ghost`), collide against the
            // solid `Hull` OBB instead of hollow 1-cell walls so people cannot walk through doors/windows.
            let hull_a = a.live.as_ref().and_then(|live| live.hull.as_ref());
            let hull_b = b.live.as_ref().and_then(|live| live.hull.as_ref());
            let mut skip_cells = false;
            if let (Some(ha), Some(hb)) = (hull_a, hull_b) {
                self.paired += (a.points.len() + b.points.len()) as u32;
                if let Some((n, deep)) = hull::meet(a, ha, b, hb, found) {
                    self.parted.push((i, j, n, deep));
                }
                skip_cells = true;
            } else if let Some(ha) = hull_a {
                if b.live.is_some() {
                    self.paired += (a.points.len() + b.points.len()) as u32;
                    hull::meet_body(a, ha, b, true, found);
                    skip_cells = true;
                } else if b.felled.is_some() {
                    self.paired += b.points.len() as u32;
                    hull::meet_post(a, ha, b, true, found);
                    skip_cells = true;
                }
            } else if let Some(hb) = hull_b {
                if a.live.is_some() {
                    self.paired += (a.points.len() + b.points.len()) as u32;
                    hull::meet_body(b, hb, a, false, found);
                    skip_cells = true;
                } else if a.felled.is_some() {
                    self.paired += a.points.len() as u32;
                    hull::meet_post(b, hb, a, false, found);
                    skip_cells = true;
                }
            }
            for (one, other, flip) in [(i, j, false), (j, i, true)].into_iter().take(if skip_cells { 0 } else { 2 }) {
                let (a, b) = (&self.list[one], &self.list[other]);
                self.paired += a.points.len() as u32;
                // Precompute b's inverse rotation matrix (columns of b's rotation = rows of b^T) ONCE per pair
                // instead of doing a full quaternion rotation inside the inner point loop.
                let [qx, qy, qz, qw] = b.rot;
                let (xx, yy, zz) = (qx * qx, qy * qy, qz * qz);
                let (xy, xz, yz) = (qx * qy, qx * qz, qy * qz);
                let (wx, wy, wz) = (qw * qx, qw * qy, qw * qz);
                let r0 = [1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)];
                let r1 = [2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)];
                let r2 = [2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy)];
                let b_r2 = b.radius * b.radius;
                let (bsx, bsy, bsz) = (b.size[0] as f32, b.size[1] as f32, b.size[2] as f32);
                let (bcx, bcy, bcz) = (b.com[0], b.com[1], b.com[2]);
                let dpos = sub(a.pos, b.pos);
                for &ra in &a.turned {
                    let rb = [dpos[0] + ra[0], dpos[1] + ra[1], dpos[2] + ra[2]];
                    if rb[0] * rb[0] + rb[1] * rb[1] + rb[2] * rb[2] > b_r2 {
                        continue;
                    }
                    let qx_l = r0[0] * rb[0] + r0[1] * rb[1] + r0[2] * rb[2] + bcx;
                    if qx_l < 0.0 || qx_l >= bsx { continue; }
                    let qy_l = r1[0] * rb[0] + r1[1] * rb[1] + r1[2] * rb[2] + bcy;
                    if qy_l < 0.0 || qy_l >= bsy { continue; }
                    let qz_l = r2[0] * rb[0] + r2[1] * rb[1] + r2[2] * rb[2] + bcz;
                    if qz_l < 0.0 || qz_l >= bsz { continue; }
                    let cell = [qx_l as i32, qy_l as i32, qz_l as i32];
                    if b.cells[b.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] == 0 {
                        continue;
                    }
                    let q = [qx_l, qy_l, qz_l];
                    let (n, deep) = way_out(q, cell, |c| b.solid(c)).unwrap_or_else(|| (unit([r0[0] * rb[0] + r0[1] * rb[1] + r0[2] * rb[2], r1[0] * rb[0] + r1[1] * rb[1] + r1[2] * rb[2], r2[0] * rb[0] + r2[1] * rb[1] + r2[2] * rb[2]]), 1.0));
                    let n = turn(b.rot, n);
                    // Always told as: the first body of the pair is pushed along n.
                    if flip { found.push((rb, ra, scale(n, -1.0), deep)) } else { found.push((ra, rb, n, deep)) }
                }
            }
            if !found.is_empty() {
                let (id_a, id_b) = (self.list[i].id, self.list[j].id);
                let edge = if id_a < id_b { (id_a, id_b) } else { (id_b, id_a) };
                self.recent_contacts.insert(edge, CONTACT_TTL);
                // A lump on a body that does not live holds neither of the two up: each has touched something, for
                // whether it is at rest (`apart`, and `footing` below), only by the world and by what is not such a
                // pair. Lumps met none of these before #335. With every lump about a storey counted as its footing, a
                // storey that hung out past the wall under it was at rest there, and was put down in the air. And
                // with the body counted as the lump's, a lump that landed on a raft afloat, or on a crate that sleeps
                // where it lies, was at rest on it and was made cells of the world there, in the air over the water
                // or on the crate's roof; the raft, against those, was then at rest too, and was frozen at the
                // waterline. A lump lies on such a body as a body, and is put down when what is under it is the world.
                let loose = self.list[j].lump && self.list[i].live.is_none();
                for k in [i, j] {
                    if !loose {
                        self.list[k].apart = 0.0;
                    }
                    if self.list[k].asleep || self.list[k].island_id != 0 {
                        self.wake_body_and_island(k);
                    }
                }
            }
            keep(found, i, j, self.list[i].rot, &mut self.touches);
        }
        // Whoever that woke has its turn: moved by its motor if it lives, then as everything awake was above.
        // Bounded to `MAX_WAKE_PASSES` so a cascaded crash never stalls a substep; on the final pass, sync `live.was`
        // for any newly woken body so next step's delta-V accounting is clean without running an un-collided motor step.
        if wake_pass + 1 == MAX_WAKE_PASSES {
            for i in 0..self.list.len() {
                if slept[i] && !self.list[i].asleep {
                    let vel = self.list[i].vel;
                    if let Some(live) = &mut self.list[i].live {
                        live.was = vel;
                    }
                }
            }
            break;
        }
        let mut woke = false;
        for i in 0..self.list.len() {
            turn_of[i] = slept[i] && !self.list[i].asleep;
            if turn_of[i] {
                woke = true;
                self.motor_of(i, h);
            }
        }
        if !woke {
            break;
        }
        }
        self.pairs = pairs;
        #[cfg(test)]
        mark(1);
        // What each body stands on: the stretch its touches cover.
        for t in &self.touches {
            let loose = t.b != NONE && self.list[t.b].lump && self.list[t.a].live.is_none();
            for (who, r) in [(t.a, t.ra), (t.b, t.rb)] {
                if who != NONE && !loose {
                    let f = &mut self.list[who].footing;
                    *f = [f[0].min(r[0]), f[1].max(r[0]), f[2].min(r[2]), f[3].max(r[2])];
                }
            }
        }
        self.holds();
        // Each touch stops what is closing and rubs against what is sliding, a few times over. How hard each touch
        // is to push along its own way and the two ways across it is worked out once: nothing turns while the pushes
        // are shared out, and worked out at every push it was half of all the solver did.
        // For each touch: the three ways, how hard each is to push, and the spin a push of one along each gives its
        // two bodies.
        // Legs handle figures' traction (0.03 body friction); tyres handle rolling vehicles' traction.
        // Metal bodywork glances at 0.24, while masonry/debris keeps 0.7.
        for b in &mut self.list {
            if let Some(live) = &mut b.live {
                live.given = [0.0; 3];
            }
        }
        let person = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.figure);
        let rides = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.rides());
        sc.vehicles.clear();
        sc.vehicles.extend(self.touches.iter().map(|t| rides(t.a) || rides(t.b)));
        let vehicles = &sc.vehicles;
        // Hull against hull (hull.rs): what each of the two loses to the other is kept, for what breaks it below.
        let hulled = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.hull.is_some());
        sc.hulls.clear();
        sc.hulls.extend(self.touches.iter().map(|t| hulled(t.a) && hulled(t.b)));
        let hulls = &sc.hulls;
        sc.rubs.clear();
        sc.rubs.extend(self.touches.iter().enumerate().map(|(i, t)|
            if person(t.a) || person(t.b) { 0.03 } else if vehicles[i] { 0.24 } else { 0.7 }));
        let rubs = &sc.rubs;
        // Store approach speeds before any contact is solved. Otherwise earlier points hide the hit from later ones.
        for t in &mut self.touches {
            let va = self.list[t.a].speed_at(t.ra);
            let vb = if t.b == NONE { [0.0; 3] } else { self.list[t.b].speed_at(t.rb) };
            t.closing = dot(sub(va, vb), t.n);
        }
        // How fast each touch is to leave its two parting: a tenth of how fast vehicles met, an eighth for what
        // does not live, of what met hard. Worked out here, once, from how they met: worked out in each round from
        // what closing was left, the round after took the bounce back, and a shot landed dead (#335). Nothing for a
        // touch of someone's body or anything else on legs: their legs take a landing up, and with an eighth
        // of it given back as well one who fell ten metres left the ground half as fast again.
        let lives = |i: usize| i != NONE && self.list[i].live.is_some();
        sc.rebounds.clear();
        sc.rebounds.extend(self.touches.iter().zip(vehicles).map(|(t, &vehicle)|
            if vehicle { if t.closing < -50.0 { -t.closing * 0.1 } else { 0.0 } } else if lives(t.a) || lives(t.b) { 0.0 } else if t.closing < -40.0 { -t.closing * 0.12 } else { 0.0 }));
        let rebounds = &sc.rebounds;
        sc.ways.clear();
        sc.ways.extend(self.touches.iter().map(|t| {
            let across = if t.n[1].abs() < 0.9 { unit(cross(t.n, [0.0, 1.0, 0.0])) } else { unit(cross(t.n, [1.0, 0.0, 0.0])) };
            let ds = [t.n, across, cross(t.n, across)];
            let spins_a = ds.map(|d| self.list[t.a].turn_resist(cross(t.ra, d)));
            let spins_b = if t.b == NONE { [[0.0; 3]; 3] } else { ds.map(|d| self.list[t.b].turn_resist(cross(t.rb, d))) };
            let weights = [0, 1, 2].map(|k| {
                let mut w = self.list[t.a].inv_mass + dot(cross(spins_a[k], t.ra), ds[k]);
                if t.b != NONE {
                    w += self.list[t.b].inv_mass + dot(cross(spins_b[k], t.rb), ds[k]);
                }
                w
            });
            (ds, weights, spins_a, spins_b)
        }));
        let ways = &sc.ways;
        // Warm-start persistent resting rigid contacts from `solver::ManifoldCache` (#166). A key is loaded once a
        // step: where a corner of each of a pair's two bodies is at one place, both touches have the one key, and
        // loaded for each the push of the step before went in twice over.
        sc.manifold_keys.clear();
        let manifold_keys = &mut sc.manifold_keys;
        let has_cache = !self.manifold_cache.is_empty();
        for (t_idx, t) in self.touches.iter_mut().enumerate() {
            let live_a = self.list[t.a].live.as_ref();
            let live_b = if t.b != NONE { self.list[t.b].live.as_ref() } else { None };
            let eligible = live_a.is_none() && live_b.is_none();
            if !eligible {
                manifold_keys.push(None);
                continue;
            }
            let id_a = self.list[t.a].id;
            let id_b = if t.b == NONE { crate::solver::WORLD_BODY_ID } else { self.list[t.b].id };
            let local_ra = back(self.list[t.a].rot, t.ra);
            let key = crate::solver::ManifoldKey::new(id_a, id_b, contact_feature_key(local_ra, t.n));
            manifold_keys.push(Some(key));
            if has_cache && t.closing > -40.0 {
                if let Some(cached) = self.manifold_cache.warm(key, self.solver_step) {
                    let s = crate::solver::DEFAULT_WARM_START_SCALE;
                    let jn = (cached.jn * s).max(0.0);
                    let (ds, _, spins_a, spins_b) = &ways[t_idx];
                    let jt_world = add(scale(cached.t1, cached.jt1), scale(cached.t2, cached.jt2));
                    let max_f = rubs[t_idx] * jn;
                    let (mut jt1, mut jt2) = (dot(jt_world, ds[1]) * s, dot(jt_world, ds[2]) * s);
                    let long = (jt1 * jt1 + jt2 * jt2).sqrt();
                    if long > max_f {
                        (jt1, jt2) = (jt1 * max_f / long, jt2 * max_f / long);
                    }
                    t.pushed = jn;
                    t.rubbed = [jt1, jt2];
                    let (a, b) = (t.a, t.b);
                    for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                        if by == 0.0 {
                            continue;
                        }
                        self.list[a].vel = add(self.list[a].vel, scale(ds[k], by * self.list[a].inv_mass));
                        self.list[a].spin = add(self.list[a].spin, scale(spins_a[k], by));
                        if b != NONE {
                            self.list[b].vel = sub(self.list[b].vel, scale(ds[k], by * self.list[b].inv_mass));
                            self.list[b].spin = sub(self.list[b].spin, scale(spins_b[k], by));
                        }
                    }
                }
            }
        }
        for _ in 0..ROUNDS {
            for t in 0..self.touches.len() {
                Self::push_touch(&mut self.list, &mut self.touches[t], &ways[t], rubs[t], rebounds[t], hulls[t]);
            }
        }
        // Vehicles that met are pushed on until the pushes settle. Eight rounds do not settle a car between two
        // others: stopped there, what was left over was a turn, a car struck square from behind went on four
        // degrees off its line, and which way hung on the order its touches were pushed in (#335).
        //
        // Pushed on with them is every touch of their pile: of whatever touches one of them, and whatever touches
        // that, the world's touches on each among them. (Pushed on without those, a crate between a struck car and a
        // wall was driven on by the car round after round with nothing of the wall's to stop it, and was left going
        // into the wall as fast as the car.) And no more pushes than `pile_work` in a step, in whole rounds: a
        // pile too big for one round more is left as the eight rounds left it.
        if hulls.iter().any(|&h| h) {
            let (mut piled, mut again) = (std::mem::take(&mut self.piled), std::mem::take(&mut self.again));
            piled.clear();
            piled.resize(self.list.len(), false);
            for (t, _) in self.touches.iter().zip(hulls).filter(|(_, h)| **h) {
                (piled[t.a], piled[t.b]) = (true, true);
            }
            // Asked again while another body is found to be of a pile: what touches a body of one is of it.
            let mut more = true;
            while more {
                more = false;
                for t in &self.touches {
                    if t.b != NONE && piled[t.a] != piled[t.b] {
                        (piled[t.a], piled[t.b], more) = (true, true, true);
                    }
                }
            }
            again.clear();
            again.extend((0..self.touches.len() as u32).filter(|&t| piled[self.touches[t as usize].a]));
            let rounds = PILE_ROUNDS.min(self.pile_work / again.len().max(1));
            #[cfg(test)]
            let mut ran = 0.0;
            for _ in 0..rounds {
                let mut most = 0.0f32;
                for &t in &again {
                    let t = t as usize;
                    most = most.max(Self::push_touch(&mut self.list, &mut self.touches[t], &ways[t], rubs[t], rebounds[t], hulls[t]));
                }
                #[cfg(test)]
                { ran += 1.0; }
                if most < SETTLED {
                    break;
                }
            }
            #[cfg(test)]
            SPENT.with(|s| { let mut s = s.borrow_mut(); (s[7], s[8], s[9], s[10]) = (s[7] + ran, s[8].max(ran), s[9] + 1.0, s[10].max(ran * again.len() as f64)); });
            (self.piled, self.again) = (piled, again);
        }
        for b in &mut self.list {
            b.touched = 0;
        }
        // How many touches each had, kept for what is told of the living (`tell_live`): by then the list has been
        // shuffled by what broke and what came to rest, and a touch's bodies are no longer where it says.
        for t in &self.touches {
            self.list[t.a].touched += 1;
            if t.b != NONE {
                self.list[t.b].touched += 1;
            }
        }
        // Persist solved contact impulses into `solver::ManifoldCache` and evict stale contacts.
        for (t_idx, &key_opt) in manifold_keys.iter().enumerate() {
            if let Some(key) = key_opt {
                let t = &self.touches[t_idx];
                if t.pushed > 0.0 {
                    let (ds, _, _, _) = &ways[t_idx];
                    self.manifold_cache.store(
                        key,
                        crate::solver::CachedImpulse {
                            jn: t.pushed,
                            jt1: t.rubbed[0],
                            jt2: t.rubbed[1],
                            t1: ds[1],
                            t2: ds[2],
                            last_step: self.solver_step,
                        },
                    );
                }
            }
        }
        if !self.manifold_cache.is_empty() {
            self.manifold_cache.evict_stale(self.solver_step);
        }
        #[cfg(test)]
        mark(2);
        #[cfg(test)]
        SPENT.with(|s| s.borrow_mut()[6] += self.touches.len() as f64);
        // Pair by pair, and for each pair face by face (the touches that push one way, `keep`):
        //
        // - What overlaps is eased apart, without that becoming speed: once for a face, by the deepest of its
        //   touches. Each touch eased for itself, a small box that landed on eight or sixteen of them was lifted that
        //   many times as far as it was in, and stood in the air over the road (#335).
        // - The hardest knock each body took, as a change of speed: the push of a face in all, over how many places
        //   carry it (`Body::carried`): a blow on one corner is hard, and the same blow spread over a face is not.
        //   (Read touch by touch in each round, as it was, the knock was the first round's, before the rounds after
        //   shared that push out and took back a bounce that was not kept: more than the blow. And shared among
        //   however many touches the face had kept, sixteen of them, a block that landed flat never broke.)
        let mut from = 0;
        let of = &mut sc.of;
        of.clear();
        while from < self.touches.len() {
            let (a, b) = (self.touches[from].a, self.touches[from].b);
            // For each face: its way (that of its deepest touch), how far it is eased, its push in all, and how deep
            // the deepest of its touches that pushed is.
            let mut faces = [([0.0f32; 3], 0.0f32, 0.0f32, f32::MIN); FACES];
            let mut count = 0;
            let mut to = from;
            of.clear();
            while to < self.touches.len() && self.touches[to].a == a && self.touches[to].b == b {
                let t = &self.touches[to];
                to += 1;
                let is_live = self.list[a].live.is_some() || (b != NONE && self.list[b].live.is_some());
                let max_ease = if is_live && t.depth > 1.0 { 1.5 } else { 0.3 };
                let ease = ((t.depth - 0.05) * 0.2).clamp(0.0, max_ease);
                let mut face = faces[..count].iter().position(|f| dot(f.0, t.n) >= 0.8);
                if face.is_none() && count == FACES {
                    face = (0..FACES).max_by(|&x, &y| dot(faces[x].0, t.n).total_cmp(&dot(faces[y].0, t.n)));
                }
                let k = face.unwrap_or_else(|| { faces[count].0 = t.n; count += 1; count - 1 });
                if ease > faces[k].1 {
                    (faces[k].0, faces[k].1) = (t.n, ease);
                }
                faces[k].2 += t.pushed;
                if t.pushed > 0.0 {
                    faces[k].3 = faces[k].3.max(t.depth);
                }
                of.push(k as u8);
            }
            for (k, &(n, ease, pushed, deepest)) in faces[..count].iter().enumerate() {
                // Of the face's touches, those that pushed and are in at least half as far as the deepest of them:
                // where the blow fell. (One that came down on an edge is by the end of the step in a little way
                // along the faces either side of it too. And one that lay on the road and was struck down on one
                // corner has the rest of its touches there yet, pushing nothing: counted, they made a blow on a
                // corner one spread over the whole face, and brick knocked at 52 cells a second was whole.)
                let struck = self.touches[from..to].iter().zip(of.iter()).filter(|(t, f)| **f == k as u8 && t.pushed > 0.0 && t.depth >= deepest * 0.5);
                for (who, second) in [(a, false), (b, true)] {
                    // Only what does not live breaks by its knock (what lives, by the speed it lost), and nothing
                    // by less than the weakest stuff takes.
                    if who == NONE || self.list[who].live.is_some() || pushed * self.list[who].inv_mass < FAINT {
                        continue;
                    }
                    let body = &self.list[who];
                    let carried = body.carried(n, struck.clone().map(|(t, _)| if second { t.rb } else { t.ra }));
                    self.list[who].knock = self.list[who].knock.max(pushed * self.list[who].inv_mass / carried);
                }
                if ease <= 0.0 {
                    continue;
                }
                if b == NONE {
                    self.list[a].pos = add(self.list[a].pos, scale(n, ease));
                } else {
                    // A ghost stays where it is put: the other body is eased out of it all the way.
                    let still = |b: &Body| b.live.as_ref().is_some_and(|live| live.ghost);
                    let (ma, mb) = (if still(&self.list[a]) { 0.0 } else { self.list[a].inv_mass }, if still(&self.list[b]) { 0.0 } else { self.list[b].inv_mass });
                    if ma + mb == 0.0 {
                        continue;
                    }
                    self.list[a].pos = add(self.list[a].pos, scale(n, ease * ma / (ma + mb)));
                    self.list[b].pos = sub(self.list[b].pos, scale(n, ease * mb / (ma + mb)));
                }
            }
            from = to;
        }
        self.step_scratch = sc;
        let still = |b: &Body| b.live.as_ref().is_some_and(|live| live.ghost);
        for &(a, b, n, deep) in &self.parted {
            let (ma, mb) = (if still(&self.list[a]) { 0.0 } else { self.list[a].inv_mass }, if still(&self.list[b]) { 0.0 } else { self.list[b].inv_mass });
            if ma + mb <= 0.0 {
                continue;
            }
            let ease = hull::ease(deep);
            self.list[a].pos = add(self.list[a].pos, scale(n, ease * ma / (ma + mb)));
            self.list[b].pos = sub(self.list[b].pos, scale(n, ease * mb / (ma + mb)));
        }
        // Check parked/sleeping vehicles standing in newly energized floodwater so they stall on contact (#601).
        if elec_active {
            for b in &mut self.list {
                if !b.asleep || !b.live.as_ref().is_some_and(|l| l.rides()) {
                    continue;
                }
                let wpos = origin.told(b.pos);
                let wheel_y = wpos[1] - b.com[1] - 1.5;
                let s_com = self.water.electricity_sample(wpos[0], wpos[1], wpos[2], self.sea_level);
                let s_wheel = self.water.electricity_sample(wpos[0], wheel_y, wpos[2], self.sea_level);
                let (charge, via_water, wire_id) = if s_wheel.0 >= s_com.0 { s_wheel } else { s_com };
                if charge > 0.15 {
                    let already_stalled = b.live.as_ref().is_some_and(|l| l.is_stalled());
                    if let Some(live) = b.live.as_mut() {
                        live.apply_electrical_shock(charge, 2.5);
                    }
                    if !already_stalled {
                        self.water.record_electric_arc(crate::water::ElectricArcEvent {
                            source_id: wire_id,
                            pos: [wpos[0], wheel_y.max(wpos[1] - b.com[1]), wpos[2]],
                            intensity: charge,
                            water_conducted: via_water,
                            target_body_id: b.id,
                        });
                    }
                }
            }
        }
        // Upper-floor impact pancaking / crush propagation on colliding heavy detached chunks (#601).
        for t in &self.touches {
            if t.b == NONE || t.closing > -20.0 || t.n[1].abs() < 0.55 {
                continue;
            }
            let (a, b) = (&self.list[t.a], &self.list[t.b]);
            if a.live.is_some() || b.live.is_some() {
                continue;
            }
            let (upper_idx, lower_idx) = if a.pos[1] >= b.pos[1] { (t.a, t.b) } else { (t.b, t.a) };
            let (upper, lower) = (&self.list[upper_idx], &self.list[lower_idx]);
            if upper.count < 32 || lower.count < 24 || upper.inv_mass <= 0.0 {
                continue;
            }
            let dec = crate::support::evaluate_chunk_pancake(
                1.0 / upper.inv_mass,
                -t.closing,
                if lower.inv_mass > 0.0 { 1.0 / lower.inv_mass } else { 1.0 },
                lower.stuff,
                lower.count,
            );
            if dec.should_crush {
                let target_id = self.list[lower_idx].id;
                let target_pos = origin.cell(self.list[lower_idx].pos);
                let target_cells = self.list[lower_idx].count;
                self.list[lower_idx].knock = self.list[lower_idx].knock.max(dec.knock_boost);
                if self.pancake_events.len() < 64
                    && !self.pancake_events.iter().any(|e| e.target_body_id == target_id)
                {
                    self.pancake_events.push(PancakeEvent {
                        pos: target_pos,
                        stages: 1,
                        crushed_cells: target_cells,
                        target_body_id: target_id,
                    });
                }
            }
        }
        // What met hard enough to be told of (living.rs), before anything of it is broken.
        let met = self.meetings();
        // Where a big body struck the standing world hardest, the world breaks too: one such place a step, a few a second.
        self.since_crush += h;
        let crush_gap = if self.list.len() > 120 { 0.25 } else { 0.12 };
        if self.since_crush > crush_gap && self.list.len() < self.body_limit() {
            let mut worst: Option<([i32; 3], f32, u32, Option<(V, V)>, bool, bool, f32)> = None;
            for t in &self.touches {
                let body = &self.list[t.a];
                // A living thing may stand on a pavement for an hour: its weight alone breaks nothing, only a blow.
                let vehicle = body.live.as_ref().is_some_and(|live| live.rides());
                if vehicle && (self.since_crush < 0.32 || t.closing >= -35.0) { continue; }
                // A vehicle that glances off a wall scrapes it (`GLANCE_SIN`, #704): masonry and steel are not broken so.
                let glances = vehicle && body.live.as_ref().is_some_and(|live| {
                    let met = add(live.was, cross(body.spin, t.ra));
                    -t.closing < GLANCE_SIN * dot(met, met).sqrt()
                });
                if t.b == NONE && body.count >= 60 && !(body.lump && body.broken > 0) && t.pushed > HARD && body.live.as_ref().is_none_or(|live| t.closing < -15.0 && !live.figure) && worst.as_ref().is_none_or(|w| t.pushed > w.1) {
                    let p = sub(add(body.pos, t.ra), scale(t.n, 0.5));
                    worst = Some((origin.cell(p), t.pushed, body.id, body.live.is_some().then_some((add(body.pos, t.ra), t.n)), vehicle || body.lump || body.broken > 0, glances, if vehicle { 0.0 } else { 0.5 * t.pushed * t.closing.abs() }));
                }
            }
            // The ground and loose rubble itself are not broken by what lands on it: only intact built structure.
            if let Some((at, push, id, live, fragments, glances, energy)) = worst {
                // A living thing goes fast and what it hits may be thin: the cell it met is looked for.
                let at = live.and_then(|(p, n)| self.met(p, n)).unwrap_or(at);
                let hit_k = self.ground.kind(at[0], at[1], at[2]);
                let hard = matches!(material(hit_k), CONCRETE | BRICK | crate::kinds::STEEL);
                // A fallen lamp's mast breaks a window, never the pavement it lands on.
                let glances = glances || self.list.iter().any(|b| b.id == id && b.felled.is_some());
                // What had not the energy to take a lamp or a pole down leaves it standing, and what is round its foot: a
                // blow there empties the cells about it, and the pole went with the garden wall, or fell to a car's own
                // broken bonnet. A car itself has had its turn (`knock_down`).
                let stands = self.by_a_thing(at, energy);
                if !stands && !rubble(hit_k) && !matches!(material(hit_k), 0 | EARTH | ROCK | GRASS | SAND | WATER | ASPHALT) && !(glances && hard) {
                    self.since_crush = 0.0;
                    self.crushes += 1;
                    self.broke(id, met);
                    self.crush(at, push, fragments);
                }
            }
        }
        #[cfg(test)]
        mark(3);
        // What was knocked harder than it can take breaks where it is.
        // Defer `shatter()` until after the pass so phone-cap retirement (`self.list.remove(idx)`) cannot shift
        // unvisited bodies at `i..` left past `i` and skip their `crumple()`, `live.jolt`, or breaking (#477).
        // The hardest each rolling vehicle closed on what it met in this step, along that thing's face (cells a
        // second): what its blow is judged by (`judge`), so a wall grazed at speed is the scrape it is (#704).
        let mut closed: Vec<(usize, f32)> = Vec::new();
        for t in &self.touches {
            for k in [t.a, t.b] {
                if k == NONE || !self.list[k].live.as_ref().is_some_and(|live| live.rides()) {
                    continue;
                }
                match closed.iter_mut().find(|c| c.0 == k) {
                    Some(c) => c.1 = c.1.max(-t.closing),
                    None => closed.push((k, -t.closing)),
                }
            }
        }
        let mut i = 0;
        let mut shattered: Vec<Body> = Vec::new();
        while i < self.list.len() {
            let b = &mut self.list[i];
            // Living damage uses total delta-V: a chassis shares its blow across many contact points.
            // Rolling bodies spend their crumple reserve; other motors retain their original threshold.
            let (knock, takes) = match &b.live {
                // A lamp or a pole that was knocked down bends at the worst, and stays whole.
                None if b.felled.is_some() => (0.0, 1.0),
                None => (b.knock, breaks_at(b.stuff) * (1.0 + b.broken as f32)),
                // Bodywork gives against bodywork: of what another vehicle's hull took from it, `hull::YIELDS` is not counted.
                Some(live) => {
                    let lost = sub(sub(b.vel, live.was), scale(live.given, hull::YIELDS));
                    let lost = dot(lost, lost).sqrt();
                    // A rolling vehicle's blow is the speed it closed on what it met along its face, never more than
                    // it lost: what was rubbed off along a wall it scraped is no blow (`BLOW_BOUNCE`).
                    let blow = match closed.iter().find(|c| c.0 == i) {
                        Some(&(_, c)) if live.rides() => lost.min(c.max(0.0) * BLOW_BOUNCE),
                        _ => lost,
                    };
                    (if live.hurt { f32::MAX } else { blow }, live.tough)
                }
            };
            #[cfg(test)]
            if b.live.as_ref().is_some_and(|l| l.rides()) && knock > 30.0 && std::env::var_os("CRASH_TRACE").is_some() {
                let closing = self.touches.iter().filter(|t| t.a == i || t.b == i).map(|t| -t.closing).fold(0.0, f32::max);
                eprintln!("impact id={} knock={knock:.6} closing={closing:.6}", b.id);
            }
            let fails = if b.live.as_ref().is_some_and(|live| live.rides() && !live.hurt) {
                b.crumple(knock, takes)
            } else { knock > takes };
            if let Some(live) = &mut b.live {
                live.jolt = live.jolt.max(knock);
            }
            // A kept vehicle (a racer's car, #704) is spared and marked wrecked: the page puts it back on the course.
            let fails = match &mut b.live {
                Some(live) if fails && live.keep => { live.wrecked = true; false }
                _ => fails,
            };
            let b = &self.list[i];
            if b.count >= WHOLE && !b.asleep && fails && !b.live.as_ref().is_some_and(|live| live.figure) {
                let whole = self.take_out(i, false);
                self.broke(whole.id, met);
                shattered.push(whole);
            } else {
                i += 1;
            }
        }
        for whole in shattered {
            self.shatter(whole);
        }
        #[cfg(test)]
        mark(4);
        // Solve 6-DOF joints, contraption sensors/thrusters, and breakable XPBD cables (`joints.rs`, #166, #601).
        let joint_cfg = crate::joints::SolverConfig::default();
        let mut joint_bodies = std::mem::take(&mut self.joint_bodies_buf);
        joint_bodies.clear();
        let has_joints_work = self.joints.active_count() > 0
            || !self.joints.thrusters().is_empty()
            || !self.joints.sensors().is_empty()
            || !self.joints.cables().is_empty();
        if has_joints_work {
            self.invalidate_joint_world_anchors();
            let mut ref_ids: Vec<u32> = Vec::new();
            for j in self.joints.joints() {
                if j.broken {
                    continue;
                }
                if j.body_a != 0 && !ref_ids.contains(&j.body_a) {
                    ref_ids.push(j.body_a);
                }
                if j.body_b != 0 && !ref_ids.contains(&j.body_b) {
                    ref_ids.push(j.body_b);
                }
            }
            for t in self.joints.thrusters() {
                if t.active && t.body_id != 0 && !ref_ids.contains(&t.body_id) {
                    ref_ids.push(t.body_id);
                }
            }
            for s in self.joints.sensors() {
                if s.body_id != 0 && !ref_ids.contains(&s.body_id) {
                    ref_ids.push(s.body_id);
                }
            }
            for c in self.joints.cables() {
                for n in &c.nodes {
                    if n.attached_body != 0 && !ref_ids.contains(&n.attached_body) {
                        ref_ids.push(n.attached_body);
                    }
                }
            }
            for &bid in &ref_ids {
                if let Some(b) = self.list.iter().find(|b| b.id == bid) {
                    joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                        b.id,
                        b.pos,
                        b.rot,
                        b.vel,
                        b.spin,
                        b.inv_mass,
                        b.inv_inertia,
                        b.asleep,
                    ));
                }
            }
            if !self.joints.sensors().is_empty() && !joint_bodies.is_empty() {
                let ground = &mut self.ground;
                let _ = self.joints.evaluate_sensors(&joint_bodies, |ray_o, ray_d, max_r| {
                    let steps = (max_r * 2.0).ceil().clamp(1.0, 256.0) as i32;
                    for k in 1..=steps {
                        let s = (k as f32 * 0.5).min(max_r);
                        let c = origin.cell(add(ray_o, scale(ray_d, s)));
                        if ground.solid(c[0], c[1], c[2]) {
                            return Some(s);
                        }
                    }
                    None
                });
            }
            if !self.joints.thrusters().is_empty() && !joint_bodies.is_empty() {
                let _ = self.joints.step_thrusters(&mut joint_bodies, h);
            }
            let mut events: Vec<crate::joints::JointEvent> = Vec::new();
            if !joint_bodies.is_empty() && self.joints.active_count() > 0 {
                events = self.joints.solve_velocities(&mut joint_bodies, h, &joint_cfg);
            }
            if !self.joints.cables().is_empty() {
                // Allow speeding vehicles & falling debris to snag and tension overhead cables.
                for b in &self.list {
                    if b.asleep || b.ghostly() || b.live.as_ref().is_some_and(|l| l.figure) {
                        continue;
                    }
                    if dot(b.vel, b.vel) < 4.0 {
                        continue;
                    }
                    for chain in self.joints.cables_mut() {
                        chain.collide_sphere(b.pos, b.radius, b.vel);
                    }
                }
                let snapped_cables = self.joints.step_cables(&mut joint_bodies, [0.0, -G, 0.0], h, 4);
                let spark_kind = crate::kinds::kind(crate::kinds::LAMP, crate::kinds::WHITE) as u32;
                for ev in snapped_cables {
                    let wpos = origin.told(ev.pos);
                    if self.cable_snaps.len() < 64 {
                        self.cable_snaps.push(crate::joints::CableSnapEvent {
                            pos: wpos,
                            ..ev
                        });
                    }
                    if ev.energized {
                        self.record(DUST, &[wpos[0].to_bits(), wpos[1].to_bits(), wpos[2].to_bits(), spark_kind, 6]);
                        if let Some(chain) = self.joints.cables().iter().find(|c| c.id == ev.chain_id) {
                            let voltage = chain.voltage.max(600.0);
                            for seg in &chain.segments {
                                if !seg.snapped {
                                    continue;
                                }
                                for tip_idx in [seg.a, seg.b] {
                                    if let Some(node) = chain.nodes.get(tip_idx) {
                                        if node.inv_mass > 0.0
                                            && !self.cable_live_wires.iter().any(|&(cid, nidx, _)| cid == ev.chain_id && nidx == tip_idx)
                                        {
                                            let wid = self.water.add_live_wire(origin.told(node.pos), voltage, 4.5);
                                            if wid != 0 {
                                                self.cable_live_wires.push((ev.chain_id, tip_idx, wid));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // Keep snapped live wire tips synced with swinging XPBD cable endpoints.
                let mut keep_wires: Vec<(u32, usize, u32)> = Vec::with_capacity(self.cable_live_wires.len());
                for &(cid, nidx, wid) in &self.cable_live_wires {
                    if let Some(chain) = self.joints.cables().iter().find(|c| c.id == cid) {
                        if let Some(node) = chain.nodes.get(nidx) {
                            self.water.update_live_wire(wid, origin.told(node.pos), true);
                            keep_wires.push((cid, nidx, wid));
                        } else {
                            self.water.remove_live_wire(wid);
                        }
                    } else {
                        self.water.remove_live_wire(wid);
                    }
                }
                self.cable_live_wires = keep_wires;
            }
            if !joint_bodies.is_empty() {
                let mut woken_ids: Vec<u32> = Vec::new();
                for sb in &joint_bodies {
                    if let Some(b) = self.list.iter_mut().find(|b| b.id == sb.id) {
                        let woke = b.asleep && !sb.asleep;
                        b.vel = sb.vel;
                        b.spin = sb.spin;
                        if woke {
                            woken_ids.push(b.id);
                        }
                    }
                }
                for bid in woken_ids {
                    self.wake_body_id(bid);
                }
                if !events.is_empty() {
                    let broken_ids: Vec<u32> = events
                        .iter()
                        .map(|&crate::joints::JointEvent::Broken { id, .. }| id)
                        .collect();
                    self.wake_joint_bodies(&broken_ids);
                }
            }
        }
        // On they go; what has lain still long enough is cells again.
        let mut i = 0;
        while i < self.list.len() {
            let b = &mut self.list[i];
            if b.asleep {
                i += 1;
                continue;
            }
            // A ghost that was struck does not go anywhere: what the blow would have done to it is told, for whoever
            // moves the body it stands for, and it waits where it was put.
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                let (id, took) = (b.id, b.vel);
                b.lie_as_a_ghost();
                if dot(took, took) > 0.01 {
                    self.record(TOOK, &[id, took[0].to_bits(), took[1].to_bits(), took[2].to_bits()]);
                }
                i += 1;
                continue;
            }
            b.pos = add(b.pos, scale(b.vel, h));
            let w = b.spin;
            let q = b.rot;
            let dq = [
                0.5 * h * (w[0] * q[3] + w[1] * q[2] - w[2] * q[1]),
                0.5 * h * (w[1] * q[3] + w[2] * q[0] - w[0] * q[2]),
                0.5 * h * (w[2] * q[3] + w[0] * q[1] - w[1] * q[0]),
                0.5 * h * (-w[0] * q[0] - w[1] * q[1] - w[2] * q[2]),
            ];
            let q = [q[0] + dq[0], q[1] + dq[1], q[2] + dq[2], q[3] + dq[3]];
            let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
            b.rot = if l > 1e-8 && l.is_finite() {
                let inv = 1.0 / l;
                [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
            } else {
                [0.0, 0.0, 0.0, 1.0]
            };
            // What it has counted towards being at rest; `settle` decides what becomes of it (sleep.rs).
            b.tally(h);
            i += 1;
        }
        // Post-integration XPBD position projection & zero-bias velocity relaxation for active joints.
        if !joint_bodies.is_empty() && self.joints.active_count() > 0 {
            for sb in &mut joint_bodies {
                if let Some(b) = self.list.iter().find(|b| b.id == sb.id) {
                    sb.pos = b.pos;
                    sb.rot = b.rot;
                    sb.vel = b.vel;
                    sb.spin = b.spin;
                    sb.asleep = b.asleep;
                    sb.refresh_world_inertia(b.inv_inertia);
                }
            }
            // A plastic weld that gave this step holds where it bent before positions are projected.
            let mut yielded = Vec::new();
            self.joints.evaluate_plastic_yield(&joint_bodies, h, &mut yielded);
            if !yielded.is_empty() {
                let ids: Vec<u32> = yielded.iter().map(|&crate::joints::JointEvent::Broken { id, .. }| id).collect();
                self.wake_joint_bodies(&ids);
            }
            self.joints.solve_positions(&mut joint_bodies, h, &joint_cfg);
            for sb in &joint_bodies {
                if let Some(b) = self.list.iter_mut().find(|b| b.id == sb.id) {
                    b.pos = sb.pos;
                    b.rot = sb.rot;
                    b.vel = sb.vel;
                    b.spin = sb.spin;
                }
            }
        }
        self.joint_bodies_buf = joint_bodies;
        self.settle(rest_budget);
        self.broadphase_stale = true;
        self.stepping = false;
        #[cfg(test)]
        mark(5);
    }

    /// One touch's turn in a round: it stops what is closing along its way, up to the speed it is to leave the two
    /// parting at (`rebound`), and rubs against what slides across it, no more than the push allows. Both are kept
    /// as what has been pushed in all, and it is that which is held within its bounds. Returns the most it changed
    /// the speed the two meet at, cells a second.
    pub(super) fn push_touch(list: &mut [Body], t: &mut Touch, way: &Way, rub: f32, rebound: f32, hull: bool) -> f32 {
        let (a, b) = (t.a, t.b);
        let (ds, weights, spins_a, spins_b) = way;
        // A push of `by` along the touch's way `k`: on the first body, and back on the second.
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
        let closing = dot(rel(list), t.n);
        let was = t.pushed;
        let now = if weights[0] > 0.0 { (was - (closing - rebound) / weights[0]).max(0.0) } else { was };
        t.pushed = now;
        push(list, 0, now - was);
        if hull {
            for (who, by) in [(a, now - was), (b, was - now)] {
                let given = scale(t.n, by * list[who].inv_mass);
                let live = list[who].live.as_mut().unwrap();
                live.given = add(live.given, given);
            }
        }
        // Rubbing, across the touch: the two ways together are held to what the push allows, a circle. Each way
        // held to it by itself is a square, and what slid cornerwise across it was held half as hard again (#335).
        let sliding = rel(list);
        let most = rub * now;
        let rubbed = t.rubbed;
        let mut next = [
            if weights[1] > 0.0 { rubbed[0] - dot(sliding, ds[1]) / weights[1] } else { rubbed[0] },
            if weights[2] > 0.0 { rubbed[1] - dot(sliding, ds[2]) / weights[2] } else { rubbed[1] },
        ];
        let long = (next[0] * next[0] + next[1] * next[1]).sqrt();
        if long > most {
            let k = if long > 0.0 { most / long } else { 0.0 };
            next = [next[0] * k, next[1] * k];
        }
        t.rubbed = next;
        push(list, 1, next[0] - rubbed[0]);
        push(list, 2, next[1] - rubbed[1]);
        ((now - was).abs() * weights[0]).max((next[0] - rubbed[0]).abs() * weights[1]).max((next[1] - rubbed[1]).abs() * weights[2])
    }

    /// A body that has come to rest is cells of the world again, as it lies. One lying nearly square to the world is
    /// put down square, cell for cell, provided snapping does not push it into solid ground or cost a stiff body its
    /// support; one lying askew is cut along the world's cells, which changes how many it is.
    pub(super) fn rest(&mut self, mut body: Body) {
        // What passes leaves nothing where it stops but a little dust.
        if body.passing {
            self.detach_removed_body(body.id);
            let words = self.origin.placed(&body);
            let at = self.origin.words(body.pos);
            self.record(DUST, &[at[0], at[1], at[2], body.stuff as u32, (body.count as u32).min(6)]);
            self.record(GONE, &words);
            return;
        }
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
                let snapped_buried = self.buried_cells(&body, snap_lo, snap_hi);
                if snapped_buried > 0 {
                    (body.pos, body.rot) = (orig_pos, orig_rot);
                    let orig_buried = self.buried_cells(&body, orig_lo, orig_hi);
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
            self.spilt.extend(spill);
            stays
        } else {
            None
        };
        let across = (hi[0] - lo[0]) as usize;
        let deep = (hi[2] - lo[2]) as usize;
        if !square && pours(body.stuff) {
            self.pour(&body, lo, hi, stays.as_deref());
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
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    let here = match &stays {
                        Some(stays) => stays[(x - lo[0]) as usize + across * ((z - lo[2]) as usize + deep * (y - lo[1]) as usize)],
                        None => true,
                    };
                    let kind = if here && body.solid(cell) && !self.ground.stops(x, y, z) { body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] } else { 0 };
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
        self.fire_laid(Some(&runs));
        self.change(runs);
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
}
