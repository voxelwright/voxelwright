//! Warm-started TGS-Soft / XPBD 6-DOF constraint, joint, motor, and rope/cable solver (#166).
//!
//! Powers doors, cranes, towing cables, winches, detachable vehicle parts, active ragdolls,
//! blade-stab prismatic binding, and physics-driven melee hands/weapons.
//!
//! Design principles:
//! - Zero external dependencies, deterministic IEEE-754 float arithmetic, reusable scratch buffers.
//! - Cleanly decoupled from `bodies.rs` through [`SolverBody`] so `Bodies::step()` can adapt its
//!   body list in ~30 lines.
//! - Erin Catto TGS-Soft implicit spring-damper compliance (`bias_rate`, `mass_coeff`,
//!   `impulse_coeff` from frequency `hz` and damping ratio `zeta`) for unconditional stability on
//!   high mass-ratio chains (e.g. 100:1 tow loads, 10-link chains, 13-bone ragdolls) at 120 Hz
//!   with 4–8 velocity iterations, paired with XPBD soft position projection and velocity
//!   relaxation for drift-free pendulums.
//! - Persistent accumulated impulse warm-starting (`0.85 * prev_lambda` by default).
//! - Teardown-style [`VoxelAnchor`] metadata with immediate invalidation when world or body
//!   anchor voxels are carved or burnt away.
//! - Explicit `wasm32` `simd128` (`core::arch::wasm32::f32x4`) 4-wide vector, quaternion, and
//!   batched distance/cable row evaluation with exact scalar fallback on native targets.
//!
//! Units match `bodies.rs`: lengths in finest cells (10 cm), time in seconds, right-handed
//! Y-up coordinates, Hamilton quaternions `[x, y, z, w]`, row-major 3×3 matrices.


mod contraptions;
mod math;
mod solver;
mod types;
#[cfg(test)]
mod tests;

pub use contraptions::{
    CableChain, CableKind, CableNode, CableSegment, CableSnapEvent, ContraptionSensor,
    SensorAction, SensorKind, SensorReading, Thruster,
};
pub use math::{
    BodyVelBatch4, DistanceBatch4, cross4, dot4, frame_from_twist_axis, quat_angle, quat_conj,
    quat_from_axis_angle, quat_inv_rotate, quat_mul, quat_norm, quat_rotate, quat_rotate4,
    solve_distance_batch_4, world_inv_inertia,
};
pub(crate) use math::quat_integrate;
pub use types::{
    AngularDrive3D, BallJoint, DistanceJoint, FixedJoint, HingeJoint, Joint, JointCreakEvent,
    JointEvent, JointImpulseSnapshot, JointKind, Limits1D, Motor1D, PUSH_SHARE, PlasticYieldEvent,
    SliderJoint, SoftCoeffs, Softness, SolverBody, SolverConfig, Spring6DofJoint, VoxelAnchor,
    VoxelAnchorKind, WELD_FLOOR_ARM, WeldRule,
};

use math::*;
use solver::cfg_pull_axis;
use types::*;

// ── JointSet solver ─────────────────────────────────────────────────────────

/// Collection of 6-DOF joints, motors, ropes, and winches with persistent warm-starting,
/// Teardown-style voxel anchor invalidation, and reusable solver scratch buffers.
pub struct JointSet {
    joints: Vec<Joint>,
    next_id: u32,
    prev_dt: f32,
    // Reusable scratch state (zero allocations after warmup).
    flat_slots: Vec<u32>,
    flat_dirty: Vec<usize>,
    overflow_slots: IdMap<usize>,
    prepared: Vec<PreparedJoint>,
    /// Indices into `prepared` for Distance joints eligible for 4-wide SIMD batching.
    dist_batch_quads: Vec<[usize; 4]>,
    /// Mask of `prepared` indices handled inside `dist_batch_quads`.
    dist_in_quad: Vec<bool>,
    /// Multi-segment tension-breakable XPBD cables/wires/awning ropes (#601).
    cables: Vec<CableChain>,
    next_cable_id: u32,
    /// Directional thrusters bolted onto dynamic bodies or vehicles (#601).
    thrusters: Vec<Thruster>,
    next_thruster_id: u32,
    /// Proximity/speed/altitude/tilt contraption sensors (#601).
    sensors: Vec<ContraptionSensor>,
    next_sensor_id: u32,
    /// Bounded drainable event queues for plastic yield, stress creaks, and cable snaps (#601).
    yield_events: Vec<PlasticYieldEvent>,
    creak_events: Vec<JointCreakEvent>,
    cable_snaps: Vec<CableSnapEvent>,
    /// Joint IDs broken by `SensorAction::BreakJoint` during the most recent `evaluate_sensors` call.
    sensor_broken_joints: Vec<u32>,
    /// O(1) active (unbroken) joint reference count per body ID (#1777).
    body_joint_counts: IdMap<u32>,
    /// Body IDs whose `body_has_active_joint` state transitioned `0 -> 1` or `1 -> 0` since last drain (#1777).
    joint_state_changes: Vec<u32>,
}

