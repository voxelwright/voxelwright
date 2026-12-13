//! Joint configuration, softness, anchor, cache, and prepared-constraint types.

use std::f32::consts::TAU;
use super::math::*;

// ── Public solver types ─────────────────────────────────────────────────────

/// Decoupled rigid-body state adapter matching `bodies::Body` fields.
/// Body `id == 0` or `inv_mass == 0.0` represents the static world.
#[derive(Clone, Copy, Debug)]
pub struct SolverBody {
    pub id: u32,
    pub pos: [f32; 3],
    pub rot: [f32; 4],
    pub vel: [f32; 3],
    pub spin: [f32; 3],
    pub inv_mass: f32,
    pub inv_inertia_local: [[f32; 3]; 3],
    pub inv_inertia_world: [[f32; 3]; 3],
    pub asleep: bool,
}

impl SolverBody {
    /// Static world body (`id == 0`, infinite mass and inertia).
    pub const fn static_world() -> Self {
        Self {
            id: 0,
            pos: ZERO3,
            rot: ID_QUAT,
            vel: ZERO3,
            spin: ZERO3,
            inv_mass: 0.0,
            inv_inertia_local: ZERO_M3,
            inv_inertia_world: ZERO_M3,
            asleep: false,
        }
    }

    /// Creates a `SolverBody` from local-space inverse inertia, computing `inv_inertia_world`.
    pub fn from_local_inertia(
        id: u32,
        pos: [f32; 3],
        rot: [f32; 4],
        vel: [f32; 3],
        spin: [f32; 3],
        inv_mass: f32,
        inv_inertia_local: [[f32; 3]; 3],
        asleep: bool,
    ) -> Self {
        let q = quat_norm(rot);
        let (inv_inertia_local, inv_inertia_world) = if id == 0 || inv_mass <= 0.0 {
            (ZERO_M3, ZERO_M3)
        } else {
            (inv_inertia_local, world_inv_inertia(q, inv_inertia_local))
        };
        Self { id, pos, rot: q, vel, spin, inv_mass, inv_inertia_local, inv_inertia_world, asleep }
    }

    /// Convenience constructor for a uniform-density dynamic box (`half_extents` in cells).
    pub fn dynamic_box(id: u32, pos: [f32; 3], mass: f32, half_extents: [f32; 3]) -> Self {
        let inv_mass = if id == 0 || mass <= 0.0 { 0.0 } else { 1.0 / mass };
        let (hx, hy, hz) = (half_extents[0], half_extents[1], half_extents[2]);
        let ix = (mass / 3.0) * (hy * hy + hz * hz);
        let iy = (mass / 3.0) * (hx * hx + hz * hz);
        let iz = (mass / 3.0) * (hx * hx + hy * hy);
        let inv_inertia_local = if inv_mass == 0.0 {
            ZERO_M3
        } else {
            [
                [if ix > 1e-8 { 1.0 / ix } else { 0.0 }, 0.0, 0.0],
                [0.0, if iy > 1e-8 { 1.0 / iy } else { 0.0 }, 0.0],
                [0.0, 0.0, if iz > 1e-8 { 1.0 / iz } else { 0.0 }],
            ]
        };
        Self {
            id,
            pos,
            rot: ID_QUAT,
            vel: ZERO3,
            spin: ZERO3,
            inv_mass,
            inv_inertia_local,
            inv_inertia_world: inv_inertia_local,
            asleep: false,
        }
    }

    /// Returns true if this body is static (world id 0 or zero inverse mass).
    #[inline]
    pub fn is_static(&self) -> bool {
        self.id == 0 || self.inv_mass <= 0.0
    }

    /// Integrates constant acceleration (e.g. gravity `[0, -98.0, 0]`) into linear velocity.
    #[inline]
    pub fn integrate_forces(&mut self, gravity: [f32; 3], dt: f32) {
        if self.is_static() || self.asleep || !dt.is_finite() || dt <= 0.0 {
            return;
        }
        self.vel = v_add(self.vel, v_scale(gravity, dt));
    }

    /// Recomputes `inv_inertia_world` directly from `self.rot` and `self.inv_inertia_local`.
    #[inline]
    pub(super) fn sync_world_inertia(&mut self) {
        if self.is_static() {
            self.inv_inertia_world = ZERO_M3;
        } else {
            self.inv_inertia_world = world_inv_inertia(self.rot, self.inv_inertia_local);
        }
    }

    /// Integrates linear and angular velocity into `pos`, `rot`, and updates `inv_inertia_world`.
    #[inline]
    pub fn integrate_positions(&mut self, dt: f32) {
        if self.is_static() || self.asleep || !dt.is_finite() || dt <= 0.0 {
            return;
        }
        self.pos = v_add(self.pos, v_scale(self.vel, dt));
        self.rot = quat_integrate(self.rot, self.spin, dt);
        self.sync_world_inertia();
    }

    /// Recomputes `inv_inertia_world` from a known local-space inverse inertia tensor.
    #[inline]
    pub fn refresh_world_inertia(&mut self, inv_inertia_local: [[f32; 3]; 3]) {
        if self.is_static() {
            self.inv_inertia_local = ZERO_M3;
            self.inv_inertia_world = ZERO_M3;
        } else {
            self.inv_inertia_local = inv_inertia_local;
            self.inv_inertia_world = world_inv_inertia(self.rot, inv_inertia_local);
        }
    }
}

