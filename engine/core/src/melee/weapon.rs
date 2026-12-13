//! Weapon archetypes, physical specs, rigid-body state, and 6-DOF implicit PD hand springs.

use super::math::*;

// ── Weapon Definitions ───────────────────────────────────────────────────────

/// Preset close-combat weapon archetypes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WeaponKind {
    Fist,
    Sledgehammer,
    Knife,
    Longsword,
    BattleAxe,
    Shield,
    Lightsaber,
}

/// Broad physical contact class for a weapon (taking plasma ignition state into account).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WeaponClass {
    Blunt,
    Edged,
    Shield,
    Plasma,
}

/// Physical, geometric, and semantic specification of a melee weapon.
///
/// Local weapon coordinate frame:
/// - `blade_axis`: `+Y` from pommel toward tip (stab / pierce / draw direction)
/// - `edge_normal`: `+Z` forward into the cutting edge (chop direction)
/// - `flat_normal`: `+X` perpendicular to the blade flat (slap / slice-plane normal)
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WeaponSpec {
    pub kind: WeaponKind,
    /// Total mass in kg.
    pub mass: f32,
    /// Inverse mass (`1.0 / mass`, or `0.0` if immovable).
    pub inv_mass: f32,
    /// Diagonal local principal moments of inertia (`kg·cell²`).
    pub inertia_local: [f32; 3],
    /// Inverse diagonal local inertia (`1 / inertia_local`).
    pub inv_inertia_local: [f32; 3],
    /// Capsule tip endpoint in local space (cells).
    pub tip_local: [f32; 3],
    /// Capsule pommel endpoint in local space (cells).
    pub pommel_local: [f32; 3],
    /// Active blade / striking-head start in local space (cells; emitter on a lightsaber).
    pub emitter_local: [f32; 3],
    /// Analytical collision capsule radius (cells).
    pub radius: f32,
    /// Chop / cutting-edge unit normal in local space.
    pub edge_normal: [f32; 3],
    /// Pierce / stab / draw unit axis in local space.
    pub blade_axis: [f32; 3],
    /// Blade-flat / slap unit normal in local space.
    pub flat_normal: [f32; 3],
    /// Whether both `+edge_normal` and `-edge_normal` carry a cutting edge.
    pub double_edged: bool,
    /// Rigid-body coefficient of restitution on non-severing impacts.
    pub restitution: f32,
    /// Edged cutting efficiency (`0.0` for blunt weapons).
    pub sharpness: f32,
    /// Tip penetration efficiency for entering `StabBind` (`0.0` for blunt/plasma).
    pub pierce_factor: f32,
    /// Parry stability multiplier (highest on shields).
    pub parry_stability: f32,
    /// Maximum embedded depth in cells when bound via `StabBind`.
    pub max_bind_depth: f32,
    /// Multiplier on material-hardness viscous drag during lightsaber kerf cutting.
    pub viscous_drag_scale: f32,
    /// Default RGB glow color for plasma weapons.
    pub default_plasma_color: [f32; 3],
}

