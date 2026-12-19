//! 13-bone humanoid skeleton identifiers, bone state, joint limits, and pose channels.

use super::math::*;

// ── 13-Bone Skeleton Identifiers ────────────────────────────────────────────

/// The 13 bones of Voxelwright's humanoid active ragdoll skeleton.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum BoneId {
    Pelvis = 0,
    Chest = 1,
    Head = 2,
    UpperArmL = 3,
    ForearmL = 4,
    UpperArmR = 5,
    ForearmR = 6,
    ThighL = 7,
    ShinL = 8,
    FootL = 9,
    ThighR = 10,
    ShinR = 11,
    FootR = 12,
}

impl BoneId {
    /// All 13 bones in topological parent-before-child order.
    pub const ALL: [BoneId; BONE_COUNT] = [
        BoneId::Pelvis,
        BoneId::Chest,
        BoneId::Head,
        BoneId::UpperArmL,
        BoneId::ForearmL,
        BoneId::UpperArmR,
        BoneId::ForearmR,
        BoneId::ThighL,
        BoneId::ShinL,
        BoneId::FootL,
        BoneId::ThighR,
        BoneId::ShinR,
        BoneId::FootR,
    ];

    /// Converts a bone index `0..13` to a `BoneId`.
    #[inline]
    pub const fn from_index(index: usize) -> Option<Self> {
        if index < BONE_COUNT {
            Some(Self::ALL[index])
        } else {
            None
        }
    }

    /// Integer index `0..13`.
    #[inline]
    pub const fn index(self) -> usize {
        self as usize
    }

    /// Single-bit mask in `missing_limbs: u16`.
    #[inline]
    pub const fn bit(self) -> u16 {
        1u16 << (self as u8)
    }

    /// Parent bone in the skeletal tree (`None` for `Pelvis`).
    #[inline]
    pub const fn parent(self) -> Option<Self> {
        match self {
            BoneId::Pelvis => None,
            BoneId::Chest => Some(BoneId::Pelvis),
            BoneId::Head => Some(BoneId::Chest),
            BoneId::UpperArmL => Some(BoneId::Chest),
            BoneId::ForearmL => Some(BoneId::UpperArmL),
            BoneId::UpperArmR => Some(BoneId::Chest),
            BoneId::ForearmR => Some(BoneId::UpperArmR),
            BoneId::ThighL => Some(BoneId::Pelvis),
            BoneId::ShinL => Some(BoneId::ThighL),
            BoneId::FootL => Some(BoneId::ShinL),
            BoneId::ThighR => Some(BoneId::Pelvis),
            BoneId::ShinR => Some(BoneId::ThighR),
            BoneId::FootR => Some(BoneId::ShinR),
        }
    }

    /// Bitmask of this bone and all of its descendants in the skeletal tree.
    #[inline]
    pub const fn subtree_mask(self) -> u16 {
        match self {
            BoneId::Pelvis => (1u16 << BONE_COUNT) - 1,
            BoneId::Chest => {
                Self::Chest.bit()
                    | Self::Head.bit()
                    | Self::UpperArmL.bit()
                    | Self::ForearmL.bit()
                    | Self::UpperArmR.bit()
                    | Self::ForearmR.bit()
            }
            BoneId::Head => Self::Head.bit(),
            BoneId::UpperArmL => Self::UpperArmL.bit() | Self::ForearmL.bit(),
            BoneId::ForearmL => Self::ForearmL.bit(),
            BoneId::UpperArmR => Self::UpperArmR.bit() | Self::ForearmR.bit(),
            BoneId::ForearmR => Self::ForearmR.bit(),
            BoneId::ThighL => Self::ThighL.bit() | Self::ShinL.bit() | Self::FootL.bit(),
            BoneId::ShinL => Self::ShinL.bit() | Self::FootL.bit(),
            BoneId::FootL => Self::FootL.bit(),
            BoneId::ThighR => Self::ThighR.bit() | Self::ShinR.bit() | Self::FootR.bit(),
            BoneId::ShinR => Self::ShinR.bit() | Self::FootR.bit(),
            BoneId::FootR => Self::FootR.bit(),
        }
    }
}