/// Which voxel (if any) backs a joint endpoint for Teardown-style anchor invalidation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum VoxelAnchorKind {
    /// Geometric anchor only; never snapped by voxel carving.
    #[default]
    Free,
    /// Anchored to a standing world cell `[x, y, z]`.
    WorldCell([i32; 3]),
    /// Anchored to a dynamic body's local voxel cell `[x, y, z]`.
    BodyCell { body_id: u32, cell: [usize; 3] },
}

/// Voxel anchor metadata attached to one endpoint of a joint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct VoxelAnchor {
    pub kind: VoxelAnchorKind,
}

impl VoxelAnchor {
    #[inline]
    pub const fn free() -> Self {
        Self { kind: VoxelAnchorKind::Free }
    }

    #[inline]
    pub const fn world_cell(cell: [i32; 3]) -> Self {
        Self { kind: VoxelAnchorKind::WorldCell(cell) }
    }

    #[inline]
    pub const fn body_cell(body_id: u32, cell: [usize; 3]) -> Self {
        Self { kind: VoxelAnchorKind::BodyCell { body_id, cell } }
    }
}

/// Erin Catto TGS-Soft constraint stiffness & damping specification.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Softness {
    /// Natural frequency in Hz. Higher = stiffer (e.g. `30.0–45.0` for structural joints at 120 Hz).
    /// `0.0` denotes a hard (non-compliant) constraint on structural joints, or a free axis on `Spring6Dof`.
    pub hz: f32,
    /// Damping ratio (`1.0` = critically damped, `0.7` = crisp, `0.3` = bouncy).
    pub zeta: f32,
}

impl Softness {
    /// Stiff critically damped structural constraint suitable for 120 Hz TGS-Soft chains & hinges.
    pub const RIGID: Self = Self { hz: 50.0, zeta: 1.0 };
    /// Stiff steel cable compliance.
    pub const CABLE: Self = Self { hz: 40.0, zeta: 1.0 };
    /// Smooth critically damped PD motor/spring default.
    pub const MOTOR: Self = Self { hz: 8.0, zeta: 1.0 };

    #[inline]
    pub const fn new(hz: f32, zeta: f32) -> Self {
        Self { hz, zeta }
    }

    /// Computes Erin Catto TGS-Soft coefficients `(bias_rate, mass_coeff, impulse_coeff)` for step `h`.
    #[inline]
    pub fn coeffs(self, h: f32) -> SoftCoeffs {
        if !self.hz.is_finite() || self.hz <= 0.0 || !h.is_finite() || h <= 0.0 {
            return SoftCoeffs { bias_rate: 0.0, mass_coeff: 1.0, impulse_coeff: 0.0 };
        }
        let omega = TAU * self.hz;
        let a1 = 2.0 * self.zeta.max(0.0) + h * omega;
        let a2 = h * omega * a1;
        let a3 = 1.0 / (1.0 + a2);
        SoftCoeffs {
            bias_rate: omega / a1,
            mass_coeff: a2 * a3,
            impulse_coeff: a3,
        }
    }

    /// XPBD position-projection compliance factor in `(0, 1]` for step `h`.
    #[inline]
    pub fn pos_factor(self, h: f32) -> f32 {
        if !h.is_finite() || h <= 0.0 {
            return 0.0;
        }
        if !self.hz.is_finite() || self.hz <= 0.0 {
            return 1.0;
        }
        let wh = TAU * self.hz * h;
        let wh2 = wh * wh;
        wh2 / (1.0 + wh2)
    }
}

impl Default for Softness {
    fn default() -> Self {
        Self::RIGID
    }
}

/// Precomputed Erin Catto TGS-Soft constraint coefficients for one step `h`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SoftCoeffs {
    pub bias_rate: f32,
    pub mass_coeff: f32,
    pub impulse_coeff: f32,
}

impl SoftCoeffs {
    pub const HARD_ZERO_BIAS: Self = Self {
        bias_rate: 0.0,
        mass_coeff: 1.0,
        impulse_coeff: 0.0,
    };
}

/// 1-DOF lower/upper range limits (radians for angular joints, cells for sliders).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Limits1D {
    pub min: f32,
    pub max: f32,
}

impl Limits1D {
    #[inline]
    pub const fn new(min: f32, max: f32) -> Self {
        Self { min, max }
    }
}

/// 1-DOF velocity or implicit TGS-Soft PD position motor (Hinge torque or Slider force).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Motor1D {
    pub enabled: bool,
    /// Target velocity (rad/s for Hinge, cells/s for Slider). Also acts as feedforward velocity
    /// when `target_pos` is `Some`.
    pub target_vel: f32,
    /// Optional target angle (radians) or displacement (cells).
    pub target_pos: Option<f32>,
    /// TGS-Soft PD stiffness/damping when `target_pos` is `Some`.
    pub stiffness: Softness,
    /// Maximum torque (Hinge) or force (Slider).
    pub max_effort: f32,
}

