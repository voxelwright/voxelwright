//! Breakable XPBD cable chains, directional thrusters, and contraption sensors (#601).

use super::math::*;
use super::solver::clamp_vec;
use super::types::*;
use super::JointSet;

// ── Breakable XPBD Trolley Cables / Overhead Wire & Awning Rope Chains (#601) ───────

/// Kind of multi-segment XPBD overhead wire or rope chain.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CableKind {
    /// Overhead SF Muni trolley contact wire (energized by default).
    TrolleyWire,
    /// Utility / streetlamp power line (energized by default).
    PowerLine,
    /// Storefront awning tension cord / fabric guy-rope (non-energized).
    AwningRope,
    /// Structural steel guy cable / crane stay (non-energized).
    GuyCable,
}

impl CableKind {
    #[inline]
    pub const fn default_energized(self) -> bool {
        matches!(self, Self::TrolleyWire | Self::PowerLine)
    }
}

/// One mass point along an XPBD cable/rope chain.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CableNode {
    pub pos: [f32; 3],
    pub prev_pos: [f32; 3],
    pub vel: [f32; 3],
    /// Inverse mass (`0.0` for pinned static pole/wall/body-attached anchor).
    pub inv_mass: f32,
    /// Attached dynamic `SolverBody` id (`0` = static world or free hanging node).
    pub attached_body: u32,
    /// Local anchor offset on `attached_body` (or world position if pinned static).
    pub local_anchor: [f32; 3],
    /// Optional voxel backing for Teardown-style anchor invalidation when poles/walls break.
    pub voxel_anchor: VoxelAnchor,
}

/// One tension-breakable XPBD segment linking two nodes in a [`CableChain`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CableSegment {
    pub a: usize,
    pub b: usize,
    pub rest_len: f32,
    /// XPBD compliance (`alpha = 1 / stiffness`; `0.0` = inextensible wire, higher = stretchy awning cord).
    pub compliance: f32,
    /// Breaking tension force (`kg·cells/s²`; `f32::INFINITY` = unbreakable).
    pub max_tension: f32,
    /// Measured tension force on the most recent substep (`kg·cells/s²`).
    pub tension: f32,
    pub snapped: bool,
}

/// Event emitted when a cable segment snaps under tension or severing (#601).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CableSnapEvent {
    pub chain_id: u32,
    pub segment_index: usize,
    /// Snap midpoint in the solver's frame (`Bodies` converts to world via `origin.told`).
    pub pos: [f32; 3],
    /// Whipping recoil velocity imparted to the freed ends (cells/s).
    pub recoil_vel: [f32; 3],
    pub tension: f32,
    pub kind: CableKind,
    /// True for live trolley/power cables that emit sparks and electrify floodwater.
    pub energized: bool,
}

/// Multi-segment tension-breakable XPBD wire/rope chain (overhead trolley cables, power lines, awning cords).
#[derive(Clone, Debug)]
pub struct CableChain {
    pub id: u32,
    pub kind: CableKind,
    pub energized: bool,
    pub voltage: f32,
    pub nodes: Vec<CableNode>,
    pub segments: Vec<CableSegment>,
    pub gravity_scale: f32,
    pub drag: f32,
    pub active: bool,
}