// ── Modes, Joint Definitions & Bone State ───────────────────────────────────

/// 4-state active ragdoll blending mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum RagdollMode {
    /// Upright active tracking: pelvis follows soft spring-leg anchor; limbs track target pose at gain `1.0`.
    Locomotion = 0,
    /// Localized impact: struck bone & parent chain drop gain to `0.15..0.35` for `0.25..0.6 s`, then recover.
    HitReaction = 1,
    /// Heavy knockdown/tumble: all gains drop to subtle muscular tone (`0.03..0.08`), pelvis hold disabled.
    FullRagdoll = 2,
    /// Procedural prone/supine recovery: blends to get-up keyframes while ramping gain `0.05 -> 1.0` over `0.8 s`.
    GetUp = 3,
}

impl RagdollMode {
    #[inline]
    pub const fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Locomotion,
            1 => Self::HitReaction,
            2 => Self::FullRagdoll,
            _ => Self::GetUp,
        }
    }
}

/// Detected lying posture at the start of `RagdollMode::GetUp`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GetUpOrientation {
    /// Chest/pelvis front facing downward into the ground.
    Prone,
    /// Chest/pelvis front facing upward toward the sky.
    Supine,
}

/// Anatomical angular constraint for a skeletal joint.
#[derive(Debug, Clone, Copy)]
pub enum JointLimit {
    /// 1-DOF hinge (knees, elbows, ankles) with angle bounds in radians.
    Hinge {
        /// Hinge rotation axis in both parent and child local frames (unit vector).
        axis: Vec3,
        /// Orthogonal reference axis in both parent and child local frames (unit vector).
        perp: Vec3,
        min_angle: f32,
        max_angle: f32,
    },
    /// 3-DOF ball joint with an asymmetrical swing cone and axial twist range (radians).
    SwingTwist {
        /// Center axis of the allowed swing cone in the parent's local frame (unit vector).
        cone_axis_parent: Vec3,
        /// Child limb direction & twist axis in the child's local frame (unit vector).
        twist_axis_child: Vec3,
        /// Maximum half-angle from `cone_axis_parent` in radians.
        max_swing: f32,
        /// How far it may go to the parent's right, least and most (radians, negative to the left): within the cone a thigh
        /// would go out straight sideways (#1405).
        aside: Option<[f32; 2]>,
        min_twist: f32,
        max_twist: f32,
    },
}

/// Dynamic rigid-body & analytical capsule state for one bone.
#[derive(Debug, Clone, Copy)]
pub struct BoneState {
    /// World center-of-mass position in cells.
    pub pos: Vec3,
    /// World orientation unit quaternion `[x, y, z, w]`.
    pub rot: Quat,
    /// World linear velocity in cells/s.
    pub vel: Vec3,
    /// World angular velocity in rad/s.
    pub ang_vel: Vec3,
    /// Total end-to-end capsule length in cells.
    pub length: f32,
    /// Capsule radius in cells.
    pub radius: f32,
    /// Capsule symmetry axis in bone-local coordinates (unit vector).
    pub axis: Vec3,
    /// Bone mass in kg.
    pub mass: f32,
    /// Inverse mass (`1 / mass`).
    pub inv_mass: f32,
    /// Principal moments of inertia in bone-local space (`kg * cells^2`).
    pub local_inertia_diag: Vec3,
    /// Inverse principal moments of inertia in bone-local space.
    pub inv_local_inertia_diag: Vec3,
}