impl Default for Motor1D {
    fn default() -> Self {
        Self {
            enabled: false,
            target_vel: 0.0,
            target_pos: None,
            stiffness: Softness::MOTOR,
            max_effort: 0.0,
        }
    }
}

impl Motor1D {
    pub const fn velocity(target_vel: f32, max_effort: f32) -> Self {
        Self {
            enabled: true,
            target_vel,
            target_pos: None,
            stiffness: Softness::MOTOR,
            max_effort,
        }
    }

    pub const fn position(target_pos: f32, stiffness: Softness, max_effort: f32) -> Self {
        Self {
            enabled: true,
            target_vel: 0.0,
            target_pos: Some(target_pos),
            stiffness,
            max_effort,
        }
    }
}

/// 3-axis implicit TGS-Soft PD angular drive for Ball / SwingTwist active ragdoll muscles.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AngularDrive3D {
    /// Target relative orientation of B's joint frame in A's joint frame (unit quaternion).
    pub target_rot: [f32; 4],
    /// Feedforward relative angular velocity in A's joint frame (rad/s).
    pub target_vel: [f32; 3],
    /// TGS-Soft PD stiffness and damping ratio.
    pub softness: Softness,
    /// Maximum isotropic torque magnitude.
    pub max_torque: f32,
}

impl AngularDrive3D {
    pub fn position(target_rot: [f32; 4], softness: Softness, max_torque: f32) -> Self {
        Self {
            target_rot: quat_norm(target_rot),
            target_vel: ZERO3,
            softness,
            max_torque,
        }
    }
}

/// Breakable 6-DOF rigid weld (hoods, doors, wheels, structural beams).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FixedJoint {
    /// Target relative orientation `q_a^-1 * q_b`. A plastic weld that yields moves this to where it was bent.
    pub rel_rot: [f32; 4],
    pub linear_softness: Softness,
    pub angular_softness: Softness,
    /// Angular force (torque, mass·cells²/s²) past which the weld gives and stays bent instead of holding
    /// rigidly (`f32::INFINITY` = never yields, the default).
    pub yield_torque: f32,
    /// How far (radians from `orig_rel_rot`) a yielding weld may bend before it snaps (`f32::INFINITY` = never).
    pub break_bend: f32,
    /// The relative orientation the weld was made at: `yielded_angle` is measured from it.
    pub orig_rel_rot: [f32; 4],
    /// How far the weld has bent for good (radians from `orig_rel_rot`).
    pub yielded_angle: f32,
    /// Brittle welds (mortar, putty, rivets): a tensile pull along the line between the two pieces breaks it at
    /// `break_force`, while shear and compression need [`PUSH_SHARE`] times that. `false` keeps the plain
    /// total-force check.
    pub break_on_pull: bool,
    /// Optional explicit transverse shear failure force perpendicular to `pull_axis` (`f32::INFINITY` = disabled).
    /// Used to model brittle masonry/concrete shear fracture independently from compressive load.
    pub shear_break_force: f32,
    /// Optional strain-hardening rate (fraction of `yield_torque` gained per radian of plastic bend, `0.0` = ideal plastic).
    pub hardening_rate: f32,
    /// Normalized load ratio (`0..1`) past which this weld emits a [`JointCreakEvent`].
    pub creak_ratio: f32,
}

impl Default for FixedJoint {
    fn default() -> Self {
        Self {
            rel_rot: ID_QUAT,
            linear_softness: Softness::RIGID,
            angular_softness: Softness::RIGID,
            yield_torque: f32::INFINITY,
            break_bend: f32::INFINITY,
            orig_rel_rot: ID_QUAT,
            yielded_angle: 0.0,
            break_on_pull: false,
            shear_break_force: f32::INFINITY,
            hardening_rate: 0.0,
            creak_ratio: 0.65,
        }
    }
}

/// How much more than `break_force` a `break_on_pull` weld takes in shear or compression before it breaks.
pub const PUSH_SHARE: f32 = 2.0;

/// A weld counts as yielding once its accumulated angular impulse is this share of its cap.
pub(super) const YIELDING: f32 = 0.98;

impl FixedJoint {
    /// Holds the bodies at relative orientation `q` (`q_a^-1 * q_b`), which is also where bending is measured from.
    pub fn with_rel_rot(mut self, q: [f32; 4]) -> Self {
        let q = quat_norm(q);
        self.rel_rot = q;
        self.orig_rel_rot = q;
        self
    }

    /// Makes the weld plastic: past `yield_torque` it bends and stays bent, and it snaps once bent `break_bend` rad.
    pub fn plastic(mut self, yield_torque: f32, break_bend: f32) -> Self {
        self.yield_torque = if yield_torque > 0.0 { yield_torque } else { f32::INFINITY };
        self.break_bend = if break_bend > 0.0 { break_bend } else { f32::INFINITY };
        self
    }

    /// Whether a tensile pull breaks it at `break_force` (see [`FixedJoint::break_on_pull`]).
    pub fn break_on_pull(mut self, on: bool) -> Self {
        self.break_on_pull = on;
        self
    }

    /// Sets an explicit transverse shear fracture force perpendicular to the line connecting the two bodies.
    pub fn with_shear_break(mut self, shear_break_force: f32) -> Self {
        self.shear_break_force = if shear_break_force.is_finite() && shear_break_force > 0.0 {
            shear_break_force
        } else {
            f32::INFINITY
        };
        self
    }

