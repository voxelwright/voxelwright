//! Articulated 13-bone active ragdoll & dismemberment engine (#166).
//!
//! Zero-dependency, deterministic rigid-body simulation built for Voxelwright's
//! 10 cm cell scale (`G = 98.0 cells/s^2`), matching the exact character
//! proportions and joint conventions of `engine/page/people.ts` and
//! `engine/page/moves.ts` (standing height ~18.1 cells = 1.81 m, pelvis at
//! `y = 9.45`, hip line at `y = 9.0`, shoulder line at `y = 14.6`).
//!
//! # Architecture
//! - **13-bone articulated tree (`BoneId`)**: Pelvis root -> Chest -> Head,
//!   bilateral UpperArm -> Forearm and Thigh -> Shin -> Foot chains.
//! - **Analytical capsule colliders**: exact closest-point capsule-vs-voxel-world
//!   collision with interior-face snag filtering, plus capsule-vs-capsule
//!   inter-ragdoll and weapon contact resolution.
//! - **XPBD + Implicit PD muscle motors**: sub-stepped (`>= 240 Hz` internal
//!   step) position-based ball-socket & anatomical angular limit constraints
//!   (hinge limits on knees/elbows/ankles; swing-cone + twist limits on
//!   hips/shoulders/spine/neck) paired with unconditionally stable 3x3
//!   Backward-Euler PD angular motors with torque caps.
//! - **4-state active ragdoll blending (`RagdollMode`)**: `Locomotion`,
//!   localized `HitReaction`, muscular-tone `FullRagdoll`, and prone/supine
//!   procedural `GetUp`.
//! - **Two-tier dismemberment**: Tier A joint-boundary severing spawning
//!   momentum-conserving articulated `DetachedLimb` chains, and Tier B
//!   `MidLimbSlice` voxelization (`10 x 10 x 16` at 2.5 cm = `0.25` cells)
//!   with arbitrary world-plane cleaving into proximal stump + distal body.
//! - **Compact wire codec (`pack_pose` / `unpack_pose`)**: 67 bytes per ragdoll
//!   (12 B pelvis pos + 52 B smallest-three `u32` quaternions + 2 B
//!   `missing_limbs` + 1 B `mode`), with max round-trip angular error < 0.003 rad.


mod math;
mod skeleton;
mod solver;
mod sever;
mod reflex;
mod build;
mod sim;
#[cfg(test)]
mod tests;

pub use math::{
    BONE_COUNT, G, JOINT_COUNT, POSE_WIRE_BYTES, QUAT_IDENTITY, Quat, RAGDOLL_STEP,
    SLICE_NX, SLICE_NY, SLICE_NZ, SLICE_PITCH_CELLS, SLICE_VOXELS, STAND_HIP_HEIGHT,
    STAND_PELVIS_COM_HEIGHT, Vec3, q_angle_between, q_conj, q_from_axis_angle, q_from_rotvec,
    q_mul, q_norm, q_rotate, q_inv_rotate, q_slerp, q_to_rotvec, v_add, v_cross, v_dot, v_len,
    v_len_sq, v_neg, v_scale, v_sub, v_unit_or,
};
pub use skeleton::{
    BoneId, BoneState, GetUpOrientation, JointDef, JointLimit, PoseChannels, RagdollMode,
    pose_from_channels,
};
pub use solver::{CapsuleContact, closest_points_segments};
pub use sever::{
    DetachedJoint, DetachedLimb, HitResult, MidLimbSlice, SliceHalf, UnpackedPose,
    pack_quat_smallest_three, unpack_pose, unpack_quat_smallest_three,
};
pub use reflex::{GrabAnchor, ReflexConfig, ReflexState, SurvivalReflex};
pub use build::{Drawn, Legs};
pub use sim::Ragdoll;
