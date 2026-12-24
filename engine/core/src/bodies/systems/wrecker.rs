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

impl Bodies {
    /// Assembles a wrecking-ball demolition rig from three already-spawned body IDs.
    ///
    /// - `chassis` must be an existing rolling vehicle (`Live::rides()`), taking [`Bodies::drive`].
    /// - `boom` and `ball` must be existing non-figure, non-ghost living bodies; both are configured
    ///   as tough, unpowered living bodies so gravity, swept contacts, and [`Bodies::crush`] apply naturally.
    /// - Converts `spec`'s world anchors once into local joint anchors and attaches:
    ///   1. a vertical (`+Y`) revolute hinge from `chassis` to `boom`, and
    ///   2. a unilateral tension-only rope of length `spec.rope_len` from `boom` to `ball`.
    ///
    /// Rolls back partial joints and returns `None` if validation or joint creation fails.
    pub fn assemble_wrecker(
        &mut self,
        chassis: u32,
        boom: u32,
        ball: u32,
        spec: WreckerSpec,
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
                        .is_some_and(|l| !l.figure && !l.ghost)
            })
        };
        if !chassis_ok || !attachment_ok(boom) || !attachment_ok(ball) {
            return None;
        }

        if !self.motor(boom, &UNPOWERED_ATTACHMENT_MOTOR)
            || !self.motor(ball, &UNPOWERED_ATTACHMENT_MOTOR)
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

        let rope = self.add_rope(
            boom,
            ball,
            spec.boom_tip,
            spec.ball_anchor,
            spec.rope_len,
            0.0,
        );
        if rope == 0 {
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
    pub fn wrecker_slew(&mut self, hinge_id: u32, command: f32) -> bool {
        if !command.is_finite() {
            return false;
        }
        let clamped = command.clamp(-1.0, 1.0);
        let active = clamped.abs() > SLEW_NEUTRAL_EPS;
        let (body_a, body_b, should_wake) = match self.joints.get_mut(hinge_id) {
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
                    (j.body_a, j.body_b, active || was_enabled)
                }
                _ => return false,
            },
            _ => return false,
        };
        if should_wake {
            self.wake_body_id(body_a);
            self.wake_body_id(body_b);
        }
        true
    }

    /// Returns the current world-space `(anchor_a, anchor_b)` positions (in cells) of an active
    /// distance/rope joint, or `None` if missing, broken, or an endpoint body is gone.
    pub fn wrecker_rope_anchors_world(&self, rope_id: u32) -> Option<([f32; 3], [f32; 3])> {
        let j = self.joints.get(rope_id)?;
        if j.broken || !matches!(j.kind, crate::joints::JointKind::Distance(_)) {
            return None;
        }
        let world_of = |body_id: u32, local: [f32; 3]| -> Option<[f32; 3]> {
            if body_id == 0 {
                return Some(self.origin.told(local));
            }
            let b = self.list.iter().find(|b| b.id == body_id)?;
            Some(self.origin.told(add(b.pos, turn(b.rot, local))))
        };
        Some((world_of(j.body_a, j.local_a)?, world_of(j.body_b, j.local_b)?))
    }
}

#[cfg(test)]
mod tests;