impl WeaponSpec {
    /// Returns the tuned physical specification for a built-in `WeaponKind`.
    pub fn preset(kind: WeaponKind) -> Self {
        let make_inv = |v: [f32; 3]| {
            [
                if v[0] > 1e-6 { 1.0 / v[0] } else { 0.0 },
                if v[1] > 1e-6 { 1.0 / v[1] } else { 0.0 },
                if v[2] > 1e-6 { 1.0 / v[2] } else { 0.0 },
            ]
        };
        let (
            mass,
            inertia,
            pommel,
            emitter,
            tip,
            radius,
            double_edged,
            restitution,
            sharpness,
            pierce_factor,
            parry_stability,
            max_bind_depth,
            viscous_drag_scale,
            plasma_color,
        ) = match kind {
            WeaponKind::Fist => (
                1.2,
                [0.85, 0.85, 0.85],
                [0.0, -0.5, 0.0],
                [0.0, 0.0, 0.0],
                [0.0, 0.9, 0.0],
                0.65,
                false,
                0.18,
                0.0,
                0.0,
                0.20,
                0.0,
                0.0,
                [0.0, 0.0, 0.0],
            ),
            WeaponKind::Sledgehammer => (
                6.5,
                [90.0, 5.0, 90.0],
                [0.0, -6.0, 0.0],
                [0.0, 1.5, 0.0],
                [0.0, 4.0, 0.0],
                0.80,
                false,
                0.24,
                0.0,
                0.0,
                0.85,
                0.0,
                0.0,
                [0.0, 0.0, 0.0],
            ),
            WeaponKind::Knife => (
                0.35,
                [0.45, 0.08, 0.45],
                [0.0, -1.0, 0.0],
                [0.0, 0.0, 0.0],
                [0.0, 2.6, 0.0],
                0.22,
                true,
                0.30,
                0.90,
                1.20,
                0.45,
                2.2,
                0.0,
                [0.0, 0.0, 0.0],
            ),
            WeaponKind::Longsword => (
                1.5,
                [22.0, 0.60, 22.0],
                [0.0, -2.5, 0.0],
                [0.0, 0.0, 0.0],
                [0.0, 9.5, 0.0],
                0.28,
                true,
                0.38,
                1.05,
                1.00,
                1.00,
                6.5,
                0.0,
                [0.0, 0.0, 0.0],
            ),
            WeaponKind::BattleAxe => (
                2.8,
                [42.0, 2.4, 42.0],
                [0.0, -5.0, 0.0],
                [0.0, 1.5, 0.0],
                [0.0, 6.5, 0.0],
                0.55,
                false,
                0.30,
                1.35,
                0.35,
                0.90,
                2.0,
                0.0,
                [0.0, 0.0, 0.0],
            ),
            WeaponKind::Shield => (
                4.5,
                [38.0, 24.0, 46.0],
                [0.0, -3.2, 0.0],
                [0.0, -3.2, 0.0],
                [0.0, 3.2, 0.0],
                1.80,
                false,
                0.32,
                0.0,
                0.0,
                1.85,
                0.0,
                0.0,
                [0.0, 0.0, 0.0],
            ),
            WeaponKind::Lightsaber => (
                1.1,
                [10.0, 0.50, 10.0],
                [0.0, -2.2, 0.0],
                [0.0, 0.5, 0.0],
                [0.0, 10.5, 0.0],
                0.32,
                true,
                0.08,
                2.0,
                0.0,
                1.25,
                0.0,
                1.0,
                [0.18, 0.72, 1.0],
            ),
        };
        Self {
            kind,
            mass,
            inv_mass: if mass > 1e-6 { 1.0 / mass } else { 0.0 },
            inertia_local: inertia,
            inv_inertia_local: make_inv(inertia),
            tip_local: tip,
            pommel_local: pommel,
            emitter_local: emitter,
            radius,
            edge_normal: [0.0, 0.0, 1.0],
            blade_axis: [0.0, 1.0, 0.0],
            flat_normal: [1.0, 0.0, 0.0],
            double_edged,
            restitution,
            sharpness,
            pierce_factor,
            parry_stability,
            max_bind_depth,
            viscous_drag_scale,
            default_plasma_color: plasma_color,
        }
    }

    /// Returns whether this weapon has a metallic / parry-capable surface.
    #[inline]
    pub fn is_metallic_parry(&self) -> bool {
        !matches!(self.kind, WeaponKind::Fist)
    }
}

/// Desired 6-DOF hand target driving a weapon via `drive_hand_spring`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HandTarget {
    pub target_pos: [f32; 3],
    pub target_rot: [f32; 4],
    pub target_vel: [f32; 3],
    pub target_spin: [f32; 3],
}

impl HandTarget {
    #[inline]
    pub fn stationary(pos: [f32; 3], rot: [f32; 4]) -> Self {
        Self {
            target_pos: pos,
            target_rot: q_norm(rot),
            target_vel: [0.0; 3],
            target_spin: [0.0; 3],
        }
    }
}

