//! TGS-Soft velocity solver, XPBD position projection, relaxation, plastic yield, and break checks.

use std::f32::consts::PI;
use super::math::*;
use super::types::*;
use super::JointSet;

impl JointSet {
    fn build_body_map(&mut self, bodies: &[SolverBody]) {
        for &idx in &self.flat_dirty {
            self.flat_slots[idx] = 0;
        }
        self.flat_dirty.clear();
        self.overflow_slots.clear();
        for (slot, b) in bodies.iter().enumerate() {
            if b.id == 0 {
                continue;
            }
            let uid = b.id as usize;
            if uid < FLAT_ID_LIMIT {
                if self.flat_slots[uid] == 0 {
                    self.flat_dirty.push(uid);
                }
                self.flat_slots[uid] = (slot + 1) as u32;
            } else {
                self.overflow_slots.insert(b.id, slot);
            }
        }
    }

    #[inline]
    fn lookup_slot(&self, body_id: u32) -> usize {
        if body_id == 0 {
            return NO_SLOT;
        }
        let uid = body_id as usize;
        if uid < FLAT_ID_LIMIT {
            let v = self.flat_slots[uid];
            if v == 0 { NO_SLOT } else { (v - 1) as usize }
        } else {
            self.overflow_slots.get(&body_id).copied().unwrap_or(NO_SLOT)
        }
    }

    #[inline]
    fn read_body(bodies: &[SolverBody], slot: usize) -> SolverBody {
        if slot == NO_SLOT {
            SolverBody::static_world()
        } else {
            bodies[slot]
        }
    }

    /// Runs a complete TGS-Soft physics step (gravity + warm-started velocity solve +
    /// position integration + XPBD position projection + zero-bias velocity relaxation + break checks).
    pub fn step_bodies(
        &mut self,
        bodies: &mut [SolverBody],
        gravity: [f32; 3],
        dt: f32,
        config: &SolverConfig,
    ) -> Vec<JointEvent> {
        let mut events = Vec::new();
        if !dt.is_finite() || dt <= 0.0 {
            return events;
        }
        let substeps = config.substeps.max(1);
        let h = dt / substeps as f32;
        for _ in 0..substeps {
            if !self.sensors.is_empty() {
                let _ = self.evaluate_sensors(bodies, |_, _, _| None);
            }
            for b in bodies.iter_mut() {
                b.integrate_forces(gravity, h);
            }
            if !self.thrusters.is_empty() {
                self.step_thrusters(bodies, h);
            }
            self.prepare_and_warm_start(bodies, h, config);
            for iter in 0..config.velocity_iters {
                self.solve_velocity_iteration(bodies, h, true, iter % 2 == 1);
            }
            for b in bodies.iter_mut() {
                b.integrate_positions(h);
            }
            // Before projection: a weld that gave this substep holds where it bent, not where it was made.
            self.evaluate_plastic_yield(bodies, h, &mut events);
            if config.position_iters > 0 {
                self.solve_positions_internal(bodies, h, config);
            }
            if config.relaxation_iters > 0 {
                self.prepare_only(bodies, h, false);
                for iter in 0..config.relaxation_iters {
                    self.relax_velocity_iteration(bodies, iter % 2 == 1);
                }
            }
            if !self.cables.is_empty() {
                let _ = self.step_cables(bodies, gravity, h, 4);
            }
            self.evaluate_breaks(h, &mut events);
        }
        events
    }

    /// Velocity-phase entry point for integration into an external solver loop like `Bodies::step()`.
    /// Call before integrating `pos`/`rot`, then call [`JointSet::solve_positions`] after integrating.
    pub fn solve_velocities(
        &mut self,
        bodies: &mut [SolverBody],
        dt: f32,
        config: &SolverConfig,
    ) -> Vec<JointEvent> {
        let mut events = Vec::new();
        if !dt.is_finite() || dt <= 0.0 {
            return events;
        }
        self.prepare_and_warm_start(bodies, dt, config);
        for iter in 0..config.velocity_iters {
            self.solve_velocity_iteration(bodies, dt, true, iter % 2 == 1);
        }
        self.evaluate_breaks(dt, &mut events);
        events
    }

    /// Post-integration XPBD soft position projection + optional zero-bias velocity relaxation.
    pub fn solve_positions(
        &mut self,
        bodies: &mut [SolverBody],
        dt: f32,
        config: &SolverConfig,
    ) {
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        self.build_body_map(bodies);
        if config.position_iters > 0 {
            self.solve_positions_internal(bodies, dt, config);
        }
        if config.relaxation_iters > 0 {
            // Re-prepare geometric lever arms at the new positions without advancing winches.
            self.prepare_only(bodies, dt, false);
            for iter in 0..config.relaxation_iters {
                self.relax_velocity_iteration(bodies, iter % 2 == 1);
            }
        }
    }

    // ── Unified Per-Island Substep Solver Hooks (#1496) ─────────────────────

    /// Prepares only the joints in `subset` for one island substep of duration `h` and applies
    /// warm-start impulses scaled by `warm_scale` (`0.0` skips warm-starting).
    pub(crate) fn prepare_island_substep(
        &mut self,
        bodies: &mut [SolverBody],
        subset: &[usize],
        h: f32,
        warm_scale: f32,
        advance_winch: bool,
    ) {
        if subset.is_empty() || !h.is_finite() || h <= 0.0 {
            self.prepared.clear();
            self.dist_batch_quads.clear();
            self.dist_in_quad.clear();
            return;
        }
        self.build_body_map(bodies);
        self.wake_connected_subset(bodies, subset);
        self.prepare_only_subset(bodies, Some(subset), h, advance_winch);
        let ws = warm_scale.clamp(0.0, 2.0);
        if ws > 0.0 {
            self.apply_warm_start(bodies, ws);
        } else {
            for p in &self.prepared {
                self.joints[p.common.joint_idx].cache.zero_impulses();
            }
        }
    }

    /// Runs one Gauss-Seidel TGS-Soft velocity iteration over the currently prepared island joints.
    pub(crate) fn solve_island_velocity_iter(
        &mut self,
        bodies: &mut [SolverBody],
        h: f32,
        reverse: bool,
    ) {
        if self.prepared.is_empty() {
            return;
        }
        self.solve_velocity_iteration(bodies, h, true, reverse);
    }

    /// Refreshes prepared lever arms for an island's zero-bias velocity relaxation pass.
    pub(crate) fn prepare_island_relax(
        &mut self,
        bodies: &[SolverBody],
        subset: &[usize],
        h: f32,
    ) {
        if subset.is_empty() || !h.is_finite() || h <= 0.0 {
            self.prepared.clear();
            return;
        }
        self.build_body_map(bodies);
        self.prepare_only_subset(bodies, Some(subset), h, false);
    }

    /// Runs one zero-bias velocity relaxation iteration over the currently prepared island joints.
    pub(crate) fn relax_island_velocity_iter(&self, bodies: &mut [SolverBody], reverse: bool) {
        if self.prepared.is_empty() {
            return;
        }
        self.relax_velocity_iteration(bodies, reverse);
    }

    /// Runs one XPBD soft position-projection sweep over the joints in `subset`.
    pub(crate) fn solve_island_positions_iter(
        &mut self,
        bodies: &mut [SolverBody],
        subset: &[usize],
        h: f32,
        config: &SolverConfig,
        reverse: bool,
    ) {
        if subset.is_empty() || !h.is_finite() || h <= 0.0 {
            return;
        }
        self.build_body_map(bodies);
        let n = subset.len();
        for step in 0..n {
            let ji = subset[if reverse { n - 1 - step } else { step }];
            self.solve_joint_position_step(bodies, ji, h, config);
        }
    }

    /// Evaluates plastic weld yielding for joints in `subset`.
    pub(crate) fn evaluate_island_plastic_yield(
        &mut self,
        bodies: &[SolverBody],
        subset: &[usize],
        h: f32,
        events: &mut Vec<JointEvent>,
    ) {
        if subset.is_empty() || !h.is_finite() || h <= 0.0 {
            return;
        }
        let any = subset.iter().any(|&idx| {
            let j = &self.joints[idx];
            !j.broken && matches!(j.kind, JointKind::Fixed(cfg) if cfg.is_plastic())
        });
        if !any {
            return;
        }
        self.build_body_map(bodies);
        for &idx in subset {
            self.evaluate_plastic_yield_at(bodies, idx, h, events);
        }
    }

    /// Evaluates force/torque/shear break & stress-creak checks for joints in `subset`.
    pub(crate) fn evaluate_island_breaks(
        &mut self,
        subset: &[usize],
        h: f32,
        events: &mut Vec<JointEvent>,
    ) {
        if subset.is_empty() || !h.is_finite() || h <= 0.0 {
            return;
        }
        let inv_h = 1.0 / h;
        for &idx in subset {
            self.evaluate_break_at(idx, inv_h, events);
        }
    }

    fn wake_connected_subset(&self, bodies: &mut [SolverBody], subset: &[usize]) {
        for _ in 0..4 {
            let mut woke_any = false;
            for &j_idx in subset {
                let j = &self.joints[j_idx];
                if j.broken {
                    continue;
                }
                let sa = self.lookup_slot(j.body_a);
                let sb = self.lookup_slot(j.body_b);
                let has_active_drive = match j.kind {
                    JointKind::Hinge(h) => h.motor.enabled && h.motor.max_effort > 0.0,
                    JointKind::Ball(b) => b.drive.is_some_and(|d| d.max_torque > 0.0),
                    JointKind::Slider(s) => s.motor.enabled && s.motor.max_effort > 0.0,
                    JointKind::Distance(d) => d.winch_speed.abs() > 0.0,
                    JointKind::Spring6Dof(s) => s.max_force > 0.0 || s.max_torque > 0.0,
                    JointKind::Fixed(_) => false,
                };
                let a_dyn = sa != NO_SLOT && !bodies[sa].is_static();
                let b_dyn = sb != NO_SLOT && !bodies[sb].is_static();
                let a_awake = a_dyn && !bodies[sa].asleep;
                let b_awake = b_dyn && !bodies[sb].asleep;
                if a_dyn && bodies[sa].asleep && (b_awake || has_active_drive) {
                    bodies[sa].asleep = false;
                    woke_any = true;
                }
                if b_dyn && bodies[sb].asleep && (a_awake || has_active_drive) {
                    bodies[sb].asleep = false;
                    woke_any = true;
                }
            }
            if !woke_any {
                break;
            }
        }
    }

    fn wake_connected(&self, bodies: &mut [SolverBody]) {
        // Propagate waking across active joints (handles chains cleanly in bounded passes).
        for _ in 0..4 {
            let mut woke_any = false;
            for j in &self.joints {
                if j.broken {
                    continue;
                }
                let sa = self.lookup_slot(j.body_a);
                let sb = self.lookup_slot(j.body_b);
                let has_active_drive = match j.kind {
                    JointKind::Hinge(h) => h.motor.enabled && h.motor.max_effort > 0.0,
                    JointKind::Ball(b) => b.drive.is_some_and(|d| d.max_torque > 0.0),
                    JointKind::Slider(s) => s.motor.enabled && s.motor.max_effort > 0.0,
                    JointKind::Distance(d) => d.winch_speed.abs() > 0.0,
                    JointKind::Spring6Dof(s) => s.max_force > 0.0 || s.max_torque > 0.0,
                    JointKind::Fixed(_) => false,
                };
                let a_dyn = sa != NO_SLOT && !bodies[sa].is_static();
                let b_dyn = sb != NO_SLOT && !bodies[sb].is_static();
                let a_awake = a_dyn && !bodies[sa].asleep;
                let b_awake = b_dyn && !bodies[sb].asleep;
                if a_dyn && bodies[sa].asleep && (b_awake || has_active_drive) {
                    bodies[sa].asleep = false;
                    woke_any = true;
                }
                if b_dyn && bodies[sb].asleep && (a_awake || has_active_drive) {
                    bodies[sb].asleep = false;
                    woke_any = true;
                }
            }
            if !woke_any {
                break;
            }
        }
    }

    fn prepare_only(&mut self, bodies: &[SolverBody], h: f32, advance_winch: bool) {
        self.prepare_only_subset(bodies, None, h, advance_winch);
    }

