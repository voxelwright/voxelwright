//! Swinging wrecking-ball demolition rig assembly and slew control (#2541).
//!
//! Joins three already-spawned living bodies into a physically simulated crane/excavator rig:
//! - a heavy four-foot wheeled chassis driven through [`Bodies::drive`],
//! - a clear-of-hull boom mounted on a vertical motorized revolute hinge (`+Y` axis), and
//! - a heavy voxel steel sphere hung on a unilateral tension-only cable from the boom's outboard tip.
//!
//! Units match `engine/core/src/bodies/`: lengths in 10 cm cells, time in seconds, mass in kg,
//! angular velocities in rad/s, and torques in kg·cells²/s² (100 kg·cells²/s² = 1 N·m).

use super::*;

/// Unpowered living toughness for the steel boom and wrecking ball (cells/s delta-V) so
/// masonry impacts crush the world through [`Bodies::crush`] without shattering the steel ball.
pub const ATTACHMENT_TOUGH: f32 = 2000.0;

/// Maximum turntable slew angular speed (rad/s; ~14 RPM, clamped at `|command| = 1.0`).
pub const SLEW_MAX_SPEED: f32 = 1.45;

/// Maximum turntable slew motor torque (kg·cells²/s²; 160 kN·m = 1.6e7 kg·cells²/s²).
pub const SLEW_MAX_TORQUE: f32 = 1.6e7;

/// Neutral deadband below which the slew motor releases cleanly (dimensionless normalized input).
pub const SLEW_NEUTRAL_EPS: f32 = 1e-4;

/// Unpowered, zero-foot, high-toughness living motor specification for rig attachments (boom & ball).
/// Leaves gravity (`fall = 1.0`), swept world contacts, and [`Bodies::crush`] completely natural.
const UNPOWERED_ATTACHMENT_MOTOR: [f32; 11] = [
    0.0,              // front (+x)
    0.0,              // grip
    0.0,              // power
    0.0,              // top
    0.0,              // steer
    0.0,              // hover
    0.0,              // lift
    0.0,              // upright
    0.0,              // turns
    0.0,              // jump
    ATTACHMENT_TOUGH, // tough (2000 cells/s delta-V)
];

/// World-space anchors and cable length used once at rig assembly; thereafter the 120 Hz solver owns both ends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WreckerSpec {
    /// World-space vertical hinge pivot joining `chassis` (A) to `boom` (B), in cells.
    pub hinge_pivot: [f32; 3],
    /// World-space outboard tip of `boom` where the hoist cable attaches, in cells.
    pub boom_tip: [f32; 3],
    /// World-space attachment point on `ball` where the hoist cable attaches, in cells.
    pub ball_anchor: [f32; 3],
    /// Maximum taut hoist cable length in cells (must be finite and `> 0.0`, e.g. `30.0`).
    pub rope_len: f32,
}

/// Assembled demolition rig handles (body IDs and constraint joint IDs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WreckerRig {
    pub chassis: u32,
    pub boom: u32,
    pub ball: u32,
    pub hinge: u32,
    pub rope: u32,
}

fn joint_matches_pair(j: &crate::joints::Joint, a: u32, b: u32) -> bool {
    (j.body_a == a && j.body_b == b) || (j.body_a == b && j.body_b == a)
}

impl Bodies {
    fn wrecker_body_alive(&self, body_id: u32) -> bool {
        body_id != 0 && self.list.iter().any(|b| b.id == body_id && b.count > 0)
    }

    fn wrecker_wake_coupled(&mut self, body_a: u32, body_b: u32) {
        let mut extra = [0u32; 8];
        let mut extra_len = 0usize;
        for j in self.joints.joints() {
            if j.broken {
                continue;
            }
            for (me, other) in [(j.body_a, j.body_b), (j.body_b, j.body_a)] {
                if (me == body_a || me == body_b)
                    && other != 0
                    && other != body_a
                    && other != body_b
                    && !extra[..extra_len].contains(&other)
                    && extra_len < extra.len()
                {
                    extra[extra_len] = other;
                    extra_len += 1;
                }
            }
        }
        self.wake_body_id(body_a);
        self.wake_body_id(body_b);
        for &id in &extra[..extra_len] {
            self.wake_body_id(id);
        }
    }