/// Strength and PD stiffness parameters for a wielder's 6-DOF hand spring.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HandSpringParams {
    /// Linear spring stiffness (`kg/s²`).
    pub kp_pos: f32,
    /// Linear spring damping (`kg/s`).
    pub kd_pos: f32,
    /// Angular spring stiffness (`kg·cell²/s²`).
    pub kp_rot: f32,
    /// Angular spring damping (`kg·cell²/s`).
    pub kd_rot: f32,
    /// Maximum linear arm force (`kg·cell/s²`, i.e., `10 × Newtons`).
    pub max_force: f32,
    /// Maximum wrist/arm torque (`kg·cell²/s²`, i.e., `100 × N·m`).
    pub max_torque: f32,
}

impl Default for HandSpringParams {
    fn default() -> Self {
        Self {
            kp_pos: 1800.0,
            kd_pos: 75.0,
            kp_rot: 16_000.0,
            kd_rot: 480.0,
            max_force: 4000.0,
            max_torque: 14_000.0,
        }
    }
}

/// Reaction forces, torques, and shock impulses transmitted back into the wielder's arm.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct HandRecoil {
    pub force: [f32; 3],
    pub torque: [f32; 3],
    pub shock_impulse: [f32; 3],
    pub shock_angular_impulse: [f32; 3],
}

/// Relative impact velocity decomposed onto an edged weapon's semantic axes.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct EdgeVelocity {
    /// Velocity component along `edge_normal` (chop).
    pub v_chop: f32,
    /// Velocity component along `blade_axis` (draw / thrust).
    pub v_draw: f32,
    /// Velocity component along `flat_normal` (slap).
    pub v_slap: f32,
}

/// 1-DOF prismatic slider constraint entered when a thrusting edged blade pierces a penetrable material.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StabBind {
    /// Bound `MeleeTarget` ID, or `None` when embedded in the static voxel world.
    pub target_id: Option<u32>,
    /// World-space surface entry point where the blade pierced the material.
    pub entry_pos: [f32; 3],
    /// Unit world-space blade penetration axis pointing into the material.
    pub axis: [f32; 3],
    /// Current penetration depth of the blade tip beyond `entry_pos` (cells, `> 0` while bound).
    pub depth: f32,
    /// Maximum penetration depth before the crossguard / hilt stops further insertion (cells).
    pub max_depth: f32,
    /// Axial sliding resistance force threshold (`kg·cell/s²`).
    pub friction: f32,
    /// Orientation locked by the material slot at entry.
    pub locked_rot: [f32; 4],
    /// Material penetrated (from `kinds.rs`, or `0` for generic ragdoll flesh).
    pub material: u8,
}

/// Dynamic rigid-body weapon instance participating in melee simulation.
#[derive(Debug, Clone)]
pub struct WeaponBody {
    pub id: u32,
    /// Optional wielder identifier; two weapons with the same `Some(wielder_id)` do not collide.
    pub wielder_id: Option<u32>,
    pub spec: WeaponSpec,
    /// Center-of-mass position in world cells.
    pub pos: [f32; 3],
    /// Orientation unit quaternion `[x, y, z, w]`.
    pub rot: [f32; 4],
    /// Linear velocity in cells/s.
    pub vel: [f32; 3],
    /// Angular velocity in world rad/s.
    pub spin: [f32; 3],
    /// Previous substep pose used to construct the swept blade capsule quad.
    pub prev_pos: [f32; 3],
    pub prev_rot: [f32; 4],
    /// Lightsaber ignition state (`true` extends plasma blade; `false` retracts to hilt).
    pub ignited: bool,
    /// Current normalized plasma blade extension (`0.0..=1.0`).
    pub blade_extension: f32,
    /// Customizable RGB color for plasma weapons.
    pub plasma_color: [f32; 3],
    /// Active 1-DOF prismatic stab binding, if embedded in penetrable material.
    pub stab_bind: Option<StabBind>,
    /// Optional 6-DOF hand target applied every substep by `MeleeWorld::step`.
    pub hand_target: Option<HandTarget>,
    /// Hand-spring stiffness and arm strength limits.
    pub hand_params: HandSpringParams,
    /// Recoil transmitted back into the wielder's arm on the latest substep.
    pub arm_recoil: HandRecoil,
    /// Viscous drag force applied by plasma kerf cutting on the latest substep.
    pub last_plasma_drag: [f32; 3],
    /// Short post-release cooldown preventing immediate re-binding on withdrawal.
    pub bind_cooldown: f32,
}