impl CableChain {
    /// Creates an N-segment sagging cable span between `start` and `end`.
    /// `slack_ratio` (`>= 1.0`, e.g. `1.02` for taut trolley wire, `1.08` for awning rope) controls catenary sag.
    #[allow(clippy::too_many_arguments)]
    pub fn span(
        id: u32,
        kind: CableKind,
        start: [f32; 3],
        end: [f32; 3],
        segments: usize,
        slack_ratio: f32,
        node_mass: f32,
        max_tension: f32,
    ) -> Self {
        let segs = segments.clamp(2, 64);
        let slack = if slack_ratio.is_finite() { slack_ratio.clamp(1.0, 1.5) } else { 1.02 };
        let mass = if node_mass.is_finite() && node_mass > 0.05 { node_mass } else { 1.0 };
        let inv_m = 1.0 / mass;
        let span_vec = v_sub(end, start);
        let span_len = v_len(span_vec).max(0.5);
        let rest_len = (span_len * slack) / segs as f32;
        let sag_depth = span_len * ((slack - 1.0).max(0.0) * 0.5).sqrt() * 0.5;
        let compliance = match kind {
            CableKind::TrolleyWire | CableKind::PowerLine => 2e-6,
            CableKind::GuyCable => 1e-6,
            CableKind::AwningRope => 2e-5,
        };
        let mut nodes = Vec::with_capacity(segs + 1);
        for i in 0..=segs {
            let t = i as f32 / segs as f32;
            let sag = 4.0 * t * (1.0 - t) * sag_depth;
            let p = [
                start[0] + span_vec[0] * t,
                start[1] + span_vec[1] * t - sag,
                start[2] + span_vec[2] * t,
            ];
            let pinned = i == 0 || i == segs;
            nodes.push(CableNode {
                pos: p,
                prev_pos: p,
                vel: ZERO3,
                inv_mass: if pinned { 0.0 } else { inv_m },
                attached_body: 0,
                local_anchor: p,
                voxel_anchor: VoxelAnchor::free(),
            });
        }
        let mut seg_list = Vec::with_capacity(segs);
        for i in 0..segs {
            seg_list.push(CableSegment {
                a: i,
                b: i + 1,
                rest_len,
                compliance,
                max_tension: if max_tension > 0.0 { max_tension } else { f32::INFINITY },
                tension: 0.0,
                snapped: false,
            });
        }
        let energized = kind.default_energized();
        Self {
            id,
            kind,
            energized,
            voltage: if energized { 600.0 } else { 0.0 },
            nodes,
            segments: seg_list,
            gravity_scale: 1.0,
            drag: 1.2,
            active: true,
        }
    }

    /// Binds one endpoint (`0` = start, `last` = end) to a standing world voxel for Teardown-style anchor snaps.
    pub fn with_world_anchors(mut self, start_cell: Option<[i32; 3]>, end_cell: Option<[i32; 3]>) -> Self {
        if let Some(c) = start_cell {
            if let Some(first) = self.nodes.first_mut() {
                first.voxel_anchor = VoxelAnchor::world_cell(c);
            }
        }
        if let Some(c) = end_cell {
            if let Some(last) = self.nodes.last_mut() {
                last.voxel_anchor = VoxelAnchor::world_cell(c);
            }
        }
        self
    }

    /// Attaches one endpoint (`node_idx`) to a dynamic rigid body at `local_anchor`.
    pub fn attach_node_to_body(&mut self, node_idx: usize, body_id: u32, local_anchor: [f32; 3]) -> bool {
        if let Some(node) = self.nodes.get_mut(node_idx) {
            node.attached_body = body_id;
            node.local_anchor = local_anchor;
            node.inv_mass = if body_id == 0 { 0.0 } else { node.inv_mass.max(0.25) };
            true
        } else {
            false
        }
    }

    /// Shifts every world-space node coordinate (used by `Bodies` `Origin` recentering).
    pub fn each_place(&mut self, mut f: impl FnMut(&mut [f32; 3])) {
        for n in &mut self.nodes {
            f(&mut n.pos);
            f(&mut n.prev_pos);
            if n.attached_body == 0 {
                f(&mut n.local_anchor);
            }
        }
    }

    /// Returns whether any segment in this chain has snapped.
    #[inline]
    pub fn has_snapped(&self) -> bool {
        self.segments.iter().any(|s| s.snapped)
    }

    /// Returns positions of loose (freed/snapped) live tips of an energized cable for electrical water hazards.
    pub fn live_loose_tips(&self) -> Vec<[f32; 3]> {
        if !self.active || !self.energized || self.nodes.is_empty() {
            return Vec::new();
        }
        let mut tips = Vec::new();
        if let Some(first) = self.nodes.first() {
            if first.inv_mass > 0.0 && first.attached_body == 0 {
                tips.push(first.pos);
            }
        }
        if self.nodes.len() > 1 {
            if let Some(last) = self.nodes.last() {
                if last.inv_mass > 0.0 && last.attached_body == 0 {
                    tips.push(last.pos);
                }
            }
        }
        for seg in &self.segments {
            if seg.snapped {
                if let Some(na) = self.nodes.get(seg.a) {
                    if na.inv_mass > 0.0 {
                        tips.push(na.pos);
                    }
                }
                if let Some(nb) = self.nodes.get(seg.b) {
                    if nb.inv_mass > 0.0 {
                        tips.push(nb.pos);
                    }
                }
            }
        }
        tips
    }