impl BoneState {
    pub fn new(pos: Vec3, rot: Quat, length: f32, radius: f32, axis: Vec3, mass: f32) -> Self {
        let axis = v_unit_or(axis, [0.0, 1.0, 0.0]);
        let mass = mass.max(0.05);
        let inertia = capsule_inertia_diag(mass, length, radius, axis);
        Self {
            pos,
            rot: q_norm(rot),
            vel: [0.0; 3],
            ang_vel: [0.0; 3],
            length,
            radius,
            axis,
            mass,
            inv_mass: 1.0 / mass,
            local_inertia_diag: inertia,
            inv_local_inertia_diag: [1.0 / inertia[0], 1.0 / inertia[1], 1.0 / inertia[2]],
        }
    }

    /// Half-length of the interior capsule line segment.
    #[inline]
    pub fn half_segment(&self) -> f32 {
        0.5 * (self.length - 2.0 * self.radius).max(0.0)
    }

    /// World-space endpoints `(a, b)` of the capsule's core line segment.
    #[inline]
    pub fn capsule_endpoints(&self) -> (Vec3, Vec3) {
        let dir = q_rotate(self.rot, self.axis);
        let h = self.half_segment();
        (v_sub(self.pos, v_scale(dir, h)), v_add(self.pos, v_scale(dir, h)))
    }

    /// Transforms a COM-local point to world space.
    #[inline]
    pub fn world_point(&self, local: Vec3) -> Vec3 {
        v_add(self.pos, q_rotate(self.rot, local))
    }

    /// Velocity of a world-space point rigidly attached to this bone.
    #[inline]
    pub fn point_velocity(&self, world_pos: Vec3) -> Vec3 {
        v_add(self.vel, v_cross(self.ang_vel, v_sub(world_pos, self.pos)))
    }

    /// Applies a world-space linear impulse at a world-space contact point.
    #[inline]
    pub fn apply_impulse_at(&mut self, world_pos: Vec3, impulse: Vec3) {
        self.vel = v_add(self.vel, v_scale(impulse, self.inv_mass));
        let torque_imp = v_cross(v_sub(world_pos, self.pos), impulse);
        let dw = inv_inertia_mul(self.rot, self.inv_local_inertia_diag, torque_imp);
        self.ang_vel = v_add(self.ang_vel, dw);
    }

    /// Tight world-space AABB enclosing the capsule.
    #[inline]
    pub fn aabb(&self) -> (Vec3, Vec3) {
        let (a, b) = self.capsule_endpoints();
        let r = self.radius;
        (
            [a[0].min(b[0]) - r, a[1].min(b[1]) - r, a[2].min(b[2]) - r],
            [a[0].max(b[0]) + r, a[1].max(b[1]) + r, a[2].max(b[2]) + r],
        )
    }
}

/// Constraint, motor, and severing descriptor for one skeletal joint.
#[derive(Debug, Clone, Copy)]
pub struct JointDef {
    pub parent: BoneId,
    pub child: BoneId,
    /// Joint pivot in parent COM-local coordinates.
    pub parent_anchor: Vec3,
    /// Joint pivot in child COM-local coordinates.
    pub child_anchor: Vec3,
    pub limit: JointLimit,
    /// Implicit PD proportional stiffness (`kg * cells^2 / (s^2 * rad)`).
    pub kp: f32,
    /// Implicit PD derivative damping (`kg * cells^2 / (s * rad)`).
    pub kd: f32,
    /// Maximum muscle torque magnitude (`kg * cells^2 / s^2`).
    pub tau_max: f32,
    /// Minimum cut energy needed to cleanly sever this joint (Tier A).
    pub sever_threshold: f32,
}

// ── Pose Channel Bridge (matches `engine/page/moves.ts` & `people.ts`) ─────

/// Subset of `engine/page/moves.ts` pose channels for constructing target poses `[Quat; 13]`.
#[derive(Debug, Clone, Copy, Default)]
pub struct PoseChannels {
    pub lean: f32,
    pub twist: f32,
    pub tilt: f32,
    pub nod: f32,
    pub turn: f32,
    pub lift_l: f32,
    pub out_l: f32,
    pub bend_l: f32,
    pub lift_r: f32,
    pub out_r: f32,
    pub bend_r: f32,
    pub swing_l: f32,
    pub knee_l: f32,
    pub ankle_l: f32,
    pub swing_r: f32,
    pub knee_r: f32,
    pub ankle_r: f32,
    pub crouch: f32,
    pub sit: f32,
}