impl WeaponBody {
    /// Creates a new dynamic weapon from a built-in `WeaponKind` preset.
    ///
    /// Lightsabers start ignited (`ignited = true`, `blade_extension = 1.0`); call
    /// [`retract`](Self::retract) or [`set_extension`](Self::set_extension) to start retracted.
    pub fn new(id: u32, kind: WeaponKind, pos: [f32; 3], rot: [f32; 4]) -> Self {
        Self::from_spec(id, WeaponSpec::preset(kind), pos, rot)
    }

    /// Creates a new dynamic weapon from a custom [`WeaponSpec`].
    pub fn from_spec(id: u32, spec: WeaponSpec, pos: [f32; 3], rot: [f32; 4]) -> Self {
        let rot = q_norm(rot);
        let is_saber = spec.kind == WeaponKind::Lightsaber;
        Self {
            id,
            wielder_id: None,
            plasma_color: spec.default_plasma_color,
            spec,
            pos,
            rot,
            vel: [0.0; 3],
            spin: [0.0; 3],
            prev_pos: pos,
            prev_rot: rot,
            ignited: is_saber,
            blade_extension: if is_saber { 1.0 } else { 0.0 },
            stab_bind: None,
            hand_target: None,
            hand_params: HandSpringParams::default(),
            arm_recoil: HandRecoil::default(),
            last_plasma_drag: [0.0; 3],
            bind_cooldown: 0.0,
        }
    }

    /// Customizes a lightsaber's RGB plasma color.
    #[inline]
    pub fn with_plasma_color(mut self, rgb: [f32; 3]) -> Self {
        self.plasma_color = rgb;
        self
    }

    /// Associates this weapon with a wielder ID so dual-wielded weapons skip self-parry.
    #[inline]
    pub fn with_wielder(mut self, wielder_id: u32) -> Self {
        self.wielder_id = Some(wielder_id);
        self
    }

    /// Ignites a lightsaber (extends blade smoothly toward `1.0` over `1 / BLADE_EXTEND_RATE` s).
    #[inline]
    pub fn ignite(&mut self) {
        if self.spec.kind == WeaponKind::Lightsaber {
            self.ignited = true;
        }
    }

    /// Retracts a lightsaber (retracts blade smoothly toward `0.0`).
    #[inline]
    pub fn retract(&mut self) {
        if self.spec.kind == WeaponKind::Lightsaber {
            self.ignited = false;
        }
    }

    /// Sets ignition target state for a lightsaber.
    #[inline]
    pub fn set_ignited(&mut self, ignited: bool) {
        if self.spec.kind == WeaponKind::Lightsaber {
            self.ignited = ignited;
        }
    }

    /// Directly sets plasma blade extension (`0.0..=1.0`), e.g. for spawning retracted.
    #[inline]
    pub fn set_extension(&mut self, extension: f32) {
        self.blade_extension = extension.clamp(0.0, 1.0);
        if self.blade_extension <= 0.0 {
            self.ignited = false;
        }
    }

    /// True if this weapon currently has an active plasma blade.
    #[inline]
    pub fn is_plasma_active(&self) -> bool {
        self.spec.kind == WeaponKind::Lightsaber && self.blade_extension > 0.05
    }

