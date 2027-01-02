use super::*;

pub mod wrecker;

/// How far back towards the car the way someone jumps is looked along (cells): past the widest gap to its flank.
const BAIL_PATH: f32 = 12.0;
/// What they clear on the way out (cells): a kerb, not a rail.
const BAIL_STEPS_OVER: f32 = 2.2;

impl Bodies {
    /// Configures environment sea level (`None` disables global sea plane) and rain intensity (`0..=1`).
    pub fn set_env(&mut self, sea_level: Option<f32>, rain_intensity: f32) {
        self.sea_level = sea_level.filter(|v| v.is_finite());
        self.rain_intensity = if rain_intensity.is_finite() { rain_intensity.clamp(0.0, 1.0) } else { 0.0 };
    }

    /// Enqueues an incremental time-sliced `SupportJob` covering `[low, low + size)`.
    /// Sector gathering and region allocation are deferred until the job reaches the front of `support_jobs`,
    /// so enqueuing is O(1) and does not stall the caller or multiply resident Wasm memory (#259, #332).
    pub fn enqueue_support_job(&mut self, low: [i32; 3], size: [usize; 3], shove: Option<([i32; 3], i32)>) {
        let _cause = anomalies::scope_explicit();
        let mut job = crate::support::SupportJob::new_deferred(
            low,
            size,
            shove,
            usize::MAX,
            self.ground.edit_gen,
        );
        job.set_phone(self.tier == Tier::Phone);
        self.queue_support(job);
    }

    pub(crate) fn wake_joint_bodies(&mut self, joint_ids: &[u32]) {
        if joint_ids.is_empty() {
            return;
        }
        let mut to_wake: Vec<u32> = Vec::with_capacity(joint_ids.len() * 2);
        for &jid in joint_ids {
            if let Some(j) = self.joints.get(jid) {
                if j.body_a != 0 {
                    to_wake.push(j.body_a);
                }
                if j.body_b != 0 {
                    to_wake.push(j.body_b);
                }
            }
        }
        for bid in to_wake {
            self.wake_body_id(bid);
        }
    }

    /// Cleans up dynamic fire and active joints referencing a body that broke, settled, or was destroyed.
    pub(super) fn detach_removed_body(&mut self, body_id: u32) {
        self.fire.remove_body(body_id);
        if self.joints.active_count() == 0 {
            return;
        }
        let mut snapped = self.joints.invalidate_body_cells(body_id, |_| false);
        let mut partners: Vec<u32> = Vec::new();
        for j in self.joints.joints() {
            if !j.broken && (j.body_a == body_id || j.body_b == body_id) {
                snapped.push(j.id);
                let other = if j.body_a == body_id { j.body_b } else { j.body_a };
                if other != 0 {
                    partners.push(other);
                }
            }
        }
        for &jid in &snapped {
            self.joints.break_joint(jid);
        }
        self.wake_joint_bodies(&snapped);
        for other in partners {
            self.wake_body_id(other);
        }
        if self.joints.joints().len() > self.joints.active_count().saturating_add(16) {
            self.joints.prune_broken();
        }
    }

    /// Checks all active world-cell joint & cable anchors against `self.ground` and wakes any coupled bodies
    /// whose joint snapped. Returns the snapped joint IDs.
    pub fn invalidate_joint_world_anchors(&mut self) -> Vec<u32> {
        if self.joints.active_count() == 0 && self.joints.cables().is_empty() {
            return Vec::new();
        }
        let mut checked: Vec<([i32; 3], bool)> = Vec::new();
        for j in self.joints.joints() {
            if j.broken {
                continue;
            }
            for anchor in [j.anchor_a, j.anchor_b] {
                if let crate::joints::VoxelAnchorKind::WorldCell(c) = anchor.kind {
                    if !checked.iter().any(|&(p, _)| p == c) {
                        // Use confirmed solidity so a rejected speculative blast cannot snap a joint (#1765).
                        let solid = self.ground.solid_confirmed(c[0], c[1], c[2]);
                        checked.push((c, solid));
                    }
                }
            }
        }
        for chain in self.joints.cables() {
            for n in &chain.nodes {
                if let crate::joints::VoxelAnchorKind::WorldCell(c) = n.voxel_anchor.kind {
                    if !checked.iter().any(|&(p, _)| p == c) {
                        let solid = self.ground.solid_confirmed(c[0], c[1], c[2]);
                        checked.push((c, solid));
                    }
                }
            }
        }
        if checked.is_empty() || checked.iter().all(|&(_, s)| s) {
            return Vec::new();
        }
        let snapped = self.joints.invalidate_world_cells(|c| {
            checked.iter().find(|&&(p, _)| p == c).is_none_or(|&(_, s)| s)
        });
        self.wake_joint_bodies(&snapped);
        snapped
    }