    /// Assembles a wrecking-ball demolition rig from three already-spawned body IDs.
    ///
    /// - `chassis` must be an existing rolling vehicle (`Live::rides()`), taking [`Bodies::drive`].
    /// - `boom` and `ball` must be existing unjointed, non-vehicle, non-figure, non-ghost living bodies;
    ///   both are configured as tough, unpowered living bodies so gravity, swept contacts, and
    ///   [`Bodies::crush`] apply naturally.
    /// - Converts `spec`'s world anchors once into local joint anchors and attaches:
    ///   1. a vertical (`+Y`) revolute hinge from `chassis` to `boom`, and
    ///   2. a unilateral tension-only rope of length `spec.rope_len` from `boom` to `ball`.
    ///
    /// Validates all preconditions before mutating state, rolls back any partial joints if assembly
    /// fails midway, and returns `None` on failure.
    pub fn assemble_wrecker(
        &mut self,
        chassis: u32,
        boom: u32,
        ball: u32,
        spec: WreckerSpec,
    ) -> Option<WreckerRig> {
        self.assemble_wrecker_inner(chassis, boom, ball, spec, |bodies, a, b, wa, wb, len| {
            bodies.add_rope(a, b, wa, wb, len, 0.0)
        })
    }

    fn assemble_wrecker_inner(
        &mut self,
        chassis: u32,
        boom: u32,
        ball: u32,
        spec: WreckerSpec,
        make_rope: impl FnOnce(&mut Self, u32, u32, [f32; 3], [f32; 3], f32) -> u32,
    ) -> Option<WreckerRig> {
        if chassis == 0
            || boom == 0
            || ball == 0
            || chassis == boom
            || chassis == ball
            || boom == ball
        {
            return None;
        }
        if !spec.hinge_pivot.iter().all(|v| v.is_finite())
            || !spec.boom_tip.iter().all(|v| v.is_finite())
            || !spec.ball_anchor.iter().all(|v| v.is_finite())
            || !spec.rope_len.is_finite()
            || spec.rope_len <= 0.0
        {
            return None;
        }

        let chassis_ok = self.list.iter().any(|b| {
            b.id == chassis
                && b.count > 0
                && b.live
                    .as_ref()
                    .is_some_and(|l| l.rides() && !l.figure && !l.ghost)
        });
        let attachment_ok = |id: u32| {
            self.list.iter().any(|b| {
                b.id == id
                    && b.count > 0
                    && b.live
                        .as_ref()
                        .is_some_and(|l| !l.rides() && !l.figure && !l.ghost)
            })
        };
        if !chassis_ok
            || !attachment_ok(boom)
            || !attachment_ok(ball)
            || self.joints.body_has_active_joint(boom)
            || self.joints.body_has_active_joint(ball)
        {
            return None;
        }

        let hinge = self.add_hinge(
            chassis,
            boom,
            spec.hinge_pivot,
            [0.0, 1.0, 0.0],
            [i32::MIN; 3],
        );
        if hinge == 0 {
            return None;
        }

        let rope = make_rope(
            self,
            boom,
            ball,
            spec.boom_tip,
            spec.ball_anchor,
            spec.rope_len,
        );
        if rope == 0 {
            self.joints.remove(hinge);
            return None;
        }

        if !self.motor(boom, &UNPOWERED_ATTACHMENT_MOTOR)
            || !self.motor(ball, &UNPOWERED_ATTACHMENT_MOTOR)
        {
            self.joints.remove(rope);
            self.joints.remove(hinge);
            return None;
        }

        Some(WreckerRig {
            chassis,
            boom,
            ball,
            hinge,
            rope,
        })
    }

    /// Commands the boom turntable hinge with a finite, clamped slew input in `-1.0..=1.0`.
    ///
    /// Positive values slew CCW around `+Y` (`+X -> -Z`); negative values slew CW (`+X -> +Z`).
    /// Neutral (`|command| <= SLEW_NEUTRAL_EPS`) releases the hinge motor cleanly.
    /// Rejects non-finite commands, missing/broken/wrong-kind joints, world-anchored hinges, or
    /// joints with a missing endpoint body without mutating motor state.
    pub fn wrecker_slew(&mut self, hinge_id: u32, command: f32) -> bool {
        if hinge_id == 0 || !command.is_finite() {
            return false;
        }
        let (body_a, body_b) = match self.joints.get(hinge_id) {
            Some(j) if !j.broken && matches!(j.kind, crate::joints::JointKind::Hinge(_)) => {
                (j.body_a, j.body_b)
            }
            _ => return false,
        };
        if !self.wrecker_body_alive(body_a) || !self.wrecker_body_alive(body_b) {
            return false;
        }

        let clamped = command.clamp(-1.0, 1.0);
        let active = clamped.abs() > SLEW_NEUTRAL_EPS;
        let should_wake = match self.joints.get_mut(hinge_id) {
            Some(j) if !j.broken => match &mut j.kind {
                crate::joints::JointKind::Hinge(h) => {
                    let was_enabled = h.motor.enabled;
                    if active {
                        h.motor = crate::joints::Motor1D::velocity(
                            clamped * SLEW_MAX_SPEED,
                            SLEW_MAX_TORQUE,
                        );
                    } else {
                        h.motor = crate::joints::Motor1D::default();
                    }
                    active || was_enabled
                }
                _ => return false,
            },
            _ => return false,
        };
        if should_wake {
            self.wrecker_wake_coupled(body_a, body_b);
        }
        true
    }