    fn prepare_only_subset(
        &mut self,
        bodies: &[SolverBody],
        subset: Option<&[usize]>,
        h: f32,
        advance_winch: bool,
    ) {
        self.prepared.clear();
        self.dist_batch_quads.clear();
        self.dist_in_quad.clear();

        // Pre-pass: gather active joint anchor transforms in 4-wide SIMD chunks (`quat_rotate4`).
        let cap = subset.map_or(self.joints.len(), |s| s.len());
        let mut active_indices: Vec<(usize, usize, usize)> = Vec::with_capacity(cap);
        let mut push_active = |j_idx: usize| {
            let j = &self.joints[j_idx];
            if j.broken {
                return;
            }
            let sa = self.lookup_slot(j.body_a);
            let sb = self.lookup_slot(j.body_b);
            let ba = Self::read_body(bodies, sa);
            let bb = Self::read_body(bodies, sb);
            if ba.is_static() && bb.is_static() {
                return;
            }
            if (ba.is_static() || ba.asleep) && (bb.is_static() || bb.asleep) {
                return;
            }
            active_indices.push((j_idx, sa, sb));
        };
        if let Some(sub) = subset {
            for &j_idx in sub {
                push_active(j_idx);
            }
        } else {
            for j_idx in 0..self.joints.len() {
                push_active(j_idx);
            }
        }

        let n_active = active_indices.len();
        let mut ra_list = vec![ZERO3; n_active];
        let mut rb_list = vec![ZERO3; n_active];
        let mut k = 0;
        while k + 4 <= n_active {
            let mut qax = [0.0; 4];
            let mut qay = [0.0; 4];
            let mut qaz = [0.0; 4];
            let mut qaw = [1.0; 4];
            let mut lax = [0.0; 4];
            let mut lay = [0.0; 4];
            let mut laz = [0.0; 4];
            let mut qbx = [0.0; 4];
            let mut qby = [0.0; 4];
            let mut qbz = [0.0; 4];
            let mut qbw = [1.0; 4];
            let mut lbx = [0.0; 4];
            let mut lby = [0.0; 4];
            let mut lbz = [0.0; 4];
            for lane in 0..4 {
                let (j_idx, sa, sb) = active_indices[k + lane];
                let j = &self.joints[j_idx];
                let ba = Self::read_body(bodies, sa);
                let bb = Self::read_body(bodies, sb);
                qax[lane] = ba.rot[0];
                qay[lane] = ba.rot[1];
                qaz[lane] = ba.rot[2];
                qaw[lane] = ba.rot[3];
                lax[lane] = j.local_a[0];
                lay[lane] = j.local_a[1];
                laz[lane] = j.local_a[2];
                qbx[lane] = bb.rot[0];
                qby[lane] = bb.rot[1];
                qbz[lane] = bb.rot[2];
                qbw[lane] = bb.rot[3];
                lbx[lane] = j.local_b[0];
                lby[lane] = j.local_b[1];
                lbz[lane] = j.local_b[2];
            }
            let (rax, ray, raz) = quat_rotate4(qax, qay, qaz, qaw, lax, lay, laz);
            let (rbx, rby, rbz) = quat_rotate4(qbx, qby, qbz, qbw, lbx, lby, lbz);
            for lane in 0..4 {
                ra_list[k + lane] = [rax[lane], ray[lane], raz[lane]];
                rb_list[k + lane] = [rbx[lane], rby[lane], rbz[lane]];
            }
            k += 4;
        }
        while k < n_active {
            let (j_idx, sa, sb) = active_indices[k];
            let j = &self.joints[j_idx];
            let ba = Self::read_body(bodies, sa);
            let bb = Self::read_body(bodies, sb);
            ra_list[k] = quat_rotate(ba.rot, j.local_a);
            rb_list[k] = quat_rotate(bb.rot, j.local_b);
            k += 1;
        }

        for idx in 0..n_active {
            let (j_idx, sa, sb) = active_indices[idx];
            let ba = Self::read_body(bodies, sa);
            let bb = Self::read_body(bodies, sb);
            let inv_ma = if ba.is_static() { 0.0 } else { ba.inv_mass };
            let inv_mb = if bb.is_static() { 0.0 } else { bb.inv_mass };
            let ia = if ba.is_static() { ZERO_M3 } else { ba.inv_inertia_world };
            let ib = if bb.is_static() { ZERO_M3 } else { bb.inv_inertia_world };
            let ra = ra_list[idx];
            let rb = rb_list[idx];
            let pa = v_add(ba.pos, ra);
            let pb = v_add(bb.pos, rb);
            let d = v_sub(pb, pa);

            let common = PreparedCommon {
                joint_idx: j_idx,
                slot_a: sa,
                slot_b: sb,
                inv_ma,
                inv_mb,
                ia,
                ib,
                ra,
                rb,
            };

            let kind = match self.joints[j_idx].kind {
                JointKind::Fixed(cfg) => {
                    let k_lin = point_k_matrix(inv_ma + inv_mb, ra, &ia, rb, &ib);
                    let k_ang = m3_add(&ia, &ib);
                    let q_target = quat_mul(ba.rot, quat_norm(cfg.rel_rot));
                    let ang_err = quat_error_vec(bb.rot, q_target);
                    if cfg.break_on_pull || cfg.shear_break_force.is_finite() {
                        // A static side has no middle of its own: it counts at its anchor.
                        let ca = if ba.is_static() { pa } else { ba.pos };
                        let cb = if bb.is_static() { pb } else { bb.pos };
                        let fallback = v_unit_or(rb, [0.0, 1.0, 0.0]);
                        self.joints[j_idx].cache.pull_axis = v_unit_or(v_sub(cb, ca), fallback);
                    }
                    PreparedKind::Fixed {
                        lin_err: d,
                        lin_eff: m3_inv(&k_lin),
                        lin_soft: cfg.linear_softness.coeffs(h),
                        ang_err,
                        ang_eff: m3_inv(&k_ang),
                        ang_soft: cfg.angular_softness.coeffs(h),
                        max_ang_imp: if cfg.is_plastic() { cfg.yield_torque * h } else { f32::INFINITY },
                    }
                }
                JointKind::Hinge(cfg) => {
                    let k_lin = point_k_matrix(inv_ma + inv_mb, ra, &ia, rb, &ib);
                    let a1 = v_unit_or(quat_rotate(ba.rot, cfg.axis_a), [0.0, 1.0, 0.0]);
                    let a2 = v_unit_or(quat_rotate(bb.rot, cfg.axis_b), a1);
                    let (t1, t2) = ortho_basis(a1);
                    let raw_cross = v_cross(a1, a2);
                    let sin_t = v_len(raw_cross);
                    let cos_t = v_dot(a1, a2);
                    let align_vec = if sin_t > 1e-6 {
                        v_scale(raw_cross, crate::math::fast_atan2(sin_t, cos_t) / sin_t)
                    } else if cos_t < 0.0 {
                        // 180-degree antiparallel fallback.
                        v_scale(t1, PI)
                    } else {
                        raw_cross
                    };
                    let align_err = [v_dot(align_vec, t1), v_dot(align_vec, t2)];
                    let ia_ib = m3_add(&ia, &ib);
                    let m00 = v_dot(t1, m3_mul_v(&ia_ib, t1));
                    let m01 = v_dot(t1, m3_mul_v(&ia_ib, t2));
                    let m11 = v_dot(t2, m3_mul_v(&ia_ib, t2));
                    let align_eff = sym2_inv(m00, m01, m11);

                    let ua = ortho_perp(a1, quat_rotate(ba.rot, cfg.ref_a));
                    let va = v_cross(a1, ua);
                    let ub = ortho_perp(a2, quat_rotate(bb.rot, cfg.ref_b));
                    let raw_angle = crate::math::fast_atan2(v_dot(ub, va), v_dot(ub, ua));
                    let cache = &mut self.joints[j_idx].cache;
                    let angle = if cfg.limits.is_some() {
                        if cache.hinge_angle_init {
                            cache.hinge_angle + wrap_pi(raw_angle - cache.hinge_angle)
                        } else {
                            cache.hinge_angle_init = true;
                            raw_angle
                        }
                    } else {
                        cache.hinge_angle_init = false;
                        raw_angle
                    };
                    cache.hinge_angle = angle;

                    let lin_eff = m3_inv(&k_lin);
                    let ka = angular_row_k(&ia, &ib, a1);
                    let axis_eff = if ka > 1e-12 { 1.0 / ka } else { 0.0 };
                    // Schur complement of 3-DOF anchor lock gives exact parallel-axis hinge inertia.
                    let kpa = v_add(v_cross(m3_mul_v(&ib, a1), rb), v_cross(m3_mul_v(&ia, a1), ra));
                    let ka_coupled = (ka - v_dot(kpa, m3_mul_v(&lin_eff, kpa))).max(ka * 1e-4);
                    let motor_eff = if ka_coupled > 1e-12 { 1.0 / ka_coupled } else { axis_eff };
                    let soft = cfg.softness.coeffs(h);
                    PreparedKind::Hinge {
                        lin_err: d,
                        lin_eff,
                        lin_soft: soft,
                        t1,
                        t2,
                        align_err,
                        align_eff,
                        align_soft: soft,
                        axis: a1,
                        axis_eff,
                        motor_eff,
                        angle,
                        limits: cfg.limits,
                        motor: cfg.motor,
                        motor_soft: cfg.motor.stiffness.coeffs(h),
                    }
                }
                JointKind::Ball(cfg) => {
                    let k_lin = point_k_matrix(inv_ma + inv_mb, ra, &ia, rb, &ib);
                    let lin_eff = m3_inv(&k_lin);
                    let lin_soft = cfg.softness.coeffs(h);
                    let qfa = quat_mul(ba.rot, quat_norm(cfg.frame_a));
                    let qfb = quat_mul(bb.rot, quat_norm(cfg.frame_b));
                    let mut qrel = quat_mul(quat_conj(qfa), qfb);
                    if qrel[3] < 0.0 {
                        qrel = [-qrel[0], -qrel[1], -qrel[2], -qrel[3]];
                    }
                    // Exact swing-twist decomposition: qrel = q_swing * q_twist (twist around +X).
                    let twist_len = (qrel[0] * qrel[0] + qrel[3] * qrel[3]).sqrt();
                    let q_twist = if twist_len > 1e-6 {
                        [qrel[0] / twist_len, 0.0, 0.0, qrel[3] / twist_len]
                    } else {
                        ID_QUAT
                    };
                    let q_swing = quat_mul(qrel, quat_conj(q_twist));
                    let twist_angle = 2.0 * crate::math::fast_atan2(q_twist[0], q_twist[3]);
                    let twist_axis = v_unit_or(quat_rotate(qfb, [1.0, 0.0, 0.0]), [1.0, 0.0, 0.0]);
                    let kt = angular_row_k(&ia, &ib, twist_axis);
                    let twist_eff = if kt > 1e-12 { 1.0 / kt } else { 0.0 };

                    let (has_swing, swing_axis, swing_err, swing_eff) =
                        if let Some([sy_max, sz_max]) = cfg.swing_cone {
                            let sy = q_swing[1];
                            let sz = q_swing[2];
                            let sr = (sy * sy + sz * sz).sqrt();
                            let (ay, az) = if sr > 1e-6 {
                                let ang = 2.0 * crate::math::fast_atan2(sr, q_swing[3].abs());
                                (ang * sy / sr, ang * sz / sr)
                            } else {
                                (2.0 * sy, 2.0 * sz)
                            };
                            let a = sy_max.max(1e-4);
                            let b = sz_max.max(1e-4);
                            let e_val = (ay / a) * (ay / a) + (az / b) * (az / b);
                            let e_sqrt = e_val.sqrt();
                            if e_sqrt > 1e-6 {
                                let gx = ay / (a * a);
                                let gz = az / (b * b);
                                let gn = (gx * gx + gz * gz).sqrt().max(1e-8);
                                let (ny, nz) = (gx / gn, gz / gn);
                                let err = (1.0 - 1.0 / e_sqrt) * (ay * ny + az * nz);
                                let world_axis =
                                    v_unit_or(quat_rotate(qfa, [0.0, ny, nz]), [0.0, 1.0, 0.0]);
                                let ks = angular_row_k(&ia, &ib, world_axis);
                                (true, world_axis, err, if ks > 1e-12 { 1.0 / ks } else { 0.0 })
                            } else {
                                (false, [0.0, 1.0, 0.0], -a.min(b), 0.0)
                            }
                        } else {
                            (false, [0.0, 1.0, 0.0], 0.0, 0.0)
                        };

                    let (has_drive, drive_err, drive_target_vel, drive_eff, drive_soft, drive_max_imp) =
                        if let Some(drv) = cfg.drive {
                            if drv.max_torque > 0.0 {
                                let q_target = quat_mul(qfa, quat_norm(drv.target_rot));
                                let err = quat_error_vec(qfb, q_target);
                                let tvel = quat_rotate(qfa, drv.target_vel);
                                let k_ang = m3_add(&ia, &ib);
                                // Schur complement of 3-DOF anchor lock for parallel-axis limb inertia.
                                let basis = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
                                let mut kpw = [ZERO3; 3];
                                for j in 0..3 {
                                    kpw[j] = v_add(
                                        v_cross(m3_mul_v(&ib, basis[j]), rb),
                                        v_cross(m3_mul_v(&ia, basis[j]), ra),
                                    );
                                }
                                let mut k_coupled = k_ang;
                                for r in 0..3 {
                                    for c_col in 0..3 {
                                        k_coupled[r][c_col] -=
                                            v_dot(kpw[r], m3_mul_v(&lin_eff, kpw[c_col]));
                                    }
                                }
                                let eff = m3_inv(&k_coupled);
                                let drive_eff = if eff == ZERO_M3 { m3_inv(&k_ang) } else { eff };
                                (
                                    true,
                                    err,
                                    tvel,
                                    drive_eff,
                                    drv.softness.coeffs(h),
                                    drv.max_torque * h,
                                )
                            } else {
                                (false, ZERO3, ZERO3, ZERO_M3, SoftCoeffs::HARD_ZERO_BIAS, 0.0)
                            }
                        } else {
                            (false, ZERO3, ZERO3, ZERO_M3, SoftCoeffs::HARD_ZERO_BIAS, 0.0)
                        };

                    PreparedKind::Ball {
                        lin_err: d,
                        lin_eff,
                        lin_soft,
                        has_swing,
                        swing_axis,
                        swing_err,
                        swing_eff,
                        has_twist: cfg.twist_limits.is_some(),
                        twist_axis,
                        twist_angle,
                        twist_eff,
                        twist_limits: cfg.twist_limits,
                        has_drive,
                        drive_err,
                        drive_target_vel,
                        drive_eff,
                        drive_soft,
                        drive_max_imp,
                    }
                }
                JointKind::Slider(cfg) => {
                    let axis = v_unit_or(quat_rotate(ba.rot, cfg.axis_a), [1.0, 0.0, 0.0]);
                    let (t1, t2) = ortho_basis(axis);
                    // Exact prismatic lever arm on A includes anchor separation d.
                    let ra_eff = v_add(ra, d);
                    let perp_err = [v_dot(d, t1), v_dot(d, t2)];
                    let r1a = v_cross(ra_eff, t1);
                    let r2a = v_cross(ra_eff, t2);
                    let r1b = v_cross(rb, t1);
                    let r2b = v_cross(rb, t2);
                    let ia_r1a = m3_mul_v(&ia, r1a);
                    let ia_r2a = m3_mul_v(&ia, r2a);
                    let ib_r1b = m3_mul_v(&ib, r1b);
                    let ib_r2b = m3_mul_v(&ib, r2b);
                    let m00 = inv_ma + inv_mb + v_dot(r1a, ia_r1a) + v_dot(r1b, ib_r1b);
                    let m01 = v_dot(r1a, ia_r2a) + v_dot(r1b, ib_r2b);
                    let m11 = inv_ma + inv_mb + v_dot(r2a, ia_r2a) + v_dot(r2b, ib_r2b);
                    let perp_eff = sym2_inv(m00, m01, m11);

                    let k_ang = m3_add(&ia, &ib);
                    let q_target = quat_mul(ba.rot, quat_norm(cfg.rel_rot));
                    let ang_err = quat_error_vec(bb.rot, q_target);

                    let slide_pos = v_dot(d, axis);
                    let ks = linear_row_k(inv_ma + inv_mb, ra_eff, &ia, rb, &ib, axis);
                    let slide_eff = if ks > 1e-12 { 1.0 / ks } else { 0.0 };
                    let soft = cfg.softness.coeffs(h);
                    PreparedKind::Slider {
                        ra_eff,
                        axis,
                        t1,
                        t2,
                        perp_err,
                        perp_eff,
                        perp_soft: soft,
                        ang_err,
                        ang_eff: m3_inv(&k_ang),
                        ang_soft: soft,
                        slide_pos,
                        slide_eff,
                        limits: cfg.limits,
                        friction_max_imp: cfg.friction.max(0.0) * h,
                        motor: cfg.motor,
                        motor_soft: cfg.motor.stiffness.coeffs(h),
                    }
                }
                JointKind::Distance(mut cfg) => {
                    // Advance motorized winch length once per step before computing error & velocity bias.
                    let old_max = cfg.max_dist;
                    let mut effective_speed = 0.0;
                    if cfg.winch_speed != 0.0 {
                        let lo = cfg.winch_min_dist.max(cfg.min_dist).max(0.0);
                        let hi = cfg.winch_max_dist.max(lo);
                        let new_max = (old_max - cfg.winch_speed * h).clamp(lo, hi);
                        effective_speed = (old_max - new_max) / h;
                        if advance_winch {
                            cfg.max_dist = new_max;
                            self.joints[j_idx].kind = JointKind::Distance(cfg);
                        }
                    }
                    let dist = v_len(d);
                    let axis = if dist > 1e-6 { v_scale(d, 1.0 / dist) } else { [0.0, 1.0, 0.0] };
                    let rxa = v_cross(ra, axis);
                    let rxb = v_cross(rb, axis);
                    let i_rxa = m3_mul_v(&ia, rxa);
                    let i_rxb = m3_mul_v(&ib, rxb);
                    let k = inv_ma + inv_mb + v_dot(rxa, i_rxa) + v_dot(rxb, i_rxb);
                    let eff_mass = if k > 1e-12 { 1.0 / k } else { 0.0 };
                    let is_rod = (cfg.max_dist - cfg.min_dist).abs() <= 1e-5;
                    let max_tension_imp = if cfg.winch_max_force.is_finite() {
                        cfg.winch_max_force.max(0.0) * h
                    } else {
                        f32::INFINITY
                    };
                    PreparedKind::Distance {
                        axis,
                        dist,
                        eff_mass,
                        min_dist: cfg.min_dist,
                        max_dist: cfg.max_dist,
                        max_target_vel: -effective_speed,
                        max_tension_imp,
                        soft: cfg.softness.coeffs(h),
                        is_rod,
                        i_rxa,
                        i_rxb,
                    }
                }
                JointKind::Spring6Dof(cfg) => {
                    let axes = [
                        quat_rotate(ba.rot, [1.0, 0.0, 0.0]),
                        quat_rotate(ba.rot, [0.0, 1.0, 0.0]),
                        quat_rotate(ba.rot, [0.0, 0.0, 1.0]),
                    ];
                    let q_target = quat_mul(ba.rot, quat_norm(cfg.rel_rot));
                    let ang_err_world = quat_error_vec(bb.rot, q_target);
                    let mut lin_err = [0.0; 3];
                    let mut lin_eff = [0.0; 3];
                    let mut lin_soft = [SoftCoeffs::HARD_ZERO_BIAS; 3];
                    let mut lin_active = [false; 3];
                    let mut ang_err = [0.0; 3];
                    let mut ang_eff = [0.0; 3];
                    let mut ang_soft = [SoftCoeffs::HARD_ZERO_BIAS; 3];
                    let mut ang_active = [false; 3];
                    for i in 0..3 {
                        lin_err[i] = v_dot(d, axes[i]);
                        let kl = linear_row_k(inv_ma + inv_mb, ra, &ia, rb, &ib, axes[i]);
                        lin_eff[i] = if kl > 1e-12 { 1.0 / kl } else { 0.0 };
                        lin_active[i] = cfg.linear_softness[i].hz > 0.0 && cfg.max_force > 0.0;
                        lin_soft[i] = cfg.linear_softness[i].coeffs(h);

                        ang_err[i] = v_dot(ang_err_world, axes[i]);
                        let ka = angular_row_k(&ia, &ib, axes[i]);
                        ang_eff[i] = if ka > 1e-12 { 1.0 / ka } else { 0.0 };
                        ang_active[i] = cfg.angular_softness[i].hz > 0.0 && cfg.max_torque > 0.0;
                        ang_soft[i] = cfg.angular_softness[i].coeffs(h);
                    }
                    PreparedKind::Spring6Dof {
                        axes,
                        lin_err,
                        lin_eff,
                        lin_soft,
                        lin_active,
                        ang_err,
                        ang_eff,
                        ang_soft,
                        ang_active,
                        max_lin_imp: if cfg.max_force.is_finite() {
                            cfg.max_force.max(0.0) * h
                        } else {
                            f32::INFINITY
                        },
                        max_ang_imp: if cfg.max_torque.is_finite() {
                            cfg.max_torque.max(0.0) * h
                        } else {
                            f32::INFINITY
                        },
                    }
                }
            };

            self.prepared.push(PreparedJoint { common, kind });
        }

        // Form disjoint 4-wide SIMD batches for taut/rod Distance joints whose dynamic bodies do not overlap.
        self.dist_in_quad.resize(self.prepared.len(), false);
        self.dist_in_quad.fill(false);
        let mut candidates: Vec<usize> = Vec::new();
        for (pi, p) in self.prepared.iter().enumerate() {
            if let PreparedKind::Distance { is_rod, dist, max_dist, min_dist, .. } = p.kind {
                // Batch rods or strictly taut cables (single-row equations with no lower-limit coupling).
                if is_rod || (min_dist <= 0.0 && dist >= max_dist) {
                    candidates.push(pi);
                }
            }
        }
        let mut used_cand = vec![false; candidates.len()];
        for start in 0..candidates.len() {
            if used_cand[start] {
                continue;
            }
            let mut quad = [0usize; 4];
            let mut quad_cand = [0usize; 4];
            let mut count = 0usize;
            let mut dyn_slots = [NO_SLOT; 8];
            let mut n_slots = 0usize;
            for ci in start..candidates.len() {
                if used_cand[ci] {
                    continue;
                }
                let pi = candidates[ci];
                let c = &self.prepared[pi].common;
                let conflict_a = c.inv_ma > 0.0
                    && c.slot_a != NO_SLOT
                    && dyn_slots[..n_slots].contains(&c.slot_a);
                let conflict_b = c.inv_mb > 0.0
                    && c.slot_b != NO_SLOT
                    && dyn_slots[..n_slots].contains(&c.slot_b);
                if conflict_a || conflict_b {
                    continue;
                }
                quad[count] = pi;
                quad_cand[count] = ci;
                count += 1;
                if c.inv_ma > 0.0 && c.slot_a != NO_SLOT {
                    dyn_slots[n_slots] = c.slot_a;
                    n_slots += 1;
                }
                if c.inv_mb > 0.0 && c.slot_b != NO_SLOT {
                    dyn_slots[n_slots] = c.slot_b;
                    n_slots += 1;
                }
                if count == 4 {
                    break;
                }
            }
            if count == 4 {
                for lane in 0..4 {
                    used_cand[quad_cand[lane]] = true;
                    self.dist_in_quad[quad[lane]] = true;
                }
                self.dist_batch_quads.push(quad);
            }
        }
    }