/// Converts `people.ts` / `moves.ts` joint angles into `[Quat; 13]` target pose:
/// index 0 is pelvis world orientation, indices `1..13` are parent-relative local rotations.
pub fn pose_from_channels(yaw: f32, ch: &PoseChannels) -> [Quat; BONE_COUNT] {
    let mut pose = [QUAT_IDENTITY; BONE_COUNT];
    // Yaw = 0 faces -Z; positive yaw turns right (clockwise from above = -yaw around +Y).
    pose[BoneId::Pelvis.index()] = q_from_axis_angle([0.0, 1.0, 0.0], -yaw);

    // Chest: pitch(-lean) -> roll(tilt) -> turn(twist) matching people.ts lines 629-631.
    let q_lean = q_from_axis_angle([1.0, 0.0, 0.0], -ch.lean);
    let q_tilt = q_from_axis_angle([0.0, 0.0, 1.0], -ch.tilt);
    let q_twist = q_from_axis_angle([0.0, 1.0, 0.0], -ch.twist);
    pose[BoneId::Chest.index()] = q_norm(q_mul(q_mul(q_lean, q_tilt), q_twist));

    // Head: turn(turn) -> pitch(-nod) matching people.ts lines 692-693.
    let q_turn = q_from_axis_angle([0.0, 1.0, 0.0], -ch.turn);
    let q_nod = q_from_axis_angle([1.0, 0.0, 0.0], -ch.nod);
    pose[BoneId::Head.index()] = q_norm(q_mul(q_turn, q_nod));

    // Arms: abduct outward around +/-Z, lift forward around +X; elbow bends around +X.
    // Right arm (+X side): rotating -Y outward toward +X is +out around +Z.
    // Left arm (-X side): rotating -Y outward toward -X is -out around +Z.
    for (arm_id, fore_id, side, lift, out, bend) in [
        (BoneId::UpperArmL, BoneId::ForearmL, -1.0f32, ch.lift_l, ch.out_l, ch.bend_l),
        (BoneId::UpperArmR, BoneId::ForearmR, 1.0f32, ch.lift_r, ch.out_r, ch.bend_r),
    ] {
        let q_out = q_from_axis_angle([0.0, 0.0, 1.0], side * (0.06 + out));
        let q_lift = q_from_axis_angle([1.0, 0.0, 0.0], lift);
        pose[arm_id.index()] = q_norm(q_mul(q_out, q_lift));
        pose[fore_id.index()] = q_from_axis_angle([1.0, 0.0, 0.0], bend.clamp(0.0, 2.5));
    }

    // Legs: matching people.ts lines 578-580 & 610-618.
    for (thigh_id, shin_id, foot_id, swing_in, knee_in, ankle_in) in [
        (BoneId::ThighL, BoneId::ShinL, BoneId::FootL, ch.swing_l, ch.knee_l, ch.ankle_l),
        (BoneId::ThighR, BoneId::ShinR, BoneId::FootR, ch.swing_r, ch.knee_r, ch.ankle_r),
    ] {
        let mut swing = swing_in + ch.crouch * 0.9;
        let mut knee = knee_in + ch.crouch * 1.7;
        swing += (1.5 - swing) * ch.sit;
        knee += (1.5 - knee) * ch.sit;
        let knee = knee.clamp(0.0, 2.4);
        let ankle = (ankle_in + (swing - knee)).clamp(-0.7, 0.9);
        pose[thigh_id.index()] = q_from_axis_angle([1.0, 0.0, 0.0], swing);
        // Knee flexes backward: positive knee angle about -X axis.
        pose[shin_id.index()] = q_from_axis_angle([-1.0, 0.0, 0.0], knee);
        pose[foot_id.index()] = q_from_axis_angle([-1.0, 0.0, 0.0], ankle);
    }

    pose
}