    /// Sets mild plastic strain-hardening rate for ductile steel beams (`0.0..=1.0`).
    pub fn with_hardening(mut self, rate: f32) -> Self {
        self.hardening_rate = if rate.is_finite() { rate.clamp(0.0, 1.0) } else { 0.0 };
        self
    }

    /// Builds a material-calibrated structural weld `(FixedJoint, break_force, break_torque)` for a joint
    /// spanning `cross_section_cells` voxel cross-section area (`>= 1.0`).
    ///
    /// - `STEEL`: ductile plastic bending (`yield_torque`, large `break_bend = 1.15 rad`, strain hardening).
    /// - `WOOD` / `ROOFING`: semi-ductile bending (`break_bend = 0.24 rad`, early creak threshold).
    /// - `CONCRETE` / `ROCK` / `BRICK` / `PLASTER` / `GLASS`: brittle shear & tensile fracture (`yield_torque = inf`).
    pub fn for_material(material: u8, cross_section_cells: f32) -> (Self, f32, f32) {
        use crate::kinds::{BRICK, CONCRETE, GLASS, PLASTER, ROCK, ROOFING, STEEL, WOOD};
        let area = if cross_section_cells.is_finite() {
            cross_section_cells.clamp(1.0, 10_000.0)
        } else {
            1.0
        };
        match material {
            STEEL => {
                let break_force = 38_000.0 * area;
                let break_torque = 72_000.0 * area;
                let cfg = Self::default()
                    .plastic(28_000.0 * area, 1.15)
                    .with_hardening(0.18)
                    .break_on_pull(true)
                    .with_shear_break(30_000.0 * area);
                (Self { creak_ratio: 0.55, ..cfg }, break_force, break_torque)
            }
            WOOD | ROOFING => {
                let break_force = 4_800.0 * area;
                let break_torque = 9_200.0 * area;
                let cfg = Self::default()
                    .plastic(4_400.0 * area, 0.24)
                    .with_shear_break(3_400.0 * area);
                (Self { creak_ratio: 0.45, ..cfg }, break_force, break_torque)
            }
            CONCRETE | ROCK => {
                let break_force = 12_000.0 * area;
                let break_torque = 18_000.0 * area;
                let cfg = Self::default()
                    .break_on_pull(true)
                    .with_shear_break(8_500.0 * area);
                (Self { creak_ratio: 0.65, ..cfg }, break_force, break_torque)
            }
            BRICK | PLASTER => {
                let break_force = 3_600.0 * area;
                let break_torque = 5_200.0 * area;
                let cfg = Self::default()
                    .break_on_pull(true)
                    .with_shear_break(2_400.0 * area);
                (Self { creak_ratio: 0.62, ..cfg }, break_force, break_torque)
            }
            GLASS => {
                let break_force = 950.0 * area;
                let break_torque = 1_200.0 * area;
                let cfg = Self::default()
                    .break_on_pull(true)
                    .with_shear_break(700.0 * area);
                (Self { creak_ratio: 0.72, ..cfg }, break_force, break_torque)
            }
            _ => {
                let break_force = 4_500.0 * area;
                let break_torque = 6_500.0 * area;
                let cfg = Self::default()
                    .break_on_pull(true)
                    .with_shear_break(3_200.0 * area);
                (cfg, break_force, break_torque)
            }
        }
    }

    /// Whether the weld yields.
    #[inline]
    pub fn is_plastic(&self) -> bool {
        self.yield_torque.is_finite()
    }
}

/// 1-DOF revolute hinge (doors, wheels, knees, elbows).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct HingeJoint {
    /// Local hinge axis on body A (normalized).
    pub axis_a: [f32; 3],
    /// Local hinge axis on body B (normalized).
    pub axis_b: [f32; 3],
    /// Local zero-angle reference vector perpendicular to `axis_a` on A (auto-picked if zero).
    pub ref_a: [f32; 3],
    /// Local zero-angle reference vector perpendicular to `axis_b` on B (auto-picked if zero).
    pub ref_b: [f32; 3],
    pub limits: Option<Limits1D>,
    pub motor: Motor1D,
    pub softness: Softness,
}

impl HingeJoint {
    pub fn new(axis_a: [f32; 3], axis_b: [f32; 3]) -> Self {
        let aa = v_unit_or(axis_a, [0.0, 1.0, 0.0]);
        let ab = v_unit_or(axis_b, [0.0, 1.0, 0.0]);
        Self {
            axis_a: aa,
            axis_b: ab,
            ref_a: ortho_basis(aa).0,
            ref_b: ortho_basis(ab).0,
            limits: None,
            motor: Motor1D::default(),
            softness: Softness::RIGID,
        }
    }
}