    fn prepare_and_warm_start(&mut self, bodies: &mut [SolverBody], h: f32, config: &SolverConfig) {
        self.build_body_map(bodies);
        self.wake_connected(bodies);
        self.prepare_only(bodies, h, true);

        let dt_ratio = if self.prev_dt > 1e-6 {
            (h / self.prev_dt).clamp(0.5, 2.0)
        } else {
            1.0
        };
        let ws = config.warm_start_factor.clamp(0.0, 1.0) * dt_ratio;
        self.prev_dt = h;
        self.apply_warm_start(bodies, ws);
    }

    fn apply_warm_start(&mut self, bodies: &mut [SolverBody], ws: f32) {
        for p in &self.prepared {
            let c = &p.common;
            let cache = &mut self.joints[c.joint_idx].cache;
            cache.scale_all(ws);

            // Clear cached unilateral impulses for strictly inactive/slack rows before warm-starting.
            match p.kind {
                PreparedKind::Hinge { angle, limits, .. } => {
                    if let Some(lim) = limits {
                        if angle > lim.min + 1e-4 {
                            cache.limit_lo = 0.0;
                        }
                        if angle < lim.max - 1e-4 {
                            cache.limit_hi = 0.0;
                        }
                    } else {
                        cache.limit_lo = 0.0;
                        cache.limit_hi = 0.0;
                    }
                    apply_linear_impulse(bodies, c, cache.lin);
                    let ang_total = v_add(
                        v_add(v_scale(match p.kind { PreparedKind::Hinge { t1, .. } => t1, _ => ZERO3 }, cache.ang[0]),
                              v_scale(match p.kind { PreparedKind::Hinge { t2, .. } => t2, _ => ZERO3 }, cache.ang[1])),
                        v_scale(
                            match p.kind { PreparedKind::Hinge { axis, .. } => axis, _ => ZERO3 },
                            cache.limit_lo + cache.limit_hi + cache.motor,
                        ),
                    );
                    apply_angular_impulse(bodies, c, ang_total);
                }
                PreparedKind::Fixed { max_ang_imp, .. } => {
                    if max_ang_imp.is_finite() {
                        // A step longer than the last scales the cache up: a plastic weld still carries no more than its yield.
                        cache.ang = clamp_vec(cache.ang, max_ang_imp);
                    }
                    apply_linear_impulse(bodies, c, cache.lin);
                    apply_angular_impulse(bodies, c, cache.ang);
                }
                PreparedKind::Ball {
                    has_swing,
                    swing_axis,
                    swing_err,
                    has_twist,
                    twist_axis,
                    twist_angle,
                    twist_limits,
                    has_drive,
                    ..
                } => {
                    if !has_swing || swing_err < -1e-4 {
                        cache.swing_limit = 0.0;
                    }
                    if let (true, Some(lim)) = (has_twist, twist_limits) {
                        if twist_angle > lim.min + 1e-4 {
                            cache.twist_lo = 0.0;
                        }
                        if twist_angle < lim.max - 1e-4 {
                            cache.twist_hi = 0.0;
                        }
                    } else {
                        cache.twist_lo = 0.0;
                        cache.twist_hi = 0.0;
                    }
                    if !has_drive {
                        cache.drive = ZERO3;
                    }
                    apply_linear_impulse(bodies, c, cache.lin);
                    let ang_total = v_add(
                        v_add(
                            v_scale(swing_axis, cache.swing_limit),
                            v_scale(twist_axis, cache.twist_lo + cache.twist_hi),
                        ),
                        cache.drive,
                    );
                    apply_angular_impulse(bodies, c, ang_total);
                }
                PreparedKind::Slider { ra_eff, axis, t1, t2, slide_pos, limits, .. } => {
                    if let Some(lim) = limits {
                        if slide_pos > lim.min + 1e-4 {
                            cache.limit_lo = 0.0;
                        }
                        if slide_pos < lim.max - 1e-4 {
                            cache.limit_hi = 0.0;
                        }
                    } else {
                        cache.limit_lo = 0.0;
                        cache.limit_hi = 0.0;
                    }
                    let lin_total = v_add(
                        v_add(v_scale(t1, cache.lin[0]), v_scale(t2, cache.lin[1])),
                        v_scale(axis, cache.limit_lo + cache.limit_hi + cache.motor + cache.friction),
                    );
                    apply_linear_impulse_arms(bodies, c, ra_eff, c.rb, lin_total);
                    apply_angular_impulse(bodies, c, cache.ang);
                }
                PreparedKind::Distance {
                    axis,
                    dist,
                    min_dist,
                    max_dist,
                    is_rod,
                    ..
                } => {
                    if is_rod {
                        apply_linear_impulse(bodies, c, v_scale(axis, cache.limit_hi));
                    } else {
                        if dist < max_dist - 1e-4 {
                            cache.limit_hi = 0.0;
                        }
                        if min_dist <= 0.0 || dist > min_dist + 1e-4 {
                            cache.limit_lo = 0.0;
                        }
                        apply_linear_impulse(
                            bodies,
                            c,
                            v_scale(axis, cache.limit_hi + cache.limit_lo),
                        );
                    }
                }
                PreparedKind::Spring6Dof { axes, .. } => {
                    let lin_total = v_add(
                        v_add(v_scale(axes[0], cache.lin[0]), v_scale(axes[1], cache.lin[1])),
                        v_scale(axes[2], cache.lin[2]),
                    );
                    let ang_total = v_add(
                        v_add(v_scale(axes[0], cache.ang[0]), v_scale(axes[1], cache.ang[1])),
                        v_scale(axes[2], cache.ang[2]),
                    );
                    apply_linear_impulse(bodies, c, lin_total);
                    apply_angular_impulse(bodies, c, ang_total);
                }
            }
        }
    }

