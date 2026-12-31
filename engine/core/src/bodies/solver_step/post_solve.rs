use super::super::*;
use super::StepTimer;

impl Bodies {
    /// Phase 3 of `Bodies::step`: filter speculative touches, update footing & ManifoldCache,
    /// apply damage/shatter, step XPBD cables, refresh BVH proxies, and settle sleeping bodies.
    pub(super) fn finish_step_post_solve(
        &mut self,
        h: f32,
        elec_active: bool,
        mut sc: StepScratch,
        joint_bodies: &mut Vec<crate::joints::SolverBody>,
        rest_budget: &mut usize,
        timer: &mut StepTimer,
    ) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("after solver");
        let origin = self.origin;
        // Drop un-triggered speculative candidates so they never pollute `touched`, `footing`, `holds`,
        // `STRUCK`, `knock`, or `ManifoldCache`; mark pushed speculative impacts as real contact (`apart = 0`).
        let mut write_t = 0usize;
        for read_t in 0..self.touches.len() {
            let st = sc.sub_touches[read_t];
            let pushed = self.touches[read_t].pushed;
            if st.speculative && pushed <= 0.0 {
                continue;
            }
            if st.speculative && pushed > 0.0 {
                let t = &self.touches[read_t];
                let loose = t.b != NONE && self.list[t.b].lump && self.list[t.a].live.is_none();
                if !loose {
                    self.list[t.a].apart = 0.0;
                    if t.b != NONE {
                        self.list[t.b].apart = 0.0;
                    }
                }
            }
            if write_t != read_t {
                self.touches.swap(write_t, read_t);
                sc.sub_touches.swap(write_t, read_t);
                sc.ways.swap(write_t, read_t);
                sc.manifold_keys.swap(write_t, read_t);
            }
            write_t += 1;
        }
        self.touches.truncate(write_t);
        sc.sub_touches.truncate(write_t);
        sc.ways.truncate(write_t);
        sc.manifold_keys.truncate(write_t);