    /// A place (counted as the bodies' are) from a body's middle in its own axes; for the world (`0`), itself.
    pub(super) fn world_point_to_body_local(&self, body_id: u32, world: [f32; 3]) -> Option<[f32; 3]> {
        if body_id == 0 {
            return Some(world);
        }
        let b = self.list.iter().find(|b| b.id == body_id)?;
        Some(back(b.rot, sub(world, b.pos)))
    }

    pub(super) fn world_dir_to_body_local(&self, body_id: u32, dir: [f32; 3]) -> Option<[f32; 3]> {
        let u = unit(dir);
        if body_id == 0 {
            return Some(u);
        }
        let b = self.list.iter().find(|b| b.id == body_id)?;
        Some(unit(back(b.rot, u)))
    }

    /// Adds a 1-DOF revolute hinge between `a` and `b` (`0` = static world) at world `pivot` along world `axis`,
    /// optionally anchored to `world_cell` (pass `[i32::MIN; 3]` for a free world anchor). Returns the joint ID or `0`.
    pub fn add_hinge(
        &mut self,
        a: u32,
        b: u32,
        pivot: [f32; 3],
        axis: [f32; 3],
        world_cell: [i32; 3],
    ) -> u32 {
        if a == 0 && b == 0 {
            return 0;
        }
        let pivot = self.origin.heard(pivot);
        let Some(local_a) = self.world_point_to_body_local(a, pivot) else { return 0 };
        let Some(local_b) = self.world_point_to_body_local(b, pivot) else { return 0 };
        let Some(axis_a) = self.world_dir_to_body_local(a, axis) else { return 0 };
        let Some(axis_b) = self.world_dir_to_body_local(b, axis) else { return 0 };
        let mut joint = crate::joints::Joint::hinge(
            a,
            b,
            local_a,
            local_b,
            crate::joints::HingeJoint::new(axis_a, axis_b),
        );
        if world_cell != [i32::MIN; 3] {
            if a == 0 {
                joint.anchor_a = crate::joints::VoxelAnchor::world_cell(world_cell);
            } else if b == 0 {
                joint.anchor_b = crate::joints::VoxelAnchor::world_cell(world_cell);
            }
        }
        let id = self.joints.add(joint);
        self.wake_body_id(a);
        self.wake_body_id(b);
        id
    }

    /// Adds a breakable weld between `a` and `b` (`0` = static world) anchored at `local_a` on `a` and `local_b` on
    /// `b`, each from that body's middle of mass in its own frame (the world's cells for the static world), holding the
    /// two as they are turned now. `break_force` / `break_torque` (`<= 0` or not finite: unbreakable);
    /// `yield_torque` makes it plastic (it bends past it and stays bent) and `break_bend` is how far it bends before it
    /// snaps (`<= 0` or not finite: never). Returns the joint ID, or `0` if an endpoint body was not found.
    #[allow(clippy::too_many_arguments)]
    pub fn add_fixed(
        &mut self,
        a: u32,
        b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        break_force: f32,
        break_torque: f32,
        yield_torque: f32,
        break_bend: f32,
    ) -> u32 {
        if a == 0 && b == 0 {
            return 0;
        }
        let rot_of = |id: u32| if id == 0 { Some([0.0, 0.0, 0.0, 1.0]) } else { self.list.iter().find(|x| x.id == id).map(|x| x.rot) };
        let (Some(qa), Some(qb)) = (rot_of(a), rot_of(b)) else { return 0 };
        let limit = |v: f32| if v.is_finite() && v > 0.0 { v } else { f32::INFINITY };
        // A hold on the world is a place, said as the world's cells and kept as the bodies' places are.
        let (local_a, local_b) = (if a == 0 { self.origin.heard(local_a) } else { local_a }, if b == 0 { self.origin.heard(local_b) } else { local_b });
        let rel = crate::joints::quat_mul(crate::joints::quat_conj(qa), qb);
        let cfg = crate::joints::FixedJoint::default().with_rel_rot(rel).plastic(limit(yield_torque), limit(break_bend));
        let joint = crate::joints::Joint::fixed(a, b, local_a, local_b, cfg).with_break(limit(break_force), limit(break_torque));
        let id = self.joints.add(joint);
        self.wake_body_id(a);
        self.wake_body_id(b);
        id
    }