    fn solve_velocity_iteration(
        &mut self,
        bodies: &mut [SolverBody],
        h: f32,
        use_bias: bool,
        reverse: bool,
    ) {
        // 1. Run 4-wide SIMD distance/cable batches first (disjoint dynamic bodies -> zero aliasing).
        for q_idx in 0..self.dist_batch_quads.len() {
            let quad = self.dist_batch_quads[q_idx];
            self.solve_distance_quad_simd(bodies, quad, use_bias);
        }

        // 2. Run Gauss-Seidel sweep across all remaining prepared joints (alternating forward/backward).
        let n = self.prepared.len();
        for step in 0..n {
            let pi = if reverse { n - 1 - step } else { step };
            if self.dist_in_quad[pi] {
                continue;
            }
            let p = self.prepared[pi];
            let c = &p.common;
            let cache = &mut self.joints[c.joint_idx].cache;
            solve_single_joint_velocity(bodies, c, &p.kind, cache, h, use_bias);
        }
    }

    fn solve_distance_quad_simd(
        &mut self,
        bodies: &mut [SolverBody],
        quad: [usize; 4],
        use_bias: bool,
    ) {
        let mut batch = DistanceBatch4 {
            nx: [0.0; 4],
            ny: [0.0; 4],
            nz: [0.0; 4],
            rax: [0.0; 4],
            ray: [0.0; 4],
            raz: [0.0; 4],
            rbx: [0.0; 4],
            rby: [0.0; 4],
            rbz: [0.0; 4],
            i_rxa_x: [0.0; 4],
            i_rxa_y: [0.0; 4],
            i_rxa_z: [0.0; 4],
            i_rxb_x: [0.0; 4],
            i_rxb_y: [0.0; 4],
            i_rxb_z: [0.0; 4],
            inv_ma: [0.0; 4],
            inv_mb: [0.0; 4],
            eff_mass: [0.0; 4],
            bias_rate: [0.0; 4],
            mass_coeff: [1.0; 4],
            impulse_coeff: [0.0; 4],
            error: [0.0; 4],
            target_vel: [0.0; 4],
            lambda_min: [0.0; 4],
            lambda_max: [0.0; 4],
            lambda: [0.0; 4],
        };
        let mut vel = BodyVelBatch4 {
            vax: [0.0; 4],
            vay: [0.0; 4],
            vaz: [0.0; 4],
            wax: [0.0; 4],
            way: [0.0; 4],
            waz: [0.0; 4],
            vbx: [0.0; 4],
            vby: [0.0; 4],
            vbz: [0.0; 4],
            wbx: [0.0; 4],
            wby: [0.0; 4],
            wbz: [0.0; 4],
        };

        for lane in 0..4 {
            let p = &self.prepared[quad[lane]];
            let c = &p.common;
            let ba = Self::read_body(bodies, c.slot_a);
            let bb = Self::read_body(bodies, c.slot_b);
            let PreparedKind::Distance {
                axis,
                dist,
                eff_mass,
                max_dist,
                max_target_vel,
                max_tension_imp,
                soft,
                is_rod,
                i_rxa,
                i_rxb,
                ..
            } = p.kind
            else {
                continue;
            };
            batch.nx[lane] = axis[0];
            batch.ny[lane] = axis[1];
            batch.nz[lane] = axis[2];
            batch.rax[lane] = c.ra[0];
            batch.ray[lane] = c.ra[1];
            batch.raz[lane] = c.ra[2];
            batch.rbx[lane] = c.rb[0];
            batch.rby[lane] = c.rb[1];
            batch.rbz[lane] = c.rb[2];
            batch.i_rxa_x[lane] = i_rxa[0];
            batch.i_rxa_y[lane] = i_rxa[1];
            batch.i_rxa_z[lane] = i_rxa[2];
            batch.i_rxb_x[lane] = i_rxb[0];
            batch.i_rxb_y[lane] = i_rxb[1];
            batch.i_rxb_z[lane] = i_rxb[2];
            batch.inv_ma[lane] = c.inv_ma;
            batch.inv_mb[lane] = c.inv_mb;
            batch.eff_mass[lane] = eff_mass;
            if use_bias {
                batch.bias_rate[lane] = soft.bias_rate;
                batch.mass_coeff[lane] = soft.mass_coeff;
                batch.impulse_coeff[lane] = soft.impulse_coeff;
                batch.error[lane] = dist - max_dist;
            } else {
                batch.bias_rate[lane] = 0.0;
                batch.mass_coeff[lane] = 1.0;
                batch.impulse_coeff[lane] = 0.0;
                batch.error[lane] = 0.0;
            }
            batch.target_vel[lane] = max_target_vel;
            batch.lambda_min[lane] = -max_tension_imp;
            batch.lambda_max[lane] = if is_rod { max_tension_imp } else { 0.0 };
            batch.lambda[lane] = self.joints[c.joint_idx].cache.limit_hi;

            vel.vax[lane] = ba.vel[0];
            vel.vay[lane] = ba.vel[1];
            vel.vaz[lane] = ba.vel[2];
            vel.wax[lane] = ba.spin[0];
            vel.way[lane] = ba.spin[1];
            vel.waz[lane] = ba.spin[2];
            vel.vbx[lane] = bb.vel[0];
            vel.vby[lane] = bb.vel[1];
            vel.vbz[lane] = bb.vel[2];
            vel.wbx[lane] = bb.spin[0];
            vel.wby[lane] = bb.spin[1];
            vel.wbz[lane] = bb.spin[2];
        }

        solve_distance_batch_4(&mut batch, &mut vel);

        for lane in 0..4 {
            let p = &self.prepared[quad[lane]];
            let c = &p.common;
            self.joints[c.joint_idx].cache.limit_hi = batch.lambda[lane];
            if c.inv_ma > 0.0 && c.slot_a != NO_SLOT {
                bodies[c.slot_a].vel = [vel.vax[lane], vel.vay[lane], vel.vaz[lane]];
                bodies[c.slot_a].spin = [vel.wax[lane], vel.way[lane], vel.waz[lane]];
            }
            if c.inv_mb > 0.0 && c.slot_b != NO_SLOT {
                bodies[c.slot_b].vel = [vel.vbx[lane], vel.vby[lane], vel.vbz[lane]];
                bodies[c.slot_b].spin = [vel.wbx[lane], vel.wby[lane], vel.wbz[lane]];
            }
        }
    }

    /// Zero-bias velocity relaxation pass (removes phantom Baumgarte velocity without disturbing warm-start impulses).
    fn relax_velocity_iteration(&self, bodies: &mut [SolverBody], reverse: bool) {
        let n = self.prepared.len();
        for step in 0..n {
            let pi = if reverse { n - 1 - step } else { step };
            let p = &self.prepared[pi];
            let c = &p.common;
            let ba = Self::read_body(bodies, c.slot_a);
            let bb = Self::read_body(bodies, c.slot_b);
            match p.kind {
                PreparedKind::Fixed { lin_eff, ang_eff, max_ang_imp, .. } => {
                    let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
                    let dl = v_neg(m3_mul_v(&lin_eff, vrel));
                    apply_linear_impulse(bodies, c, dl);
                    let wrel = v_sub(bb.spin, ba.spin);
                    let mut dw = v_neg(m3_mul_v(&ang_eff, wrel));
                    if max_ang_imp.is_finite() {
                        // Only the headroom left under the yield: a weld at its yield keeps bending.
                        let room = (max_ang_imp - v_len(self.joints[c.joint_idx].cache.ang)).max(0.0);
                        dw = clamp_vec(dw, room);
                    }
                    apply_angular_impulse(bodies, c, dw);
                }
                PreparedKind::Hinge { lin_eff, t1, t2, align_eff, .. } => {
                    let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
                    let dl = v_neg(m3_mul_v(&lin_eff, vrel));
                    apply_linear_impulse(bodies, c, dl);
                    let ba = Self::read_body(bodies, c.slot_a);
                    let bb = Self::read_body(bodies, c.slot_b);
                    let wrel = v_sub(bb.spin, ba.spin);
                    let jv0 = v_dot(wrel, t1);
                    let jv1 = v_dot(wrel, t2);
                    let d0 = -(align_eff.0 * jv0 + align_eff.1 * jv1);
                    let d1 = -(align_eff.1 * jv0 + align_eff.2 * jv1);
                    apply_angular_impulse(bodies, c, v_add(v_scale(t1, d0), v_scale(t2, d1)));
                }
                PreparedKind::Ball { lin_eff, .. } => {
                    let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
                    let dl = v_neg(m3_mul_v(&lin_eff, vrel));
                    apply_linear_impulse(bodies, c, dl);
                }
                PreparedKind::Slider { ra_eff, t1, t2, perp_eff, ang_eff, .. } => {
                    let vrel = point_rel_vel(&ba, ra_eff, &bb, c.rb);
                    let jv0 = v_dot(vrel, t1);
                    let jv1 = v_dot(vrel, t2);
                    let d0 = -(perp_eff.0 * jv0 + perp_eff.1 * jv1);
                    let d1 = -(perp_eff.1 * jv0 + perp_eff.2 * jv1);
                    apply_linear_impulse_arms(
                        bodies,
                        c,
                        ra_eff,
                        c.rb,
                        v_add(v_scale(t1, d0), v_scale(t2, d1)),
                    );
                    let ba = Self::read_body(bodies, c.slot_a);
                    let bb = Self::read_body(bodies, c.slot_b);
                    let wrel = v_sub(bb.spin, ba.spin);
                    let dw = v_neg(m3_mul_v(&ang_eff, wrel));
                    apply_angular_impulse(bodies, c, dw);
                }
                PreparedKind::Distance {
                    axis,
                    dist,
                    eff_mass,
                    min_dist,
                    max_dist,
                    max_target_vel,
                    is_rod,
                    ..
                } => {
                    let jv = v_dot(point_rel_vel(&ba, c.ra, &bb, c.rb), axis);
                    if is_rod || (dist >= max_dist && jv > max_target_vel) {
                        let dl = -eff_mass * (jv - max_target_vel);
                        apply_linear_impulse(bodies, c, v_scale(axis, dl));
                    } else if min_dist > 0.0 && dist <= min_dist && jv < 0.0 {
                        let dl = -eff_mass * jv;
                        apply_linear_impulse(bodies, c, v_scale(axis, dl));
                    }
                }
                PreparedKind::Spring6Dof { .. } => {
                    // Force-limited springs never get rigid zero-bias velocity clamping.
                }
            }
        }
    }

    /// XPBD / Nonlinear Gauss-Seidel soft position projection eliminating geometric anchor & limit drift.
    fn solve_positions_internal(
        &self,
        bodies: &mut [SolverBody],
        h: f32,
        config: &SolverConfig,
    ) {
        let n = self.joints.len();
        for iter in 0..config.position_iters {
            let reverse = iter % 2 == 1;
            for step in 0..n {
                let ji = if reverse { n - 1 - step } else { step };
                self.solve_joint_position_step(bodies, ji, h, config);
            }
        }
    }