/// 3-DOF ball-and-socket / SwingTwist joint (shoulders, hips, neck, spine, pendulums).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BallJoint {
    /// Local joint frame on A (local `+X` = twist axis, `+Y/+Z` = elliptical swing axes).
    pub frame_a: [f32; 4],
    /// Local joint frame on B (local `+X` = twist axis, `+Y/+Z` = elliptical swing axes).
    pub frame_b: [f32; 4],
    /// Optional elliptical swing cone half-angles `[max_swing_y, max_swing_z]` in radians `(0, PI)`.
    pub swing_cone: Option<[f32; 2]>,
    /// Optional twist angle range `[twist_min, twist_max]` in radians.
    pub twist_limits: Option<Limits1D>,
    /// Optional 3-axis implicit TGS-Soft PD muscle drive.
    pub drive: Option<AngularDrive3D>,
    pub softness: Softness,
}

impl Default for BallJoint {
    fn default() -> Self {
        Self {
            frame_a: ID_QUAT,
            frame_b: ID_QUAT,
            swing_cone: None,
            twist_limits: None,
            drive: None,
            softness: Softness::RIGID,
        }
    }
}

/// 1-DOF prismatic slider (cranes, pistons, blade-stab prismatic binding).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SliderJoint {
    /// Local translation axis on body A (normalized).
    pub axis_a: [f32; 3],
    /// Locked relative orientation `q_a^-1 * q_b`.
    pub rel_rot: [f32; 4],
    /// Optional slide range `[min, max]` in cells along `axis_a`.
    pub limits: Option<Limits1D>,
    /// Dry Coulomb sliding friction force (>= 0).
    pub friction: f32,
    pub motor: Motor1D,
    pub softness: Softness,
}

impl SliderJoint {
    pub fn new(axis_a: [f32; 3]) -> Self {
        Self {
            axis_a: v_unit_or(axis_a, [1.0, 0.0, 0.0]),
            rel_rot: ID_QUAT,
            limits: None,
            friction: 0.0,
            motor: Motor1D::default(),
            softness: Softness::RIGID,
        }
    }
}

/// Distance / unilateral Rope / Cable / motorized Winch constraint.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DistanceJoint {
    /// Minimum allowed anchor separation (`0.0` for unilateral slack ropes/cables).
    pub min_dist: f32,
    /// Maximum allowed anchor separation (taut cable length).
    pub max_dist: f32,
    /// Winch reeling speed in cells/s: positive reels IN (shortens `max_dist`), negative pays OUT.
    pub winch_speed: f32,
    /// Lower clamp for `max_dist` when reeling in.
    pub winch_min_dist: f32,
    /// Upper clamp for `max_dist` when paying out.
    pub winch_max_dist: f32,
    /// Optional maximum tension force the winch/cable motor will exert (`f32::INFINITY` = full cable).
    pub winch_max_force: f32,
    pub softness: Softness,
}

impl DistanceJoint {
    /// Unilateral rope/cable: goes completely slack when `dist < max_dist`.
    pub const fn rope(max_dist: f32) -> Self {
        Self {
            min_dist: 0.0,
            max_dist,
            winch_speed: 0.0,
            winch_min_dist: 0.0,
            winch_max_dist: f32::INFINITY,
            winch_max_force: f32::INFINITY,
            softness: Softness::CABLE,
        }
    }

    /// Motorized winch reeling `max_dist` in (`winch_speed > 0`) or out (`winch_speed < 0`).
    pub const fn winch(max_dist: f32, winch_speed: f32, winch_min_dist: f32) -> Self {
        Self {
            min_dist: 0.0,
            max_dist,
            winch_speed,
            winch_min_dist,
            winch_max_dist: f32::INFINITY,
            winch_max_force: f32::INFINITY,
            softness: Softness::CABLE,
        }
    }

    /// Rigid/compliant rod holding fixed separation `dist`.
    pub const fn rod(dist: f32) -> Self {
        Self {
            min_dist: dist,
            max_dist: dist,
            winch_speed: 0.0,
            winch_min_dist: dist,
            winch_max_dist: dist,
            winch_max_force: f32::INFINITY,
            softness: Softness::RIGID,
        }
    }
}

/// 6-DOF implicit soft linear + angular PD spring-damper with capped effort (melee hands, weapons).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Spring6DofJoint {
    /// Target relative orientation `q_a^-1 * q_b`.
    pub rel_rot: [f32; 4],
    /// Per-axis linear softness in A's local frame (`hz <= 0` disables that axis).
    pub linear_softness: [Softness; 3],
    /// Per-axis angular softness in A's local frame (`hz <= 0` disables that axis).
    pub angular_softness: [Softness; 3],
    /// Isotropic maximum linear force magnitude.
    pub max_force: f32,
    /// Isotropic maximum angular torque magnitude.
    pub max_torque: f32,
}

impl Spring6DofJoint {
    pub const fn isotropic(
        linear: Softness,
        angular: Softness,
        max_force: f32,
        max_torque: f32,
    ) -> Self {
        Self {
            rel_rot: ID_QUAT,
            linear_softness: [linear, linear, linear],
            angular_softness: [angular, angular, angular],
            max_force,
            max_torque,
        }
    }
}

/// Supported 6-DOF constraint families.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum JointKind {
    Fixed(FixedJoint),
    Hinge(HingeJoint),
    Ball(BallJoint),
    Slider(SliderJoint),
    Distance(DistanceJoint),
    Spring6Dof(Spring6DofJoint),
}

/// Event emitted when a joint snaps from excessive force or torque.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum JointEvent {
    Broken { id: u32, impulse: f32 },
}