    /// How far weld `id` has bent for good (radians), or `-1` if it is gone, broken, or not a weld.
    pub fn joint_bend(&self, id: u32) -> f32 {
        match self.joints.get(id) {
            Some(j) if !j.broken => match j.kind {
                crate::joints::JointKind::Fixed(cfg) => cfg.yielded_angle,
                _ => -1.0,
            },
            _ => -1.0,
        }
    }

    /// Adds a unilateral rope/cable between `a` and `b` (`0` = static world) anchored at world points
    /// `world_a` and `world_b`, with taut length `max_len` (`<= 0` uses initial separation) and optional
    /// `break_force` (`<= 0` or non-finite = unbreakable). Returns the joint ID or `0`.
    pub fn add_rope(
        &mut self,
        a: u32,
        b: u32,
        world_a: [f32; 3],
        world_b: [f32; 3],
        max_len: f32,
        break_force: f32,
    ) -> u32 {
        if a == 0 && b == 0 {
            return 0;
        }
        let (world_a, world_b) = (self.origin.heard(world_a), self.origin.heard(world_b));
        let Some(local_a) = self.world_point_to_body_local(a, world_a) else { return 0 };
        let Some(local_b) = self.world_point_to_body_local(b, world_b) else { return 0 };
        let max_dist = if max_len.is_finite() && max_len > 0.0 {
            max_len
        } else {
            let d = sub(world_b, world_a);
            dot(d, d).sqrt().max(0.1)
        };
        let mut joint = crate::joints::Joint::rope(a, b, local_a, local_b, max_dist);
        if break_force.is_finite() && break_force > 0.0 {
            joint = joint.with_break(break_force, f32::INFINITY);
        }
        let id = self.joints.add(joint);
        self.wake_body_id(a);
        self.wake_body_id(b);
        id
    }

    /// Sets the reel speed (cells/s; positive reels in, negative pays out) on a distance/rope joint.
    /// Returns `true` if `joint_id` exists and is a distance/rope joint.
    pub fn set_winch(&mut self, joint_id: u32, speed: f32) -> bool {
        if !speed.is_finite() {
            return false;
        }
        let bodies = match self.joints.get_mut(joint_id) {
            Some(j) if !j.broken => match &mut j.kind {
                crate::joints::JointKind::Distance(d) => {
                    d.winch_speed = speed;
                    (j.body_a, j.body_b)
                }
                _ => return false,
            },
            _ => return false,
        };
        self.wake_body_id(bodies.0);
        self.wake_body_id(bodies.1);
        true
    }

    /// Spawns a breakable XPBD overhead cable / trolley wire / awning rope span in world cell coordinates (#601).
    pub fn add_cable_span(
        &mut self,
        start_world: [f32; 3],
        end_world: [f32; 3],
        segments: usize,
        kind: crate::joints::CableKind,
        anchor_cells: Option<([i32; 3], [i32; 3])>,
    ) -> u32 {
        if !start_world.iter().all(|v| v.is_finite()) || !end_world.iter().all(|v| v.is_finite()) {
            return 0;
        }
        let low = [start_world[0].floor() as i32, start_world[1].floor() as i32, start_world[2].floor() as i32];
        self.aim(low);
        let a = self.origin.heard(start_world);
        let b = self.origin.heard(end_world);
        let (slack, node_mass, max_tension) = match kind {
            crate::joints::CableKind::TrolleyWire => (1.02, 1.2, 6_500.0),
            crate::joints::CableKind::PowerLine => (1.04, 1.0, 5_500.0),
            crate::joints::CableKind::GuyCable => (1.01, 1.5, 11_000.0),
            crate::joints::CableKind::AwningRope => (1.08, 0.5, 2_200.0),
        };
        let mut chain = crate::joints::CableChain::span(0, kind, a, b, segments, slack, node_mass, max_tension);
        if let Some((start_c, end_c)) = anchor_cells {
            chain = chain.with_world_anchors(Some(start_c), Some(end_c));
        }
        self.joints.add_cable(chain)
    }