    fn solve_joint_position_step(
        &self,
        bodies: &mut [SolverBody],
        ji: usize,
        h: f32,
        config: &SolverConfig,
    ) {
        let j = &self.joints[ji];
        if j.broken {
            return;
        }
        let sa = self.lookup_slot(j.body_a);
        let sb = self.lookup_slot(j.body_b);
        let ba = Self::read_body(bodies, sa);
        let bb = Self::read_body(bodies, sb);
        if ba.is_static() && bb.is_static() {
            return;
        }
        if (ba.is_static() || ba.asleep) && (bb.is_static() || bb.asleep) {
            return;
        }
        let inv_ma = if ba.is_static() { 0.0 } else { ba.inv_mass };
        let inv_mb = if bb.is_static() { 0.0 } else { bb.inv_mass };
        let ia = if ba.is_static() { ZERO_M3 } else { ba.inv_inertia_world };
        let ib = if bb.is_static() { ZERO_M3 } else { bb.inv_inertia_world };
        let ra = quat_rotate(ba.rot, j.local_a);
        let rb = quat_rotate(bb.rot, j.local_b);
        let d = v_sub(v_add(bb.pos, rb), v_add(ba.pos, ra));

        match j.kind {
            JointKind::Fixed(cfg) => {
                let alpha_l = cfg.linear_softness.pos_factor(h);
                let err = slop_clamp_vec(
                    v_scale(d, alpha_l),
                    config.pos_slop,
                    config.max_pos_correction,
                );
                if v_len_sq(err) > 1e-12 {
                    let k = point_k_matrix(inv_ma + inv_mb, ra, &ia, rb, &ib);
                    let dl = v_neg(m3_mul_v(&m3_inv(&k), err));
                    apply_pos_linear(bodies, sa, sb, inv_ma, inv_mb, &ia, &ib, ra, rb, dl);
                }
                // A weld giving at its yield is not set straight again: its bend is where it now holds.
                if cfg.is_plastic() && v_len(j.cache.ang) >= cfg.yield_torque * h * YIELDING {
                    return;
                }
                        let ba = Self::read_body(bodies, sa);
                        let bb = Self::read_body(bodies, sb);
                        let q_target = quat_mul(ba.rot, quat_norm(cfg.rel_rot));
                        let alpha_a = cfg.angular_softness.pos_factor(h);
                        let aerr = slop_clamp_vec(
                            v_scale(quat_error_vec(bb.rot, q_target), alpha_a),
                            config.ang_slop,
                            config.max_ang_correction,
                        );
                        if v_len_sq(aerr) > 1e-12 {
                            let k = m3_add(&ia, &ib);
                            let dl = v_neg(m3_mul_v(&m3_inv(&k), aerr));
                            apply_pos_angular(bodies, sa, sb, &ia, &ib, dl);
                        }
                    }
                    JointKind::Hinge(cfg) => {
                        let alpha = cfg.softness.pos_factor(h);
                        let err = slop_clamp_vec(
                            v_scale(d, alpha),
                            config.pos_slop,
                            config.max_pos_correction,
                        );
                        if v_len_sq(err) > 1e-12 {
                            let k = point_k_matrix(inv_ma + inv_mb, ra, &ia, rb, &ib);
                            let dl = v_neg(m3_mul_v(&m3_inv(&k), err));
                            apply_pos_linear(bodies, sa, sb, inv_ma, inv_mb, &ia, &ib, ra, rb, dl);
                        }
                        let ba = Self::read_body(bodies, sa);
                        let bb = Self::read_body(bodies, sb);
                        let a1 = v_unit_or(quat_rotate(ba.rot, cfg.axis_a), [0.0, 1.0, 0.0]);
                        let a2 = v_unit_or(quat_rotate(bb.rot, cfg.axis_b), a1);
                        let (t1, t2) = ortho_basis(a1);
                        let raw_cross = v_cross(a1, a2);
                        let sin_t = v_len(raw_cross);
                        let cos_t = v_dot(a1, a2);
                        let align_vec = if sin_t > 1e-6 {
                            v_scale(raw_cross, crate::math::fast_atan2(sin_t, cos_t) / sin_t)
                        } else {
                            raw_cross
                        };
                        let e0 = slop_clamp_scalar(
                            v_dot(align_vec, t1) * alpha,
                            config.ang_slop,
                            config.max_ang_correction,
                        );
                        let e1 = slop_clamp_scalar(
                            v_dot(align_vec, t2) * alpha,
                            config.ang_slop,
                            config.max_ang_correction,
                        );
                        if e0 * e0 + e1 * e1 > 1e-12 {
                            let ia_ib = m3_add(&ia, &ib);
                            let eff = sym2_inv(
                                v_dot(t1, m3_mul_v(&ia_ib, t1)),
                                v_dot(t1, m3_mul_v(&ia_ib, t2)),
                                v_dot(t2, m3_mul_v(&ia_ib, t2)),
                            );
                            let d0 = -(eff.0 * e0 + eff.1 * e1);
                            let d1 = -(eff.1 * e0 + eff.2 * e1);
                            apply_pos_angular(
                                bodies,
                                sa,
                                sb,
                                &ia,
                                &ib,
                                v_add(v_scale(t1, d0), v_scale(t2, d1)),
                            );
                        }
                        if let Some(lim) = cfg.limits {
                            let ba = Self::read_body(bodies, sa);
                            let bb = Self::read_body(bodies, sb);
                            let a1 = v_unit_or(quat_rotate(ba.rot, cfg.axis_a), [0.0, 1.0, 0.0]);
                            let a2 = v_unit_or(quat_rotate(bb.rot, cfg.axis_b), a1);
                            let ua = ortho_perp(a1, quat_rotate(ba.rot, cfg.ref_a));
                            let va = v_cross(a1, ua);
                            let ub = ortho_perp(a2, quat_rotate(bb.rot, cfg.ref_b));
                            let raw_angle = crate::math::fast_atan2(v_dot(ub, va), v_dot(ub, ua));
                            let angle = if j.cache.hinge_angle_init {
                                j.cache.hinge_angle + wrap_pi(raw_angle - j.cache.hinge_angle)
                            } else {
                                raw_angle
                            };
                            let viol = if angle < lim.min {
                                angle - lim.min
                            } else if angle > lim.max {
                                angle - lim.max
                            } else {
                                0.0
                            };
                            let c_err = slop_clamp_scalar(
                                viol * alpha,
                                config.ang_slop,
                                config.max_ang_correction,
                            );
                            if c_err.abs() > 1e-6 {
                                let k = angular_row_k(&ia, &ib, a1);
                                if k > 1e-12 {
                                    let dl = -c_err / k;
                                    apply_pos_angular(bodies, sa, sb, &ia, &ib, v_scale(a1, dl));
                                }
                            }
                        }
                    }
                    JointKind::Ball(cfg) => {
                        let alpha = cfg.softness.pos_factor(h);
                        let err = slop_clamp_vec(
                            v_scale(d, alpha),
                            config.pos_slop,
                            config.max_pos_correction,
                        );
                        if v_len_sq(err) > 1e-12 {
                            let k = point_k_matrix(inv_ma + inv_mb, ra, &ia, rb, &ib);
                            let dl = v_neg(m3_mul_v(&m3_inv(&k), err));
                            apply_pos_linear(bodies, sa, sb, inv_ma, inv_mb, &ia, &ib, ra, rb, dl);
                        }
                        if cfg.swing_cone.is_some() || cfg.twist_limits.is_some() {
                            let ba = Self::read_body(bodies, sa);
                            let bb = Self::read_body(bodies, sb);
                            let qfa = quat_mul(ba.rot, quat_norm(cfg.frame_a));
                            let qfb = quat_mul(bb.rot, quat_norm(cfg.frame_b));
                            let mut qrel = quat_mul(quat_conj(qfa), qfb);
                            if qrel[3] < 0.0 {
                                qrel = [-qrel[0], -qrel[1], -qrel[2], -qrel[3]];
                            }
                            let twist_len = (qrel[0] * qrel[0] + qrel[3] * qrel[3]).sqrt();
                            let q_twist = if twist_len > 1e-6 {
                                [qrel[0] / twist_len, 0.0, 0.0, qrel[3] / twist_len]
                            } else {
                                ID_QUAT
                            };
                            let q_swing = quat_mul(qrel, quat_conj(q_twist));
                            if let Some([sy_max, sz_max]) = cfg.swing_cone {
                                let (sy, sz) = (q_swing[1], q_swing[2]);
                                let sr = (sy * sy + sz * sz).sqrt();
                                let (ay, az) = if sr > 1e-6 {
                                    let ang = 2.0 * crate::math::fast_atan2(sr, q_swing[3].abs());
                                    (ang * sy / sr, ang * sz / sr)
                                } else {
                                    (2.0 * sy, 2.0 * sz)
                                };
                                let a = sy_max.max(1e-4);
                                let b = sz_max.max(1e-4);
                                let e_sqrt = ((ay / a) * (ay / a) + (az / b) * (az / b)).sqrt();
                                if e_sqrt > 1.0 + 1e-5 {
                                    let gx = ay / (a * a);
                                    let gz = az / (b * b);
                                    let gn = (gx * gx + gz * gz).sqrt().max(1e-8);
                                    let (ny, nz) = (gx / gn, gz / gn);
                                    let viol = (1.0 - 1.0 / e_sqrt) * (ay * ny + az * nz);
                                    let axis = v_unit_or(quat_rotate(qfa, [0.0, ny, nz]), [0.0, 1.0, 0.0]);
                                    let k = angular_row_k(&ia, &ib, axis);
                                    if k > 1e-12 {
                                        let c_err = (viol * alpha).min(config.max_ang_correction);
                                        apply_pos_angular(bodies, sa, sb, &ia, &ib, v_scale(axis, -c_err / k));
                                    }
                                }
                            }
                            if let Some(lim) = cfg.twist_limits {
                                let twist_angle = 2.0 * crate::math::fast_atan2(q_twist[0], q_twist[3]);
                                let viol = if twist_angle < lim.min {
                                    twist_angle - lim.min
                                } else if twist_angle > lim.max {
                                    twist_angle - lim.max
                                } else {
                                    0.0
                                };
                                if viol.abs() > 1e-5 {
                                    let axis = v_unit_or(quat_rotate(qfb, [1.0, 0.0, 0.0]), [1.0, 0.0, 0.0]);
                                    let k = angular_row_k(&ia, &ib, axis);
                                    if k > 1e-12 {
                                        let c_err = (viol * alpha)
                                            .clamp(-config.max_ang_correction, config.max_ang_correction);
                                        apply_pos_angular(bodies, sa, sb, &ia, &ib, v_scale(axis, -c_err / k));
                                    }
                                }
                            }
                        }
                    }
                    JointKind::Slider(cfg) => {
                        let alpha = cfg.softness.pos_factor(h);
                        let axis = v_unit_or(quat_rotate(ba.rot, cfg.axis_a), [1.0, 0.0, 0.0]);
                        let (t1, t2) = ortho_basis(axis);
                        let ra_eff = v_add(ra, d);
                        let e0 = (v_dot(d, t1) * alpha)
                            .clamp(-config.max_pos_correction, config.max_pos_correction);
                        let e1 = (v_dot(d, t2) * alpha)
                            .clamp(-config.max_pos_correction, config.max_pos_correction);
                        if e0 * e0 + e1 * e1 > 1e-12 {
                            let r1a = v_cross(ra_eff, t1);
                            let r2a = v_cross(ra_eff, t2);
                            let r1b = v_cross(rb, t1);
                            let r2b = v_cross(rb, t2);
                            let m00 = inv_ma + inv_mb
                                + v_dot(r1a, m3_mul_v(&ia, r1a))
                                + v_dot(r1b, m3_mul_v(&ib, r1b));
                            let m01 = v_dot(r1a, m3_mul_v(&ia, r2a)) + v_dot(r1b, m3_mul_v(&ib, r2b));
                            let m11 = inv_ma + inv_mb
                                + v_dot(r2a, m3_mul_v(&ia, r2a))
                                + v_dot(r2b, m3_mul_v(&ib, r2b));
                            let eff = sym2_inv(m00, m01, m11);
                            let d0 = -(eff.0 * e0 + eff.1 * e1);
                            let d1 = -(eff.1 * e0 + eff.2 * e1);
                            apply_pos_linear(
                                bodies,
                                sa,
                                sb,
                                inv_ma,
                                inv_mb,
                                &ia,
                                &ib,
                                ra_eff,
                                rb,
                                v_add(v_scale(t1, d0), v_scale(t2, d1)),
                            );
                        }
                        if let Some(lim) = cfg.limits {
                            let ba = Self::read_body(bodies, sa);
                            let bb = Self::read_body(bodies, sb);
                            let ra = quat_rotate(ba.rot, j.local_a);
                            let rb = quat_rotate(bb.rot, j.local_b);
                            let d = v_sub(v_add(bb.pos, rb), v_add(ba.pos, ra));
                            let axis = v_unit_or(quat_rotate(ba.rot, cfg.axis_a), [1.0, 0.0, 0.0]);
                            let s = v_dot(d, axis);
                            let viol = if s < lim.min {
                                s - lim.min
                            } else if s > lim.max {
                                s - lim.max
                            } else {
                                0.0
                            };
                            if viol.abs() > 1e-5 {
                                let ra_eff = v_add(ra, d);
                                let k = linear_row_k(inv_ma + inv_mb, ra_eff, &ia, rb, &ib, axis);
                                if k > 1e-12 {
                                    let c_err = (viol * alpha)
                                        .clamp(-config.max_pos_correction, config.max_pos_correction);
                                    apply_pos_linear(
                                        bodies,
                                        sa,
                                        sb,
                                        inv_ma,
                                        inv_mb,
                                        &ia,
                                        &ib,
                                        ra_eff,
                                        rb,
                                        v_scale(axis, -c_err / k),
                                    );
                                }
                            }
                        }
                        let ba = Self::read_body(bodies, sa);
                        let bb = Self::read_body(bodies, sb);
                        let q_target = quat_mul(ba.rot, quat_norm(cfg.rel_rot));
                        let aerr = clamp_vec(
                            v_scale(quat_error_vec(bb.rot, q_target), alpha),
                            config.max_ang_correction,
                        );
                        if v_len_sq(aerr) > 1e-12 {
                            let k = m3_add(&ia, &ib);
                            let dl = v_neg(m3_mul_v(&m3_inv(&k), aerr));
                            apply_pos_angular(bodies, sa, sb, &ia, &ib, dl);
                        }
                    }
                    JointKind::Distance(cfg) => {
                        // Only apply XPBD position projection for stiff/rigid cables (not low-hz bungee springs
                        // or force-capped winches that may stall against an obstacle).
                        if !cfg.winch_max_force.is_finite() {
                            let dist = v_len(d);
                            let viol = if dist > cfg.max_dist {
                                dist - cfg.max_dist
                            } else if cfg.min_dist > 0.0 && dist < cfg.min_dist {
                                dist - cfg.min_dist
                            } else {
                                0.0
                            };
                            if viol.abs() > 1e-5 && dist > 1e-6 {
                                let alpha = cfg.softness.pos_factor(h);
                                let axis = v_scale(d, 1.0 / dist);
                                let k = linear_row_k(inv_ma + inv_mb, ra, &ia, rb, &ib, axis);
                                if k > 1e-12 {
                                    let c_err = (viol * alpha)
                                        .clamp(-config.max_pos_correction, config.max_pos_correction);
                                    apply_pos_linear(
                                        bodies,
                                        sa,
                                        sb,
                                        inv_ma,
                                        inv_mb,
                                        &ia,
                                        &ib,
                                        ra,
                                        rb,
                                        v_scale(axis, -c_err / k),
                                    );
                                }
                            }
                        }
                    }
                    JointKind::Spring6Dof(_) => {
                        // Soft force-limited springs resolve purely in velocity TGS-Soft space.
                    }
                }
    }

