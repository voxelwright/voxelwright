//! Physics-based close combat & lightsaber engine (#166): dynamic weapon rigid bodies
//! driven by 6-DOF implicit PD hand springs, 240 Hz sub-stepped swept-blade CCD against
//! voxel cells, other weapons, and dynamic targets, steel-on-steel parrying, 1-DOF
//! prismatic stab binding, edged severing, and plasma lightsaber kerf carving with
//! material-hardness viscous drag, cooling glow, ignition, and plasma lock clashes.
//!
//! All lengths are in finest cells (10 cm = 0.1 m), velocities in cells/s, masses in kg,
//! inertias in kg·cell², forces in kg·cell/s² (0.1 N), torques in kg·cell²/s² (0.01 N·m),
//! times in seconds, and quaternions in `[x, y, z, w]` layout matching `bodies.rs`.


mod math;
mod weapon;
mod types;
mod sweep;
mod resolve;
mod world;
#[cfg(test)]
mod tests;

pub use math::{
    BLADE_EXTEND_RATE, COOLING_DURATION, DEFAULT_GRAVITY, PLASMA_DRAG_PER_HARDNESS,
    STAB_ALIGNMENT_THRESHOLD, SUBSTEP_DT, SUBSTEPS_PER_TICK, TICK_DT,
    quat_back, quat_from_axis_angle, quat_identity, quat_turn,
};
pub use weapon::{
    EdgeVelocity, HandRecoil, HandSpringParams, HandTarget, StabBind, WeaponBody, WeaponClass,
    WeaponKind, WeaponSpec, drive_hand_spring,
};
pub use types::{
    CoolingGlowMap, CutPlane, GlowCell, MeleeConfig, MeleeEvent, MeleeTarget, TargetKind,
};
pub use world::MeleeWorld;