    /// Returns the effective contact class of this weapon right now.
    #[inline]
    pub fn active_class(&self) -> WeaponClass {
        match self.spec.kind {
            WeaponKind::Fist | WeaponKind::Sledgehammer => WeaponClass::Blunt,
            WeaponKind::Knife | WeaponKind::Longsword | WeaponKind::BattleAxe => WeaponClass::Edged,
            WeaponKind::Shield => WeaponClass::Shield,
            WeaponKind::Lightsaber => {
                if self.is_plasma_active() {
                    WeaponClass::Plasma
                } else {
                    WeaponClass::Blunt
                }
            }
        }
    }

    /// Local tip endpoint accounting for lightsaber blade extension.
    #[inline]
    pub fn active_tip_local(&self) -> [f32; 3] {
        if self.spec.kind == WeaponKind::Lightsaber {
            lerp3(self.spec.emitter_local, self.spec.tip_local, self.blade_extension)
        } else {
            self.spec.tip_local
        }
    }

    /// World-space full collision capsule `(pommel, tip, radius)` at current pose.
    #[inline]
    pub fn capsule_world(&self) -> ([f32; 3], [f32; 3], f32) {
        self.capsule_at(self.pos, self.rot, self.active_tip_local())
    }

    /// World-space full collision capsule `(pommel, tip, radius)` at an arbitrary pose.
    #[inline]
    pub(super) fn capsule_at(&self, pos: V, rot: Q, tip_local: V) -> (V, V, f32) {
        let pm = self.spec.pommel_local;
        if pm[0] == 0.0 && pm[2] == 0.0 && tip_local[0] == 0.0 && tip_local[2] == 0.0 {
            // Fast path for Y-axis aligned capsules (all built-in presets): only column 1 of R(q).
            let (x, y, z, w) = (rot[0], rot[1], rot[2], rot[3]);
            let col1 = [
                2.0 * (x * y - w * z),
                1.0 - 2.0 * (x * x + z * z),
                2.0 * (y * z + w * x),
            ];
            let p0 = add(pos, scale(col1, pm[1]));
            let p1 = add(pos, scale(col1, tip_local[1]));
            (p0, p1, self.spec.radius)
        } else {
            let m = q_to_mat3(rot);
            let p0 = add(pos, mat3_mul(&m, pm));
            let p1 = add(pos, mat3_mul(&m, tip_local));
            (p0, p1, self.spec.radius)
        }
    }

    /// World-space active blade segment `(emitter, active_tip, radius)`.
    #[inline]
    pub fn blade_segment_world(&self) -> ([f32; 3], [f32; 3], f32) {
        let p0 = add(self.pos, quat_turn(self.rot, self.spec.emitter_local));
        let p1 = add(self.pos, quat_turn(self.rot, self.active_tip_local()));
        (p0, p1, self.spec.radius)
    }

    /// Fraction along `[pommel_local, active_tip_local]` where the emitter / blade starts.
    #[inline]
    pub(super) fn emitter_fraction(&self, tip_local: V) -> f32 {
        // Fast path when pommel, emitter, and tip lie on the Y blade axis (all built-in presets).
        let dy_tot = tip_local[1] - self.spec.pommel_local[1];
        if (tip_local[0] - self.spec.pommel_local[0]).abs() < 1e-6
            && (tip_local[2] - self.spec.pommel_local[2]).abs() < 1e-6
            && dy_tot.abs() > 1e-5
        {
            return ((self.spec.emitter_local[1] - self.spec.pommel_local[1]) / dy_tot)
                .clamp(0.0, 1.0);
        }
        let total = len(sub(tip_local, self.spec.pommel_local));
        if total <= 1e-5 {
            return 0.0;
        }
        (len(sub(self.spec.emitter_local, self.spec.pommel_local)) / total).clamp(0.0, 1.0)
    }

    /// World-space semantic axes `(edge_normal, blade_axis, flat_normal)`.
    #[inline]
    pub fn world_axes(&self) -> ([f32; 3], [f32; 3], [f32; 3]) {
        (
            quat_turn(self.rot, self.spec.edge_normal),
            quat_turn(self.rot, self.spec.blade_axis),
            quat_turn(self.rot, self.spec.flat_normal),
        )
    }