    fn evaluate_breaks(&mut self, h: f32, events: &mut Vec<JointEvent>) {
        if !h.is_finite() || h <= 0.0 {
            return;
        }
        let inv_h = 1.0 / h;
        for idx in 0..self.joints.len() {
            self.evaluate_break_at(idx, inv_h, events);
        }
    }

    fn evaluate_break_at(&mut self, idx: usize, inv_h: f32, events: &mut Vec<JointEvent>) {
        let j = &mut self.joints[idx];
        let has_fixed_shear = matches!(j.kind, JointKind::Fixed(cfg) if cfg.shear_break_force.is_finite());
        if j.broken || (!j.break_force.is_finite() && !j.break_torque.is_finite() && !has_fixed_shear) {
            return;
        }
        let (lin_imp, ang_imp) = match j.kind {
            JointKind::Fixed(_) => (v_len(j.cache.lin), v_len(j.cache.ang)),
            JointKind::Hinge(_) => {
                let t_axis = j.cache.limit_lo + j.cache.limit_hi + j.cache.motor;
                let ang = (j.cache.ang[0] * j.cache.ang[0]
                    + j.cache.ang[1] * j.cache.ang[1]
                    + t_axis * t_axis)
                    .sqrt();
                (v_len(j.cache.lin), ang)
            }
            JointKind::Ball(_) => {
                let t_twist = j.cache.twist_lo + j.cache.twist_hi;
                let ang = (v_len_sq(j.cache.drive)
                    + j.cache.swing_limit * j.cache.swing_limit
                    + t_twist * t_twist)
                    .sqrt();
                (v_len(j.cache.lin), ang)
            }
            JointKind::Slider(_) => {
                let s_axis =
                    j.cache.limit_lo + j.cache.limit_hi + j.cache.motor + j.cache.friction;
                let lin = (j.cache.lin[0] * j.cache.lin[0]
                    + j.cache.lin[1] * j.cache.lin[1]
                    + s_axis * s_axis)
                    .sqrt();
                (lin, v_len(j.cache.ang))
            }
            JointKind::Distance(_) => {
                let lin = j.cache.limit_hi.abs().max(j.cache.limit_lo.abs());
                (lin, 0.0)
            }
            JointKind::Spring6Dof(_) => (v_len(j.cache.lin), v_len(j.cache.ang)),
        };

        let lin_force = lin_imp * inv_h;
        let ang_torque = ang_imp * inv_h;
        if let JointKind::Fixed(cfg) = j.kind {
            // Explicit brittle transverse shear fracture check perpendicular to the body-to-body axis.
            let mut shear_ratio = 0.0f32;
            if cfg.shear_break_force.is_finite() {
                let axis = cfg_pull_axis(j);
                let axial = v_dot(j.cache.lin, axis);
                let shear_vec = v_sub(j.cache.lin, v_scale(axis, axial));
                let shear_imp = v_len(shear_vec);
                let shear_force = shear_imp * inv_h;
                shear_ratio = shear_force / cfg.shear_break_force.max(1e-6);
                if shear_force > cfg.shear_break_force {
                    let (a, b) = (j.body_a, j.body_b);
                    j.broken = true;
                    j.cache.zero_impulses();
                    events.push(JointEvent::Broken { id: j.id, impulse: shear_imp });
                    self.dec_body_joints(a, b);
                    return;
                }
            }
            if cfg.break_on_pull && j.break_force.is_finite() {
                // The joint pushes B back toward A along the line between them when they are pulled apart.
                let tension = (-v_dot(j.cache.lin, j.cache.pull_axis)).max(0.0) * inv_h;
                if tension > j.break_force || lin_force > j.break_force * PUSH_SHARE {
                    let (a, b) = (j.body_a, j.body_b);
                    j.broken = true;
                    j.cache.zero_impulses();
                    events.push(JointEvent::Broken { id: j.id, impulse: lin_imp });
                    self.dec_body_joints(a, b);
                    return;
                } else if ang_torque > j.break_torque {
                    let (a, b) = (j.body_a, j.body_b);
                    j.broken = true;
                    j.cache.zero_impulses();
                    events.push(JointEvent::Broken { id: j.id, impulse: ang_imp });
                    self.dec_body_joints(a, b);
                    return;
                }
                let stress = shear_ratio
                    .max(tension / j.break_force.max(1e-6))
                    .max(if j.break_torque.is_finite() { ang_torque / j.break_torque.max(1e-6) } else { 0.0 })
                    .max(if cfg.yield_torque.is_finite() { ang_torque / cfg.yield_torque.max(1e-6) } else { 0.0 });
                if stress >= cfg.creak_ratio && self.creak_events.len() < 128 {
                    self.creak_events.push(JointCreakEvent {
                        joint_id: j.id,
                        stress_ratio: stress,
                        force: lin_force,
                        torque: ang_torque,
                    });
                }
                return;
            }
            let stress = shear_ratio
                .max(if j.break_force.is_finite() { lin_force / j.break_force.max(1e-6) } else { 0.0 })
                .max(if j.break_torque.is_finite() { ang_torque / j.break_torque.max(1e-6) } else { 0.0 })
                .max(if cfg.yield_torque.is_finite() { ang_torque / cfg.yield_torque.max(1e-6) } else { 0.0 });
            if stress >= cfg.creak_ratio && lin_force <= j.break_force && ang_torque <= j.break_torque && self.creak_events.len() < 128 {
                self.creak_events.push(JointCreakEvent {
                    joint_id: j.id,
                    stress_ratio: stress,
                    force: lin_force,
                    torque: ang_torque,
                });
            }
        }
        if lin_force > j.break_force {
            let (a, b) = (j.body_a, j.body_b);
            j.broken = true;
            j.cache.zero_impulses();
            events.push(JointEvent::Broken { id: j.id, impulse: lin_imp });
            self.dec_body_joints(a, b);
        } else if ang_torque > j.break_torque {
            let (a, b) = (j.body_a, j.body_b);
            j.broken = true;
            j.cache.zero_impulses();
            events.push(JointEvent::Broken { id: j.id, impulse: ang_imp });
            self.dec_body_joints(a, b);
        }
    }

    /// Plastic welds: one that has carried its yield this substep (its angular impulse at the cap) and has turned
    /// away from where it holds keeps the turn for good (`rel_rot` moves to the bodies' relative orientation now),
    /// `yielded_angle` grows, and once it has bent `break_bend` from where it was made it breaks
    /// ([`JointEvent::Broken`]). Call after position integration and before position projection; `step_bodies` does.
    pub fn evaluate_plastic_yield(&mut self, bodies: &[SolverBody], h: f32, events: &mut Vec<JointEvent>) {
        if !h.is_finite() || h <= 0.0 {
            return;
        }
        let any = self
            .joints
            .iter()
            .any(|j| !j.broken && matches!(j.kind, JointKind::Fixed(cfg) if cfg.is_plastic()));
        if !any {
            return;
        }
        self.build_body_map(bodies);
        for idx in 0..self.joints.len() {
            self.evaluate_plastic_yield_at(bodies, idx, h, events);
        }
    }

    fn evaluate_plastic_yield_at(&mut self, bodies: &[SolverBody], idx: usize, h: f32, events: &mut Vec<JointEvent>) {
        let j = &self.joints[idx];
        if j.broken {
            return;
        }
        let JointKind::Fixed(mut cfg) = j.kind else { return };
        if !cfg.is_plastic() || v_len(j.cache.ang) < cfg.yield_torque * h * YIELDING {
            return;
        }
        let ba = Self::read_body(bodies, self.lookup_slot(j.body_a));
        let bb = Self::read_body(bodies, self.lookup_slot(j.body_b));
        if (ba.is_static() || ba.asleep) && (bb.is_static() || bb.asleep) {
            return;
        }
        let mut rel = quat_norm(quat_mul(quat_conj(ba.rot), bb.rot));
        let held = quat_norm(cfg.rel_rot);
        if quat_dot(rel, held) < 0.0 {
            rel = [-rel[0], -rel[1], -rel[2], -rel[3]];
        }
        let delta_angle = quat_angle(rel, held);
        if delta_angle <= 1e-6 {
            return;
        }
        let torque = v_len(j.cache.ang) / h;
        let jid = j.id;
        cfg.rel_rot = rel;
        cfg.yielded_angle = quat_angle(cfg.orig_rel_rot, rel);
        if cfg.hardening_rate > 0.0 && cfg.yield_torque.is_finite() {
            cfg.yield_torque *= 1.0 + (cfg.hardening_rate * delta_angle).min(0.15);
        }
        let snapped = cfg.yielded_angle >= cfg.break_bend;
        if self.yield_events.len() < 128 {
            self.yield_events.push(PlasticYieldEvent {
                joint_id: jid,
                yielded_angle: cfg.yielded_angle,
                delta_angle,
                torque,
            });
        }
        let j = &mut self.joints[idx];
        j.kind = JointKind::Fixed(cfg);
        if snapped {
            let impulse = v_len(j.cache.ang);
            let (a, b) = (j.body_a, j.body_b);
            j.broken = true;
            j.cache.zero_impulses();
            events.push(JointEvent::Broken { id: j.id, impulse });
            self.dec_body_joints(a, b);
        }
    }

    /// Settle-and-arm (Small Magic's `Structure.settle` / `arm`): steps the bodies `settle_steps` times with every
    /// weld named in `rules` unbreakable and rigid, gravity easing on over the first third, and reads each weld's
    /// standing load (force and torque, the larger of the readings over the last third). Then each weld is armed in
    /// place by its rule: it breaks at `margin` times what it carries standing, never below `floor` times the
    /// weight (and the weight's moment) of the lighter of its two pieces; a plastic rule yields at `yield_margin`
    /// times its standing torque (never below its floor, never above nine tenths of its strength) and snaps once bent
    /// `bend`. A structure armed so stands under its own weight and breaks along its load paths when something is
    /// knocked out of it. The warm-start impulses carry straight on. Returns how many welds were armed.
    pub fn calibrate_and_arm(
        &mut self,
        bodies: &mut [SolverBody],
        gravity: [f32; 3],
        dt: f32,
        settle_steps: u32,
        config: &SolverConfig,
        rules: &[(u32, WeldRule)],
    ) -> usize {
        if dt <= 0.0 || rules.is_empty() {
            return 0;
        }
        let mut idxs: Vec<(usize, WeldRule)> = Vec::with_capacity(rules.len());
        for &(id, rule) in rules {
            if let Some(i) = self.joints.iter().position(|j| j.id == id && !j.broken) {
                idxs.push((i, rule));
            }
        }
        for &(i, _) in &idxs {
            let j = &mut self.joints[i];
            j.break_force = f32::INFINITY;
            j.break_torque = f32::INFINITY;
            if let JointKind::Fixed(cfg) = &mut j.kind {
                cfg.yield_torque = f32::INFINITY;
                cfg.break_bend = f32::INFINITY;
            }
        }
        let steps = settle_steps.max(1);
        let ramp = (steps / 3).max(1);
        let read_from = steps - (steps / 3).max(1);
        let h = dt / config.substeps.max(1) as f32;
        let mut loads = vec![(0.0f32, 0.0f32); idxs.len()];
        for k in 1..=steps {
            let g = v_scale(gravity, (k as f32 / ramp as f32).min(1.0));
            self.step_bodies(bodies, g, dt, config);
            if k > read_from {
                for (n, &(i, _)) in idxs.iter().enumerate() {
                    let c = &self.joints[i].cache;
                    loads[n].0 = loads[n].0.max(v_len(c.lin) / h);
                    loads[n].1 = loads[n].1.max(v_len(c.ang) / h);
                }
            }
        }
        self.build_body_map(bodies);
        let g = v_len(gravity);
        let mut armed = 0;
        for (n, &(i, rule)) in idxs.iter().enumerate() {
            let j = &self.joints[i];
            if j.broken {
                continue;
            }
            let ba = Self::read_body(bodies, self.lookup_slot(j.body_a));
            let bb = Self::read_body(bodies, self.lookup_slot(j.body_b));
            // The lighter free piece: its weight, and its weight's moment about the weld.
            let (mut weight, mut moment) = (f32::INFINITY, f32::INFINITY);
            for (b, local) in [(ba, j.local_a), (bb, j.local_b)] {
                if b.is_static() {
                    continue;
                }
                let w = g / b.inv_mass;
                weight = weight.min(w);
                moment = moment.min(w * v_len(quat_rotate(b.rot, local)).max(1.0));
            }
            if !weight.is_finite() {
                continue;
            }
            let (load_lin, load_ang) = loads[n];
            let strength_force = (rule.floor * weight).max(rule.margin * load_lin);
            let strength_torque = (rule.floor * moment / WELD_FLOOR_ARM).max(rule.margin * load_ang);
            let plastic = rule.yield_margin.is_finite() && rule.bend.is_finite();
            let j = &mut self.joints[i];
            j.break_force = if rule.pull { strength_force } else { f32::INFINITY };
            j.break_torque = strength_torque;
            if let JointKind::Fixed(cfg) = &mut j.kind {
                cfg.break_on_pull = rule.pull;
                if plastic {
                    let floor = rule.yield_floor * moment / WELD_FLOOR_ARM;
                    cfg.yield_torque = (0.9 * strength_torque).min(floor.max(rule.yield_margin * load_ang));
                    cfg.break_bend = rule.bend;
                } else {
                    cfg.yield_torque = f32::INFINITY;
                    cfg.break_bend = f32::INFINITY;
                }
            }
            armed += 1;
        }
        armed
    }

