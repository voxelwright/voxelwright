use super::super::*;
use super::StepTimer;

impl Bodies {
    /// Phase 1 of `Bodies::step`: evaluate contraption sensors & thrusters, run BVH broadphase,
    /// gather world & body-body contacts (including speculative CCD), and cascade wakes.
    pub(super) fn gather_step_contacts(
        &mut self,
        h: f32,
        elec_active: bool,
        sc: &mut StepScratch,
        joint_bodies: &mut Vec<crate::joints::SolverBody>,
        timer: &mut StepTimer,
    ) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("contacts");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Contacts);
        let water_active = self.sea_level.is_some() || self.water.wet() > 0 || self.water.flowing();
        let thermal_plumes = if self.fire.burning() > 0 {
            self.fire.thermal_plumes()
        } else {
            Vec::new()
        };
        sc.found.clear();
        let found = &mut sc.found;
        const PLOUGH_LIMIT: usize = 48;
        let mut ploughed: Vec<([i32; 3], u32)> = Vec::new();
        let (mut torn, mut torn_ends, mut tear_left): (Vec<[i32; 3]>, Vec<usize>, usize) = (Vec::new(), Vec::new(), TORN);
        let origin = self.origin;
        joint_bodies.clear();
        let has_thrusters = !self.joints.thrusters().is_empty();
        let has_sensors = self.has_enabled_sensor();
        let has_cables = !self.joints.cables().is_empty();
        if self.joints.active_count() > 0 || has_thrusters || has_sensors || has_cables {
            self.invalidate_joint_world_anchors();
        }
        self.index();
        if has_sensors || has_thrusters {
            sc.island_joint_slots.clear();
            sc.list_to_joint_slot.clear();
            sc.list_to_joint_slot.resize(self.list.len(), usize::MAX);
            if has_sensors {
                // Proximity sensors can detect any body in the world (including jointed bodies and cable endpoints),
                // so pack all bodies when enabled sensors are present; scenes without enabled sensors pay zero cost.
                for (idx, b) in self.list.iter().enumerate() {
                    sc.list_to_joint_slot[idx] = sc.island_joint_slots.len();
                    sc.island_joint_slots.push(idx);
                    joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                        b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                    ));
                }
            } else {
                for t in self.joints.thrusters() {
                    if t.body_id == 0 {
                        continue;
                    }
                    if let Some(&idx) = self.id_to_idx.get(&t.body_id) {
                        if sc.list_to_joint_slot[idx] == usize::MAX {
                            sc.list_to_joint_slot[idx] = sc.island_joint_slots.len();
                            sc.island_joint_slots.push(idx);
                            let b = &self.list[idx];
                            joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                                b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                            ));
                        }
                    }
                }
            }
            if has_sensors && !joint_bodies.is_empty() {
                let ground = &mut self.ground;
                let _ = self.joints.evaluate_sensors(joint_bodies, |ray_o, ray_d, max_r| {
                    let steps = (max_r * 2.0).ceil().clamp(1.0, 256.0) as i32;
                    for k in 1..=steps {
                        let s = (k as f32 * 0.5).min(max_r);
                        let c = origin.cell(add(ray_o, scale(ray_d, s)));
                        if ground.solid_confirmed(c[0], c[1], c[2]) {
                            return Some(s);
                        }
                    }
                    None
                });
                let sensor_broken = self.joints.take_sensor_broken_joints();
                if !sensor_broken.is_empty() {
                    self.wake_joint_bodies(&sensor_broken);
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        joint_bodies[slot].asleep = self.list[idx].asleep;
                    }
                }
            }
            if has_thrusters && !joint_bodies.is_empty() {
                self.joints.step_thrusters(joint_bodies, h);
                let mut thruster_woken = Vec::new();
                for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                    let sb = &joint_bodies[slot];
                    if self.list[idx].asleep && !sb.asleep {
                        thruster_woken.push(sb.id);
                    }
                    self.list[idx].vel = sb.vel;
                    self.list[idx].spin = sb.spin;
                }
                for bid in thruster_woken {
                    self.wake_body_id(bid);
                }
            }
            joint_bodies.clear();
        }
        // Body against body via incremental `DynamicBvh` broadphase (#166, #1496):
        // Sleeping bodies perform 0 AABB computations, 0 proxy moves, and 0 BVH queries.
        let is_big = |b: &Body| ((b.count >= SMALL || b.persist_sleep) && !b.lump) || b.live.is_some();
        self.sync_broadphase_incremental(h);
        let mut pairs = std::mem::take(&mut self.pairs);
        sc.active_queries.clear();
        for (i, b) in self.list.iter().enumerate() {
            if b.asleep || b.ghostly() {
                continue;
            }
            let disp = [b.vel[0] * h, (b.vel[1] - G * h) * h, b.vel[2] * h];
            let tight = self.broadphase.bvh.leaf_tight_aabb(b.bvh_proxy).unwrap_or_else(|| b.aabb());
            sc.active_queries.push((i, tight.fat(0.15, disp, 1.0, 24.0)));
        }
        self.broadphase.bvh.query_active_pairs(&sc.active_queries, &mut pairs);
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
            // Note: gravity (`-G * h_sub`) and spin damping (`1 - 0.4 * h_sub`) are applied per substep
            // inside the unified island TGS-Soft/XPBD loop below so stacks and joints see sub-stepped gravity (#1496).
            if water_active && b.inv_mass > 0.0 {
                let wpos = origin.told(b.pos);
                let buoy = float::step(&self.water, origin, self.sea_level, b, h);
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
                    let size_factor = (16.0 / crate::math::fast_cbrt_pos(b.count.max(4) as f32)).clamp(0.15, 2.5);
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
            // Batch-rotate all contact sample points 4-wide via `wasm32::simd128` (`quat_rotate_same4`, bit-exact with `turn`, #1496).
            {
                let b = &mut self.list[i];
                b.turned.clear();
                b.turned.reserve(b.points.len());
                let chunks = b.points.chunks_exact(4);
                let rem = chunks.remainder();
                for ch in chunks {
                    let arr = [ch[0], ch[1], ch[2], ch[3]];
                    let rot4 = crate::simd::quat_rotate_same4(rot, &arr);
                    b.turned.extend_from_slice(&rot4);
                }
                for &pt in rem {
                    b.turned.push(turn(rot, pt));
                }
            }
            // Its points in what gives way to it (kinds.rs `gives_way`, leaves): how much they take, where they are,
            // and one of the cells, for the rustle's colour. A car fast enough tears what it goes through (`TEARS`).
            let (mut give, mut brushed, mut brush_at, mut brush_kind) = (0.0f32, 0u32, [0.0f32; 3], 0);
            let tears = self.list[i].live.as_ref().is_some_and(|live| live.rides() && !live.figure) && dot(self.list[i].vel, self.list[i].vel) > TEARS * TEARS;
            let rides_body = self.list[i].live.as_ref().is_some_and(|live| live.climbs_steps());
            let veh_fwd = self.list[i]
                .live
                .as_ref()
                .filter(|live| live.rides())
                .map_or([0.0; 3], |live| turn(rot, living::FRONTS[live.front as usize]));
            let felled_body = self.list[i].felled.is_some();
            let body_upright = turn(rot, [0.0, 1.0, 0.0])[1] > 0.5;
            let felled_upright = felled_body && body_upright;
            // Coasting still carries momentum. Sweeps and sampled contacts must agree.
            let ploughs_rubble = tears || self.list[i].live.as_ref().is_some_and(|live| live.going() && !live.figure);
            let v_pred = [self.list[i].vel[0], self.list[i].vel[1] - G * h, self.list[i].vel[2]];
            let spin_cur = self.list[i].spin;
            let max_pt_speed = dot(v_pred, v_pred).sqrt() + dot(spin_cur, spin_cur).sqrt() * self.list[i].radius;
            let do_sweep = max_pt_speed * h >= 1.05;
            for k in 0..self.list[i].turned.len() {
                let r = self.list[i].turned[k];
                let p = add(pos, r);
                // The cell the point is in, counted as the point is (the way out of it is worked out so), and the
                // cell of the world that is.
                let cell = [p[0].floor() as i32, p[1].floor() as i32, p[2].floor() as i32];
                let at = origin.out(cell);
                self.tried += 1;
                if !self.ground.solid(at[0], at[1], at[2]) {
                    // Swept TOI speculative contact for fast bodies so cars/debris cannot tunnel 10 cm walls (#1496).
                    if do_sweep {
                        let v_pt = add(v_pred, cross(spin_cur, r));
                        let disp = scale(v_pt, h);
                        if dot(disp, disp) >= 1.05 * 1.05 {
                            if let Some((n, sep, cell)) = sweep_world_point(
                                p,
                                cell,
                                disp,
                                r,
                                rides_body,
                                veh_fwd,
                                felled_body,
                                ploughs_rubble,
                                origin,
                                &mut self.ground,
                            ) {
                                let r_use = if felled_upright { self.list[i].on_its_line(r) } else { r };
                                found.push((r_use, sub(cell, pos), n, -sep));
                            }
                        }
                    }
                    continue;
                }
                // Leaves are gone through, not touched (#1447): no push out of them, only the drag they make below.
                // Still run swept TOI CCD when fast so a point starting inside foliage cannot tunnel an adjacent wall.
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
                    if do_sweep {
                        let v_pt = add(v_pred, cross(spin_cur, r));
                        let disp = scale(v_pt, h);
                        if dot(disp, disp) >= 1.05 * 1.05 {
                            if let Some((n, sep, cell)) = sweep_world_point(
                                p,
                                cell,
                                disp,
                                r,
                                rides_body,
                                veh_fwd,
                                felled_body,
                                ploughs_rubble,
                                origin,
                                &mut self.ground,
                            ) {
                                let r_use = if felled_upright { self.list[i].on_its_line(r) } else { r };
                                found.push((r_use, sub(cell, pos), n, -sep));
                            }
                        }
                    }
                    continue;
                }
                if ploughs_rubble && rubble(self.ground.kind(at[0], at[1], at[2])) {
                    // The per-step edit budget must never turn the 49th loose cell into a rigid wall.
                    if ploughed.len() < PLOUGH_LIMIT {
                        ploughed.push((at, self.list[i].id));
                    }
                    if do_sweep {
                        let v_pt = add(v_pred, cross(spin_cur, r));
                        let disp = scale(v_pt, h);
                        if dot(disp, disp) >= 1.05 * 1.05 {
                            if let Some((n, sep, cell)) = sweep_world_point(
                                p,
                                cell,
                                disp,
                                r,
                                rides_body,
                                veh_fwd,
                                felled_body,
                                ploughs_rubble,
                                origin,
                                &mut self.ground,
                            ) {
                                let r_use = if felled_upright { self.list[i].on_its_line(r) } else { r };
                                found.push((r_use, sub(cell, pos), n, -sep));
                            }
                        }
                    }
                    continue;
                }
                // What rides on feet goes up over the top of a step it meets low down, as a wheel would: pushed back
                // out of the riser's face, a car at 190 km/h that grazed one with a corner was stopped dead and broke.
                // A boat's bow goes up a beach the same way (#2542).
                let rides = self.list[i].live.as_ref().is_some_and(|live| live.climbs_steps());
                let figure_body = self.list[i].live.as_ref().is_some_and(|live| live.figure && !live.ghost);
                if r[1] < 0.0 && (rides || figure_body) && !self.ground.stops(at[0], at[1] + 1, at[2]) {
                    // Only climb 1-2 cell steps/treads, not the top lip of a >= 3-cell sheer vertical barrier edge.
                    let sheer_edge = [(1, 0), (-1, 0), (0, 1), (0, -1)].into_iter().any(|(dx, dz)| {
                        !self.ground.stops(at[0] + dx, at[1], at[2] + dz)
                            && !self.ground.stops(at[0] + dx, at[1] - 1, at[2] + dz)
                            && !self.ground.stops(at[0] + dx, at[1] - 2, at[2] + dz)
                    });
                    if !sheer_edge {
                        let n = hill_under(at, &mut self.ground);
                        found.push((r, [0.0; 3], n, ((cell[1] + 1) as f32 - p[1]) * n[1]));
                        continue;
                    }
                }
                // Sloped voxel terrain (hills and ramps): use the continuous surface normal rather than a 90° riser
                // or a deeply-buried radial `unit(-r)` wedge pinch (#364).
                // A lamp or a sign that a car sweeps off its foot too (#1450): on a street of 10% its foot caught on the
                // next riser, spun it round as it stood and kept it on the bonnet for a second.
                if (rides || self.list[i].felled.is_some_and(|f| f.fitting.is_none()))
                    && let Some((n, deep)) = ride_slope_contact(p, cell, r, rides, origin, &mut self.ground)
                {
                    // (Its foot, that is: what lies rolls on its sides.)
                    let r = if body_upright { self.list[i].on_its_line(r) } else { r };
                    found.push((r, [0.0; 3], n, deep));
                    continue;
                }
                if rides || figure_body {
                    // A wall beside it (a kerb's face, a walkway, a building) drawn off the grid: its own face, not
                    // a riser of its staircase, so a graze scrapes and is not a head-on stop (#704).
                    if let Some((n, deep)) = ride_wall_contact(p, cell, r, figure_body && !rides, origin, &mut self.ground) {
                        found.push((r, [0.0; 3], n, deep));
                        continue;
                    }
                }
                // Shut in deep: search up to 3 cells, then 4..=8 for fast vehicles and living figures; if still buried, push coherent
                // opposite velocity for moving vehicles so symmetric corners never pinch inward along Z (#364, #1705).
                let vel = self.list[i].vel;
                let ground = &mut self.ground;
                let out_of = if self.list[i].live.is_some() { r } else { [0.0; 3] };
                let (n, deep) = way_back(p, cell, out_of, |c| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) })
                    .or_else(|| (rides || figure_body).then(|| way_deep(p, cell, out_of, |c| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) })).flatten())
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
            // High-speed rolling-vehicle dense velocity-oriented leading-face sweep (#1778): sparse corner sampling
            // (`POINTS = 160`) can leave 3-5 cell gaps across a bumper or flank, letting a 1-4 cell bollard or
            // support leg slip between corner rays at speed or during sideways drifts. Sweep an additional
            // 0.95-cell-spaced probe strip across whichever horizontal faces (bumper and/or flank) lead along
            // the velocity vector from 36 km/h (100 cells/s) upward, anchored to `hull.bounds()` and filtered
            // by `hull.holds` + actual solid cells so tapered noses/wheel arches never sweep phantom corners.
            let v_horiz_sq = v_pred[0] * v_pred[0] + v_pred[2] * v_pred[2];
            if rides_body && do_sweep && v_horiz_sq >= 100.0 * 100.0 {
                let b_ref = &self.list[i];
                let hull_ref = b_ref.live.as_ref().and_then(|l| l.hull.as_ref());
                let (h_lo, h_hi) = hull_ref.map_or(
                    (scale(b_ref.com, -1.0), sub(b_ref.size.map(|v| v as f32), b_ref.com)),
                    |hl| hl.bounds(),
                );
                let v_horiz_len = v_horiz_sq.sqrt();
                let y_low = (h_lo[1] + 1.5).min(h_hi[1] - 0.5);
                let y_mid = (h_lo[1] + (h_hi[1] - h_lo[1]) * 0.45).min(h_hi[1] - 0.5);
                let heights = [y_low, y_mid];
                for axis in [0usize, 2usize] {
                    let mut local_axis = [0.0f32; 3];
                    local_axis[axis] = 1.0;
                    let axis_w = turn(rot, local_axis);
                    let proj = v_pred[0] * axis_w[0] + v_pred[2] * axis_w[2];
                    if proj.abs() < v_horiz_len * 0.25 {
                        continue;
                    }
                    let other_axis = 2 - axis;
                    let sign = if proj > 0.0 { 1.0f32 } else { -1.0 };
                    let lead_coord = if sign > 0.0 { h_hi[axis] } else { h_lo[axis] };
                    let span_min = h_lo[other_axis] + 0.5;
                    let span_max = h_hi[other_axis] - 0.5;
                    let span = (span_max - span_min).max(0.0);
                    let steps = ((span / 0.95).ceil() as usize).clamp(1, 96);
                    for &ly in &heights {
                        for s in 0..=steps {
                            let frac = s as f32 / steps as f32;
                            let along = span_min + span * frac;
                            let mut local_r = [0.0f32; 3];
                            local_r[axis] = lead_coord;
                            local_r[1] = ly;
                            local_r[other_axis] = along;
                            // Fast `hull.holds` reject before the 6 `b.solid` voxel lookups.
                            if let Some(hull) = hull_ref {
                                let mut inset = local_r;
                                inset[axis] -= sign * 0.5;
                                if !hull.holds(b_ref, inset) {
                                    continue;
                                }
                            }
                            let gx = (local_r[0] - if axis == 0 { sign * 0.5 } else { 0.0 } + b_ref.com[0]).floor() as i32;
                            let gy = (local_r[1] + b_ref.com[1]).floor() as i32;
                            let gz = (local_r[2] - if axis == 2 { sign * 0.5 } else { 0.0 } + b_ref.com[2]).floor() as i32;
                            let has_cell = (-1..=1).any(|dy| {
                                b_ref.solid([gx, gy + dy, gz])
                                    || b_ref.solid([
                                        gx - if axis == 0 { sign as i32 } else { 0 },
                                        gy + dy,
                                        gz - if axis == 2 { sign as i32 } else { 0 },
                                    ])
                            });
                            if !has_cell {
                                continue;
                            }
                            let r = turn(rot, local_r);
                            let p = add(pos, r);
                            let cell = [p[0].floor() as i32, p[1].floor() as i32, p[2].floor() as i32];
                            let at = origin.out(cell);
                            if !self.ground.solid(at[0], at[1], at[2]) {
                                let v_pt = add(v_pred, cross(spin_cur, r));
                                let disp = scale(v_pt, h);
                                if dot(disp, disp) >= 1.05 * 1.05 {
                                    if let Some((n, sep, cell)) = sweep_world_point(
                                        p,
                                        cell,
                                        disp,
                                        r,
                                        true,
                                        veh_fwd,
                                        false,
                                        ploughs_rubble,
                                        origin,
                                        &mut self.ground,
                                    ) {
                                        found.push((r, sub(cell, pos), n, -sep));
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // What it met of a street's front is that front, not each edge that stands out of it (#2590). One that goes
            // nowhere slides along nothing.
            let goes = v_pred[0] * v_pred[0] + v_pred[2] * v_pred[2] > 0.25;
            if goes && self.list[i].live.as_ref().is_some_and(|live| live.rides()) && found.iter().any(|f| f.2[1].abs() <= 0.3) {
                let eye = [pos[0], pos[1] + 4.0, pos[2]];
                let front = Front::round(eye, found, origin, &mut self.ground);
                front.slide(found, pos, scale(v_pred, h), scale(spin_cur, h), origin, &mut self.ground);
                slide_alley_corner(found, pos, v_pred, scale(v_pred, h), scale(spin_cur, h), origin, &mut self.ground);
                let (low, push_y) = meet_whole(&self.list[i], found, origin, &mut self.ground);
                if let Some(live) = self.list[i].live.as_mut() {
                    live.came_low = low;
                    live.came_push_y = push_y;
                }
            }
            self.held_off(i, found);
            self.off_a_trunk(i, found);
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
            if found.iter().any(|f| f.3 >= 0.0) {
                self.list[i].apart = 0.0;
            }
            keep(found, i, NONE, rot, self.list[i].live.as_ref().and_then(|l| l.across()), &mut self.touches);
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
            // These contacts give way without a collision impulse. Attribute each actual cut to one body
            // (lower id on a simultaneous hit), without inventing a STRUCK event or changing the dust.
            ploughed.sort_unstable();
            ploughed.dedup_by_key(|p| p.0);
            let mut cuts = [0; 5 * PLOUGH_LIMIT];
            for (i, &(c, id)) in ploughed.iter().enumerate() {
                let kind = self.ground.kind(c[0], c[1], c[2]);
                cuts[5 * i..5 * i + 5].copy_from_slice(&[id, c[0] as u32, c[1] as u32, c[2] as u32, kind as u32]);
                if i % 6 == 0 {
                    self.record(DUST, &[(c[0] as f32 + 0.5).to_bits(), (c[1] as f32 + 0.5).to_bits(), (c[2] as f32 + 0.5).to_bits(), kind as u32, 6]);
                }
            }
            self.record(PLOUGH, &cuts[..5 * ploughed.len()]);
            self.change(ploughed.iter().map(|(c, _)| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect());
            ploughed.clear();
        }
        timer.mark(0);
        let among_pieces = self.among_pieces();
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
            // What someone on foot has just broken out of a wall is not in their way (#2969).
            if among_pieces && self.own_piece(a.id, b.id) {
                continue;
            }
            // Someone getting out of a car goes through that car until they are out of it (`let_through`).
            let through = |one: &Body, other: &Body| one.live.as_ref().is_some_and(|live| live.through != 0 && live.through == other.id);
            if through(a, b) || through(b, a) {
                let ghost = if through(a, b) { i } else { j };
                if !self.clear_of(ghost) {
                    continue;
                }
            }
            let (a, b) = (&self.list[i], &self.list[j]);
            if a.passes(b) || b.passes(a) {
                continue;
            }
            let apart = sub(b.pos, a.pos);
            let v_rel = sub(a.vel, b.vel);
            let sweep_ext = dot(v_rel, v_rel).sqrt() * h + 0.15;
            let reach = a.radius + b.radius + sweep_ext;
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
            let edge = (a.id.min(b.id), a.id.max(b.id));
            let met = self.recent_contacts.get(&edge).copied();
            // Whether two vehicles may meet by a round corner of each, and then whether they did.
            let mut round = met.is_none_or(|m| !m.end_on);
            if let (Some(ha), Some(hb)) = (hull_a, hull_b) {
                self.paired += (a.points.len() + b.points.len()) as u32;
                if let Some((n, deep)) = hull::meet(a, ha, b, hb, &mut round, found) {
                    self.parted.push((i, j, n, deep));
                } else {
                    let _ = hull::meet_speculative(a, ha, b, hb, h, &mut round, found);
                }
                skip_cells = true;
            } else if let Some(ha) = hull_a {
                if b.live.is_some() {
                    self.paired += (a.points.len() + b.points.len()) as u32;
                    hull::meet_body(a, ha, b, true, found);
                    if found.is_empty() {
                        let _ = hull::meet_body_speculative(a, ha, b, h, true, found);
                    }
                    skip_cells = true;
                } else if b.felled.is_some() {
                    self.paired += b.points.len() as u32;
                    hull::meet_post(a, ha, b, true, found);
                    if found.is_empty() {
                        let _ = hull::meet_post_speculative(a, ha, b, h, true, found);
                    }
                    skip_cells = true;
                }
            } else if let Some(hb) = hull_b {
                if a.live.is_some() {
                    self.paired += (a.points.len() + b.points.len()) as u32;
                    hull::meet_body(b, hb, a, false, found);
                    if found.is_empty() {
                        let _ = hull::meet_body_speculative(b, hb, a, h, false, found);
                    }
                    skip_cells = true;
                } else if a.felled.is_some() {
                    self.paired += a.points.len() as u32;
                    hull::meet_post(b, hb, a, false, found);
                    if found.is_empty() {
                        let _ = hull::meet_post_speculative(b, hb, a, h, false, found);
                    }
                    skip_cells = true;
                }
            }
            for (one, other, flip) in [(i, j, false), (j, i, true)].into_iter().take(if skip_cells { 0 } else { 2 }) {
                let (a, b) = (&self.list[one], &self.list[other]);
                self.paired += a.points.len() as u32;
                // Precompute b's inverse rotation matrix ONCE per pair and filter points 4-wide in SIMD128 (#1496).
                let [r0, r1, r2] = crate::math::quat_to_inv_rot_mat(b.rot);
                let b_r2 = b.radius * b.radius;
                let b_size = [b.size[0] as f32, b.size[1] as f32, b.size[2] as f32];
                let dpos = sub(a.pos, b.pos);
                let chunks = a.turned.chunks_exact(4);
                let rem = chunks.remainder();
                for ch in chunks {
                    let arr = [ch[0], ch[1], ch[2], ch[3]];
                    let (mut mask, rbs, qs) = crate::simd::narrowphase_box_filter_4(
                        dpos, b_r2, r0, r1, r2, b.com, b_size, &arr,
                    );
                    while mask != 0 {
                        let lane = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        let q = qs[lane];
                        let cell = [q[0] as i32, q[1] as i32, q[2] as i32];
                        if b.cells[b.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] == 0 {
                            continue;
                        }
                        let ra = arr[lane];
                        let rb = rbs[lane];
                        let (n, deep) = way_out(q, cell, |c| b.solid(c)).unwrap_or_else(|| {
                            (unit([dot(r0, rb), dot(r1, rb), dot(r2, rb)]), 1.0)
                        });
                        let n = turn(b.rot, n);
                        if flip { found.push((rb, ra, scale(n, -1.0), deep)) } else { found.push((ra, rb, n, deep)) }
                    }
                }
                for &ra in rem {
                    let rb = [dpos[0] + ra[0], dpos[1] + ra[1], dpos[2] + ra[2]];
                    if rb[0] * rb[0] + rb[1] * rb[1] + rb[2] * rb[2] > b_r2 {
                        continue;
                    }
                    let qx_l = r0[0] * rb[0] + r0[1] * rb[1] + r0[2] * rb[2] + b.com[0];
                    if qx_l < 0.0 || qx_l >= b_size[0] { continue; }
                    let qy_l = r1[0] * rb[0] + r1[1] * rb[1] + r1[2] * rb[2] + b.com[1];
                    if qy_l < 0.0 || qy_l >= b_size[1] { continue; }
                    let qz_l = r2[0] * rb[0] + r2[1] * rb[1] + r2[2] * rb[2] + b.com[2];
                    if qz_l < 0.0 || qz_l >= b_size[2] { continue; }
                    let cell = [qx_l as i32, qy_l as i32, qz_l as i32];
                    if b.cells[b.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] == 0 {
                        continue;
                    }
                    let q = [qx_l, qy_l, qz_l];
                    let (n, deep) = way_out(q, cell, |c| b.solid(c)).unwrap_or_else(|| {
                        (unit([dot(r0, rb), dot(r1, rb), dot(r2, rb)]), 1.0)
                    });
                    let n = turn(b.rot, n);
                    // Always told as: the first body of the pair is pushed along n.
                    if flip { found.push((rb, ra, scale(n, -1.0), deep)) } else { found.push((ra, rb, n, deep)) }
                }
            }
            // Swept body-body speculative CCD when fast bodies have not yet overlapped discretely (#1496).
            // Matches `sweep_world_point`'s high-speed threshold (`>= 2.5 cells/step` = 300 cells/s at 120 Hz)
            // so world and body-body impacts stay time-aligned while preventing high-speed tunneling.
            if !skip_cells && found.is_empty() && dot(v_rel, v_rel) * h * h >= 2.5 * 2.5 {
                for (one, other, flip) in [(i, j, false), (j, i, true)] {
                    let (a, b) = (&self.list[one], &self.list[other]);
                    let disp = scale(sub(a.vel, b.vel), h);
                    let dist = dot(disp, disp).sqrt();
                    if dist < 0.35 || !dist.is_finite() {
                        continue;
                    }
                    let dir = scale(disp, 1.0 / dist);
                    for &ra in &a.turned {
                        if dot(ra, dir) < -0.25 * a.radius {
                            continue;
                        }
                        let pt_o = add(a.pos, ra);
                        if let Some((t_hit, _, _, wn)) = b.ray_cell(pt_o, dir, 0.0, dist) {
                            let n_out = if dot(wn, dir) <= 0.0 { wn } else { scale(wn, -1.0) };
                            let sep = (t_hit * (-dot(dir, n_out))).max(0.0);
                            let rb = sub(add(pt_o, scale(dir, t_hit)), b.pos);
                            if flip {
                                found.push((rb, ra, scale(n_out, -1.0), -sep));
                            } else {
                                found.push((ra, rb, n_out, -sep));
                            }
                        }
                    }
                }
            }
            if !found.is_empty() {
                let any_real = found.iter().any(|f| f.3 >= 0.0);
                let end_on = met.map_or(!round, |m| m.end_on);
                self.recent_contacts.insert(edge, Meeting { left: CONTACT_TTL, end_on });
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
                    if any_real && !loose {
                        self.list[k].apart = 0.0;
                    }
                    if self.list[k].asleep || self.list[k].island_id != 0 {
                        self.wake_body_and_island(k);
                    }
                }
            }
            keep(found, i, j, self.list[i].rot, None, &mut self.touches);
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
        sc.active_queries.clear();
        for i in 0..self.list.len() {
            turn_of[i] = slept[i] && !self.list[i].asleep;
            if turn_of[i] {
                woke = true;
                self.motor_of(i, h);
                let b = &self.list[i];
                let disp = [b.vel[0] * h, (b.vel[1] - G * h) * h, b.vel[2] * h];
                sc.active_queries.push((i, b.aabb().fat(0.15, disp, 1.0, 24.0)));
            }
        }
        if !woke {
            break;
        }
        // Query incremental BVH ONLY for the newly woken bodies to cascade pairs in the same step (O(1) dedup).
        if !sc.active_queries.is_empty() {
            if wake_pass == 0 {
                sc.seen_pairs.clear();
                sc.seen_pairs.extend(pairs.iter().copied());
            }
            sc.extra_pairs.clear();
            self.broadphase.bvh.query_active_pairs(&sc.active_queries, &mut sc.extra_pairs);
            for &p in &sc.extra_pairs {
                if sc.seen_pairs.insert(p) {
                    pairs.push(p);
                    tried_pair.push(false);
                }
            }
        }
        }
        self.pairs = pairs;
        self.come_clear();
        timer.mark(1);
    }
}