    /// Stops an operating demolition rig (e.g. on driver exit, blur, or control loss):
    /// releases the turntable hinge motor and zeroes chassis drive inputs.
    ///
    /// Rejects a mismatched hinge handle (wrong joint kind or unrelated endpoints) without mutating
    /// state. Still zeroes the live chassis even after hinge/joint loss; returns `true` if either
    /// the rig's hinge motor or live chassis was stopped.
    pub fn wrecker_stop(&mut self, rig: WreckerRig) -> bool {
        let mut valid_active_hinge = false;
        if rig.hinge != 0 {
            if let Some(j) = self.joints.get(rig.hinge) {
                if !matches!(j.kind, crate::joints::JointKind::Hinge(_))
                    || !joint_matches_pair(j, rig.chassis, rig.boom)
                {
                    return false;
                }
                valid_active_hinge = !j.broken;
            }
        }

        let mut stopped = false;
        if valid_active_hinge {
            if let Some(j) = self.joints.get_mut(rig.hinge) {
                if let crate::joints::JointKind::Hinge(h) = &mut j.kind {
                    let was_enabled = h.motor.enabled;
                    let (a, b) = (j.body_a, j.body_b);
                    h.motor = crate::joints::Motor1D::default();
                    if was_enabled {
                        self.wrecker_wake_coupled(a, b);
                    }
                    stopped = true;
                }
            }
        }

        let chassis_live = rig.chassis != 0
            && self.list.iter().any(|b| {
                b.id == rig.chassis
                    && b.count > 0
                    && b.live.as_ref().is_some_and(|l| l.rides())
            });
        if chassis_live && self.drive(rig.chassis, 0.0, 0.0, 0.0, false, false) {
            stopped = true;
        }

        stopped
    }

    /// Cleanly dismantles a wrecking-ball rig, removing its hinge and rope constraints (active or
    /// broken) with zero dangling joint entries and waking surviving endpoints so none can sleep
    /// unsupported.
    ///
    /// When `remove_bodies` is `true`, also vanishes surviving rig bodies (`ball`, `boom`,
    /// `chassis`) and prunes any broken joints left behind. Rejects mismatched joint handles
    /// without mutating state; returns `true` if any rig joint or body was removed.
    pub fn wrecker_remove(&mut self, rig: WreckerRig, remove_bodies: bool) -> bool {
        if rig.hinge != 0 {
            if let Some(j) = self.joints.get(rig.hinge) {
                if !matches!(j.kind, crate::joints::JointKind::Hinge(_))
                    || !joint_matches_pair(j, rig.chassis, rig.boom)
                {
                    return false;
                }
            }
        }
        if rig.rope != 0 {
            if let Some(j) = self.joints.get(rig.rope) {
                if !matches!(j.kind, crate::joints::JointKind::Distance(_))
                    || !joint_matches_pair(j, rig.boom, rig.ball)
                {
                    return false;
                }
            }
        }

        let _ = self.wrecker_stop(rig);

        let mut removed = false;
        if rig.rope != 0 && self.joints.remove(rig.rope) {
            removed = true;
        }
        if rig.hinge != 0 && self.joints.remove(rig.hinge) {
            removed = true;
        }

        if remove_bodies {
            for id in [rig.ball, rig.boom, rig.chassis] {
                if id != 0 && self.vanish(id) {
                    removed = true;
                }
            }
            self.joints.prune_broken();
        } else if removed {
            for id in [rig.chassis, rig.boom, rig.ball] {
                self.wake_body_id(id);
            }
        }

        removed
    }

    /// Returns the current world-space `(anchor_a, anchor_b)` positions (in cells) of an active
    /// body-to-body distance/rope joint, or `None` if missing, broken, wrong kind, or an endpoint
    /// body is gone.
    pub fn wrecker_rope_anchors_world(&self, rope_id: u32) -> Option<([f32; 3], [f32; 3])> {
        if rope_id == 0 {
            return None;
        }
        let j = self.joints.get(rope_id)?;
        if j.broken
            || j.body_a == 0
            || j.body_b == 0
            || !matches!(j.kind, crate::joints::JointKind::Distance(_))
        {
            return None;
        }
        let world_of = |body_id: u32, local: [f32; 3]| -> Option<[f32; 3]> {
            let b = self.list.iter().find(|b| b.id == body_id && b.count > 0)?;
            Some(self.origin.told(add(b.pos, turn(b.rot, local))))
        };
        Some((world_of(j.body_a, j.local_a)?, world_of(j.body_b, j.local_b)?))
    }
}

#[cfg(test)]
mod tests;
