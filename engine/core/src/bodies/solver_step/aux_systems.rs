use super::super::*;

impl Bodies {
    pub(in super::super) fn step_dynamic_fire(&mut self, dt: f32) {
        #[cfg(test)]
        let _stage = crate::bodies::stats::stages::stage("fire");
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
                .filter(|b| !b.live.as_ref().is_some_and(|l| l.figure || l.ghost) && !b.spared())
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

    pub(in super::super) fn step_ragdolls(&mut self, dt: f32) {
        if self.ragdolls.is_empty() {
            self.ragdoll_owed = 0.0;
            self.drawn.clear();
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
        // bodies moved, and one lying on a car that moves off wakes, as it would if the ground under it went. The
        // street's own cars, which the page moves, are as solid (drawn.rs, #1405).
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
        self.drawn.step(step_dt, self.origin);
        self.drawn.alone(|same| cars.iter().any(|&i| same(&self.list[i])), &mut sc.ragdoll_drawn);
        let drawn_cars = &sc.ragdoll_drawn;
        let near_drawn = |drawn: &drawn::DrawnCars, r: &ActiveRagdoll, out: &mut Vec<usize>| {
            out.clear();
            let (lo, hi) = r.bounds();
            out.extend(drawn_cars.iter().copied().filter(|&k| drawn.car(k).near(lo, hi, RAGDOLL_CAR_REACH)));
        };
        // The cars near one at rest, and where each is from its pelvis (`ActiveRagdoll::under`). Drawn cars have no number
        // in here and are told in any order: each is known by where it is.
        let beside = |list: &[Body], drawn: &drawn::DrawnCars, r: &ActiveRagdoll, near: &mut Vec<usize>, passing: &mut Vec<usize>| -> Vec<(u32, V)> {
            near_cars(list, r, near);
            near_drawn(drawn, r, passing);
            let pelvis = r.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
            near.iter().map(|&i| (list[i].id, sub(list[i].pos, pelvis)))
                .chain(passing.iter().map(|&k| (u32::MAX, sub(drawn.car(k).here, pelvis)))).collect()
        };
        let near = &mut sc.ragdoll_near;
        let passing = &mut sc.ragdoll_near_drawn;
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            let now = beside(&self.list, &self.drawn, r, near, passing);
            let fast = |v: V| dot(v, v) > RAGDOLL_CAR_STIRS * RAGDOLL_CAR_STIRS;
            let moving = near.iter().any(|&i| { let b = &self.list[i]; fast(b.vel) || dot(b.spin, b.spin) > 0.0025 })
                || passing.iter().any(|&k| fast(self.drawn.car(k).vel));
            let same = |a: &(u32, V), b: &(u32, V)| a.0 == b.0 && dot(sub(a.1, b.1), sub(a.1, b.1)) <= 0.25;
            let changed = r.under.as_ref().is_some_and(|was| was.len() != now.len() || was.iter().any(|a| !now.iter().any(|b| same(a, b))));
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
            let (ragdolls, ground, o, list, drawn) = (&mut self.ragdolls, std::cell::RefCell::new(&mut self.ground), self.origin, &self.list, &self.drawn);
            let world = |c: [i32; 3]| { let [x, y, z] = o.out(c); ground.borrow_mut().stops(x, y, z) };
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
                near_drawn(drawn, active, passing);
                let car_at = |c: [i32; 3]| {
                    let p = [c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5];
                    near.iter().map(|&i| &list[i]).find(|b| b.holds_place(p)).map(|b| add(b.vel, cross(b.spin, sub(p, b.pos))))
                        .or_else(|| passing.iter().find(|&&k| drawn.holds(k, p)).map(|&k| drawn.car(k).vel))
                };
                let solid = |c: [i32; 3]| world(c) || car_at(c).is_some();
                // A car's step may have carried it into a wall: what is both is the world's, which does not give.
                let going = |c: [i32; 3]| car_at(c).filter(|_| !world(c));
                active.ragdoll.step_substep_among(H, solid, going);
                for limb in &mut active.detached {
                    limb.step_substep_among(H, solid, going);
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
                    // Noted now and not in the next step: a car gone by then would never be missed.
                    r.under = Some(beside(&self.list, &self.drawn, r, near, passing));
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

    pub(in super::super) fn step_ballistics(&mut self, dt: f32) {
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

        super::stats::tally(|t| t.projectiles = super::stats::count(self.ballistics.projectiles.len()));
        super::stats::tally(|t| t.shock_waves = super::stats::count(self.ballistics.shockwaves.active_waves() + self.shockwaves.active_waves()));
        super::stats::tally(|t| t.shrapnel = super::stats::count(self.ballistics.shockwaves.active_shrapnel() + self.shockwaves.active_shrapnel()));

        let mut proj_targets = std::mem::take(&mut self.ballistic_targets_buf);
        let mut shock_targets = std::mem::take(&mut self.shock_targets_buf);
        let mut events = std::mem::take(&mut self.ballistic_events_buf);
        proj_targets.clear();
        shock_targets.clear();
        events.clear();
        events.append(&mut self.ballistics.events);

        // Shots and shockwaves fly in the world's own cells (`Origin`): what they may hit is told to them there.
        let o = self.origin;
        for b in &self.list {
            if b.live.as_ref().is_some_and(|l| l.ghost) || b.spared() || b.count == 0 {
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
        super::stats::tally(|t| t.detonations = super::stats::count(detonations.len()));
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
        super::stats::tally(|t| t.ballistic_events = super::stats::count(events.len()));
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

}