    /// Instantaneous world-space velocity of a point on this rigid weapon body.
    #[inline]
    pub fn point_velocity(&self, world_point: [f32; 3]) -> [f32; 3] {
        add(self.vel, cross(self.spin, sub(world_point, self.pos)))
    }

    /// Decomposes a world-space relative impact velocity onto `(edge_normal, blade_axis, flat_normal)`.
    #[inline]
    pub fn decompose_velocity(&self, v_rel: [f32; 3]) -> EdgeVelocity {
        let (w_edge, w_blade, w_flat) = self.world_axes();
        EdgeVelocity {
            v_chop: dot(v_rel, w_edge),
            v_draw: dot(v_rel, w_blade),
            v_slap: dot(v_rel, w_flat),
        }
    }

    /// Multiplies a world-space vector by this weapon's world-space inverse inertia tensor `R I^-1 R^T v`.
    #[inline]
    pub fn inv_inertia_world_mul(&self, v: [f32; 3]) -> [f32; 3] {
        let local = quat_back(self.rot, v);
        let scaled = [
            local[0] * self.spec.inv_inertia_local[0],
            local[1] * self.spec.inv_inertia_local[1],
            local[2] * self.spec.inv_inertia_local[2],
        ];
        quat_turn(self.rot, scaled)
    }

    /// Applies an instantaneous world-space impulse `j` at `world_point`, updating linear & angular velocity.
    #[inline]
    pub fn apply_impulse_at(&mut self, j: [f32; 3], world_point: [f32; 3]) {
        let r = sub(world_point, self.pos);
        self.vel = add(self.vel, scale(j, self.spec.inv_mass));
        let ang_j = cross(r, j);
        self.spin = add(self.spin, self.inv_inertia_world_mul(ang_j));
        self.arm_recoil.shock_impulse = add(self.arm_recoil.shock_impulse, j);
        self.arm_recoil.shock_angular_impulse = add(self.arm_recoil.shock_angular_impulse, ang_j);
    }

    /// Multiplies a world-space vector by this weapon's world-space inverse inertia tensor using
    /// a precomputed rotation matrix `m = q_to_mat3(self.rot)`.
    #[inline]
    pub(super) fn inv_inertia_mat_mul(&self, m: &[V; 3], v: V) -> V {
        let local = mat3_mul_t(m, v);
        let scaled = [
            local[0] * self.spec.inv_inertia_local[0],
            local[1] * self.spec.inv_inertia_local[1],
            local[2] * self.spec.inv_inertia_local[2],
        ];
        mat3_mul(m, scaled)
    }

    /// Applies an instantaneous world-space impulse `j` at `world_point` using precomputed `m`.
    #[inline]
    pub(super) fn apply_impulse_at_mat(&mut self, m: &[V; 3], j: V, world_point: V) {
        let r = sub(world_point, self.pos);
        self.vel = add(self.vel, scale(j, self.spec.inv_mass));
        let ang_j = cross(r, j);
        self.spin = add(self.spin, self.inv_inertia_mat_mul(m, ang_j));
        self.arm_recoil.shock_impulse = add(self.arm_recoil.shock_impulse, j);
        self.arm_recoil.shock_angular_impulse = add(self.arm_recoil.shock_angular_impulse, ang_j);
    }

    /// Effective inverse mass of this weapon along unit direction `dir` at `world_point` using `m`.
    #[inline]
    pub(super) fn inv_mass_along_mat(&self, m: &[V; 3], world_point: V, dir: V) -> f32 {
        let r = sub(world_point, self.pos);
        let r_x_n = cross(r, dir);
        let ang = dot(cross(self.inv_inertia_mat_mul(m, r_x_n), r), dir);
        self.spec.inv_mass + ang.max(0.0)
    }