        // Update footing, support holds, and touch counts from real / pushed touches.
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
        for b in &mut self.list {
            b.touched = 0;
        }
        for t in &self.touches {
            self.list[t.a].touched += 1;
            if t.b != NONE {
                self.list[t.b].touched += 1;
            }
        }
        // Persist solved contact impulses into `solver::ManifoldCache` and evict stale contacts.
        for (t_idx, &key_opt) in sc.manifold_keys.iter().enumerate() {
            if let Some(key) = key_opt {
                let st = sc.sub_touches[t_idx];
                if st.sub_jn > 0.0 {
                    let (ds, _, _, _) = &sc.ways[t_idx];
                    self.manifold_cache.store(
                        key,
                        crate::solver::CachedImpulse {
                            jn: st.sub_jn,
                            jt1: st.sub_jt[0],
                            jt2: st.sub_jt[1],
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
        timer.mark(2);
        #[cfg(test)]
        SPENT.with(|s| s.borrow_mut()[6] += self.touches.len() as f64);
        // Pair by pair, face by face: compute the hardest knock each non-living body took (`Body::carried`).
        // Positional separation was already resolved smoothly inside the unified TGS-Soft/XPBD substeps above.
        let mut from = 0;
        let of = &mut sc.of;
        of.clear();
        while from < self.touches.len() {
            let (a, b) = (self.touches[from].a, self.touches[from].b);
            let mut faces = [([0.0f32; 3], 0.0f32, f32::MIN); FACES];
            let mut count = 0;
            let mut to = from;
            of.clear();
            while to < self.touches.len() && self.touches[to].a == a && self.touches[to].b == b {
                let t = &self.touches[to];
                let pen = if sc.sub_touches[to].speculative { sc.sub_touches[to].max_pen } else { t.depth };
                to += 1;
                let mut face = faces[..count].iter().position(|f| dot(f.0, t.n) >= 0.8);
                if face.is_none() && count == FACES {
                    face = (0..FACES).max_by(|&x, &y| dot(faces[x].0, t.n).total_cmp(&dot(faces[y].0, t.n)));
                }
                let k = face.unwrap_or_else(|| { faces[count].0 = t.n; count += 1; count - 1 });
                faces[k].1 += t.pushed;
                if t.pushed > 0.0 {
                    faces[k].2 = faces[k].2.max(pen);
                }
                of.push(k as u8);
            }
            for (k, &(n, pushed, deepest)) in faces[..count].iter().enumerate() {
                let depth_cut = deepest * 0.5;
                let struck = self.touches[from..to]
                    .iter()
                    .enumerate()
                    .filter(|&(off_i, t)| {
                        let pen = if sc.sub_touches[from + off_i].speculative {
                            sc.sub_touches[from + off_i].max_pen
                        } else {
                            t.depth
                        };
                        of[off_i] == k as u8
                            && t.pushed > 0.0
                            && (deepest <= 0.05 || pen >= depth_cut)
                    });
                for (who, second) in [(a, false), (b, true)] {
                    if who == NONE || self.list[who].live.is_some() || pushed * self.list[who].inv_mass < FAINT {
                        continue;
                    }
                    let body = &self.list[who];
                    let carried = body.carried(n, struck.clone().map(|(_, t)| if second { t.rb } else { t.ra }));
                    self.list[who].knock = self.list[who].knock.max(pushed * self.list[who].inv_mass / carried);
                }
            }
            from = to;
        }
        self.step_scratch = sc;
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
        // Phase 4C (#1778): Snapshot high-momentum Dynamic SBV impact candidates by stable `body_id`
        // BEFORE any `self.list` mutations, and execute crush carving + BrickGraph detachment AFTER
        // all `self.touches`-indexed consumers (`worst`, `closed`, shatter) finish so contact indices
        // are never invalidated or aliased.
        let domino_candidates = self.collect_domino_candidates(h);
        // Where a big body struck the standing world hardest, the world breaks too: one such place a step, a few a second.
        self.since_crush += h;
        let crush_gap = if self.list.len() > 120 { 0.25 } else { 0.12 };
        if self.since_crush > crush_gap && self.list.len() < self.body_limit() {
            let mut worst: Option<([i32; 3], f32, u32, Option<([V; 2], V, f32)>, bool, bool, f32, f32)> = None;
            for t in &self.touches {
                let body = &self.list[t.a];
                // A living thing may stand on a pavement for an hour: its weight alone breaks nothing, only a blow.
                let vehicle = body.live.as_ref().is_some_and(|live| live.rides());
                if vehicle && (self.since_crush < 0.32 || t.closing >= -35.0) { continue; }
                // A vehicle that glances off a wall scrapes it (`GLANCE_SIN`, #704): masonry and steel are not broken so.
                // One that stands higher than its middle turns it at a steeper angle too (`SCRAPE_SIN`).
                let glances = vehicle && t.b == NONE && body.live.as_ref().is_some_and(|live| {
                    let met = add(live.was, cross(body.spin, t.ra));
                    let fast = dot(met, met).sqrt();
                    -t.closing < GLANCE_SIN * fast || -t.closing < SCRAPE_SIN * fast && {
                        let in_it = sub(add(body.pos, t.ra), scale(t.n, (-t.depth).max(0.0) + 0.5));
                        let c = origin.cell([in_it[0], body.pos[1] + 4.0, in_it[2]]);
                        self.ground.stops(c[0], c[1], c[2])
                    }
                });
                // Resting weight alone (even of a heavy fallen roof slab whose static `mg*h` exceeds `HARD`) must not
                // chew through intact walls every `crush_gap` without an actual impact blow (`t.closing < -15`, #2855).
                if t.b != NONE || body.is_sbv_tracked() || body.count < 60 || body.lump && body.broken > 0 || t.closing >= -15.0 || body.live.as_ref().is_some_and(|live| live.figure) { continue; }
                // A car breaks a wall by all that it pushes that face of it with, and where the middle of that is. By its
                // hardest touch alone, one that met it square broke a quarter of what one corner did (#2017). What it
                // pushes another post with, or the far side of a doorway, is not on this one.
                let more = |push: f32| push > HARD && worst.as_ref().is_none_or(|w| push > w.1 || push == w.1 && t.pushed > w.7);
                let face = || self.touches.iter().filter(|o| vehicle && o.a == t.a && o.b == NONE && dot(o.n, t.n) > 0.8);
                if !more(if vehicle { face().map(|o| o.pushed).sum() } else { t.pushed }) { continue; }
                let on = add(body.pos, t.ra);
                let (mut push, mut middle) = (0.0f32, [0.0f32; 3]);
                for o in face() {
                    if super::super::vehicle::one_wall(on, add(body.pos, o.ra), t.n, t.depth, origin, &mut self.ground) {
                        (push, middle) = (push + o.pushed, add(middle, scale(o.ra, o.pushed)));
                    }
                }
                let (push, middle) = if push > t.pushed { (push, scale(middle, 1.0 / push)) } else { (t.pushed, t.ra) };
                if !more(push) { continue; }
                let p = sub(on, scale(t.n, 0.5));
                worst = Some((origin.cell(p), push, body.id, body.live.is_some().then_some(([middle, t.ra].map(|r| add(body.pos, r)), t.n, t.depth)), vehicle || body.lump || body.broken > 0, glances, if vehicle { 0.0 } else { 0.5 * t.pushed * t.closing.abs() }, t.pushed));
            }
            // The ground and loose rubble itself are not broken by what lands on it: only intact built structure.
            if let Some((at, push, id, live, fragments, glances, energy, _)) = worst {
                // A living thing goes fast and what it hits may be thin: the cell it met is looked for. What it breaks is
                // judged by the face it came through, and the hole is made round where it has got to.
                let first = live.and_then(|(on, n, deep)| on.into_iter().find_map(|p| self.met_first(p, n, deep))).unwrap_or(at);
                let at = live.and_then(|(on, n, _)| on.into_iter().find_map(|p| self.met(p, n))).unwrap_or(at);
                let hit_k = self.ground.kind(first[0], first[1], first[2]);
                let hard = matches!(material(hit_k), CONCRETE | BRICK | crate::kinds::STEEL | crate::kinds::PLASTER);
                // A fallen lamp's mast breaks a window, never the pavement it lands on.
                let glances = glances || self.list.iter().any(|b| b.id == id && b.felled.is_some());
                // What had not the energy to take a lamp or a pole down leaves it standing, and what is round its foot: a
                // blow there empties the cells about it, and the pole went with the garden wall, or fell to a car's own
                // broken bonnet. A car itself has had its turn (`knock_down`).
                // Nor does a tree it could not break (`trunk.rs`).
                let breaks = self.list.iter().any(|b| b.id == id && b.live.as_ref().is_some_and(|l| l.breaks_through()));
                let stands = self.by_a_thing(at, energy) || breaks && (self.trunk(first).is_some() || self.trunk(at).is_some());
                if !stands && !rubble(hit_k) && !matches!(material(hit_k), 0 | EARTH | ROCK | GRASS | SAND | WATER | ASPHALT) && !(glances && hard) {
                    self.since_crush = 0.0;
                    self.crushes += 1;
                    self.broke(id, met);
                    let _cause = anomalies::scope_cause(anomalies::CAUSE_POST_SOLVE_CRUSH, id, u32::from(material(hit_k)));
                    self.crush(at, push, fragments);
                }
            }
        }
        timer.mark(3);
        // What was knocked harder than it can take breaks where it is.
        // Defer `shatter()` until after the pass so phone-cap retirement (`self.list.remove(idx)`) cannot shift
        // unvisited bodies at `i..` left past `i` and skip their `crumple()`, `live.jolt`, or breaking (#477).
        // The hardest each rolling vehicle closed on what it met in this step, along that thing's face (cells a
        // second): what its blow is judged by (`judge`), so a wall grazed at speed is the scrape it is (#704).
        let mut closed: Vec<(usize, f32)> = Vec::new();
        for t in &self.touches {
            // A wall its nose is pressed on, no lower than its middle, or the driver could not steer it off (`steer_off`).
            if t.b == NONE && t.pushed > 0.0 && t.n[1].abs() < 0.3 && t.ra[1] > -3.0 {
                let nose = self.list[t.a].live.as_ref().filter(|l| l.rides()).map(|l| turn(self.list[t.a].rot, living::FRONTS[l.front as usize]));
                if nose.is_some_and(|nose| dot(nose, t.n) < -0.25 && dot(nose, t.ra) > 0.0)
                    && let Some(veh) = self.list[t.a].live.as_mut().and_then(|l| l.vehicle_mut())
                {
                    veh.nose_on(unit([t.n[0], 0.0, t.n[2]]));
                }
            }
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
                // A lamp or a pole that was knocked down bends at the worst, and stays whole. So does a street tree.
                None if b.felled.is_some() || !b.timber.is_empty() => (0.0, 1.0),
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
        // Execute deferred Phase 4C domino crushes now that no subsequent pass indexes `self.touches`.
        self.apply_domino_crushes(domino_candidates);
        timer.mark(4);
        // Step breakable XPBD cables and sync energized live wire tips (#601).
        let has_cables = !self.joints.cables().is_empty();
        if has_cables {
            joint_bodies.clear();
            let mut cable_slots: Vec<usize> = Vec::new();
            self.index();
            for c in self.joints.cables() {
                for n in &c.nodes {
                    if n.attached_body != 0 {
                        if let Some(&idx) = self.id_to_idx.get(&n.attached_body) {
                            if !cable_slots.contains(&idx) {
                                cable_slots.push(idx);
                                let b = &self.list[idx];
                                joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                                    b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                                ));
                            }
                        }
                    }
                }
            }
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
            let snapped_cables = self.joints.step_cables(joint_bodies, [0.0, -G, 0.0], h, 4);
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
            let mut cable_woken = Vec::new();
            for (slot, &idx) in cable_slots.iter().enumerate() {
                let sb = &joint_bodies[slot];
                if self.list[idx].asleep && !sb.asleep {
                    cable_woken.push(sb.id);
                }
                self.list[idx].vel = sb.vel;
                self.list[idx].spin = sb.spin;
            }
            for bid in cable_woken {
                self.wake_body_id(bid);
            }
        }
        // Finalize struck ghosts and tally stillness timers for awake bodies (integration ran per substep above).
        let mut i = 0;
        while i < self.list.len() {
            let b = &mut self.list[i];
            if b.asleep {
                i += 1;
                continue;
            }
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                let (id, took) = (b.id, b.vel);
                b.lie_as_a_ghost();
                if dot(took, took) > 0.01 {
                    self.record(TOOK, &[id, took[0].to_bits(), took[1].to_bits(), took[2].to_bits()]);
                }
                i += 1;
                continue;
            }
            b.tally(h);
            i += 1;
        }
        // Refresh awake bodies' BVH proxies BEFORE `settle()` marks any of them asleep so newly sleeping
        // bodies keep exact final-pose bounds while already-sleeping bodies stay at zero broadphase cost (#1496).
        self.update_awake_broadphase(h);
        self.settle(rest_budget);
    }
}