    /// Detaches any statically pinned node whose `WorldCell` anchor is no longer solid.
    pub fn invalidate_world_cells(&mut self, is_solid: &impl Fn([i32; 3]) -> bool) -> usize {
        let mut detached = 0usize;
        for n in &mut self.nodes {
            if let VoxelAnchorKind::WorldCell(cell) = n.voxel_anchor.kind {
                if !is_solid(cell) {
                    n.voxel_anchor = VoxelAnchor::free();
                    if n.attached_body == 0 && n.inv_mass == 0.0 {
                        n.inv_mass = 1.0;
                        detached += 1;
                    }
                }
            }
        }
        detached
    }

    /// Applies an outward blast/shockwave impulse to free nodes within `radius` of `origin`.
    pub fn apply_impulse_radius(&mut self, origin: [f32; 3], radius: f32, impulse: f32) {
        if !self.active || !radius.is_finite() || radius <= 0.0 || !impulse.is_finite() {
            return;
        }
        let r2 = radius * radius;
        for n in &mut self.nodes {
            if n.inv_mass <= 0.0 || n.attached_body != 0 {
                continue;
            }
            let d = v_sub(n.pos, origin);
            let d2 = v_len_sq(d);
            if d2 > r2 {
                continue;
            }
            let dist = d2.sqrt();
            let falloff = (1.0 - dist / radius).clamp(0.0, 1.0);
            let dir = if dist > 1e-4 { v_scale(d, 1.0 / dist) } else { [0.0, 1.0, 0.0] };
            let dv = (impulse * n.inv_mass * falloff).clamp(-220.0, 220.0);
            n.vel = v_add(n.vel, v_scale(dir, dv));
        }
    }

    /// Snags/pushes free cable nodes out of a moving rigid body's bounding sphere (e.g. tall truck catching a trolley wire).
    pub fn collide_sphere(&mut self, center: [f32; 3], radius: f32, vel: [f32; 3]) -> bool {
        if !self.active || !radius.is_finite() || radius <= 0.0 {
            return false;
        }
        let r2 = radius * radius;
        let mut hit = false;
        for n in &mut self.nodes {
            if n.inv_mass <= 0.0 || n.attached_body != 0 {
                continue;
            }
            let d = v_sub(n.pos, center);
            let d2 = v_len_sq(d);
            if d2 >= r2 {
                continue;
            }
            let dist = d2.sqrt();
            let normal = if dist > 1e-4 { v_scale(d, 1.0 / dist) } else { [0.0, 1.0, 0.0] };
            n.pos = v_add(center, v_scale(normal, radius));
            let v_rel_n = v_dot(v_sub(n.vel, vel), normal);
            if v_rel_n < 0.0 {
                n.vel = v_sub(n.vel, v_scale(normal, v_rel_n));
            }
            n.vel = v_add(n.vel, v_scale(vel, 0.35));
            hit = true;
        }
        hit
    }

    /// Explicitly severs any intact segment whose midpoint is within `radius` of `point`.
    pub fn sever_at_point(&mut self, point: [f32; 3], radius: f32, snaps: &mut Vec<CableSnapEvent>) -> usize {
        if !self.active || !radius.is_finite() || radius <= 0.0 {
            return 0;
        }
        let r2 = radius * radius;
        let mut count = 0usize;
        for (si, seg) in self.segments.iter_mut().enumerate() {
            if seg.snapped {
                continue;
            }
            let pa = self.nodes[seg.a].pos;
            let pb = self.nodes[seg.b].pos;
            let mid = v_scale(v_add(pa, pb), 0.5);
            if v_len_sq(v_sub(mid, point)) <= r2 {
                seg.snapped = true;
                let dir = v_unit_or(v_sub(pb, pa), [1.0, 0.0, 0.0]);
                let recoil = v_scale(dir, 32.0);
                if self.nodes[seg.a].inv_mass > 0.0 && self.nodes[seg.a].attached_body == 0 {
                    self.nodes[seg.a].vel = v_sub(self.nodes[seg.a].vel, recoil);
                }
                if self.nodes[seg.b].inv_mass > 0.0 && self.nodes[seg.b].attached_body == 0 {
                    self.nodes[seg.b].vel = v_add(self.nodes[seg.b].vel, recoil);
                }
                snaps.push(CableSnapEvent {
                    chain_id: self.id,
                    segment_index: si,
                    pos: mid,
                    recoil_vel: recoil,
                    tension: seg.tension.max(seg.max_tension.min(10_000.0)),
                    kind: self.kind,
                    energized: self.energized,
                });
                count += 1;
            }
        }
        count
    }