    /// Every live joint's warm-start impulses, by id: to carry convergence across a rewind or a rebuild.
    pub fn snapshot_impulses(&self) -> JointImpulseSnapshot {
        let mut entries: Vec<(u32, ImpulseCache)> =
            self.joints.iter().filter(|j| !j.broken).map(|j| (j.id, j.cache)).collect();
        entries.sort_unstable_by_key(|e| e.0);
        JointImpulseSnapshot { entries, prev_dt: self.prev_dt }
    }

    /// Puts back what [`JointSet::snapshot_impulses`] took. Joints gone or broken since are skipped, and joints
    /// made since keep their own. Returns how many joints were restored.
    pub fn restore_impulses(&mut self, snap: &JointImpulseSnapshot) -> usize {
        let mut n = 0;
        for j in &mut self.joints {
            if j.broken {
                continue;
            }
            if let Ok(k) = snap.entries.binary_search_by_key(&j.id, |e| e.0) {
                j.cache = snap.entries[k].1;
                n += 1;
            }
        }
        self.prev_dt = snap.prev_dt;
        n
    }
}

// ── Per-joint velocity solve helpers ────────────────────────────────────────

#[inline]
pub(super) fn cfg_pull_axis(j: &Joint) -> V3 {
    v_unit_or(j.cache.pull_axis, [0.0, 1.0, 0.0])
}

#[inline]
fn point_rel_vel(ba: &SolverBody, ra: V3, bb: &SolverBody, rb: V3) -> V3 {
    v_sub(v_add(bb.vel, v_cross(bb.spin, rb)), v_add(ba.vel, v_cross(ba.spin, ra)))
}

/// Shrinks vector `v` toward zero by deadband `slop` (returns zero if `|v| <= slop`),
/// then clamps to `max_len`.
#[inline]
fn slop_clamp_vec(v: V3, slop: f32, max_len: f32) -> V3 {
    let l = v_len(v);
    if l <= slop || l <= 1e-12 {
        return ZERO3;
    }
    let mag = (l - slop).min(max_len);
    v_scale(v, mag / l)
}

#[inline]
fn slop_clamp_scalar(v: f32, slop: f32, max_abs: f32) -> f32 {
    let a = v.abs();
    if a <= slop {
        return 0.0;
    }
    v.signum() * (a - slop).min(max_abs)
}

#[inline]
pub(super) fn clamp_vec(v: V3, max_len: f32) -> V3 {
    let l = v_len(v);
    if l > max_len && l > 1e-12 { v_scale(v, max_len / l) } else { v }
}

#[inline]
fn apply_linear_impulse(bodies: &mut [SolverBody], c: &PreparedCommon, imp: V3) {
    apply_linear_impulse_arms(bodies, c, c.ra, c.rb, imp);
}

#[inline]
fn apply_linear_impulse_arms(
    bodies: &mut [SolverBody],
    c: &PreparedCommon,
    ra: V3,
    rb: V3,
    imp: V3,
) {
    if c.inv_ma > 0.0 && c.slot_a != NO_SLOT {
        let ba = &mut bodies[c.slot_a];
        ba.vel = v_sub(ba.vel, v_scale(imp, c.inv_ma));
        ba.spin = v_sub(ba.spin, m3_mul_v(&c.ia, v_cross(ra, imp)));
    }
    if c.inv_mb > 0.0 && c.slot_b != NO_SLOT {
        let bb = &mut bodies[c.slot_b];
        bb.vel = v_add(bb.vel, v_scale(imp, c.inv_mb));
        bb.spin = v_add(bb.spin, m3_mul_v(&c.ib, v_cross(rb, imp)));
    }
}

#[inline]
fn apply_angular_impulse(bodies: &mut [SolverBody], c: &PreparedCommon, imp: V3) {
    if c.inv_ma > 0.0 && c.slot_a != NO_SLOT {
        let ba = &mut bodies[c.slot_a];
        ba.spin = v_sub(ba.spin, m3_mul_v(&c.ia, imp));
    }
    if c.inv_mb > 0.0 && c.slot_b != NO_SLOT {
        let bb = &mut bodies[c.slot_b];
        bb.spin = v_add(bb.spin, m3_mul_v(&c.ib, imp));
    }
}

#[inline]
fn apply_pos_linear(
    bodies: &mut [SolverBody],
    sa: usize,
    sb: usize,
    inv_ma: f32,
    inv_mb: f32,
    ia: &M3,
    ib: &M3,
    ra: V3,
    rb: V3,
    dl: V3,
) {
    if inv_ma > 0.0 && sa != NO_SLOT {
        let ba = &mut bodies[sa];
        ba.pos = v_sub(ba.pos, v_scale(dl, inv_ma));
        let dq = v_neg(m3_mul_v(ia, v_cross(ra, dl)));
        ba.rot = quat_integrate(ba.rot, dq, 1.0);
        ba.sync_world_inertia();
    }
    if inv_mb > 0.0 && sb != NO_SLOT {
        let bb = &mut bodies[sb];
        bb.pos = v_add(bb.pos, v_scale(dl, inv_mb));
        let dq = m3_mul_v(ib, v_cross(rb, dl));
        bb.rot = quat_integrate(bb.rot, dq, 1.0);
        bb.sync_world_inertia();
    }
}

#[inline]
fn apply_pos_angular(
    bodies: &mut [SolverBody],
    sa: usize,
    sb: usize,
    ia: &M3,
    ib: &M3,
    dl: V3,
) {
    if sa != NO_SLOT && !bodies[sa].is_static() {
        let ba = &mut bodies[sa];
        ba.rot = quat_integrate(ba.rot, v_neg(m3_mul_v(ia, dl)), 1.0);
        ba.sync_world_inertia();
    }
    if sb != NO_SLOT && !bodies[sb].is_static() {
        let bb = &mut bodies[sb];
        bb.rot = quat_integrate(bb.rot, m3_mul_v(ib, dl), 1.0);
        bb.sync_world_inertia();
    }
}

/// Solves a 1D unilateral lower bound (`q >= min`, impulse `lambda >= 0`) with speculative braking
/// when inside and TGS-Soft when penetrating.
#[inline]
fn solve_1d_lower(
    c_val: f32,
    jv: f32,
    eff_mass: f32,
    soft: SoftCoeffs,
    h: f32,
    use_bias: bool,
    lambda: &mut f32,
) -> f32 {
    if eff_mass <= 0.0 {
        return 0.0;
    }
    let old = *lambda;
    let dl_raw = if !use_bias {
        -eff_mass * jv
    } else if c_val < 0.0 {
        // Penetrating below min: TGS-Soft spring-damper recovery.
        -eff_mass * soft.mass_coeff * (jv + soft.bias_rate * c_val) - soft.impulse_coeff * old
    } else {
        // Speculative stop: prevent tunneling across boundary within one step.
        -eff_mass * (jv + c_val / h)
    };
    let new_l = (old + dl_raw).max(0.0);
    *lambda = new_l;
    new_l - old
}

/// Solves a 1D unilateral upper bound (`q <= max`, impulse `lambda <= 0`, clamped at `-max_imp`)
/// with speculative braking when inside and TGS-Soft when penetrating.
#[inline]
fn solve_1d_upper(
    c_val: f32,
    jv: f32,
    target_vel: f32,
    eff_mass: f32,
    soft: SoftCoeffs,
    h: f32,
    use_bias: bool,
    max_imp: f32,
    lambda: &mut f32,
) -> f32 {
    if eff_mass <= 0.0 {
        return 0.0;
    }
    let old = *lambda;
    let rel_v = jv - target_vel;
    let dl_raw = if !use_bias {
        -eff_mass * rel_v
    } else if c_val >= 0.0 {
        -eff_mass * soft.mass_coeff * (rel_v + soft.bias_rate * c_val) - soft.impulse_coeff * old
    } else {
        -eff_mass * (rel_v + c_val / h)
    };
    let new_l = (old + dl_raw).clamp(-max_imp, 0.0);
    *lambda = new_l;
    new_l - old
}

/// Solves a 1D velocity or implicit TGS-Soft PD position motor.
#[inline]
fn solve_1d_motor(
    pos: f32,
    jv: f32,
    eff_mass: f32,
    motor: Motor1D,
    motor_soft: SoftCoeffs,
    h: f32,
    wrap_angle: bool,
    lambda: &mut f32,
) -> f32 {
    if !motor.enabled || motor.max_effort <= 0.0 || eff_mass <= 0.0 {
        return 0.0;
    }
    let max_imp = motor.max_effort * h;
    let old = *lambda;
    let dl_raw = if let Some(target_pos) = motor.target_pos {
        let err = if wrap_angle { wrap_pi(pos - target_pos) } else { pos - target_pos };
        -eff_mass * motor_soft.mass_coeff * ((jv - motor.target_vel) + motor_soft.bias_rate * err)
            - motor_soft.impulse_coeff * old
    } else {
        eff_mass * (motor.target_vel - jv)
    };
    let new_l = (old + dl_raw).clamp(-max_imp, max_imp);
    *lambda = new_l;
    new_l - old
}