    /// Severs any breakable XPBD cable segments within `radius` of `world_point`, recording snap/spark
    /// events and registering loose energized tips as live electrical sources in `self.water` (#601).
    pub fn sever_cables_at(&mut self, world_point: [f32; 3], radius: f32) -> usize {
        if !world_point.iter().all(|v| v.is_finite()) || !radius.is_finite() || radius <= 0.0 {
            return 0;
        }
        let local_pt = self.origin.heard(world_point);
        let mut snaps = Vec::new();
        let mut severed = 0usize;
        for chain in self.joints.cables_mut() {
            severed += chain.sever_at_point(local_pt, radius, &mut snaps);
        }
        let origin = self.origin;
        let spark_kind = crate::kinds::kind(crate::kinds::LAMP, crate::kinds::WHITE) as u32;
        for ev in snaps {
            let wpos = origin.told(ev.pos);
            if self.cable_snaps.len() < 64 {
                self.cable_snaps.push(crate::joints::CableSnapEvent { pos: wpos, ..ev });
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
        severed
    }

    /// Attaches a directional contraption thruster to `body_id` in body-local coordinates (#601).
    pub fn add_thruster(
        &mut self,
        body_id: u32,
        local_pos: [f32; 3],
        local_dir: [f32; 3],
        max_thrust: f32,
        throttle: f32,
    ) -> u32 {
        if body_id == 0 || !self.list.iter().any(|b| b.id == body_id) {
            return 0;
        }
        let thruster = crate::joints::Thruster::new(body_id, local_pos, local_dir, max_thrust)
            .with_throttle(throttle);
        let id = self.joints.add_thruster(thruster);
        if throttle > 0.0 {
            self.wake_body_id(body_id);
        }
        id
    }

    /// Updates a contraption thruster's throttle (`0..=1`) and wakes its host body when active (#601).
    pub fn set_thruster_throttle(&mut self, id: u32, throttle: f32) -> bool {
        let ok = self.joints.set_thruster_throttle(id, throttle);
        if ok && throttle.is_finite() && throttle > 0.0 {
            if let Some(bid) = self.joints.thrusters().iter().find(|t| t.id == id).map(|t| t.body_id) {
                self.wake_body_id(bid);
            }
        }
        ok
    }

    /// Runs material-weighted vertical/cantilever structural stress analysis over `[low, low + size)` (#601).
    /// Records over-stressed creak events into `Bodies::drain_stress_creaks`.
    pub fn analyze_structural_stress(&mut self, low: [i32; 3], size: [usize; 3]) -> crate::support::StressField {
        let mut region = Region::new(low, size);
        if size[0] > 0 && size[1] > 0 && size[2] > 0 {
            let s = SIDE as i32;
            let sbox = (
                low.map(|v| v.div_euclid(s)),
                [
                    (low[0] + size[0] as i32 - 1).div_euclid(s),
                    (low[1] + size[1] as i32 - 1).div_euclid(s),
                    (low[2] + size[2] as i32 - 1).div_euclid(s),
                ],
            );
            let mut last_col: Option<(i32, i32, (i32, i32))> = None;
            region.sectors(|sx, sy, sz, region| {
                let _ = self.ground.region_sector(sx, sy, sz, &mut last_col, sbox, false, false, region);
            });
        }
        let field = crate::support::analyze_stress(&region);
        for ev in &field.creaks {
            if self.stress_creaks.len() < 128 {
                self.stress_creaks.push(*ev);
            }
        }
        field
    }

    /// Evaluates and commits an upper-floor impact pancaking crush cascade downward from `at` (#601).
    pub fn apply_pancake_crush(&mut self, at: [i32; 3], mass_kg: f32, speed: f32, radius: i32) -> PancakeEvent {
        let r = radius.clamp(2, 8);
        let size = [((r * 2 + 12) as usize).min(32), 64usize, ((r * 2 + 12) as usize).min(32)];
        let low = [at[0] - size[0] as i32 / 2, at[1] - 48, at[2] - size[2] as i32 / 2];
        let mut region = Region::new(low, size);
        let s = SIDE as i32;
        let sbox = (
            low.map(|v| v.div_euclid(s)),
            [
                (low[0] + size[0] as i32 - 1).div_euclid(s),
                (low[1] + size[1] as i32 - 1).div_euclid(s),
                (low[2] + size[2] as i32 - 1).div_euclid(s),
            ],
        );
        let mut last_col: Option<(i32, i32, (i32, i32))> = None;
        region.sectors(|sx, sy, sz, region| {
            let _ = self.ground.region_sector(sx, sy, sz, &mut last_col, sbox, false, false, region);
        });
        let res = crate::support::evaluate_pancake_crush(&mut region, at, mass_kg, speed, r);
        let ev = PancakeEvent {
            pos: at,
            stages: res.stages.len(),
            crushed_cells: res.total_crushed_cells,
            target_body_id: 0,
        };
        for c in &res.creaks {
            if self.stress_creaks.len() < 128 {
                self.stress_creaks.push(*c);
            }
        }
        if !res.released_pieces.is_empty() || !res.dust_runs.is_empty() {
            self.take(res.released_pieces, res.dust_runs, Some((at, r)), 6);
        }
        if ev.stages > 0 && self.pancake_events.len() < 64 {
            self.pancake_events.push(ev);
        }
        ev
    }

    pub fn drain_stress_creaks(&mut self) -> Vec<crate::support::StressCreakEvent> {
        std::mem::take(&mut self.stress_creaks)
    }

    pub fn drain_pancake_events(&mut self) -> Vec<PancakeEvent> {
        std::mem::take(&mut self.pancake_events)
    }

    pub fn drain_steam_events(&mut self) -> Vec<crate::fire::SteamEvent> {
        self.fire.drain_steam_events()
    }

    pub fn drain_electric_arcs(&mut self) -> Vec<crate::water::ElectricArcEvent> {
        self.water.drain_electric_arcs()
    }

    pub fn drain_cable_snaps(&mut self) -> Vec<crate::joints::CableSnapEvent> {
        std::mem::take(&mut self.cable_snaps)
    }

    pub fn drain_joint_yields(&mut self) -> Vec<crate::joints::PlasticYieldEvent> {
        self.joints.drain_yield_events()
    }

    pub fn drain_joint_creaks(&mut self) -> Vec<crate::joints::JointCreakEvent> {
        self.joints.drain_creak_events()
    }

    /// Clusters active fires into deterministic rising thermal updraft columns (#601).
    pub fn thermal_plumes(&self) -> Vec<crate::fire::ThermalPlume> {
        self.fire.thermal_plumes()
    }

    /// Samples the thermal updraft acceleration vector (cells/s^2) at world position `world_pos` (#601).
    pub fn updraft_at(&self, world_pos: [f32; 3]) -> [f32; 3] {
        let plumes = self.fire.thermal_plumes();
        crate::fire::Fire::updraft_at(&plumes, world_pos)
    }

    /// Enables stumbling, blast cover and grabbing on ragdoll `id` (#601); getting up is asked for.
    pub fn ragdoll_enable_reflexes(&mut self, id: u32) -> bool {
        let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == id) else { return false };
        active.ragdoll.enable_survival_reflexes();
        true
    }

    /// Triggers a PD blast-cover survival pose on ragdoll `id` from world `blast_world` (#601).
    pub fn ragdoll_blast_cover(&mut self, id: u32, blast_world: [f32; 3], intensity: f32) -> bool {
        let pos = self.origin.heard(blast_world);
        let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == id) else { return false };
        active.ragdoll.trigger_blast_cover(pos, intensity);
        if active.asleep {
            active.stir();
        }
        true
    }

