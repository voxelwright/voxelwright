use super::super::*;
use super::batches::*;
use crate::simd::{F32x4, SolverVel, solve_contact_batch_4, solve_world_contact_batch_4};

impl Bodies {
    /// Phase 2 of `Bodies::step`: pre-solve contact metadata, build connected islands,
    /// run substepped TGS-Soft/XPBD contacts + joints, and propagate joint wakes/breaks.
    pub(super) fn solve_step_islands(
        &mut self,
        h: f32,
        sc: &mut StepScratch,
        joint_bodies: &mut Vec<crate::joints::SolverBody>,
    ) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("solver");
        let _asking = crate::bodies::stats::asking(crate::bodies::stats::Asker::Contacts);
        let joint_cfg = crate::joints::SolverConfig::default();
        let has_joints = self.joints.active_count() > 0;
        // Pre-solve contact metadata (approach speed, restitution, friction, effective mass).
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
        let hulled = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.hull.is_some());
        sc.hulls.clear();
        sc.hulls.extend(self.touches.iter().map(|t| hulled(t.a) && hulled(t.b)));
        // Store approach speeds before any contact is solved (including one step of gravity & spin damping
        // so impact speed & restitution match full-step arrival identically), and compute speed-tapered
        // kinetic scrape friction for vehicle wall/car/belly contacts.
        sc.rubs.clear();
        let g_step = [0.0, -G * h, 0.0];
        let spin_keep = 1.0 - 0.4 * h;
        for (i, t) in self.touches.iter_mut().enumerate() {
            let ba = &self.list[t.a];
            let va = if !ba.asleep && !ba.ghostly() {
                add(add(ba.vel, g_step), cross(scale(ba.spin, spin_keep), t.ra))
            } else {
                ba.speed_at(t.ra)
            };
            let vb = if t.b == NONE {
                [0.0; 3]
            } else {
                let bb = &self.list[t.b];
                if !bb.asleep && !bb.ghostly() {
                    add(add(bb.vel, g_step), cross(scale(bb.spin, spin_keep), t.rb))
                } else {
                    bb.speed_at(t.rb)
                }
            };
            let v_rel = sub(va, vb);
            t.closing = dot(v_rel, t.n);
            let rub = if person(t.a) || person(t.b) {
                0.03
            } else if sc.vehicles[i] {
                if t.b == NONE && t.n[1] > 0.7 {
                    if turn(self.list[t.a].rot, [0.0, 1.0, 0.0])[1] > 0.7 {
                        // Keep resting underbody friction (0.24) when stationary/slow; taper to 0.12 when skimming
                        // crests upright.
                        let v_tan = sub(v_rel, scale(t.n, t.closing));
                        let v_tan_speed = dot(v_tan, v_tan).sqrt();
                        let slide_t = ((v_tan_speed - 25.0) / 65.0).clamp(0.0, 1.0);
                        0.24 - 0.12 * slide_t
                    } else {
                        // Overturned roofs and fallen bikes keep full 0.24 drag at all speeds.
                        0.24
                    }
                } else if t.b == NONE {
                    // Smooth quadratic speed taper on static walls: 0.24 city/corner bite (<= 43 km/h) -> 0.12 high-speed kinetic glide.
                    let v_tan = sub(v_rel, scale(t.n, t.closing));
                    let v_tan_speed = dot(v_tan, v_tan).sqrt();
                    let slide_t = ((v_tan_speed - 120.0) / 180.0).clamp(0.0, 1.0);
                    0.24 - 0.12 * slide_t * slide_t
                } else {
                    0.24
                }
            } else {
                0.7
            };
            sc.rubs.push(rub);
        }
        // Restitution target computed once from pre-solve approach speed (rigid-bodies Rule 7).
        // Heavy non-living masonry/structural slabs (>= 3x mass) striking a vehicle crush inelastically
        // (zero elastic bounce) so high-mass-ratio impacts never launch vehicles (#1777).
        let lives = |i: usize| i != NONE && self.list[i].live.is_some();
        sc.rebounds.clear();
        sc.rebounds.extend(self.touches.iter().zip(&sc.vehicles).map(|(t, &vehicle)| {
            if vehicle {
                let heavy_slab_on_vehicle = t.b != NONE && {
                    let (ba, bb) = (&self.list[t.a], &self.list[t.b]);
                    (ba.live.is_some() && bb.live.is_none() && ba.inv_mass > bb.inv_mass * 3.0)
                        || (bb.live.is_some() && ba.live.is_none() && bb.inv_mass > ba.inv_mass * 3.0)
                };
                if !heavy_slab_on_vehicle && t.closing < -50.0 { -t.closing * 0.1 } else { 0.0 }
            } else if lives(t.a) || lives(t.b) {
                0.0
            } else if t.closing < -40.0 {
                -t.closing * 0.12
            } else {
                0.0
            }
        }));
        let n_bodies = self.list.len();
        sc.world_inv_i.resize(n_bodies, [[0.0; 3]; 3]);
        sc.world_inv_i_ready.clear();
        sc.world_inv_i_ready.resize(n_bodies, false);
        sc.ways.clear();
        sc.inv_weights.clear();
        for t in &self.touches {
            if !sc.world_inv_i_ready[t.a] {
                let ba = &self.list[t.a];
                sc.world_inv_i[t.a] = crate::math::world_inv_inertia_from_rot(ba.rot, &ba.inv_inertia);
                sc.world_inv_i_ready[t.a] = true;
            }
            let ia = sc.world_inv_i[t.a];
            let ib = if t.b == NONE {
                [[0.0; 3]; 3]
            } else {
                if !sc.world_inv_i_ready[t.b] {
                    let bb = &self.list[t.b];
                    sc.world_inv_i[t.b] = crate::math::world_inv_inertia_from_rot(bb.rot, &bb.inv_inertia);
                    sc.world_inv_i_ready[t.b] = true;
                }
                sc.world_inv_i[t.b]
            };
            let across = if t.n[1].abs() < 0.9 { unit(cross(t.n, [0.0, 1.0, 0.0])) } else { unit(cross(t.n, [1.0, 0.0, 0.0])) };
            let ds = [t.n, across, cross(t.n, across)];
            let spins_a = ds.map(|d| mul(&ia, cross(t.ra, d)));
            let spins_b = if t.b == NONE { [[0.0; 3]; 3] } else { ds.map(|d| mul(&ib, cross(t.rb, d))) };
            let inv_ma = self.list[t.a].inv_mass;
            let inv_mb = if t.b == NONE { 0.0 } else { self.list[t.b].inv_mass };
            let weights = [0, 1, 2].map(|k| {
                let mut w = inv_ma + dot(cross(spins_a[k], t.ra), ds[k]);
                if t.b != NONE {
                    w += inv_mb + dot(cross(spins_b[k], t.rb), ds[k]);
                }
                w
            });
            let inv_w = weights.map(|w| if w > 0.0 { 1.0 / w } else { 0.0 });
            sc.ways.push((ds, weights, spins_a, spins_b));
            sc.inv_weights.push(inv_w);
        }
        sc.manifold_keys.clear();
        for t in &self.touches {
            let live_a = self.list[t.a].live.as_ref();
            let live_b = if t.b != NONE { self.list[t.b].live.as_ref() } else { None };
            if live_a.is_some() || live_b.is_some() {
                sc.manifold_keys.push(None);
                continue;
            }
            let id_a = self.list[t.a].id;
            let id_b = if t.b == NONE { crate::solver::WORLD_BODY_ID } else { self.list[t.b].id };
            let local_ra = back(self.list[t.a].rot, t.ra);
            sc.manifold_keys.push(Some(crate::solver::ManifoldKey::new(id_a, id_b, contact_feature_key(local_ra, t.n))));
        }
        sc.sub_touches.clear();
        sc.sub_touches.extend(self.touches.iter().map(|t| SubTouch {
            sep: -t.depth,
            sub_jn: 0.0,
            sub_jt: [0.0, 0.0],
            max_pen: t.depth.max(0.0),
            speculative: t.depth < 0.0,
            bounced: false,
        }));
        sc.touch_targets.clear();
        sc.touch_targets.resize(self.touches.len(), 0.0);
        sc.solver_vels.clear();
        sc.solver_vels.extend(self.list.iter().map(|b| SolverVel::new(b.vel, b.spin, b.inv_mass)));
        sc.color_used.clear();
        sc.color_used.resize(n_bodies, 0);
        sc.simple_world_islands.clear();

        // Build per-island connected components via `IslandSolver` over body-body touches and active joints (#1496).
        // Contacts and `JointSet` constraints are solved together per island with substepped TGS-Soft / XPBD,
        // retiring the old 56-round `PILE_ROUNDS` hack and eliminating joint-vs-contact fighting.
        self.islands.reset(n_bodies);
        for t in &self.touches {
            if t.b != NONE {
                self.islands.union(t.a, t.b);
            }
        }
        if has_joints {
            for j in self.joints.joints() {
                if j.broken || j.body_a == 0 || j.body_b == 0 {
                    continue;
                }
                if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&j.body_a), self.id_to_idx.get(&j.body_b)) {
                    self.islands.union(ia, ib);
                }
            }
        }
        let built_islands = self.islands.build_islands(n_bodies);
        let n_islands = built_islands.len();
        sc.island_of.clear();
        sc.island_of.resize(n_bodies, usize::MAX);
        if sc.island_members.len() < n_islands {
            sc.island_members.resize_with(n_islands, Vec::new);
            sc.island_touches.resize_with(n_islands, Vec::new);
            sc.island_joints.resize_with(n_islands, Vec::new);
            sc.island_parted.resize_with(n_islands, Vec::new);
        }
        for isl_idx in 0..n_islands {
            sc.island_members[isl_idx].clear();
            sc.island_touches[isl_idx].clear();
            sc.island_joints[isl_idx].clear();
            sc.island_parted[isl_idx].clear();
            sc.island_members[isl_idx].extend_from_slice(&built_islands[isl_idx].members);
            for &m in &sc.island_members[isl_idx] {
                sc.island_of[m] = isl_idx;
            }
        }
        for (ti, t) in self.touches.iter().enumerate() {
            let isl = sc.island_of[t.a];
            if isl != usize::MAX {
                sc.island_touches[isl].push(ti);
            }
        }
        if has_joints {
            for (ji, j) in self.joints.joints().iter().enumerate() {
                if j.broken {
                    continue;
                }
                let isl = if j.body_a != 0 {
                    self.id_to_idx.get(&j.body_a).map_or(usize::MAX, |&idx| sc.island_of[idx])
                } else if j.body_b != 0 {
                    self.id_to_idx.get(&j.body_b).map_or(usize::MAX, |&idx| sc.island_of[idx])
                } else {
                    usize::MAX
                };
                if isl != usize::MAX {
                    sc.island_joints[isl].push(ji);
                }
            }
        }
        for (pi, &(a, _, _, _)) in self.parted.iter().enumerate() {
            let isl = sc.island_of[a];
            if isl != usize::MAX {
                sc.island_parted[isl].push(pi);
            }
        }

        sc.body_dp.clear();
        sc.body_dp.resize(n_bodies, [0.0; 3]);
        sc.body_dtheta.clear();
        sc.body_dtheta.resize(n_bodies, [0.0; 3]);
        sc.pos_start.clear();
        sc.pos_start.extend(self.list.iter().map(|b| b.pos));
        sc.accum_dp.clear();
        sc.accum_dp.resize(n_bodies, [0.0; 3]);
        sc.grounded.clear();
        sc.grounded.resize(n_bodies, false);
        sc.list_to_joint_slot.clear();
        sc.list_to_joint_slot.resize(n_bodies, usize::MAX);

        let has_cache = !self.manifold_cache.is_empty();
        let mut joint_events: Vec<crate::joints::JointEvent> = Vec::new();
        let mut joint_woken_ids: Vec<u32> = Vec::new();
        #[cfg(test)]
        let mut total_island_sweeps = 0.0f64;
        #[cfg(test)]
        let mut max_island_sweeps = 0.0f64;
        #[cfg(test)]
        let mut max_island_pushes = 0.0f64;

        for isl_idx in 0..n_islands {
            let members = &sc.island_members[isl_idx];
            // Sleeping islands pay zero solver and integration cost.
            if !members.iter().any(|&m| !self.list[m].asleep) {
                continue;
            }
            let isl_touches = &mut sc.island_touches[isl_idx];
            let isl_joints = &sc.island_joints[isl_idx];
            let isl_parted = &sc.island_parted[isl_idx];

            // Fast path: free-flying island with no contacts and no joints.
            if isl_touches.is_empty() && isl_joints.is_empty() && isl_parted.is_empty() {
                for &m in members {
                    let b = &mut self.list[m];
                    if b.asleep || b.ghostly() {
                        continue;
                    }
                    b.vel[1] -= G * h;
                    b.spin = scale(b.spin, 1.0 - 0.4 * h);
                    b.pos = add(b.pos, scale(b.vel, h));
                    b.rot = integrate_rot(b.rot, b.spin, h);
                }
                continue;
            }

            // Fast path: defer independent single-body static-world islands to one 4-wide SIMD128 batch pass (#1496).
            if members.len() == 1
                && isl_joints.is_empty()
                && isl_parted.is_empty()
                && !isl_touches.is_empty()
                && isl_touches.iter().all(|&ti| self.touches[ti].b == NONE && !sc.hulls[ti] && !sc.sub_touches[ti].speculative)
            {
                sc.simple_world_islands.push(isl_idx);
                continue;
            }

            // Bottom-up contact ordering: world ground touches first, then body-body touches ascending by Y.
            let list_ref = &self.list;
            let touches_ref = &self.touches;
            isl_touches.sort_unstable_by(|&ia, &ib| {
                let ta = &touches_ref[ia];
                let tb = &touches_ref[ib];
                let wa = ta.b != NONE;
                let wb = tb.b != NONE;
                wa.cmp(&wb).then_with(|| {
                    let ya = if ta.b == NONE {
                        list_ref[ta.a].pos[1]
                    } else {
                        list_ref[ta.a].pos[1].min(list_ref[ta.b].pos[1])
                    };
                    let yb = if tb.b == NONE {
                        list_ref[tb.a].pos[1]
                    } else {
                        list_ref[tb.a].pos[1].min(list_ref[tb.b].pos[1])
                    };
                    ya.total_cmp(&yb)
                        .then_with(|| ta.a.cmp(&tb.a))
                        .then_with(|| ta.b.cmp(&tb.b))
                        .then_with(|| ia.cmp(&ib))
                })
            });

            let isl_has_joints = !isl_joints.is_empty();
            let isl_has_big_bb = isl_touches.iter().any(|&ti| {
                let t = &self.touches[ti];
                if t.b == NONE {
                    return false;
                }
                let big = |b: &Body| (!b.lump && b.count >= SMALL) || b.persist_sleep || b.live.is_some();
                big(&self.list[t.a]) && big(&self.list[t.b])
            });
            let isl_has_hull = isl_touches.iter().any(|&ti| sc.hulls[ti]);
            let isl_has_spec = isl_touches.iter().any(|&ti| sc.sub_touches[ti].speculative);

            let mut max_speed = 0.0f32;
            for &m in members {
                let b = &self.list[m];
                if !b.asleep && !b.ghostly() {
                    let s = dot(b.vel, b.vel).sqrt() + dot(b.spin, b.spin).sqrt() * b.radius;
                    max_speed = max_speed.max(s);
                }
            }
            let mut max_mass_ratio = 1.0f32;
            for &ti in isl_touches.iter() {
                let t = &self.touches[ti];
                if t.b != NONE {
                    let (ma, mb) = (self.list[t.a].inv_mass, self.list[t.b].inv_mass);
                    if ma > 0.0 && mb > 0.0 {
                        max_mass_ratio = max_mass_ratio.max((ma / mb).max(mb / ma));
                    }
                }
            }
            if isl_has_joints {
                for &ji in isl_joints {
                    let j = &self.joints.joints()[ji];
                    if j.body_a != 0 && j.body_b != 0 {
                        if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&j.body_a), self.id_to_idx.get(&j.body_b)) {
                            let (ma, mb) = (self.list[ia].inv_mass, self.list[ib].inv_mass);
                            if ma > 0.0 && mb > 0.0 {
                                max_mass_ratio = max_mass_ratio.max((ma / mb).max(mb / ma));
                            }
                        }
                    }
                }
            }

            let (substeps, vel_iters) = island_solver_schedule(
                isl_touches.len(),
                max_speed * h,
                max_mass_ratio,
                isl_has_joints,
                isl_has_big_bb,
                isl_has_hull,
                isl_has_spec,
            );
            let h_sub = h / substeps as f32;

            // Graph-color this island's touches ONCE into 4-wide disjoint SIMD batches (`WorldContactBatch4` + `ContactBatch4`).
            let world_tail_end = build_colored_contact_batches(
                isl_touches,
                &self.touches,
                &sc.ways,
                &sc.inv_weights,
                &sc.rubs,
                &mut sc.color_used,
                &mut sc.color_buckets,
                &mut sc.world_batches,
                &mut sc.contact_batches,
                &mut sc.contact_tail,
            );

            // Pack SolverBodies ONLY for this island's joint-referenced bodies (O(island_size), no O(N) finds).
            joint_bodies.clear();
            sc.island_joint_slots.clear();
            if isl_has_joints {
                for &ji in isl_joints {
                    let j = &self.joints.joints()[ji];
                    for bid in [j.body_a, j.body_b] {
                        if bid == 0 {
                            continue;
                        }
                        if let Some(&idx) = self.id_to_idx.get(&bid) {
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
            }

            // Warm-start eligible non-living contacts once from `ManifoldCache` for substep 0
            // (applied AFTER substep 0 external forces below so spin damping never damps warm-start impulses).
            let inv_sub = 1.0 / substeps as f32;

            #[cfg(test)]
            let mut island_sweeps = 0.0f64;

            for substep in 0..substeps {
                // 1. Substep external forces (gravity + spin damping) in compact L1 `solver_vels`.
                let spin_damp = 1.0 - 0.4 * h_sub;
                let g_sub = G * h_sub;
                for &m in members {
                    let b = &self.list[m];
                    if b.asleep || b.ghostly() {
                        continue;
                    }
                    let sv = &mut sc.solver_vels[m];
                    sv.vy -= g_sub;
                    sv.wx *= spin_damp;
                    sv.wy *= spin_damp;
                    sv.wz *= spin_damp;
                }

                // 2. Warm-start contacts directly onto `sc.solver_vels`.
                if substep == 0 && has_cache {
                    for &ti in isl_touches.iter() {
                        let Some(key) = sc.manifold_keys[ti] else { continue };
                        let t = &self.touches[ti];
                        let st = &mut sc.sub_touches[ti];
                        if st.speculative || t.closing <= -40.0 {
                            continue;
                        }
                        if let Some(cached) = self.manifold_cache.warm(key, self.solver_step) {
                            let s = if isl_has_big_bb && t.closing > -10.0 {
                                crate::solver::RESTING_WARM_START_SCALE
                            } else {
                                crate::solver::DEFAULT_WARM_START_SCALE
                            };
                            let jn = (cached.jn * s * inv_sub).max(0.0);
                            let (ds, _, spins_a, spins_b) = &sc.ways[ti];
                            let jt_world = add(scale(cached.t1, cached.jt1), scale(cached.t2, cached.jt2));
                            let max_f = sc.rubs[ti] * jn;
                            let (mut jt1, mut jt2) = (
                                dot(jt_world, ds[1]) * s * inv_sub,
                                dot(jt_world, ds[2]) * s * inv_sub,
                            );
                            let long = (jt1 * jt1 + jt2 * jt2).sqrt();
                            if long > max_f {
                                (jt1, jt2) = (jt1 * max_f / long, jt2 * max_f / long);
                            }
                            st.sub_jn = jn;
                            st.sub_jt = [jt1, jt2];
                            let (a, b) = (t.a, t.b);
                            for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                                if by == 0.0 {
                                    continue;
                                }
                                let va = &mut sc.solver_vels[a];
                                let ma = by * va.inv_mass;
                                va.vx += ds[k][0] * ma;
                                va.vy += ds[k][1] * ma;
                                va.vz += ds[k][2] * ma;
                                va.wx += spins_a[k][0] * by;
                                va.wy += spins_a[k][1] * by;
                                va.wz += spins_a[k][2] * by;
                                if b != NONE {
                                    let vb = &mut sc.solver_vels[b];
                                    let mb = by * vb.inv_mass;
                                    vb.vx -= ds[k][0] * mb;
                                    vb.vy -= ds[k][1] * mb;
                                    vb.vz -= ds[k][2] * mb;
                                    vb.wx -= spins_b[k][0] * by;
                                    vb.wy -= spins_b[k][1] * by;
                                    vb.wz -= spins_b[k][2] * by;
                                }
                            }
                        }
                    }
                } else if substep > 0 {
                    for &ti in isl_touches.iter() {
                        let t = &self.touches[ti];
                        let st = &mut sc.sub_touches[ti];
                        let eligible = sc.manifold_keys[ti].is_some()
                            && !st.speculative
                            && !st.bounced
                            && t.closing > -2.0
                            && st.sep <= 0.05;
                        if eligible && st.sub_jn > 0.0 {
                            let s = 0.95f32;
                            let jn = st.sub_jn * s;
                            let jt1 = st.sub_jt[0] * s;
                            let jt2 = st.sub_jt[1] * s;
                            st.sub_jn = jn;
                            st.sub_jt = [jt1, jt2];
                            let (ds, _, spins_a, spins_b) = &sc.ways[ti];
                            let (a, b) = (t.a, t.b);
                            for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                                if by == 0.0 {
                                    continue;
                                }
                                let va = &mut sc.solver_vels[a];
                                let ma = by * va.inv_mass;
                                va.vx += ds[k][0] * ma;
                                va.vy += ds[k][1] * ma;
                                va.vz += ds[k][2] * ma;
                                va.wx += spins_a[k][0] * by;
                                va.wy += spins_a[k][1] * by;
                                va.wz += spins_a[k][2] * by;
                                if b != NONE {
                                    let vb = &mut sc.solver_vels[b];
                                    let mb = by * vb.inv_mass;
                                    vb.vx -= ds[k][0] * mb;
                                    vb.vy -= ds[k][1] * mb;
                                    vb.vz -= ds[k][2] * mb;
                                    vb.wx -= spins_b[k][0] * by;
                                    vb.wy -= spins_b[k][1] * by;
                                    vb.wz -= spins_b[k][2] * by;
                                }
                            }
                        } else {
                            st.sub_jn = 0.0;
                            st.sub_jt = [0.0, 0.0];
                        }
                    }
                }

                // 3. Prepare & warm-start island joints for this substep.
                if isl_has_joints && !joint_bodies.is_empty() {
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let b = &self.list[idx];
                        let sv = sc.solver_vels[idx];
                        let sb = &mut joint_bodies[slot];
                        sb.pos = b.pos;
                        sb.rot = b.rot;
                        sb.vel = sv.vel();
                        sb.spin = sv.spin();
                        sb.asleep = b.asleep;
                        sb.refresh_world_inertia(b.inv_inertia);
                    }
                    let ws = if substep == 0 { joint_cfg.warm_start_factor } else { 0.95 };
                    self.joints.prepare_island_substep(joint_bodies, isl_joints, h_sub, ws, true);
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let sb = &joint_bodies[slot];
                        if self.list[idx].asleep && !sb.asleep {
                            joint_woken_ids.push(sb.id);
                        }
                        let sv = &mut sc.solver_vels[idx];
                        (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                        (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                    }
                }

                // 4. Unified interleaved 4-wide SIMD128 contact + joint TGS-Soft/XPBD velocity iterations.
                let last_substep = substep + 1 == substeps;
                for batch in &mut sc.world_batches {
                    let mut tg = [0.0f32; 4];
                    let mut jn = [0.0f32; 4];
                    let mut jt0 = [0.0f32; 4];
                    let mut jt1 = [0.0f32; 4];
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = sc.sub_touches[ti];
                        let rebound = if st.bounced { 0.0 } else { sc.rebounds[ti] };
                        tg[lane] = touch_target_n(&self.touches[ti], &st, rebound, h_sub, last_substep);
                        jn[lane] = st.sub_jn;
                        jt0[lane] = st.sub_jt[0];
                        jt1[lane] = st.sub_jt[1];
                    }
                    batch.target_n = F32x4::from_array(tg);
                    batch.sub_jn = F32x4::from_array(jn);
                    batch.sub_jt0 = F32x4::from_array(jt0);
                    batch.sub_jt1 = F32x4::from_array(jt1);
                }
                for batch in &mut sc.contact_batches {
                    let mut tg = [0.0f32; 4];
                    let mut jn = [0.0f32; 4];
                    let mut jt0 = [0.0f32; 4];
                    let mut jt1 = [0.0f32; 4];
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = sc.sub_touches[ti];
                        let rebound = if st.bounced { 0.0 } else { sc.rebounds[ti] };
                        tg[lane] = touch_target_n(&self.touches[ti], &st, rebound, h_sub, last_substep);
                        jn[lane] = st.sub_jn;
                        jt0[lane] = st.sub_jt[0];
                        jt1[lane] = st.sub_jt[1];
                    }
                    batch.target_n = F32x4::from_array(tg);
                    batch.sub_jn = F32x4::from_array(jn);
                    batch.sub_jt0 = F32x4::from_array(jt0);
                    batch.sub_jt1 = F32x4::from_array(jt1);
                }
                for &ti in &sc.contact_tail {
                    let st = sc.sub_touches[ti];
                    let rebound = if st.bounced { 0.0 } else { sc.rebounds[ti] };
                    sc.touch_targets[ti] = touch_target_n(&self.touches[ti], &st, rebound, h_sub, last_substep);
                }

                for iter in 0..vel_iters {
                    let reverse = iter % 2 == 1;
                    let mut most = 0.0f32;
                    // Static-world contacts first (`WorldContactBatch4`), then dynamic body-body contacts (`ContactBatch4`).
                    for batch in &mut sc.world_batches {
                        most = most.max(solve_world_contact_batch_4(batch, &mut sc.solver_vels));
                    }
                    for &ti in &sc.contact_tail[..world_tail_end] {
                        let dv = push_touch_vel_fast(
                            &mut sc.solver_vels,
                            &self.touches[ti],
                            &mut sc.sub_touches[ti],
                            &sc.ways[ti],
                            &sc.inv_weights[ti],
                            sc.rubs[ti],
                            sc.touch_targets[ti],
                        );
                        most = most.max(dv);
                    }
                    for batch in &mut sc.contact_batches {
                        most = most.max(solve_contact_batch_4(batch, &mut sc.solver_vels));
                    }
                    for &ti in &sc.contact_tail[world_tail_end..] {
                        let dv = push_touch_vel_fast(
                            &mut sc.solver_vels,
                            &self.touches[ti],
                            &mut sc.sub_touches[ti],
                            &sc.ways[ti],
                            &sc.inv_weights[ti],
                            sc.rubs[ti],
                            sc.touch_targets[ti],
                        );
                        most = most.max(dv);
                    }
                    #[cfg(test)]
                    {
                        island_sweeps += 1.0;
                    }
                    if isl_has_joints && !joint_bodies.is_empty() {
                        for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                            let sv = sc.solver_vels[idx];
                            joint_bodies[slot].vel = sv.vel();
                            joint_bodies[slot].spin = sv.spin();
                        }
                        self.joints.solve_island_velocity_iter(joint_bodies, h_sub, reverse);
                        for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                            let sb = &joint_bodies[slot];
                            let sv = &mut sc.solver_vels[idx];
                            (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                            (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                        }
                    } else if substeps > 1 && iter >= 3 && most < SETTLED {
                        break;
                    }
                }

                // Write solved 4-wide batch impulses back to `sc.sub_touches`, and sync `solver_vels` -> `self.list`.
                for batch in &sc.world_batches {
                    let (jn, jt0, jt1) = (batch.sub_jn.to_array(), batch.sub_jt0.to_array(), batch.sub_jt1.to_array());
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = &mut sc.sub_touches[ti];
                        st.sub_jn = jn[lane];
                        st.sub_jt = [jt0[lane], jt1[lane]];
                    }
                }
                for batch in &sc.contact_batches {
                    let (jn, jt0, jt1) = (batch.sub_jn.to_array(), batch.sub_jt0.to_array(), batch.sub_jt1.to_array());
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = &mut sc.sub_touches[ti];
                        st.sub_jn = jn[lane];
                        st.sub_jt = [jt0[lane], jt1[lane]];
                    }
                }
                for &m in members {
                    let b = &mut self.list[m];
                    let sv = sc.solver_vels[m];
                    b.vel = sv.vel();
                    b.spin = sv.spin();
                }

                // Accumulate substep contact impulses into full-step totals and mark restitution fired
                // ONLY when contact was actually eligible to fire restitution (`sep <= 0` or `last_substep`).
                for &ti in isl_touches.iter() {
                    let st = &mut sc.sub_touches[ti];
                    let t = &mut self.touches[ti];
                    t.pushed += st.sub_jn;
                    t.rubbed[0] += st.sub_jt[0];
                    t.rubbed[1] += st.sub_jt[1];
                    if sc.rebounds[ti] > 0.0 && st.sub_jn > 0.0 && (st.sep <= 0.0 || (last_substep && st.sep <= CONTACT_SLOP)) {
                        st.bounced = true;
                    }
                }

                // 5. Substep position & orientation integration (accumulated in local `accum_dp` so
                //    `Origin` shifts round against `pos_start` only once per step).
                //    For single-step islands (`substeps == 1 && !isl_has_joints`), face-grouped easing runs first
                //    followed by `pos += vel * h` so floating-point rounding matches single-step origin invariance.
                if substeps > 1 || isl_has_joints {
                    for &m in members {
                        let b = &mut self.list[m];
                        if b.asleep || b.ghostly() {
                            sc.body_dp[m] = [0.0; 3];
                            sc.body_dtheta[m] = [0.0; 3];
                            continue;
                        }
                        let dp = scale(b.vel, h_sub);
                        let dtheta = scale(b.spin, h_sub);
                        sc.accum_dp[m] = add(sc.accum_dp[m], dp);
                        b.pos = add(sc.pos_start[m], sc.accum_dp[m]);
                        b.rot = integrate_rot(b.rot, b.spin, h_sub);
                        sc.body_dp[m] = dp;
                        sc.body_dtheta[m] = dtheta;
                    }
                    if substeps > 1 {
                        let chunks = isl_touches.chunks_exact(4);
                        let rem = chunks.remainder();
                        for ch in chunks {
                            let t0 = &self.touches[ch[0]];
                            let t1 = &self.touches[ch[1]];
                            let t2 = &self.touches[ch[2]];
                            let t3 = &self.touches[ch[3]];
                            let dpa = [sc.body_dp[t0.a], sc.body_dp[t1.a], sc.body_dp[t2.a], sc.body_dp[t3.a]];
                            let dta = [sc.body_dtheta[t0.a], sc.body_dtheta[t1.a], sc.body_dtheta[t2.a], sc.body_dtheta[t3.a]];
                            let z = [0.0f32; 3];
                            let dpb = [
                                if t0.b == NONE { z } else { sc.body_dp[t0.b] },
                                if t1.b == NONE { z } else { sc.body_dp[t1.b] },
                                if t2.b == NONE { z } else { sc.body_dp[t2.b] },
                                if t3.b == NONE { z } else { sc.body_dp[t3.b] },
                            ];
                            let dtb = [
                                if t0.b == NONE { z } else { sc.body_dtheta[t0.b] },
                                if t1.b == NONE { z } else { sc.body_dtheta[t1.b] },
                                if t2.b == NONE { z } else { sc.body_dtheta[t2.b] },
                                if t3.b == NONE { z } else { sc.body_dtheta[t3.b] },
                            ];
                            let dsep = crate::simd::substep_sep_delta_4(
                                [dpa[0][0], dpa[1][0], dpa[2][0], dpa[3][0]],
                                [dpa[0][1], dpa[1][1], dpa[2][1], dpa[3][1]],
                                [dpa[0][2], dpa[1][2], dpa[2][2], dpa[3][2]],
                                [dta[0][0], dta[1][0], dta[2][0], dta[3][0]],
                                [dta[0][1], dta[1][1], dta[2][1], dta[3][1]],
                                [dta[0][2], dta[1][2], dta[2][2], dta[3][2]],
                                [t0.ra[0], t1.ra[0], t2.ra[0], t3.ra[0]],
                                [t0.ra[1], t1.ra[1], t2.ra[1], t3.ra[1]],
                                [t0.ra[2], t1.ra[2], t2.ra[2], t3.ra[2]],
                                [dpb[0][0], dpb[1][0], dpb[2][0], dpb[3][0]],
                                [dpb[0][1], dpb[1][1], dpb[2][1], dpb[3][1]],
                                [dpb[0][2], dpb[1][2], dpb[2][2], dpb[3][2]],
                                [dtb[0][0], dtb[1][0], dtb[2][0], dtb[3][0]],
                                [dtb[0][1], dtb[1][1], dtb[2][1], dtb[3][1]],
                                [dtb[0][2], dtb[1][2], dtb[2][2], dtb[3][2]],
                                [t0.rb[0], t1.rb[0], t2.rb[0], t3.rb[0]],
                                [t0.rb[1], t1.rb[1], t2.rb[1], t3.rb[1]],
                                [t0.rb[2], t1.rb[2], t2.rb[2], t3.rb[2]],
                                [t0.n[0], t1.n[0], t2.n[0], t3.n[0]],
                                [t0.n[1], t1.n[1], t2.n[1], t3.n[1]],
                                [t0.n[2], t1.n[2], t2.n[2], t3.n[2]],
                            );
                            for lane in 0..4 {
                                let st = &mut sc.sub_touches[ch[lane]];
                                st.sep += dsep[lane];
                                st.max_pen = st.max_pen.max(-st.sep);
                            }
                        }
                        for &ti in rem {
                            let t = &self.touches[ti];
                            let va = add(sc.body_dp[t.a], cross(sc.body_dtheta[t.a], t.ra));
                            let vb = if t.b == NONE {
                                [0.0; 3]
                            } else {
                                add(sc.body_dp[t.b], cross(sc.body_dtheta[t.b], t.rb))
                            };
                            let st = &mut sc.sub_touches[ti];
                            st.sep += dot(sub(va, vb), t.n);
                            st.max_pen = st.max_pen.max(-st.sep);
                        }
                    }
                }

                // 6. Unified XPBD position projection (joints + grounded contacts, zero phantom velocity).
                for &m in members {
                    sc.body_dp[m] = [0.0; 3];
                    sc.grounded[m] = false;
                }
                if isl_has_joints && !joint_bodies.is_empty() {
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let b = &self.list[idx];
                        let sb = &mut joint_bodies[slot];
                        sb.pos = b.pos;
                        sb.rot = b.rot;
                        sb.vel = b.vel;
                        sb.spin = b.spin;
                        sb.asleep = b.asleep;
                        sb.refresh_world_inertia(b.inv_inertia);
                    }
                    self.joints.evaluate_island_plastic_yield(joint_bodies, isl_joints, h_sub, &mut joint_events);
                    if joint_cfg.position_iters > 0 {
                        self.joints.solve_island_positions_iter(
                            joint_bodies,
                            isl_joints,
                            h_sub,
                            &joint_cfg,
                            substep % 2 == 1,
                        );
                    }
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let sb = &joint_bodies[slot];
                        let dp = sub(sb.pos, self.list[idx].pos);
                        sc.accum_dp[idx] = add(sc.accum_dp[idx], dp);
                        sc.body_dp[idx] = add(sc.body_dp[idx], dp);
                        self.list[idx].pos = add(sc.pos_start[idx], sc.accum_dp[idx]);
                        self.list[idx].rot = sb.rot;
                        self.list[idx].vel = sb.vel;
                        self.list[idx].spin = sb.spin;
                        let sv = &mut sc.solver_vels[idx];
                        (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                        (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                    }
                }

                // Mark grounded bodies (including wheel-supported vehicles) and propagate bottom-up
                // across stacked contacts for shock conditioning in high-mass-ratio stacks (#1777).
                for &m in members {
                    if self.list[m].live.as_ref().is_some_and(|l| l.rides() && l.on > 0) {
                        sc.grounded[m] = true;
                    }
                }
                for &ti in isl_touches.iter() {
                    let t = &self.touches[ti];
                    if t.b == NONE && t.n[1] > 0.5 && sc.sub_touches[ti].sep <= 0.1 {
                        sc.grounded[t.a] = true;
                    }
                }
                for &ti in isl_touches.iter() {
                    let t = &self.touches[ti];
                    if t.b != NONE && sc.sub_touches[ti].sep <= 0.1 {
                        if t.n[1] > 0.5 && sc.grounded[t.b] {
                            sc.grounded[t.a] = true;
                        } else if t.n[1] < -0.5 && sc.grounded[t.a] {
                            sc.grounded[t.b] = true;
                        }
                    }
                }
                let still_body = |b: &Body| b.live.as_ref().is_some_and(|live| live.ghost);
                if substeps == 1 && !isl_has_joints {
                    // Single-step islands match exact face-grouped easing (`dot >= 0.8`, deepest touch per face)
                    // so rolling spheres/debris on sloped corners never double-ease across slightly tilted normals.
                    let mut k_start = 0usize;
                    while k_start < isl_touches.len() {
                        let first = &self.touches[isl_touches[k_start]];
                        let (a, b) = (first.a, first.b);
                        let mut faces = [([0.0f32; 3], 0.0f32); FACES];
                        let mut count = 0usize;
                        let mut k_end = k_start;
                        while k_end < isl_touches.len() {
                            let ti = isl_touches[k_end];
                            let t = &self.touches[ti];
                            if t.a != a || t.b != b {
                                break;
                            }
                            k_end += 1;
                            if sc.hulls[ti] {
                                continue;
                            }
                            let is_live = self.list[a].live.is_some()
                                || (b != NONE && self.list[b].live.is_some());
                            let max_ease = if is_live && t.depth > 1.0 { 1.5 } else { 0.3 };
                            let ease = ((t.depth - CONTACT_SLOP) * 0.2).clamp(0.0, max_ease);
                            let mut face = faces[..count].iter().position(|f| dot(f.0, t.n) >= 0.8);
                            if face.is_none() && count == FACES {
                                face = (0..FACES).max_by(|&x, &y| dot(faces[x].0, t.n).total_cmp(&dot(faces[y].0, t.n)));
                            }
                            let fi = face.unwrap_or_else(|| { faces[count].0 = t.n; count += 1; count - 1 });
                            if ease > faces[fi].1 {
                                faces[fi] = (t.n, ease);
                            }
                        }
                        for &(n, ease) in &faces[..count] {
                            if ease <= 0.0 {
                                continue;
                            }
                            if b == NONE {
                                if !still_body(&self.list[a]) && self.list[a].inv_mass > 0.0 {
                                    self.list[a].pos = add(self.list[a].pos, scale(n, ease));
                                }
                            } else {
                                let ma = if still_body(&self.list[a]) { 0.0 } else { self.list[a].inv_mass };
                                let mb = if still_body(&self.list[b]) { 0.0 } else { self.list[b].inv_mass };
                                if ma + mb <= 0.0 {
                                    continue;
                                }
                                let sa = scale(n, ease * ma / (ma + mb));
                                let sb = scale(n, ease * mb / (ma + mb));
                                self.list[a].pos = add(self.list[a].pos, sa);
                                self.list[b].pos = sub(self.list[b].pos, sb);
                            }
                        }
                        k_start = k_end;
                    }
                    for &m in members {
                        let b = &mut self.list[m];
                        if b.asleep || b.ghostly() {
                            continue;
                        }
                        b.pos = add(b.pos, scale(b.vel, h));
                        b.rot = integrate_rot(b.rot, b.spin, h);
                    }
                    for &pi in isl_parted {
                        let (a, b, n, deep) = self.parted[pi];
                        let ma = if still_body(&self.list[a]) { 0.0 } else { self.list[a].inv_mass };
                        let mb = if still_body(&self.list[b]) { 0.0 } else { self.list[b].inv_mass };
                        if ma + mb <= 0.0 {
                            continue;
                        }
                        let ease = hull::ease(deep);
                        let sa = scale(n, ease * ma / (ma + mb));
                        let sb = scale(n, ease * mb / (ma + mb));
                        self.list[a].pos = add(self.list[a].pos, sa);
                        self.list[b].pos = sub(self.list[b].pos, sb);
                    }
                } else {
                for &ti in isl_touches.iter() {
                    if sc.hulls[ti] {
                        continue;
                    }
                    let t = &self.touches[ti];
                    let dp_a = sc.body_dp[t.a];
                    let dp_b = if t.b == NONE { [0.0; 3] } else { sc.body_dp[t.b] };
                    let already = dot(sub(dp_a, dp_b), t.n);
                    let cur_sep = sc.sub_touches[ti].sep + already;
                    if cur_sep >= -CONTACT_SLOP {
                        continue;
                    }
                    let is_live = self.list[t.a].live.is_some()
                        || (t.b != NONE && self.list[t.b].live.is_some());
                    let heavy_over_light = t.b != NONE
                        && max_mass_ratio > 3.5
                        && ((t.n[1] > 0.5
                            && sc.grounded[t.b]
                            && self.list[t.b].inv_mass > self.list[t.a].inv_mass * 3.0)
                            || (t.n[1] < -0.5
                                && sc.grounded[t.a]
                                && self.list[t.a].inv_mass > self.list[t.b].inv_mass * 3.0));
                    let max_corr = if heavy_over_light {
                        0.3 * inv_sub
                    } else if is_live && -cur_sep > 1.0 {
                        1.5 * inv_sub
                    } else {
                        0.3 * inv_sub
                    };
                    let relax = if heavy_over_light { 0.5 * inv_sub } else { 0.2 * inv_sub };
                    let pen = if already > 0.0 {
                        let want = ((-sc.sub_touches[ti].sep - CONTACT_SLOP) * relax).min(max_corr);
                        (want - already).max(0.0)
                    } else {
                        ((-cur_sep - CONTACT_SLOP) * relax).min(max_corr)
                    };
                    if pen <= 0.0 {
                        continue;
                    }
                    if t.b == NONE {
                        if !still_body(&self.list[t.a]) && self.list[t.a].inv_mass > 0.0 {
                            let shift = scale(t.n, pen);
                            sc.accum_dp[t.a] = add(sc.accum_dp[t.a], shift);
                            self.list[t.a].pos = add(sc.pos_start[t.a], sc.accum_dp[t.a]);
                            sc.body_dp[t.a] = add(sc.body_dp[t.a], shift);
                        }
                    } else {
                        let mut ma = if still_body(&self.list[t.a]) { 0.0 } else { self.list[t.a].inv_mass };
                        let mut mb = if still_body(&self.list[t.b]) { 0.0 } else { self.list[t.b].inv_mass };
                        if heavy_over_light && ma > 0.0 && mb > 0.0 {
                            if t.n[1] > 0.5 && sc.grounded[t.b] && mb > ma {
                                mb = ma * 0.25;
                            } else if t.n[1] < -0.5 && sc.grounded[t.a] && ma > mb {
                                ma = mb * 0.25;
                            }
                        }
                        if ma + mb <= 0.0 {
                            continue;
                        }
                        let inv_sum = 1.0 / (ma + mb);
                        let sa = scale(t.n, pen * ma * inv_sum);
                        let sb = scale(t.n, pen * mb * inv_sum);
                        sc.accum_dp[t.a] = add(sc.accum_dp[t.a], sa);
                        sc.accum_dp[t.b] = sub(sc.accum_dp[t.b], sb);
                        self.list[t.a].pos = add(sc.pos_start[t.a], sc.accum_dp[t.a]);
                        self.list[t.b].pos = add(sc.pos_start[t.b], sc.accum_dp[t.b]);
                        sc.body_dp[t.a] = add(sc.body_dp[t.a], sa);
                        sc.body_dp[t.b] = sub(sc.body_dp[t.b], sb);
                    }
                }
                for &pi in isl_parted {
                    let (a, b, n, deep) = self.parted[pi];
                    let ma = if still_body(&self.list[a]) { 0.0 } else { self.list[a].inv_mass };
                    let mb = if still_body(&self.list[b]) { 0.0 } else { self.list[b].inv_mass };
                    if ma + mb <= 0.0 {
                        continue;
                    }
                    let ease = hull::ease(deep) * inv_sub;
                    let sa = scale(n, ease * ma / (ma + mb));
                    let sb = scale(n, ease * mb / (ma + mb));
                    sc.accum_dp[a] = add(sc.accum_dp[a], sa);
                    sc.accum_dp[b] = sub(sc.accum_dp[b], sb);
                    self.list[a].pos = add(sc.pos_start[a], sc.accum_dp[a]);
                    self.list[b].pos = add(sc.pos_start[b], sc.accum_dp[b]);
                    sc.body_dp[a] = add(sc.body_dp[a], sa);
                    sc.body_dp[b] = sub(sc.body_dp[b], sb);
                }
                }
                if substeps > 1 {
                    for &ti in isl_touches.iter() {
                        let t = &self.touches[ti];
                        let dp_a = sc.body_dp[t.a];
                        let dp_b = if t.b == NONE { [0.0; 3] } else { sc.body_dp[t.b] };
                        sc.sub_touches[ti].sep += dot(sub(dp_a, dp_b), t.n);
                    }
                }

                // 7. Zero-bias velocity relaxation for TGS-Soft joints.
                if isl_has_joints && !joint_bodies.is_empty() && joint_cfg.relaxation_iters > 0 {
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let b = &self.list[idx];
                        let sb = &mut joint_bodies[slot];
                        sb.pos = b.pos;
                        sb.rot = b.rot;
                        sb.vel = b.vel;
                        sb.spin = b.spin;
                        sb.refresh_world_inertia(b.inv_inertia);
                    }
                    self.joints.prepare_island_relax(joint_bodies, isl_joints, h_sub);
                    self.joints.relax_island_velocity_iter(joint_bodies, substep % 2 == 1);
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let sb = &joint_bodies[slot];
                        self.list[idx].vel = sb.vel;
                        self.list[idx].spin = sb.spin;
                        let sv = &mut sc.solver_vels[idx];
                        (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                        (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                    }
                }

                // 8. Joint break & stress-creak checks at substep force scale.
                if isl_has_joints {
                    self.joints.evaluate_island_breaks(isl_joints, h_sub, &mut joint_events);
                }
            }
            if substeps > 1 {
                let sub_f = substeps as f32;
                for &ti in isl_touches.iter() {
                    let st = &mut sc.sub_touches[ti];
                    if self.touches[ti].closing <= -15.0 {
                        st.sub_jn *= sub_f;
                        st.sub_jt[0] *= sub_f;
                        st.sub_jt[1] *= sub_f;
                    } else {
                        st.sub_jn = self.touches[ti].pushed;
                        st.sub_jt = self.touches[ti].rubbed;
                    }
                }
            } else {
                for &ti in isl_touches.iter() {
                    let st = &mut sc.sub_touches[ti];
                    st.sub_jn = self.touches[ti].pushed;
                    st.sub_jt = self.touches[ti].rubbed;
                }
            }

            #[cfg(test)]
            {
                total_island_sweeps += island_sweeps;
                max_island_sweeps = max_island_sweeps.max(island_sweeps);
                max_island_pushes = max_island_pushes.max(island_sweeps * isl_touches.len() as f64);
            }

            // Reset sparse list_to_joint_slot entries touched by this island.
            for &idx in &sc.island_joint_slots {
                sc.list_to_joint_slot[idx] = usize::MAX;
            }
        }


        self.solve_simple_world_islands(
            sc,
            h,
            has_cache,
            #[cfg(test)]
            (&mut total_island_sweeps, &mut max_island_sweeps, &mut max_island_pushes),
        );
        // Accumulate vehicle hull-hull impulse transfer (`live.given`) once per hull touch after the solve
        // (mathematically identical to per-iteration `djn` sum since hull touches are never warm-started, #1496).
        for (ti, t) in self.touches.iter().enumerate() {
            if sc.hulls[ti] && t.pushed != 0.0 {
                let djn = t.pushed;
                for (who, by) in [(t.a, djn), (t.b, -djn)] {
                    let given = scale(t.n, by * self.list[who].inv_mass);
                    let live = self.list[who].live.as_mut().unwrap();
                    live.given = add(live.given, given);
                }
            }
        }

        #[cfg(test)]
        if total_island_sweeps > 0.0 {
            SPENT.with(|s| {
                let mut s = s.borrow_mut();
                s[7] += total_island_sweeps;
                s[8] = s[8].max(max_island_sweeps);
                s[9] += 1.0;
                s[10] = s[10].max(max_island_pushes);
            });
        }

        // Propagate any wakes or breaks produced by joints during the unified island solve.
        for bid in joint_woken_ids {
            self.wake_body_id(bid);
        }
        if !joint_events.is_empty() {
            let broken_ids: Vec<u32> = joint_events
                .iter()
                .map(|&crate::joints::JointEvent::Broken { id, .. }| id)
                .collect();
            self.wake_joint_bodies(&broken_ids);
        }

    }
}