fn solve_single_joint_velocity(
    bodies: &mut [SolverBody],
    c: &PreparedCommon,
    kind: &PreparedKind,
    cache: &mut ImpulseCache,
    h: f32,
    use_bias: bool,
) {
    match *kind {
        PreparedKind::Fixed {
            lin_err,
            lin_eff,
            lin_soft,
            ang_err,
            ang_eff,
            ang_soft,
            max_ang_imp,
        } => {
            let ba = JointSet::read_body(bodies, c.slot_a);
            let bb = JointSet::read_body(bodies, c.slot_b);
            let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
            let s = if use_bias { lin_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
            let rhs = v_add(vrel, v_scale(lin_err, s.bias_rate));
            let dl = v_sub(
                v_neg(v_scale(m3_mul_v(&lin_eff, rhs), s.mass_coeff)),
                v_scale(cache.lin, s.impulse_coeff),
            );
            cache.lin = v_add(cache.lin, dl);
            apply_linear_impulse(bodies, c, dl);

            let ba = JointSet::read_body(bodies, c.slot_a);
            let bb = JointSet::read_body(bodies, c.slot_b);
            let wrel = v_sub(bb.spin, ba.spin);
            let sa = if use_bias { ang_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
            let arhs = v_add(wrel, v_scale(ang_err, sa.bias_rate));
            let dw = v_sub(
                v_neg(v_scale(m3_mul_v(&ang_eff, arhs), sa.mass_coeff)),
                v_scale(cache.ang, sa.impulse_coeff),
            );
            if max_ang_imp.is_finite() {
                // A plastic weld carries at most its yield: past it, the bodies turn against it and it bends.
                let total = clamp_vec(v_add(cache.ang, dw), max_ang_imp);
                let dw = v_sub(total, cache.ang);
                cache.ang = total;
                apply_angular_impulse(bodies, c, dw);
            } else {
                cache.ang = v_add(cache.ang, dw);
                apply_angular_impulse(bodies, c, dw);
            }
        }
        PreparedKind::Hinge {
            lin_err,
            lin_eff,
            lin_soft,
            t1,
            t2,
            align_err,
            align_eff,
            align_soft,
            axis,
            axis_eff,
            motor_eff,
            angle,
            limits,
            motor,
            motor_soft,
        } => {
            // 1. Motor using coupled parallel-axis hinge inertia `motor_eff`.
            if motor.enabled {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(v_sub(bb.spin, ba.spin), axis);
                let dl = solve_1d_motor(
                    angle,
                    jv,
                    motor_eff,
                    motor,
                    motor_soft,
                    h,
                    limits.is_none(),
                    &mut cache.motor,
                );
                if dl != 0.0 {
                    apply_angular_impulse(bodies, c, v_scale(axis, dl));
                }
            }

            // 2. 3-DOF point-to-point linear anchor lock (immediately couples linear reaction to motor torque).
            let solve_anchor = |bodies: &mut [SolverBody], cache: &mut ImpulseCache| {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
                let s = if use_bias { lin_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
                let rhs = v_add(vrel, v_scale(lin_err, s.bias_rate));
                let dl = v_sub(
                    v_neg(v_scale(m3_mul_v(&lin_eff, rhs), s.mass_coeff)),
                    v_scale(cache.lin, s.impulse_coeff),
                );
                cache.lin = v_add(cache.lin, dl);
                apply_linear_impulse(bodies, c, dl);
            };
            solve_anchor(bodies, cache);

            // 3. 2-DOF angular alignment lock perpendicular to hinge axis.
            {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let wrel = v_sub(bb.spin, ba.spin);
                let s = if use_bias { align_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
                let r0 = v_dot(wrel, t1) + s.bias_rate * align_err[0];
                let r1 = v_dot(wrel, t2) + s.bias_rate * align_err[1];
                let d0 = -s.mass_coeff * (align_eff.0 * r0 + align_eff.1 * r1)
                    - s.impulse_coeff * cache.ang[0];
                let d1 = -s.mass_coeff * (align_eff.1 * r0 + align_eff.2 * r1)
                    - s.impulse_coeff * cache.ang[1];
                cache.ang[0] += d0;
                cache.ang[1] += d1;
                apply_angular_impulse(bodies, c, v_add(v_scale(t1, d0), v_scale(t2, d1)));
            }

            // 4. Optional 1-DOF angle limits (runs after motor+anchor so limits always dominate).
            if let Some(lim) = limits {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(v_sub(bb.spin, ba.spin), axis);
                let dl_lo = solve_1d_lower(
                    angle - lim.min,
                    jv,
                    axis_eff,
                    align_soft,
                    h,
                    use_bias,
                    &mut cache.limit_lo,
                );
                if dl_lo != 0.0 {
                    apply_angular_impulse(bodies, c, v_scale(axis, dl_lo));
                }
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(v_sub(bb.spin, ba.spin), axis);
                let dl_hi = solve_1d_upper(
                    angle - lim.max,
                    jv,
                    0.0,
                    axis_eff,
                    align_soft,
                    h,
                    use_bias,
                    f32::INFINITY,
                    &mut cache.limit_hi,
                );
                if dl_hi != 0.0 {
                    apply_angular_impulse(bodies, c, v_scale(axis, dl_hi));
                }
                if dl_lo != 0.0 || dl_hi != 0.0 {
                    solve_anchor(bodies, cache);
                }
            }
        }
        PreparedKind::Ball {
            lin_err,
            lin_eff,
            lin_soft,
            has_swing,
            swing_axis,
            swing_err,
            swing_eff,
            has_twist,
            twist_axis,
            twist_angle,
            twist_eff,
            twist_limits,
            has_drive,
            drive_err,
            drive_target_vel,
            drive_eff,
            drive_soft,
            drive_max_imp,
        } => {
            // 1. 3-axis implicit TGS-Soft PD drive using parallel-axis coupled inertia `drive_eff`.
            if has_drive && drive_max_imp > 0.0 {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let wrel = v_sub(v_sub(bb.spin, ba.spin), drive_target_vel);
                let rhs = v_add(wrel, v_scale(drive_err, drive_soft.bias_rate));
                let dl_raw = v_sub(
                    v_neg(v_scale(m3_mul_v(&drive_eff, rhs), drive_soft.mass_coeff)),
                    v_scale(cache.drive, drive_soft.impulse_coeff),
                );
                let cand = v_add(cache.drive, dl_raw);
                let clamped = clamp_vec(cand, drive_max_imp);
                let dl = v_sub(clamped, cache.drive);
                cache.drive = clamped;
                apply_angular_impulse(bodies, c, dl);
            }

            // 2. 3-DOF point-to-point linear anchor lock (couples drive torque to parallel-axis reaction).
            let solve_anchor = |bodies: &mut [SolverBody], cache: &mut ImpulseCache| {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
                let s = if use_bias { lin_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
                let rhs = v_add(vrel, v_scale(lin_err, s.bias_rate));
                let dl = v_sub(
                    v_neg(v_scale(m3_mul_v(&lin_eff, rhs), s.mass_coeff)),
                    v_scale(cache.lin, s.impulse_coeff),
                );
                cache.lin = v_add(cache.lin, dl);
                apply_linear_impulse(bodies, c, dl);
            };
            solve_anchor(bodies, cache);

            // 3. Elliptical swing cone limit (`swing_err <= 0`, impulse <= 0).
            let mut limit_fired = false;
            if has_swing && swing_eff > 0.0 {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(v_sub(bb.spin, ba.spin), swing_axis);
                let dl = solve_1d_upper(
                    swing_err,
                    jv,
                    0.0,
                    swing_eff,
                    lin_soft,
                    h,
                    use_bias,
                    f32::INFINITY,
                    &mut cache.swing_limit,
                );
                if dl != 0.0 {
                    apply_angular_impulse(bodies, c, v_scale(swing_axis, dl));
                    limit_fired = true;
                }
            }

            // 4. Twist range limits.
            if let (true, Some(lim)) = (has_twist, twist_limits) {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(v_sub(bb.spin, ba.spin), twist_axis);
                let dl_lo = solve_1d_lower(
                    twist_angle - lim.min,
                    jv,
                    twist_eff,
                    lin_soft,
                    h,
                    use_bias,
                    &mut cache.twist_lo,
                );
                if dl_lo != 0.0 {
                    apply_angular_impulse(bodies, c, v_scale(twist_axis, dl_lo));
                    limit_fired = true;
                }
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(v_sub(bb.spin, ba.spin), twist_axis);
                let dl_hi = solve_1d_upper(
                    twist_angle - lim.max,
                    jv,
                    0.0,
                    twist_eff,
                    lin_soft,
                    h,
                    use_bias,
                    f32::INFINITY,
                    &mut cache.twist_hi,
                );
                if dl_hi != 0.0 {
                    apply_angular_impulse(bodies, c, v_scale(twist_axis, dl_hi));
                    limit_fired = true;
                }
            }
            if limit_fired {
                solve_anchor(bodies, cache);
            }
        }
        PreparedKind::Slider {
            ra_eff,
            axis,
            t1,
            t2,
            perp_err,
            perp_eff,
            perp_soft,
            ang_err,
            ang_eff,
            ang_soft,
            slide_pos,
            slide_eff,
            limits,
            friction_max_imp,
            motor,
            motor_soft,
        } => {
            // 1. Sliding Coulomb friction along axis.
            if friction_max_imp > 0.0 && slide_eff > 0.0 {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(point_rel_vel(&ba, ra_eff, &bb, c.rb), axis);
                let old = cache.friction;
                let new_l = (old - slide_eff * jv).clamp(-friction_max_imp, friction_max_imp);
                let dl = new_l - old;
                cache.friction = new_l;
                if dl != 0.0 {
                    apply_linear_impulse_arms(bodies, c, ra_eff, c.rb, v_scale(axis, dl));
                }
            }

            // 2. Linear motor along axis.
            if motor.enabled {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(point_rel_vel(&ba, ra_eff, &bb, c.rb), axis);
                let dl = solve_1d_motor(
                    slide_pos,
                    jv,
                    slide_eff,
                    motor,
                    motor_soft,
                    h,
                    false,
                    &mut cache.motor,
                );
                if dl != 0.0 {
                    apply_linear_impulse_arms(bodies, c, ra_eff, c.rb, v_scale(axis, dl));
                }
            }

            // 3. Linear translation limits along axis.
            if let Some(lim) = limits {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(point_rel_vel(&ba, ra_eff, &bb, c.rb), axis);
                let dl_lo = solve_1d_lower(
                    slide_pos - lim.min,
                    jv,
                    slide_eff,
                    perp_soft,
                    h,
                    use_bias,
                    &mut cache.limit_lo,
                );
                if dl_lo != 0.0 {
                    apply_linear_impulse_arms(bodies, c, ra_eff, c.rb, v_scale(axis, dl_lo));
                }
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let jv = v_dot(point_rel_vel(&ba, ra_eff, &bb, c.rb), axis);
                let dl_hi = solve_1d_upper(
                    slide_pos - lim.max,
                    jv,
                    0.0,
                    slide_eff,
                    perp_soft,
                    h,
                    use_bias,
                    f32::INFINITY,
                    &mut cache.limit_hi,
                );
                if dl_hi != 0.0 {
                    apply_linear_impulse_arms(bodies, c, ra_eff, c.rb, v_scale(axis, dl_hi));
                }
            }

            // 4. 2-DOF perpendicular rail lock.
            {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let vrel = point_rel_vel(&ba, ra_eff, &bb, c.rb);
                let s = if use_bias { perp_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
                let r0 = v_dot(vrel, t1) + s.bias_rate * perp_err[0];
                let r1 = v_dot(vrel, t2) + s.bias_rate * perp_err[1];
                let d0 = -s.mass_coeff * (perp_eff.0 * r0 + perp_eff.1 * r1)
                    - s.impulse_coeff * cache.lin[0];
                let d1 = -s.mass_coeff * (perp_eff.1 * r0 + perp_eff.2 * r1)
                    - s.impulse_coeff * cache.lin[1];
                cache.lin[0] += d0;
                cache.lin[1] += d1;
                apply_linear_impulse_arms(
                    bodies,
                    c,
                    ra_eff,
                    c.rb,
                    v_add(v_scale(t1, d0), v_scale(t2, d1)),
                );
            }

            // 5. 3-DOF angular lock.
            {
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let wrel = v_sub(bb.spin, ba.spin);
                let s = if use_bias { ang_soft } else { SoftCoeffs::HARD_ZERO_BIAS };
                let rhs = v_add(wrel, v_scale(ang_err, s.bias_rate));
                let dw = v_sub(
                    v_neg(v_scale(m3_mul_v(&ang_eff, rhs), s.mass_coeff)),
                    v_scale(cache.ang, s.impulse_coeff),
                );
                cache.ang = v_add(cache.ang, dw);
                apply_angular_impulse(bodies, c, dw);
            }
        }
        PreparedKind::Distance {
            axis,
            dist,
            eff_mass,
            min_dist,
            max_dist,
            max_target_vel,
            max_tension_imp,
            soft,
            is_rod,
            ..
        } => {
            if eff_mass <= 0.0 {
                return;
            }
            let ba = JointSet::read_body(bodies, c.slot_a);
            let bb = JointSet::read_body(bodies, c.slot_b);
            let jv = v_dot(point_rel_vel(&ba, c.ra, &bb, c.rb), axis);
            if is_rod {
                let s = if use_bias { soft } else { SoftCoeffs::HARD_ZERO_BIAS };
                let err = dist - max_dist;
                let old = cache.limit_hi;
                let dl_raw = -eff_mass * s.mass_coeff * ((jv - max_target_vel) + s.bias_rate * err)
                    - s.impulse_coeff * old;
                let new_l = (old + dl_raw).clamp(-max_tension_imp, max_tension_imp);
                let dl = new_l - old;
                cache.limit_hi = new_l;
                if dl != 0.0 {
                    apply_linear_impulse(bodies, c, v_scale(axis, dl));
                }
            } else {
                // Upper bound (unilateral taut rope/cable/winch: pulls only, never pushes).
                let dl_hi = solve_1d_upper(
                    dist - max_dist,
                    jv,
                    max_target_vel,
                    eff_mass,
                    soft,
                    h,
                    use_bias,
                    max_tension_imp,
                    &mut cache.limit_hi,
                );
                if dl_hi != 0.0 {
                    apply_linear_impulse(bodies, c, v_scale(axis, dl_hi));
                }
                // Lower bound (optional when min_dist > 0).
                if min_dist > 0.0 {
                    let ba = JointSet::read_body(bodies, c.slot_a);
                    let bb = JointSet::read_body(bodies, c.slot_b);
                    let jv = v_dot(point_rel_vel(&ba, c.ra, &bb, c.rb), axis);
                    let dl_lo = solve_1d_lower(
                        dist - min_dist,
                        jv,
                        eff_mass,
                        soft,
                        h,
                        use_bias,
                        &mut cache.limit_lo,
                    );
                    if dl_lo != 0.0 {
                        apply_linear_impulse(bodies, c, v_scale(axis, dl_lo));
                    }
                }
            }
        }
        PreparedKind::Spring6Dof {
            axes,
            lin_err,
            lin_eff,
            lin_soft,
            lin_active,
            ang_err,
            ang_eff,
            ang_soft,
            ang_active,
            max_lin_imp,
            max_ang_imp,
        } => {
            // 1. 3-axis linear TGS-Soft spring-damper with isotropic spherical force cap.
            if max_lin_imp > 0.0 {
                let mut cand = cache.lin;
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let vrel = point_rel_vel(&ba, c.ra, &bb, c.rb);
                for i in 0..3 {
                    if !lin_active[i] || lin_eff[i] <= 0.0 {
                        cand[i] = 0.0;
                        continue;
                    }
                    let jv = v_dot(vrel, axes[i]);
                    let s = lin_soft[i];
                    let dl = -lin_eff[i] * s.mass_coeff * (jv + s.bias_rate * lin_err[i])
                        - s.impulse_coeff * cache.lin[i];
                    cand[i] = cache.lin[i] + dl;
                }
                let clamped = if max_lin_imp.is_finite() {
                    clamp_vec(cand, max_lin_imp)
                } else {
                    cand
                };
                let d0 = clamped[0] - cache.lin[0];
                let d1 = clamped[1] - cache.lin[1];
                let d2 = clamped[2] - cache.lin[2];
                cache.lin = clamped;
                let imp = v_add(
                    v_add(v_scale(axes[0], d0), v_scale(axes[1], d1)),
                    v_scale(axes[2], d2),
                );
                if v_len_sq(imp) > 0.0 {
                    apply_linear_impulse(bodies, c, imp);
                }
            }

            // 2. 3-axis angular TGS-Soft spring-damper with isotropic spherical torque cap.
            if max_ang_imp > 0.0 {
                let mut cand = cache.ang;
                let ba = JointSet::read_body(bodies, c.slot_a);
                let bb = JointSet::read_body(bodies, c.slot_b);
                let wrel = v_sub(bb.spin, ba.spin);
                for i in 0..3 {
                    if !ang_active[i] || ang_eff[i] <= 0.0 {
                        cand[i] = 0.0;
                        continue;
                    }
                    let jv = v_dot(wrel, axes[i]);
                    let s = ang_soft[i];
                    let dl = -ang_eff[i] * s.mass_coeff * (jv + s.bias_rate * ang_err[i])
                        - s.impulse_coeff * cache.ang[i];
                    cand[i] = cache.ang[i] + dl;
                }
                let clamped = if max_ang_imp.is_finite() {
                    clamp_vec(cand, max_ang_imp)
                } else {
                    cand
                };
                let d0 = clamped[0] - cache.ang[0];
                let d1 = clamped[1] - cache.ang[1];
                let d2 = clamped[2] - cache.ang[2];
                cache.ang = clamped;
                let imp = v_add(
                    v_add(v_scale(axes[0], d0), v_scale(axes[1], d1)),
                    v_scale(axes[2], d2),
                );
                if v_len_sq(imp) > 0.0 {
                    apply_angular_impulse(bodies, c, imp);
                }
            }
        }
    }
}