/// Event recorded when a ductile weld undergoes permanent plastic yield bending (#601).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlasticYieldEvent {
    pub joint_id: u32,
    pub yielded_angle: f32,
    pub delta_angle: f32,
    pub torque: f32,
}

/// Event recorded when a structural joint exceeds its stress-creak threshold (#601).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct JointCreakEvent {
    pub joint_id: u32,
    pub stress_ratio: f32,
    pub force: f32,
    pub torque: f32,
}


/// How a weld of one kind fails (Small Magic's `materials.ts` rules, armed by [`JointSet::calibrate_and_arm`]).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WeldRule {
    /// It breaks at `margin` times the load it carries standing.
    pub margin: f32,
    /// ...and never below `floor` times the weight of the lighter of its two pieces (for torque, that weight's moment
    /// about the weld over [`WELD_FLOOR_ARM`]): what a knock or the shake of a collapse next door can't break.
    pub floor: f32,
    /// Brittle welds break on a tensile pull as well as a bend (`break_on_pull`); plastic ones only on a bend.
    pub pull: bool,
    /// Plastic: past `yield_margin` times its standing torque (never below `yield_floor`) it gives and stays bent
    /// (`f32::INFINITY` = brittle, never yields).
    pub yield_margin: f32,
    pub yield_floor: f32,
    /// Plastic: it snaps once bent this far (radians; `f32::INFINITY` = brittle).
    pub bend: f32,
}

impl WeldRule {
    const fn brittle(margin: f32, floor: f32) -> Self {
        Self { margin, floor, pull: true, yield_margin: f32::INFINITY, yield_floor: 0.0, bend: f32::INFINITY }
    }

    const fn plastic(margin: f32, floor: f32, pull: bool, yield_margin: f32, yield_floor: f32, bend: f32) -> Self {
        Self { margin, floor, pull, yield_margin, yield_floor, bend }
    }

    /// Brick on brick, and brick on stone.
    pub const MORTAR: Self = Self::brittle(3.0, 40.0);
    /// Along one timber member: sags, then snaps across the grain.
    pub const GRAIN: Self = Self::plastic(6.0, 90.0, false, 1.5, 4.0, 0.2);
    /// Pegged mortise and tenon, half-laps: gives sooner than the timber itself.
    pub const JOINERY: Self = Self::plastic(6.0, 70.0, false, 1.3, 2.5, 0.26);
    /// Steel to steel: bends a long way, rarely lets go (tears on a pull of three times its standing load).
    pub const RIVET: Self = Self::plastic(3.0, 60.0, true, 1.5, 2.0, 1.2);
    /// Steel to anything else.
    pub const BOLT: Self = Self::plastic(6.0, 40.0, false, 1.4, 2.0, 0.7);
    /// Dressed stone on stone (plinths, piers).
    pub const STONEWORK: Self = Self::brittle(4.0, 60.0);
    /// Glass in its frame.
    pub const PUTTY: Self = Self::brittle(2.5, 30.0);
    /// Into the ground: only a charge shifts it.
    pub const FOOTING: Self = Self::brittle(6.0, 80.0);

    /// Maps a `kinds.rs` material id to its default structural weld rule (#601).
    pub const fn for_material(material: u8) -> Self {
        use crate::kinds::{BRICK, CONCRETE, GLASS, PLASTER, ROCK, ROOFING, STEEL, WOOD};
        match material {
            STEEL => Self::RIVET,
            WOOD | ROOFING => Self::GRAIN,
            CONCRETE | ROCK => Self::STONEWORK,
            BRICK | PLASTER => Self::MORTAR,
            GLASS => Self::PUTTY,
            _ => Self::MORTAR,
        }
    }
}

/// The torque floor's lever normalisation (cells²/cells, a piece about 2 m across each side of the weld): Small
/// Magic divides a weld's floor moment by the squared span of its two pieces; one fixed span keeps that scale.
pub const WELD_FLOOR_ARM: f32 = 16.0;

/// Warm-start impulses of a whole joint set, by joint id ([`JointSet::snapshot_impulses`]).
#[derive(Clone, Debug, Default)]
pub struct JointImpulseSnapshot {
    pub(super) entries: Vec<(u32, ImpulseCache)>,
    pub(super) prev_dt: f32,
}

impl JointImpulseSnapshot {
    /// How many joints it holds.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Solver iteration & warm-starting configuration.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SolverConfig {
    /// Number of TGS-Soft substeps per `step_bodies` call (default `1` at 120 Hz).
    pub substeps: u32,
    /// Number of Gauss-Seidel velocity iterations per substep (4–8 recommended; default `6`).
    pub velocity_iters: u32,
    /// Number of XPBD soft position-projection iterations after position integration (default `2`).
    pub position_iters: u32,
    /// Number of zero-bias velocity relaxation passes after position integration (default `1`).
    pub relaxation_iters: u32,
    /// Warm-start impulse retention factor (default `0.85`).
    pub warm_start_factor: f32,
    /// Maximum position-projection linear step per iteration in cells (guardrail against spikes).
    pub max_pos_correction: f32,
    /// Maximum position-projection angular step per iteration in radians.
    pub max_ang_correction: f32,
    /// Linear error deadband (cells) below which XPBD position projection stays inactive so it does
    /// not fight TGS-Soft's elastic equilibrium or pump potential energy into smooth pendulums.
    pub pos_slop: f32,
    /// Angular error deadband (radians) for XPBD position projection.
    pub ang_slop: f32,
}