    /// Advances the XPBD cable chain by `dt` seconds across `substeps`, coupling endpoints to dynamic
    /// `SolverBody`s, deriving segment tensions, and snapping over-tensioned segments with whip recoil.
    pub fn step(
        &mut self,
        bodies: &mut [SolverBody],
        gravity: [f32; 3],
        dt: f32,
        substeps: u32,
        snaps: &mut Vec<CableSnapEvent>,
    ) {
        if !self.active || !dt.is_finite() || dt <= 0.0 || self.nodes.len() < 2 {
            return;
        }
        let steps = substeps.clamp(1, 16);
        let h = dt / steps as f32;
        let inv_h = 1.0 / h;
        let inv_h2 = inv_h * inv_h;
        let damp = (-self.drag.max(0.0) * h).exp();
        let g = v_scale(gravity, self.gravity_scale);

        for seg in &mut self.segments {
            seg.tension = 0.0;
        }

        for _ in 0..steps {
            // 1. Sync attached nodes from dynamic bodies and predict free nodes.
            for n in &mut self.nodes {
                n.prev_pos = n.pos;
                if n.attached_body != 0 {
                    if let Some(b) = bodies.iter().find(|b| b.id == n.attached_body) {
                        let r = quat_rotate(b.rot, n.local_anchor);
                        n.pos = v_add(b.pos, r);
                        n.vel = v_add(b.vel, v_cross(b.spin, r));
                        n.inv_mass = if b.is_static() { 0.0 } else { b.inv_mass };
                    }
                    continue;
                }
                if n.inv_mass <= 0.0 {
                    continue;
                }
                n.vel = v_scale(v_add(n.vel, v_scale(g, h)), damp);
                n.pos = v_add(n.pos, v_scale(n.vel, h));
            }

            // 2. XPBD distance constraint pass (unilateral taut cable: resists stretching beyond `rest_len`).
            for (si, seg) in self.segments.iter_mut().enumerate() {
                if seg.snapped {
                    continue;
                }
                let na = self.nodes[seg.a];
                let nb = self.nodes[seg.b];
                let w_sum = na.inv_mass + nb.inv_mass;
                if w_sum <= 1e-12 {
                    continue;
                }
                let d = v_sub(nb.pos, na.pos);
                let dist = v_len(d);
                if dist <= seg.rest_len || dist <= 1e-6 {
                    continue;
                }
                let c_err = dist - seg.rest_len;
                let alpha_tilde = seg.compliance * inv_h2;
                let d_lambda = c_err / (w_sum + alpha_tilde);
                let tension = d_lambda * inv_h2;
                seg.tension = seg.tension.max(tension);

                let dir = v_scale(d, 1.0 / dist);
                if seg.max_tension.is_finite() && tension > seg.max_tension {
                    seg.snapped = true;
                    let mid = v_scale(v_add(na.pos, nb.pos), 0.5);
                    let whip_speed = (tension / seg.max_tension.max(1.0) * 35.0).clamp(18.0, 95.0);
                    let recoil = v_scale(dir, whip_speed);
                    if self.nodes[seg.a].inv_mass > 0.0 && self.nodes[seg.a].attached_body == 0 {
                        self.nodes[seg.a].vel = v_sub(self.nodes[seg.a].vel, recoil);
                    }
                    if self.nodes[seg.b].inv_mass > 0.0 && self.nodes[seg.b].attached_body == 0 {
                        self.nodes[seg.b].vel = v_add(self.nodes[seg.b].vel, recoil);
                    }
                    snaps.push(CableSnapEvent {
                        chain_id: self.id,
                        segment_index: si,
                        pos: mid,
                        recoil_vel: recoil,
                        tension,
                        kind: self.kind,
                        energized: self.energized,
                    });
                    continue;
                }

                let corr = v_scale(dir, d_lambda);
                if na.inv_mass > 0.0 {
                    if na.attached_body != 0 {
                        if let Some(b) = bodies.iter_mut().find(|b| b.id == na.attached_body && !b.is_static()) {
                            let imp = v_scale(corr, inv_h);
                            let r = quat_rotate(b.rot, na.local_anchor);
                            b.vel = v_add(b.vel, v_scale(imp, b.inv_mass));
                            b.spin = v_add(b.spin, m3_mul_v(&b.inv_inertia_world, v_cross(r, imp)));
                            b.asleep = false;
                        }
                    } else {
                        self.nodes[seg.a].pos = v_add(self.nodes[seg.a].pos, v_scale(corr, na.inv_mass));
                    }
                }
                if nb.inv_mass > 0.0 {
                    if nb.attached_body != 0 {
                        if let Some(b) = bodies.iter_mut().find(|b| b.id == nb.attached_body && !b.is_static()) {
                            let imp = v_scale(corr, -inv_h);
                            let r = quat_rotate(b.rot, nb.local_anchor);
                            b.vel = v_add(b.vel, v_scale(imp, b.inv_mass));
                            b.spin = v_add(b.spin, m3_mul_v(&b.inv_inertia_world, v_cross(r, imp)));
                            b.asleep = false;
                        }
                    } else {
                        self.nodes[seg.b].pos = v_sub(self.nodes[seg.b].pos, v_scale(corr, nb.inv_mass));
                    }
                }
            }

            // 3. Derive free node velocities from constrained displacements.
            for n in &mut self.nodes {
                if n.inv_mass > 0.0 && n.attached_body == 0 {
                    let v = v_scale(v_sub(n.pos, n.prev_pos), inv_h);
                    n.vel = clamp_vec(v, 300.0);
                }
            }
        }
    }
}