    /// Effective inverse mass of this weapon along unit direction `dir` at `world_point`.
    #[inline]
    pub(super) fn inv_mass_along(&self, world_point: V, dir: V) -> f32 {
        let m = q_to_mat3(self.rot);
        self.inv_mass_along_mat(&m, world_point, dir)
    }
}

// ── 6-DOF Implicit PD Hand-Spring Driver ─────────────────────────────────────

/// Drives `weapon` toward `target` using an unconditionally stable implicit 6-DOF PD
/// spring-damper capped by character strength `(params.max_force, params.max_torque)`.
///
/// Heavy weapons naturally lag behind fast flicks, preserve realistic swing momentum,
/// and transmit opposite reaction force/torque back to the wielder via [`HandRecoil`].
#[inline]
pub fn drive_hand_spring(
    weapon: &mut WeaponBody,
    target: &HandTarget,
    params: &HandSpringParams,
    dt: f32,
) -> HandRecoil {
    if dt <= 0.0 || weapon.spec.inv_mass <= 0.0 {
        return HandRecoil::default();
    }

    // 1. Implicit 3-DOF linear PD force:
    //    F = (kp * (e_x + dt * e_v) + kd * e_v) / (1 + inv_m * dt * (kd + dt * kp))
    let e_x = sub(target.target_pos, weapon.pos);
    let e_v = sub(target.target_vel, weapon.vel);
    let denom_lin = 1.0 + weapon.spec.inv_mass * dt * (params.kd_pos + dt * params.kp_pos);
    let f_raw = add(
        scale(add(e_x, scale(e_v, dt)), params.kp_pos),
        scale(e_v, params.kd_pos),
    );
    let force = clamp_len(scale(f_raw, denom_lin.recip()), params.max_force);
    weapon.vel = add(weapon.vel, scale(force, weapon.spec.inv_mass * dt));

    // 2. Implicit 3-DOF rotational PD torque solved in local diagonal inertia frame:
    //    Since kp_rot, kd_rot, dt are scalar, combine world-space error before rotating once.
    let m = q_to_mat3(weapon.rot);
    let e_r_world = q_error_vec(target.target_rot, weapon.rot);
    let e_w_world = sub(target.target_spin, weapon.spin);
    let drive_world = add(
        scale(e_r_world, params.kp_rot),
        scale(e_w_world, params.kd_rot + dt * params.kp_rot),
    );
    let drive_local = mat3_mul_t(&m, drive_world);

    let damp_k = dt * (params.kd_rot + dt * params.kp_rot);
    let tau_local = [
        drive_local[0] / (1.0 + weapon.spec.inv_inertia_local[0] * damp_k),
        drive_local[1] / (1.0 + weapon.spec.inv_inertia_local[1] * damp_k),
        drive_local[2] / (1.0 + weapon.spec.inv_inertia_local[2] * damp_k),
    ];
    // Rotation preserves Euclidean norm, so clamping in local space avoids an extra mat3 round-trip.
    let tau_clamped_local = clamp_len(tau_local, params.max_torque);
    let d_spin_local = [
        tau_clamped_local[0] * weapon.spec.inv_inertia_local[0] * dt,
        tau_clamped_local[1] * weapon.spec.inv_inertia_local[1] * dt,
        tau_clamped_local[2] * weapon.spec.inv_inertia_local[2] * dt,
    ];
    weapon.spin = add(weapon.spin, mat3_mul(&m, d_spin_local));
    let torque_world = mat3_mul(&m, tau_clamped_local);

    // Newton's 3rd Law: weapon exerts opposite force/torque on the wielder's hand.
    let recoil = HandRecoil {
        force: scale(force, -1.0),
        torque: scale(torque_world, -1.0),
        shock_impulse: [0.0; 3],
        shock_angular_impulse: [0.0; 3],
    };
    weapon.arm_recoil.force = add(weapon.arm_recoil.force, recoil.force);
    weapon.arm_recoil.torque = add(weapon.arm_recoil.torque, recoil.torque);
    recoil
}