impl Default for SolverConfig {
    fn default() -> Self {
        Self {
            substeps: 1,
            velocity_iters: 6,
            position_iters: 2,
            relaxation_iters: 1,
            warm_start_factor: 0.85,
            max_pos_correction: 2.0,
            max_ang_correction: 0.5,
            pos_slop: 0.008,
            ang_slop: 0.008,
        }
    }
}

/// Persistent warm-start impulse cache for a single joint.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ImpulseCache {
    pub(super) lin: V3,
    pub(super) ang: V3,
    pub(super) limit_lo: f32,
    pub(super) limit_hi: f32,
    pub(super) motor: f32,
    pub(super) friction: f32,
    pub(super) swing_limit: f32,
    pub(super) twist_lo: f32,
    pub(super) twist_hi: f32,
    pub(super) drive: V3,
    /// Continuous unwrapped hinge angle for multi-turn / wide limit tracking.
    pub(super) hinge_angle: f32,
    pub(super) hinge_angle_init: bool,
    /// Unit line from body A's middle to body B's (a static side counts at its anchor), taken when the joint was
    /// last prepared: what a `break_on_pull` weld reads its tension along.
    pub(super) pull_axis: V3,
}

impl ImpulseCache {
    pub(super) fn scale_all(&mut self, s: f32) {
        self.lin = v_scale(self.lin, s);
        self.ang = v_scale(self.ang, s);
        self.limit_lo *= s;
        self.limit_hi *= s;
        self.motor *= s;
        self.friction *= s;
        self.swing_limit *= s;
        self.twist_lo *= s;
        self.twist_hi *= s;
        self.drive = v_scale(self.drive, s);
    }

    pub(super) fn zero_impulses(&mut self) {
        self.lin = ZERO3;
        self.ang = ZERO3;
        self.limit_lo = 0.0;
        self.limit_hi = 0.0;
        self.motor = 0.0;
        self.friction = 0.0;
        self.swing_limit = 0.0;
        self.twist_lo = 0.0;
        self.twist_hi = 0.0;
        self.drive = ZERO3;
    }
}

/// One constraint linking `body_a` and `body_b` (`0` = static world).
#[derive(Clone, Debug)]
pub struct Joint {
    pub id: u32,
    pub body_a: u32,
    pub body_b: u32,
    /// Anchor offset in body A's local frame (or, when `body_a == 0`, a place in the frame the solver bodies'
    /// positions are in: bodies.rs counts both from its `Origin`).
    pub local_a: [f32; 3],
    /// Anchor offset in body B's local frame (or, when `body_b == 0`, a place in the frame the solver bodies'
    /// positions are in: bodies.rs counts both from its `Origin`).
    pub local_b: [f32; 3],
    /// Optional voxel backing for endpoint A.
    pub anchor_a: VoxelAnchor,
    /// Optional voxel backing for endpoint B.
    pub anchor_b: VoxelAnchor,
    pub kind: JointKind,
    /// Maximum sustained linear force before snapping (`f32::INFINITY` = unbreakable).
    pub break_force: f32,
    /// Maximum sustained angular torque before snapping (`f32::INFINITY` = unbreakable).
    pub break_torque: f32,
    pub broken: bool,
    pub(super) cache: ImpulseCache,
}

impl Joint {
    /// Creates a new joint with default unbreakable thresholds and free voxel anchors.
    pub fn new(
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        kind: JointKind,
    ) -> Self {
        Self {
            id: 0,
            body_a,
            body_b,
            local_a,
            local_b,
            anchor_a: VoxelAnchor::free(),
            anchor_b: VoxelAnchor::free(),
            kind,
            break_force: f32::INFINITY,
            break_torque: f32::INFINITY,
            broken: false,
            cache: ImpulseCache::default(),
        }
    }

    pub fn fixed(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: FixedJoint) -> Self {
        Self::new(body_a, body_b, local_a, local_b, JointKind::Fixed(cfg))
    }

    pub fn hinge(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: HingeJoint) -> Self {
        Self::new(body_a, body_b, local_a, local_b, JointKind::Hinge(cfg))
    }

    pub fn ball(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: BallJoint) -> Self {
        Self::new(body_a, body_b, local_a, local_b, JointKind::Ball(cfg))
    }

    /// Alias for [`Joint::ball`] emphasizing SwingTwist ragdoll usage.
    pub fn swing_twist(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: BallJoint) -> Self {
        Self::ball(body_a, body_b, local_a, local_b, cfg)
    }

    pub fn slider(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: SliderJoint) -> Self {
        Self::new(body_a, body_b, local_a, local_b, JointKind::Slider(cfg))
    }

    /// Alias for [`Joint::slider`] emphasizing prismatic binding usage.
    pub fn prismatic(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: SliderJoint) -> Self {
        Self::slider(body_a, body_b, local_a, local_b, cfg)
    }