// ── Voxel Contraptions: Directional Thrusters & Proximity/Speed Sensors (#601) ──────

/// Directional rocket/jet thruster bolted to a dynamic body or vehicle at `local_pos`.
/// Off-center attachment produces physical torque `r x F` automatically.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Thruster {
    pub id: u32,
    pub body_id: u32,
    /// Nozzle position in body-local cells relative to body COM.
    pub local_pos: [f32; 3],
    /// Unit thrust push direction in body-local frame (pushes body along `+local_dir`).
    pub local_dir: [f32; 3],
    /// Peak thrust force (`kg·cells/s²`).
    pub max_thrust: f32,
    /// Current throttle (`0.0..=1.0`).
    pub throttle: f32,
    /// Remaining burn time in seconds (`f32::INFINITY` = electric/unlimited).
    pub fuel_seconds: f32,
    pub active: bool,
    pub anchor: VoxelAnchor,
}

impl Thruster {
    pub fn new(body_id: u32, local_pos: [f32; 3], local_dir: [f32; 3], max_thrust: f32) -> Self {
        Self {
            id: 0,
            body_id,
            local_pos,
            local_dir: v_unit_or(local_dir, [0.0, 1.0, 0.0]),
            max_thrust: if max_thrust.is_finite() && max_thrust > 0.0 { max_thrust } else { 0.0 },
            throttle: 0.0,
            fuel_seconds: f32::INFINITY,
            active: true,
            anchor: VoxelAnchor::free(),
        }
    }

    pub fn with_throttle(mut self, throttle: f32) -> Self {
        self.throttle = if throttle.is_finite() { throttle.clamp(0.0, 1.0) } else { 0.0 };
        self
    }

    pub fn with_fuel(mut self, seconds: f32) -> Self {
        self.fuel_seconds = if seconds >= 0.0 { seconds } else { 0.0 };
        self
    }

    pub fn with_anchor(mut self, anchor: VoxelAnchor) -> Self {
        self.anchor = anchor;
        self
    }
}