impl Default for JointSet {
    fn default() -> Self {
        Self::new()
    }
}

impl JointSet {
    pub fn new() -> Self {
        Self {
            joints: Vec::new(),
            next_id: 1,
            prev_dt: 0.0,
            flat_slots: vec![0; FLAT_ID_LIMIT],
            flat_dirty: Vec::new(),
            overflow_slots: IdMap::default(),
            prepared: Vec::new(),
            dist_batch_quads: Vec::new(),
            dist_in_quad: Vec::new(),
            cables: Vec::new(),
            next_cable_id: 1,
            thrusters: Vec::new(),
            next_thruster_id: 1,
            sensors: Vec::new(),
            next_sensor_id: 1,
            yield_events: Vec::new(),
            creak_events: Vec::new(),
            cable_snaps: Vec::new(),
            sensor_broken_joints: Vec::new(),
            body_joint_counts: IdMap::default(),
            joint_state_changes: Vec::new(),
        }
    }

    #[inline]
    pub(super) fn inc_body_joints(&mut self, a: u32, b: u32) {
        if a != 0 {
            let entry = self.body_joint_counts.entry(a).or_insert(0);
            if *entry == 0 {
                self.joint_state_changes.push(a);
            }
            *entry += 1;
        }
        if b != 0 && b != a {
            let entry = self.body_joint_counts.entry(b).or_insert(0);
            if *entry == 0 {
                self.joint_state_changes.push(b);
            }
            *entry += 1;
        }
    }

    #[inline]
    pub(super) fn dec_body_joints(&mut self, a: u32, b: u32) {
        if a != 0 {
            if let Some(c) = self.body_joint_counts.get_mut(&a) {
                *c = c.saturating_sub(1);
                if *c == 0 {
                    self.body_joint_counts.remove(&a);
                    self.joint_state_changes.push(a);
                }
            }
        }
        if b != 0 && b != a {
            if let Some(c) = self.body_joint_counts.get_mut(&b) {
                *c = c.saturating_sub(1);
                if *c == 0 {
                    self.body_joint_counts.remove(&b);
                    self.joint_state_changes.push(b);
                }
            }
        }
    }

    /// Strict `O(1)` check for whether `body_id` participates in any unbroken joint (#1777).
    #[inline]
    pub fn body_has_active_joint(&self, body_id: u32) -> bool {
        body_id != 0 && self.body_joint_counts.get(&body_id).copied().unwrap_or(0) > 0
    }

    /// Drains body IDs whose active-jointedness transitioned `0 -> 1` or `1 -> 0` (#1777).
    #[inline]
    pub(crate) fn take_joint_state_changes(&mut self) -> Vec<u32> {
        if self.joint_state_changes.is_empty() {
            Vec::new()
        } else {
            std::mem::take(&mut self.joint_state_changes)
        }
    }