    pub fn distance(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], cfg: DistanceJoint) -> Self {
        Self::new(body_a, body_b, local_a, local_b, JointKind::Distance(cfg))
    }

    pub fn rope(body_a: u32, body_b: u32, local_a: [f32; 3], local_b: [f32; 3], max_dist: f32) -> Self {
        Self::distance(body_a, body_b, local_a, local_b, DistanceJoint::rope(max_dist))
    }

    pub fn winch(
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        max_dist: f32,
        winch_speed: f32,
        winch_min_dist: f32,
    ) -> Self {
        Self::distance(
            body_a,
            body_b,
            local_a,
            local_b,
            DistanceJoint::winch(max_dist, winch_speed, winch_min_dist),
        )
    }

    pub fn spring_6dof(
        body_a: u32,
        body_b: u32,
        local_a: [f32; 3],
        local_b: [f32; 3],
        cfg: Spring6DofJoint,
    ) -> Self {
        Self::new(body_a, body_b, local_a, local_b, JointKind::Spring6Dof(cfg))
    }

    pub fn with_anchors(mut self, anchor_a: VoxelAnchor, anchor_b: VoxelAnchor) -> Self {
        self.anchor_a = anchor_a;
        self.anchor_b = anchor_b;
        self
    }

    pub fn with_break(mut self, break_force: f32, break_torque: f32) -> Self {
        self.break_force = break_force;
        self.break_torque = break_torque;
        self
    }
}

// ── Per-step prepared constraint data (zero-allocation reuse) ───────────────

pub(super) const NO_SLOT: usize = usize::MAX;

#[derive(Clone, Copy, Debug)]
pub(super) struct PreparedCommon {
    pub(super) joint_idx: usize,
    pub(super) slot_a: usize,
    pub(super) slot_b: usize,
    pub(super) inv_ma: f32,
    pub(super) inv_mb: f32,
    pub(super) ia: M3,
    pub(super) ib: M3,
    pub(super) ra: V3,
    pub(super) rb: V3,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum PreparedKind {
    Fixed {
        lin_err: V3,
        lin_eff: M3,
        lin_soft: SoftCoeffs,
        ang_err: V3,
        ang_eff: M3,
        ang_soft: SoftCoeffs,
        /// Most accumulated angular impulse a plastic weld carries this substep (`yield_torque * h`; infinite if rigid).
        max_ang_imp: f32,
    },
    Hinge {
        lin_err: V3,
        lin_eff: M3,
        lin_soft: SoftCoeffs,
        t1: V3,
        t2: V3,
        align_err: [f32; 2],
        align_eff: (f32, f32, f32),
        align_soft: SoftCoeffs,
        axis: V3,
        axis_eff: f32,
        /// Coupled Schur-complement effective rotational inertia about the pinned hinge axis
        /// (incorporates parallel-axis `m * r^2` so offset-COM PD motors stay critically damped).
        motor_eff: f32,
        angle: f32,
        limits: Option<Limits1D>,
        motor: Motor1D,
        motor_soft: SoftCoeffs,
    },
    Ball {
        lin_err: V3,
        lin_eff: M3,
        lin_soft: SoftCoeffs,
        has_swing: bool,
        swing_axis: V3,
        swing_err: f32,
        swing_eff: f32,
        has_twist: bool,
        twist_axis: V3,
        twist_angle: f32,
        twist_eff: f32,
        twist_limits: Option<Limits1D>,
        has_drive: bool,
        drive_err: V3,
        drive_target_vel: V3,
        drive_eff: M3,
        drive_soft: SoftCoeffs,
        drive_max_imp: f32,
    },
    Slider {
        ra_eff: V3,
        axis: V3,
        t1: V3,
        t2: V3,
        perp_err: [f32; 2],
        perp_eff: (f32, f32, f32),
        perp_soft: SoftCoeffs,
        ang_err: V3,
        ang_eff: M3,
        ang_soft: SoftCoeffs,
        slide_pos: f32,
        slide_eff: f32,
        limits: Option<Limits1D>,
        friction_max_imp: f32,
        motor: Motor1D,
        motor_soft: SoftCoeffs,
    },
    Distance {
        axis: V3,
        dist: f32,
        eff_mass: f32,
        min_dist: f32,
        max_dist: f32,
        /// Target relative velocity along `axis` for the upper bound (`-effective_winch_speed`).
        max_target_vel: f32,
        max_tension_imp: f32,
        soft: SoftCoeffs,
        is_rod: bool,
        /// Precomputed `I_a^-1 (r_a × n)` and `I_b^-1 (r_b × n)` for SIMD batching.
        i_rxa: V3,
        i_rxb: V3,
    },
    Spring6Dof {
        axes: [V3; 3],
        lin_err: [f32; 3],
        lin_eff: [f32; 3],
        lin_soft: [SoftCoeffs; 3],
        lin_active: [bool; 3],
        ang_err: [f32; 3],
        ang_eff: [f32; 3],
        ang_soft: [SoftCoeffs; 3],
        ang_active: [bool; 3],
        max_lin_imp: f32,
        max_ang_imp: f32,
    },
}

#[derive(Clone, Copy, Debug)]
pub(super) struct PreparedJoint {
    pub(super) common: PreparedCommon,
    pub(super) kind: PreparedKind,
}