/// Condition monitored by a [`ContraptionSensor`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SensorKind {
    /// Triggers when a target body or world solid lies within `range` cells along `local_dir` (cone half-angle cosine `cone_cos`).
    Proximity {
        local_origin: [f32; 3],
        local_dir: [f32; 3],
        range: f32,
        cone_cos: f32,
    },
    /// Triggers when body speed (or signed velocity along `axis_local`) crosses `threshold` (cells/s).
    Speed {
        threshold: f32,
        axis_local: Option<[f32; 3]>,
        trigger_above: bool,
    },
    /// Triggers when body Y altitude crosses `threshold_y` (cells).
    Altitude {
        threshold_y: f32,
        trigger_above: bool,
    },
    /// Triggers when body up-vector tilts past `max_tilt_rad` radians from world `+Y`.
    Tilt {
        max_tilt_rad: f32,
    },
}

/// Actuator command driven by a [`ContraptionSensor`] when triggered/cleared.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SensorAction {
    SetThrusterThrottle { thruster_id: u32, on_throttle: f32, off_throttle: f32 },
    SetMotorVelocity { joint_id: u32, on_vel: f32, off_vel: f32 },
    SetMotorPosition { joint_id: u32, on_pos: f32, off_pos: f32 },
    SetWinchSpeed { joint_id: u32, on_speed: f32, off_speed: f32 },
    /// Explosive decoupler / stage separator: snaps `joint_id` once triggered.
    BreakJoint { joint_id: u32 },
}

/// Proximity, speed, altitude, or tilt sensor mounted on a contraption body.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ContraptionSensor {
    pub id: u32,
    pub body_id: u32,
    pub kind: SensorKind,
    pub action: SensorAction,
    pub enabled: bool,
    pub last_triggered: bool,
    pub last_value: f32,
}

/// Output snapshot produced by [`JointSet::evaluate_sensors`].
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SensorReading {
    pub sensor_id: u32,
    pub triggered: bool,
    pub value: f32,
}


impl JointSet {
    /// Adds a multi-segment tension-breakable XPBD cable span (trolley wire, power line, awning rope).
    #[allow(clippy::too_many_arguments)]
    pub fn add_cable_span(
        &mut self,
        kind: CableKind,
        start: [f32; 3],
        end: [f32; 3],
        segments: usize,
        slack_ratio: f32,
        node_mass: f32,
        max_tension: f32,
    ) -> u32 {
        let id = self.next_cable_id;
        self.next_cable_id = self.next_cable_id.wrapping_add(1).max(1);
        let chain = CableChain::span(id, kind, start, end, segments, slack_ratio, node_mass, max_tension);
        self.cables.push(chain);
        id
    }

    pub fn add_cable(&mut self, mut chain: CableChain) -> u32 {
        let id = self.next_cable_id;
        self.next_cable_id = self.next_cable_id.wrapping_add(1).max(1);
        chain.id = id;
        self.cables.push(chain);
        id
    }

    pub fn remove_cable(&mut self, id: u32) -> bool {
        if let Some(i) = self.cables.iter().position(|c| c.id == id) {
            self.cables.remove(i);
            true
        } else {
            false
        }
    }

    pub fn cables(&self) -> &[CableChain] {
        &self.cables
    }

    pub fn cables_mut(&mut self) -> &mut [CableChain] {
        &mut self.cables
    }

    pub fn cable_mut(&mut self, id: u32) -> Option<&mut CableChain> {
        self.cables.iter_mut().find(|c| c.id == id)
    }

    /// Steps all active XPBD cable chains and collects any snap/spark events.
    pub fn step_cables(
        &mut self,
        bodies: &mut [SolverBody],
        gravity: [f32; 3],
        dt: f32,
        substeps: u32,
    ) -> Vec<CableSnapEvent> {
        let mut snaps = Vec::new();
        if self.cables.is_empty() || !dt.is_finite() || dt <= 0.0 {
            return snaps;
        }
        for c in &mut self.cables {
            c.step(bodies, gravity, dt, substeps, &mut snaps);
        }
        for &ev in &snaps {
            if self.cable_snaps.len() < 128 {
                self.cable_snaps.push(ev);
            }
        }
        snaps
    }

    /// Adds a directional thruster mounted to a dynamic body or vehicle.
    pub fn add_thruster(&mut self, mut thruster: Thruster) -> u32 {
        let id = self.next_thruster_id;
        self.next_thruster_id = self.next_thruster_id.wrapping_add(1).max(1);
        thruster.id = id;
        self.thrusters.push(thruster);
        id
    }