    /// Drains joint IDs broken by `SensorAction::BreakJoint` on the latest `evaluate_sensors` call.
    pub fn take_sensor_broken_joints(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.sensor_broken_joints)
    }

    /// Adds a joint, assigns a unique non-zero ID, and returns that ID.
    pub fn add(&mut self, mut joint: Joint) -> u32 {
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        joint.id = id;
        if !joint.broken {
            self.inc_body_joints(joint.body_a, joint.body_b);
        }
        self.joints.push(joint);
        id
    }

    /// Removes a joint by ID. Returns true if it existed.
    pub fn remove(&mut self, id: u32) -> bool {
        if let Some(pos) = self.joints.iter().position(|j| j.id == id) {
            let removed = self.joints.remove(pos);
            if !removed.broken {
                self.dec_body_joints(removed.body_a, removed.body_b);
            }
            true
        } else {
            false
        }
    }

    /// Marks a joint broken by ID, keeping `body_joint_counts` exact. Returns true if it transitioned to broken.
    pub fn break_joint(&mut self, id: u32) -> bool {
        let mut broke_pair = None;
        if let Some(j) = self.get_mut(id) {
            if !j.broken {
                j.broken = true;
                j.cache.zero_impulses();
                broke_pair = Some((j.body_a, j.body_b));
            }
        }
        if let Some((a, b)) = broke_pair {
            self.dec_body_joints(a, b);
            true
        } else {
            false
        }
    }

    /// Removes all broken joints from the set.
    pub fn prune_broken(&mut self) {
        self.joints.retain(|j| !j.broken);
    }

    pub fn get(&self, id: u32) -> Option<&Joint> {
        self.joints.iter().find(|j| j.id == id)
    }

    pub fn get_mut(&mut self, id: u32) -> Option<&mut Joint> {
        self.joints.iter_mut().find(|j| j.id == id)
    }

    pub fn joints(&self) -> &[Joint] {
        &self.joints
    }

    /// Calls `f` on every anchor that is a place and not an offset in a body: an end held by the static world (`0`).
    /// For whoever counts places from somewhere else (bodies.rs `Origin`).
    pub fn each_hold_on_the_world(&mut self, mut f: impl FnMut(&mut [f32; 3])) {
        for j in &mut self.joints {
            if j.body_a == 0 {
                f(&mut j.local_a);
            }
            if j.body_b == 0 {
                f(&mut j.local_b);
            }
        }
        for c in &mut self.cables {
            c.each_place(&mut f);
        }
    }

    pub fn active_count(&self) -> usize {
        self.joints.iter().filter(|j| !j.broken).count()
    }

    // ── Contraption Assembly, Cable Chains, Thrusters & Sensors (#601) ───────

    /// Adds a material-calibrated structural weld (ductile steel vs brittle masonry).
    pub fn add_weld(
        &mut self,
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        material: u8,
        cross_section_cells: f32,
    ) -> u32 {
        let (cfg, bf, bt) = FixedJoint::for_material(material, cross_section_cells);
        self.add(Joint::fixed(body_a, body_b, local_a, local_b, cfg).with_break(bf, bt))
    }

    /// Adds a motorized revolute axle (continuous wheel/turntable drive) around `axis_a` / `axis_b`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_motorized_axle(
        &mut self,
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        axis_a: [f32; 3],
        axis_b: [f32; 3],
        target_rad_per_sec: f32,
        max_torque: f32,
    ) -> u32 {
        let mut hj = HingeJoint::new(axis_a, axis_b);
        hj.motor = Motor1D::velocity(target_rad_per_sec, max_torque.max(0.0));
        self.add(Joint::hinge(body_a, body_b, local_a, local_b, hj))
    }

    /// Adds a revolute hinge with optional angular limits and optional position/velocity motor.
    #[allow(clippy::too_many_arguments)]
    pub fn add_hinge(
        &mut self,
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        axis_a: [f32; 3],
        axis_b: [f32; 3],
        limits: Option<Limits1D>,
        motor: Motor1D,
    ) -> u32 {
        let mut hj = HingeJoint::new(axis_a, axis_b);
        hj.limits = limits;
        hj.motor = motor;
        self.add(Joint::hinge(body_a, body_b, local_a, local_b, hj))
    }

    /// Adds a motorized prismatic piston (crane boom / hydraulic ram) along `axis_a`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_piston(
        &mut self,
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        axis_a: [f32; 3],
        stroke_limits: Limits1D,
        target_pos: f32,
        max_force: f32,
    ) -> u32 {
        let mut sj = SliderJoint::new(axis_a);
        sj.limits = Some(stroke_limits);
        sj.motor = Motor1D::position(target_pos, Softness::MOTOR, max_force.max(0.0));
        self.add(Joint::slider(body_a, body_b, local_a, local_b, sj))
    }

    /// Adds an isotropic 6-DOF compliant spring-damper (vehicle shock, turret mount, soft coupling).
    #[allow(clippy::too_many_arguments)]
    pub fn add_spring(
        &mut self,
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        linear: Softness,
        angular: Softness,
        max_force: f32,
        max_torque: f32,
    ) -> u32 {
        let cfg = Spring6DofJoint::isotropic(linear, angular, max_force, max_torque);
        self.add(Joint::spring_6dof(body_a, body_b, local_a, local_b, cfg))
    }

    /// Adds a motorized winch cable with optional breaking tension.
    #[allow(clippy::too_many_arguments)]
    pub fn add_winch_cable(
        &mut self,
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        max_dist: f32,
        winch_speed: f32,
        min_dist: f32,
        break_force: f32,
    ) -> u32 {
        let j = Joint::winch(body_a, body_b, local_a, local_b, max_dist, winch_speed, min_dist)
            .with_break(break_force, f32::INFINITY);
        self.add(j)
    }


    /// Returns the instantaneous normalized load ratio (`0..`, `>= 1.0` at break/yield) for joint `id`.
    pub fn stress_ratio(&self, id: u32, dt: f32) -> f32 {
        if !dt.is_finite() || dt <= 0.0 {
            return 0.0;
        }
        let Some(j) = self.get(id) else {
            return 0.0;
        };
        if j.broken {
            return 0.0;
        }
        let inv_h = 1.0 / dt;
        let lin_f = v_len(j.cache.lin) * inv_h;
        let ang_t = v_len(j.cache.ang) * inv_h;
        let mut ratio = 0.0f32;
        if j.break_force.is_finite() && j.break_force > 0.0 {
            ratio = ratio.max(lin_f / j.break_force);
        }
        if j.break_torque.is_finite() && j.break_torque > 0.0 {
            ratio = ratio.max(ang_t / j.break_torque);
        }
        if let JointKind::Fixed(cfg) = j.kind {
            if cfg.yield_torque.is_finite() && cfg.yield_torque > 0.0 {
                ratio = ratio.max(ang_t / cfg.yield_torque);
            }
            if cfg.shear_break_force.is_finite() && cfg.shear_break_force > 0.0 {
                let axis = cfg_pull_axis(j);
                let axial = v_dot(j.cache.lin, axis);
                let shear_v = v_sub(j.cache.lin, v_scale(axis, axial));
                ratio = ratio.max(v_len(shear_v) * inv_h / cfg.shear_break_force);
            }
        }
        ratio
    }

    /// Drains all recorded ductile plastic-yield bending events since the last drain.
    pub fn drain_yield_events(&mut self) -> Vec<PlasticYieldEvent> {
        std::mem::take(&mut self.yield_events)
    }

    /// Drains all recorded structural joint stress-creak events since the last drain.
    pub fn drain_creak_events(&mut self) -> Vec<JointCreakEvent> {
        std::mem::take(&mut self.creak_events)
    }

    /// Drains all recorded XPBD cable snap/spark events since the last drain.
    pub fn drain_cable_snaps(&mut self) -> Vec<CableSnapEvent> {
        std::mem::take(&mut self.cable_snaps)
    }

    /// Teardown-style world voxel anchor invalidation.
    /// Any active joint whose `anchor_a` or `anchor_b` is a `WorldCell` where `!is_solid(cell)`
    /// snaps immediately. Returns the snapped joint IDs in deterministic order.
    pub fn invalidate_world_cells(&mut self, is_solid: impl Fn([i32; 3]) -> bool) -> Vec<u32> {
        let mut snapped = Vec::new();
        let mut broken_pairs: Vec<(u32, u32)> = Vec::new();
        for joint in &mut self.joints {
            if joint.broken {
                continue;
            }
            let a_dead = matches!(joint.anchor_a.kind, VoxelAnchorKind::WorldCell(c) if !is_solid(c));
            let b_dead = matches!(joint.anchor_b.kind, VoxelAnchorKind::WorldCell(c) if !is_solid(c));
            if a_dead || b_dead {
                joint.broken = true;
                joint.cache.zero_impulses();
                broken_pairs.push((joint.body_a, joint.body_b));
                snapped.push(joint.id);
            }
        }
        for (a, b) in broken_pairs {
            self.dec_body_joints(a, b);
        }
        for cable in &mut self.cables {
            cable.invalidate_world_cells(&is_solid);
        }
        for thruster in &mut self.thrusters {
            if matches!(thruster.anchor.kind, VoxelAnchorKind::WorldCell(c) if !is_solid(c)) {
                thruster.active = false;
            }
        }
        snapped
    }

    /// Teardown-style dynamic body voxel anchor invalidation.
    /// Any active joint whose `anchor_a` or `anchor_b` references `BodyCell { body_id, cell }`
    /// with matching `body_id` where `!is_solid(cell)` snaps immediately.
    /// Returns the snapped joint IDs in deterministic order.
    pub fn invalidate_body_cells(
        &mut self,
        body_id: u32,
        is_solid: impl Fn([usize; 3]) -> bool,
    ) -> Vec<u32> {
        let mut snapped = Vec::new();
        let mut broken_pairs: Vec<(u32, u32)> = Vec::new();
        for joint in &mut self.joints {
            if joint.broken {
                continue;
            }
            let a_dead = matches!(
                joint.anchor_a.kind,
                VoxelAnchorKind::BodyCell { body_id: bid, cell } if bid == body_id && !is_solid(cell)
            );
            let b_dead = matches!(
                joint.anchor_b.kind,
                VoxelAnchorKind::BodyCell { body_id: bid, cell } if bid == body_id && !is_solid(cell)
            );
            if a_dead || b_dead {
                joint.broken = true;
                joint.cache.zero_impulses();
                broken_pairs.push((joint.body_a, joint.body_b));
                snapped.push(joint.id);
            }
        }
        for (a, b) in broken_pairs {
            self.dec_body_joints(a, b);
        }
        for thruster in &mut self.thrusters {
            if matches!(
                thruster.anchor.kind,
                VoxelAnchorKind::BodyCell { body_id: bid, cell } if bid == body_id && !is_solid(cell)
            ) {
                thruster.active = false;
            }
        }
        snapped
    }

}