    /// Attempts to latch a ragdoll's hand (`ForearmL` or `ForearmR`) to a world grab anchor (#601).
    pub fn ragdoll_try_grab(&mut self, id: u32, hand: crate::ragdoll::BoneId, anchor_world: [f32; 3]) -> bool {
        let pos = self.origin.heard(anchor_world);
        let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == id) else { return false };
        let ok = active.ragdoll.try_grab_anchor(hand, pos);
        if ok && active.asleep {
            active.stir();
        }
        ok
    }

    /// Releases a ragdoll's latched hand anchor (#601).
    pub fn ragdoll_release_grab(&mut self, id: u32, hand: crate::ragdoll::BoneId) -> bool {
        let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == id) else { return false };
        active.ragdoll.release_grab(hand);
        if active.asleep {
            active.stir();
        }
        true
    }

    /// Spawns an upright standing 13-bone active ragdoll at `feet_pos` facing `yaw`. Returns its non-zero ID.
    pub fn ragdoll_spawn(&mut self, feet_pos: [f32; 3], yaw: f32) -> u32 {
        self.aim(feet_pos.map(|v| v.floor() as i32));
        let ragdoll = crate::ragdoll::Ragdoll::standing(self.origin.heard(feet_pos), yaw);
        self.take_in(ragdoll)
    }

    /// As `ragdoll_spawn`, from the pose they were last drawn in (#1405).
    pub fn ragdoll_spawn_drawn(&mut self, feet_pos: [f32; 3], yaw: f32, drawn: crate::ragdoll::Drawn, legs: Option<&crate::ragdoll::Legs>) -> u32 {
        self.aim(feet_pos.map(|v| v.floor() as i32));
        let drawn = crate::ragdoll::Drawn { hips: self.origin.heard(drawn.hips), ..drawn };
        let ragdoll = crate::ragdoll::Ragdoll::as_drawn_on(self.origin.heard(feet_pos), yaw, &drawn, legs);
        self.take_in(ragdoll)
    }

    fn take_in(&mut self, ragdoll: crate::ragdoll::Ragdoll) -> u32 {
        let id = self.next_ragdoll;
        self.next_ragdoll = self.next_ragdoll.wrapping_add(1).max(1);
        self.ragdolls.push(ActiveRagdoll::new(id, ragdoll));
        id
    }

    /// Someone throws themselves out of vehicle `car` (#1405): their feet `off` from its middle of mass, turned to `yaw`,
    /// going as that place on it goes now and `push` besides (cells/s). Read here and not by the page, which draws the
    /// car up to a metre behind where it is. Returns their non-zero ID, or 0 where there is no such car or no room:
    /// a wall, a post or another vehicle stands where they would be.
    pub fn ragdoll_bail(&mut self, car: u32, off: [f32; 3], yaw: f32, push: [f32; 3]) -> u32 {
        if !off.iter().chain(&push).chain(&[yaw]).all(|v| v.is_finite()) {
            return 0;
        }
        let Some(b) = self.list.iter().find(|b| b.id == car && b.live.is_some()) else { return 0 };
        let vel = add(add(b.vel, cross(b.spin, off)), push);
        let feet = self.origin.told(add(b.pos, off));
        self.aim(feet.map(|v| v.floor() as i32));
        let ragdoll = crate::ragdoll::Ragdoll::bailing(self.origin.heard(feet), yaw, vel);
        let (lo, hi) = ragdoll.aabb();
        let cars: Vec<usize> = (0..self.list.len()).filter(|&i| {
            let (b, a) = (&self.list[i], self.list[i].aabb());
            b.count > 0 && b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost) && (0..3).all(|k| a.min[k] <= hi[k] && a.max[k] >= lo[k])
        }).collect();
        for bone in &ragdoll.bones {
            let (a, c) = bone.capsule_endpoints();
            for at in [a, bone.pos, c] {
                let cell = at.map(|v| v.floor() as i32);
                let [x, y, z] = self.origin.out(cell);
                if self.ground.stops(x, y, z) || cars.iter().any(|&i| self.list[i].holds_place(at)) {
                    return 0;
                }
            }
        }
        // Nor may anything stand between them and the car: a fence or a thin wall the points above pass either side of
        // was jumped through. At every height they take up, from knee high (a kerb is stepped over) to the crown, and across
        // their width, back to the car's own body.
        let away = (push[0] * push[0] + push[2] * push[2]).sqrt();
        if away > 1e-3 {
            let (ox, oz) = (push[0] / away, push[2] / away);
            let b = &ragdoll.bones[crate::ragdoll::BoneId::Chest.index()];
            let tall = ((hi[1] - lo[1] - BAIL_STEPS_OVER) / 0.9).ceil().max(0.0) as i32;
            for up in 0..=tall {
                let y = (lo[1] + BAIL_STEPS_OVER + up as f32 * 0.9).min(hi[1] - 0.1);
                for wide in [-b.radius, 0.0, b.radius] {
                    let mut back = -b.radius;
                    while back < BAIL_PATH {
                        let at = [b.pos[0] - ox * back - oz * wide, y, b.pos[2] - oz * back + ox * wide];
                        if self.list.iter().any(|b| b.id == car && b.holds_place(at)) {
                            break;
                        }
                        let [x, y, z] = self.origin.out(at.map(|v| v.floor() as i32));
                        if self.ground.stops(x, y, z) {
                            return 0;
                        }
                        back += 0.5;
                    }
                }
            }
        }
        self.take_in(ragdoll)
    }

    /// Takes ragdoll `id` out of the world, and whatever was cut off it. Returns whether there was one. What lay on it or
    /// against it wakes, as when one is retired (`step_ragdolls`).
    pub fn ragdoll_remove(&mut self, id: u32) -> bool {
        let Some(at) = self.ragdolls.iter().position(|r| r.id == id) else { return false };
        let (lo, hi) = self.ragdolls.remove(at).bounds();
        self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
        true
    }

    /// Applies an impact impulse (`kg * cells/s`) and optional `cut_energy` (`> 0` enables Tier-A severing)
    /// to bone index `bone` of ragdoll `id`. Returns `true` if the hit was applied.
    pub fn ragdoll_hit(&mut self, id: u32, bone: u32, impulse: [f32; 3], cut_energy: f32) -> bool {
        let Some(bone_id) = crate::ragdoll::BoneId::from_index(bone as usize) else { return false };
        let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == id) else { return false };
        let at = active.ragdoll.bones[bone_id.index()].pos;
        let is_edged = cut_energy.is_finite() && cut_energy > 0.0;
        active.hit(bone_id, at, impulse, cut_energy.max(0.0), is_edged)
    }

    /// Fires a ballistic projectile of `caliber` from `origin` along `dir`. Returns its projectile ID.
    pub fn ballistics_fire(
        &mut self,
        caliber: crate::ballistics::Caliber,
        origin: [f32; 3],
        dir: [f32; 3],
    ) -> u32 {
        self.ballistics.spawn_projectile(caliber, origin, dir)
    }

    /// Spawns an occluded delayed blast shockwave and directional shrapnel against `self.ground`.
    /// Returns the number of active shockwaves in `self.shockwaves`.
    pub fn shockwave_blast(
        &mut self,
        center: [f32; 3],
        radius: f32,
        pressure: f32,
        shrapnel: u32,
    ) -> usize {
        let (shockwaves, ground) = (&mut self.shockwaves, &mut self.ground);
        shockwaves.spawn_blast(center, radius, pressure, shrapnel, |[x, y, z]| {
            if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 }
        });
        self.shockwaves.active_waves()
    }

    /// Fires a continuous multi-bounce thermal beam from `origin` along `dir` with thermal `power` for `dt` seconds.
    /// Applies voxel ignition (`Fire`), voxel melting (`EDIT`/`DUST`), and dynamic-body/ragdoll thermal burns.
    /// Returns the number of traced beam segments.
    pub fn beams_fire(
        &mut self,
        origin: [f32; 3],
        dir: [f32; 3],
        power: f32,
        dt: f32,
    ) -> u32 {
        #[derive(Default)]
        struct BeamScratch {
            targets: Vec<crate::beams::BeamTarget>,
            body_indices: Vec<usize>,
            ignite_cells: Vec<[i32; 3]>,
            melted_runs: Vec<Run>,
            dyn_burns: Vec<(u32, [f32; 3], [f32; 3], f32, f32, Option<[i32; 3]>)>,
        }
        thread_local! {
            static BEAM_SCRATCH: std::cell::Cell<BeamScratch> = const {
                std::cell::Cell::new(BeamScratch {
                    targets: Vec::new(),
                    body_indices: Vec::new(),
                    ignite_cells: Vec::new(),
                    melted_runs: Vec::new(),
                    dyn_burns: Vec::new(),
                })
            };
        }

        self.last_beam.segments.clear();
        self.last_beam.events.clear();
        self.last_beam.glows.clear();
        if !dt.is_finite() || dt < 0.0 {
            return 0;
        }
        // A beam is traced in the world's own cells (`Origin`): what it may meet is told to it there, and where it
        // burns a body is heard back.
        let o = self.origin;
        let spec = crate::beams::BeamSpec {
            origin,
            dir,
            power,
            max_range: 512.0,
            max_bounces: crate::beams::MAX_BOUNCES,
            color: 0xFF3322,
        };
        let mut scratch = BEAM_SCRATCH.with(|s| s.take());
        scratch.targets.clear();
        scratch.body_indices.clear();
        scratch.ignite_cells.clear();
        scratch.melted_runs.clear();
        scratch.dyn_burns.clear();

        for (idx, b) in self.list.iter().enumerate() {
            // Not a person's own body, nor whoever it stands for: they are not cut as cells are (#332).
            if b.live.as_ref().is_some_and(|l| l.ghost || l.figure) || b.spared() || b.count == 0 {
                continue;
            }
            let half = [b.size[0] as f32 * 0.5, b.size[1] as f32 * 0.5, b.size[2] as f32 * 0.5];
            let local_mid = [half[0] - b.com[0], half[1] - b.com[1], half[2] - b.com[2]];
            let center = add(b.pos, turn(b.rot, local_mid));
            let rep_kind = crate::kinds::kind(b.stuff, crate::kinds::OWN);
            scratch.targets.push(crate::beams::BeamTarget::obb(b.id, o.told(center), half, b.rot, rep_kind));
            scratch.body_indices.push(idx);
        }
        let body_target_count = scratch.body_indices.len();
        for r in &self.ragdolls {
            for bone in crate::ragdoll::BoneId::ALL {
                if r.ragdoll.is_missing(bone) {
                    continue;
                }
                let bs = &r.ragdoll.bones[bone.index()];
                let (a, b_end) = bs.capsule_endpoints();
                scratch.targets.push(crate::beams::BeamTarget::capsule(
                    encode_ragdoll_target(r.id, bone),
                    o.told(a),
                    o.told(b_end),
                    bs.radius,
                ));
            }
        }
        {
            let (beams, ground, list, last_beam) = (&mut self.beams, &mut self.ground, &self.list, &mut self.last_beam);
            let body_indices = &scratch.body_indices;
            beams.fire_step_into_refined(
                &spec,
                dt,
                |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
                &scratch.targets,
                |target_idx, target, ray_origin, ray_dir, t_min, t_proxy, normal_proxy, t_max| {
                    if target_idx < body_target_count {
                        let b = &list[body_indices[target_idx]];
                        let (t, cell, kind, normal) = b.ray_cell(o.heard(ray_origin), ray_dir, t_min, t_max)?;
                        Some(crate::beams::RefinedHit { t, normal, kind, cell: Some(cell) })
                    } else {
                        Some(crate::beams::RefinedHit {
                            t: t_proxy,
                            normal: normal_proxy,
                            kind: target.kind,
                            cell: None,
                        })
                    }
                },
                last_beam,
            );
        }
        for i in 0..self.last_beam.events.len() {
            match self.last_beam.events[i] {
                crate::beams::BeamEvent::IgniteVoxel { cell } => {
                    scratch.ignite_cells.push(cell);
                }
                crate::beams::BeamEvent::MeltedVoxel { cell, kind } => {
                    scratch.melted_runs.push(Run { x0: cell[0], x1: cell[0] + 1, y: cell[1], z: cell[2], kind: 0 });
                    self.record(
                        DUST,
                        &[
                            (cell[0] as f32 + 0.5).to_bits(),
                            (cell[1] as f32 + 0.5).to_bits(),
                            (cell[2] as f32 + 0.5).to_bits(),
                            kind as u32,
                            2,
                        ],
                    );
                }
                crate::beams::BeamEvent::DynamicBurn { body_id, pos, normal, energy_delta, sever_power, cell, .. } => {
                    // Convert body-local cell to `born`-anchored coordinates before any carve in this step can crop `born`.
                    let born_cell = cell.and_then(|c| {
                        self.list
                            .iter()
                            .find(|b| b.id == body_id)
                            .map(|b| [b.born[0] + c[0], b.born[1] + c[1], b.born[2] + c[2]])
                    });
                    scratch.dyn_burns.push((body_id, o.heard(pos), normal, energy_delta, sever_power, born_cell));
                }
                crate::beams::BeamEvent::MirrorBounce { .. } => {}
            }
        }
        if !scratch.melted_runs.is_empty() {
            let runs = core::mem::take(&mut scratch.melted_runs);
            self.change(runs);
        }
        if !scratch.ignite_cells.is_empty() {
            self.ignite_ground_cells(&scratch.ignite_cells);
        }
        // A frame's share of the beam is little; held on one place of a body or one limb it adds up, and cools as a
        // wall's cells do (`BeamSystem::targets`), so a beam cuts a crate or a limb at any frame rate (#334).
        for &(body_id, pos, normal, energy_delta, sever_power, born_cell) in &scratch.dyn_burns {
            if let Some((rid, bone)) = decode_ragdoll_target(body_id) {
                // Half a cell in from where it meets the limb's surface.
                let pos = sub(pos, scale(normal, 0.5));
                let cut = self.beams.heat_target(body_id, [0; 3], sever_power * dt, LIMB_CUT);
                if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                    active.hit(bone, pos, [0.0; 3], cut, true);
                    if active.ragdoll.is_missing(bone) {
                        self.beams.forget_target(body_id, [0; 3]);
                    }
                }
            } else if let Some(idx) = self.list.iter().position(|b| b.id == body_id) {
                let Some(at) = born_cell else { continue };
                let (cell, cell_kind, middle, stuff) = {
                    let b = &self.list[idx];
                    let c = [at[0] - b.born[0], at[1] - b.born[1], at[2] - b.born[2]];
                    if c[0] < 0
                        || c[1] < 0
                        || c[2] < 0
                        || (c[0] as usize) >= b.size[0]
                        || (c[1] as usize) >= b.size[1]
                        || (c[2] as usize) >= b.size[2]
                    {
                        continue;
                    }
                    let k = b.cells[b.at(c[0] as usize, c[1] as usize, c[2] as usize)];
                    if k == 0 {
                        continue;
                    }
                    let middle = add(
                        b.pos,
                        turn(b.rot, sub([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5], b.com)),
                    );
                    (c, k, middle, b.stuff)
                };
                if burns(material(cell_kind)).0 != 0 && energy_delta > 0.0 {
                    self.fire.ignite_body(body_id, [cell[0] as usize, cell[1] as usize, cell[2] as usize], cell_kind);
                }
                let melts = crate::beams::melt_threshold(stuff);
                if self.beams.heat_target(body_id, at, energy_delta, melts) >= melts {
                    self.beams.forget_target(body_id, at);
                    self.carve_sphere_at(body_id, middle, 0.75);
                }
            }
        }
        BEAM_SCRATCH.with(|s| s.set(scratch));
        self.last_beam.segments.len() as u32
    }
}