    pub fn remove_thruster(&mut self, id: u32) -> bool {
        if let Some(i) = self.thrusters.iter().position(|t| t.id == id) {
            self.thrusters.remove(i);
            true
        } else {
            false
        }
    }

    pub fn set_thruster_throttle(&mut self, id: u32, throttle: f32) -> bool {
        if let Some(t) = self.thrusters.iter_mut().find(|t| t.id == id) {
            t.throttle = if throttle.is_finite() { throttle.clamp(0.0, 1.0) } else { 0.0 };
            true
        } else {
            false
        }
    }

    pub fn thrusters(&self) -> &[Thruster] {
        &self.thrusters
    }

    /// Applies directional thrust impulses (force + off-center torque `r x F`) for step `h` seconds.
    pub fn step_thrusters(&mut self, bodies: &mut [SolverBody], h: f32) {
        if self.thrusters.is_empty() || !h.is_finite() || h <= 0.0 {
            return;
        }
        for t in &mut self.thrusters {
            if !t.active || t.throttle <= 0.0 || t.max_thrust <= 0.0 || t.fuel_seconds <= 0.0 {
                continue;
            }
            let Some(b) = bodies.iter_mut().find(|b| b.id == t.body_id && !b.is_static()) else {
                continue;
            };
            let burn = if t.fuel_seconds.is_finite() {
                let used = (h * t.throttle).min(t.fuel_seconds);
                t.fuel_seconds = (t.fuel_seconds - used).max(0.0);
                if used <= 0.0 {
                    continue;
                }
                used
            } else {
                h * t.throttle
            };
            let world_dir = v_unit_or(quat_rotate(b.rot, t.local_dir), [0.0, 1.0, 0.0]);
            let r = quat_rotate(b.rot, t.local_pos);
            let imp = v_scale(world_dir, t.max_thrust * burn);
            b.vel = v_add(b.vel, v_scale(imp, b.inv_mass));
            b.spin = v_add(b.spin, m3_mul_v(&b.inv_inertia_world, v_cross(r, imp)));
            b.asleep = false;
        }
    }

    /// Adds a proximity, speed, altitude, or tilt sensor wired to a contraption actuator action.
    pub fn add_sensor(&mut self, body_id: u32, kind: SensorKind, action: SensorAction) -> u32 {
        let id = self.next_sensor_id;
        self.next_sensor_id = self.next_sensor_id.wrapping_add(1).max(1);
        self.sensors.push(ContraptionSensor {
            id,
            body_id,
            kind,
            action,
            enabled: true,
            last_triggered: false,
            last_value: 0.0,
        });
        id
    }

    pub fn remove_sensor(&mut self, id: u32) -> bool {
        if let Some(i) = self.sensors.iter().position(|s| s.id == id) {
            self.sensors.remove(i);
            true
        } else {
            false
        }
    }

    pub fn sensors(&self) -> &[ContraptionSensor] {
        &self.sensors
    }

    pub fn set_sensor_enabled(&mut self, id: u32, enabled: bool) -> bool {
        if let Some(s) = self.sensors.iter_mut().find(|s| s.id == id) {
            s.enabled = enabled;
            true
        } else {
            false
        }
    }

    /// Evaluates all enabled contraption sensors against `bodies` and an optional static-world ray probe
    /// `world_ray(origin, unit_dir, max_range) -> Option<hit_distance>`, then drives bound thrusters/motors/decouplers.
    pub fn evaluate_sensors(
        &mut self,
        bodies: &[SolverBody],
        mut world_ray: impl FnMut([f32; 3], [f32; 3], f32) -> Option<f32>,
    ) -> Vec<SensorReading> {
        let mut readings = Vec::new();
        self.sensor_broken_joints.clear();
        if self.sensors.is_empty() {
            return readings;
        }
        let mut actions: Vec<(SensorAction, bool)> = Vec::with_capacity(self.sensors.len());
        for s in &mut self.sensors {
            if !s.enabled {
                continue;
            }
            let Some(b) = bodies.iter().find(|b| b.id == s.body_id) else {
                continue;
            };
            let (triggered, value) = match s.kind {
                SensorKind::Proximity { local_origin, local_dir, range, cone_cos } => {
                    let max_r = if range.is_finite() && range > 0.0 { range } else { 0.0 };
                    let w_orig = v_add(b.pos, quat_rotate(b.rot, local_origin));
                    let w_dir = v_unit_or(quat_rotate(b.rot, local_dir), [0.0, 0.0, -1.0]);
                    let mut nearest = world_ray(w_orig, w_dir, max_r).unwrap_or(f32::INFINITY);
                    let cos_min = cone_cos.clamp(-1.0, 1.0);
                    for other in bodies {
                        if other.id == b.id || other.id == 0 {
                            continue;
                        }
                        let to = v_sub(other.pos, w_orig);
                        let d = v_len(to);
                        if d > 1e-4 && d <= max_r && d < nearest {
                            if v_dot(to, w_dir) / d >= cos_min {
                                nearest = d;
                            }
                        }
                    }
                    (nearest <= max_r, if nearest.is_finite() { nearest } else { max_r })
                }
                SensorKind::Speed { threshold, axis_local, trigger_above } => {
                    let v = if let Some(ax) = axis_local {
                        let w_ax = v_unit_or(quat_rotate(b.rot, ax), [1.0, 0.0, 0.0]);
                        v_dot(b.vel, w_ax)
                    } else {
                        v_len(b.vel)
                    };
                    let trig = if trigger_above { v >= threshold } else { v <= threshold };
                    (trig, v)
                }
                SensorKind::Altitude { threshold_y, trigger_above } => {
                    let y = b.pos[1];
                    let trig = if trigger_above { y >= threshold_y } else { y <= threshold_y };
                    (trig, y)
                }
                SensorKind::Tilt { max_tilt_rad } => {
                    let up = quat_rotate(b.rot, [0.0, 1.0, 0.0]);
                    let tilt = up[1].clamp(-1.0, 1.0).acos();
                    (tilt >= max_tilt_rad.max(0.0), tilt)
                }
            };
            s.last_triggered = triggered;
            s.last_value = value;
            readings.push(SensorReading { sensor_id: s.id, triggered, value });
            actions.push((s.action, triggered));
        }

        for (action, triggered) in actions {
            match action {
                SensorAction::SetThrusterThrottle { thruster_id, on_throttle, off_throttle } => {
                    let target = if triggered { on_throttle } else { off_throttle };
                    self.set_thruster_throttle(thruster_id, target);
                }
                SensorAction::SetMotorVelocity { joint_id, on_vel, off_vel } => {
                    let target = if triggered { on_vel } else { off_vel };
                    if let Some(j) = self.get_mut(joint_id) {
                        match &mut j.kind {
                            JointKind::Hinge(h) => {
                                h.motor.enabled = true;
                                h.motor.target_pos = None;
                                h.motor.target_vel = target;
                            }
                            JointKind::Slider(s) => {
                                s.motor.enabled = true;
                                s.motor.target_pos = None;
                                s.motor.target_vel = target;
                            }
                            _ => {}
                        }
                    }
                }
                SensorAction::SetMotorPosition { joint_id, on_pos, off_pos } => {
                    let target = if triggered { on_pos } else { off_pos };
                    if let Some(j) = self.get_mut(joint_id) {
                        match &mut j.kind {
                            JointKind::Hinge(h) => {
                                h.motor.enabled = true;
                                h.motor.target_pos = Some(target);
                            }
                            JointKind::Slider(s) => {
                                s.motor.enabled = true;
                                s.motor.target_pos = Some(target);
                            }
                            _ => {}
                        }
                    }
                }
                SensorAction::SetWinchSpeed { joint_id, on_speed, off_speed } => {
                    let target = if triggered { on_speed } else { off_speed };
                    if let Some(j) = self.get_mut(joint_id) {
                        if let JointKind::Distance(d) = &mut j.kind {
                            d.winch_speed = target;
                        }
                    }
                }
                SensorAction::BreakJoint { joint_id } => {
                    if triggered {
                        let mut broke_pair = None;
                        if let Some(j) = self.get_mut(joint_id) {
                            if !j.broken {
                                j.broken = true;
                                j.cache.zero_impulses();
                                broke_pair = Some((j.body_a, j.body_b));
                                self.sensor_broken_joints.push(joint_id);
                            }
                        }
                        if let Some((a, b)) = broke_pair {
                            self.dec_body_joints(a, b);
                        }
                    }
                }
            }
        }
        readings
    }

}
