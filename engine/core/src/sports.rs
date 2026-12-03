//! High-precision sub-10 cm sports physics & deterministic rollback (#166), proved on Tennis.
//!
//! Designed for balls smaller than Voxelwright's 10 cm world cells (a standard tennis ball has
//! diameter 6.7 cm = `0.67` cells) moving at 200+ km/h (`556+` cells/s):
//! - **480 Hz micro-substeps** (`4` substeps per `1/120 s` physics tick) with exact continuous
//!   Time-of-Impact (TOI) swept-sphere CCD against voxel worlds, court/net geometry, and thin
//!   swept elliptic rackets.
//! - **Coplanar 10 cm voxel normal welding** suppresses internal vertical/horizontal seams
//!   between adjacent solid voxels so low-angle skimming bounces across a flat voxel court never
//!   catch phantom edges.
//! - **Cross / Stepanek aerodynamics**: spin-dependent quadratic drag, Magnus lift, and velocity-
//!   proportional spin decay.
//! - **Cross / Brody slip-to-roll bounce**: `Hard`, `Clay`, and `Grass` surface presets with
//!   coupled linear/angular Coulomb friction impulses (`alpha = 2/3` hollow sphere).
//! - **Swept-ellipse racket contact**: Mirtich/Redon Conservative Advancement against a moving,
//!   rotating elliptic disk prism (`16 cm x 12.5 cm x 1.6 cm`), sweet-spot restitution falloff,
//!   and stringbed tangential bite.
//! - **Bit-deterministic algebraic math**: `+`, `-`, `*`, `/`, and `sqrt` only (zero platform-
//!   dependent trig or `powf`) so WASM, Node, and native clients agree.
//! - **Lossless 40-byte snapshots & `RollbackRing`**: fixed-size client prediction ring buffer
//!   with deterministic server reconciliation and replay.

use core::f32::consts::PI;

// ── Units & physical constants ──────────────────────────────────────────────

/// One world cell in metres (`0.1 m` = 10 cm).
pub const CELL_M: f32 = 0.1;
/// World cells per metre (`10.0`).
pub const CELLS_PER_M: f32 = 10.0;
/// Gravity in cells/s² (`9.8 m/s²` = `98.0 cells/s²`).
pub const G: f32 = 98.0;
/// Standard air density at sea level in kg/m³.
pub const AIR_DENSITY_SI: f32 = 1.225;
/// Air density in kg/cell³ (`1.225 * 0.1³`).
pub const AIR_DENSITY_CELL: f32 = AIR_DENSITY_SI * CELL_M * CELL_M * CELL_M;

/// Outer fixed simulation tick rate (120 Hz).
pub const TICK_HZ: u32 = 120;
/// Duration of one fixed physics tick in seconds (`1/120 s`).
pub const TICK_DT: f32 = 1.0 / 120.0;
/// Number of 480 Hz micro-substeps per 120 Hz tick.
pub const SUBSTEPS: u32 = 4;
/// Duration of one micro-substep in seconds (`1/480 s`).
pub const SUBSTEP_DT: f32 = TICK_DT / (SUBSTEPS as f32);

/// Maximum continuous TOI bounces resolved within a single 480 Hz substep.
const MAX_TOI_ITERS: usize = 8;
/// Surface separation skin width after resolving an impact (0.01 mm).
const SKIN_EPS: f32 = 1e-4;
/// Conservative Advancement convergence tolerance for swept racket TOI (0.01 mm).
const CA_TOI_EPS: f32 = 1e-4;
/// Maximum Conservative Advancement iterations for swept-ellipse racket CCD.
const MAX_CA_ITERS: usize = 64;
/// Maximum swept-AABB cell count for direct box iteration before chunking along the segment.
const MAX_DIRECT_VOXELS: i64 = 256;
/// Maximum chunks evaluated along a single substep voxel sweep (256 × 2 cells = 512 cells/substep).
const MAX_SWEEP_CHUNKS: i32 = 256;
/// Maximum voxels checked inside a single chunk bounding box.
const MAX_CHUNK_BOX_VOXELS: i64 = 512;
/// Safe coordinate bound for integer voxel indexing (prevents `i32` overflow in `iy + 1`).
const VOXEL_COORD_LIMIT: f64 = 1_000_000_000.0;

/// Maximum accepted court-local coordinate magnitude at the FFI boundary (100 km in 10 cm cells).
pub const MAX_POS_CELLS: f32 = 1e6;
/// Maximum accepted linear velocity component at the FFI boundary (10 km/s in 10 cm cells/s).
pub const MAX_VEL_CELLS: f32 = 1e5;
/// Maximum accepted angular velocity component at the FFI boundary (rad/s).
pub const MAX_SPIN_RAD: f32 = 1e5;
/// Maximum ticks accepted in a single `sports_step` call (100 s at 120 Hz).
const MAX_STEP_TICKS: u32 = 12_000;
/// Maximum packed `ImpactEvent` records retained per `sports_step` call.
const MAX_IMPACTS_PER_STEP: usize = 256;
/// Normal impact speed threshold below which court/voxel contacts are resting/rolling micro-contacts.
const MICRO_BOUNCE_SPEED: f32 = 0.5;
/// Number of 32-bit words per packed impact record in `sports_impacts_ptr`.
pub const IMPACT_STRIDE: usize = 20;

/// FFI return codes for `sports_rollback` (`> 0` is the number of replayed ticks).
pub const ROLLBACK_MATCHED: i32 = 0;
pub const ROLLBACK_OUT_OF_WINDOW: i32 = -1;
pub const ROLLBACK_INVALID_SNAPSHOT: i32 = -2;
pub const ROLLBACK_STALE: i32 = -3;
pub const ROLLBACK_CORRECTED: i32 = -4;

/// Convert metres to world cells (`1 m = 10 cells`).
#[inline]
pub const fn meters_to_cells(m: f32) -> f32 {
    m * CELLS_PER_M
}

/// Convert world cells to metres (`1 cell = 0.1 m`).
#[inline]
pub const fn cells_to_meters(c: f32) -> f32 {
    c * CELL_M
}

/// Convert m/s to cells/s.
#[inline]
pub const fn mps_to_cells_per_s(mps: f32) -> f32 {
    mps * CELLS_PER_M
}

/// Convert cells/s to m/s.
#[inline]
pub const fn cells_per_s_to_mps(cps: f32) -> f32 {
    cps * CELL_M
}

/// Convert km/h to cells/s (`200 km/h ≈ 555.56 cells/s`).
#[inline]
pub const fn kmh_to_cells_per_s(kmh: f32) -> f32 {
    kmh * (CELLS_PER_M / 3.6)
}

/// Convert RPM to rad/s.
#[inline]
pub const fn rpm_to_rad_s(rpm: f32) -> f32 {
    rpm * (2.0 * PI / 60.0)
}

/// Convert rad/s to RPM.
#[inline]
pub const fn rad_s_to_rpm(rad_s: f32) -> f32 {
    rad_s * (60.0 / (2.0 * PI))
}

// ── Pure algebraic vector & quaternion helpers (IEEE-754 deterministic) ─────

pub type Vec3 = [f32; 3];
/// Unit quaternion stored as `[x, y, z, w]`.
pub type Quat = [f32; 4];

#[inline]
fn add(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn scale(a: Vec3, k: f32) -> Vec3 {
    [a[0] * k, a[1] * k, a[2] * k]
}

#[inline]
fn dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
fn cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn len_sq(a: Vec3) -> f32 {
    dot(a, a)
}

#[inline]
fn len(a: Vec3) -> f32 {
    dot(a, a).sqrt()
}

#[inline]
fn vec3_finite_bounded(v: Vec3, bound: f32) -> bool {
    v[0].is_finite()
        && v[1].is_finite()
        && v[2].is_finite()
        && v[0].abs() <= bound
        && v[1].abs() <= bound
        && v[2].abs() <= bound
}

#[inline]
fn quat_finite(q: Quat) -> bool {
    q[0].is_finite() && q[1].is_finite() && q[2].is_finite() && q[3].is_finite()
}

#[inline]
fn flush_subnormal(x: f32) -> f32 {
    if x.abs() < 1e-12 { 0.0 } else { x }
}

#[inline]
fn normalize_or(a: Vec3, fallback: Vec3) -> Vec3 {
    let l2 = dot(a, a);
    if l2.is_finite() && l2 > 1e-12 {
        scale(a, 1.0 / l2.sqrt())
    } else {
        fallback
    }
}

#[inline]
fn quat_normalize(q: Quat) -> Quat {
    let l2 = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if l2.is_finite() && l2 > 1e-12 {
        let inv = 1.0 / l2.sqrt();
        [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}

#[inline]
fn quat_conj(q: Quat) -> Quat {
    [-q[0], -q[1], -q[2], q[3]]
}

#[inline]
fn quat_mul(a: Quat, b: Quat) -> Quat {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

#[inline]
fn quat_rotate(q: Quat, v: Vec3) -> Vec3 {
    let u = [q[0], q[1], q[2]];
    let t = scale(cross(u, v), 2.0);
    add(add(v, scale(t, q[3])), cross(u, t))
}

#[inline]
fn quat_inv_rotate(q: Quat, v: Vec3) -> Vec3 {
    quat_rotate(quat_conj(q), v)
}

/// Shortest-arc normalized linear interpolation between unit quaternions (purely algebraic).
#[inline]
fn quat_nlerp(q0: Quat, q1: Quat, t: f32) -> Quat {
    let d = q0[0] * q1[0] + q0[1] * q1[1] + q0[2] * q1[2] + q0[3] * q1[3];
    let s = if d < 0.0 { -1.0 } else { 1.0 };
    let omt = 1.0 - t;
    quat_normalize([
        omt * q0[0] + t * s * q1[0],
        omt * q0[1] + t * s * q1[1],
        omt * q0[2] + t * s * q1[2],
        omt * q0[3] + t * s * q1[3],
    ])
}

/// Build a unit quaternion from an orthonormal right-handed basis `(axis_x, axis_y, axis_z)`.
/// Purely algebraic (Shepperd's method: `+`, `-`, `*`, `/`, `sqrt` only).
pub fn quat_from_basis(x: Vec3, y: Vec3, z: Vec3) -> Quat {
    let m00 = x[0];
    let m01 = y[0];
    let m02 = z[0];
    let m10 = x[1];
    let m11 = y[1];
    let m12 = z[1];
    let m20 = x[2];
    let m21 = y[2];
    let m22 = z[2];
    let trace = m00 + m11 + m22;
    let q = if trace > 0.0 {
        let s = (trace + 1.0).sqrt() * 2.0;
        [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s]
    } else if m00 > m11 && m00 > m22 {
        let s = (1.0 + m00 - m11 - m22).sqrt() * 2.0;
        [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s]
    } else if m11 > m22 {
        let s = (1.0 + m11 - m00 - m22).sqrt() * 2.0;
        [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s]
    } else {
        let s = (1.0 + m22 - m00 - m11).sqrt() * 2.0;
        [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s]
    };
    quat_normalize(q)
}

/// Build a unit quaternion whose local +Z axis points along `normal`, using `up_hint` to orient +Y.
pub fn quat_from_normal(normal: Vec3, up_hint: Vec3) -> Quat {
    let z = normalize_or(normal, [0.0, 0.0, 1.0]);
    let mut x = cross(up_hint, z);
    if len_sq(x) < 1e-8 {
        let alt = if z[1].abs() < 0.9 { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
        x = cross(alt, z);
    }
    let x = normalize_or(x, [1.0, 0.0, 0.0]);
    let y = cross(z, x);
    quat_from_basis(x, y, z)
}

// ── Ball, Court & Racket specifications ─────────────────────────────────────

/// Physical properties of a spherical sports ball in Voxelwright cell units.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BallSpec {
    /// Ball radius in world cells (tennis: `0.335` = 3.35 cm).
    pub radius: f32,
    /// Ball mass in kg (tennis: `0.057` kg).
    pub mass: f32,
    /// Dimensionless rotational inertia factor `alpha` where `I = alpha * m * r²`
    /// (`2/3` for a hollow thin-walled sphere such as a tennis ball).
    pub inertia_alpha: f32,
    /// Aerodynamic spin decay coefficient `c_w` in `cell⁻¹` (`dω/dt = -c_w * |v| * ω`).
    pub spin_decay: f32,
    /// Precomputed aerodynamic prefactor `0.5 * rho_cell * pi * r² / mass`.
    pub aero_k: f32,
}

impl BallSpec {
    /// ITF regulation tennis ball: 6.7 cm diameter (`r = 0.335` cells), 57 g, hollow sphere (`α = 2/3`).
    pub const TENNIS: Self = Self::new(0.335, 0.057, 2.0 / 3.0, 0.0005);

    pub const fn new(radius: f32, mass: f32, inertia_alpha: f32, spin_decay: f32) -> Self {
        let area_cell = PI * radius * radius;
        let aero_k = 0.5 * AIR_DENSITY_CELL * area_cell / mass;
        Self {
            radius,
            mass,
            inertia_alpha,
            spin_decay,
            aero_k,
        }
    }
}

/// Court surface friction & normal restitution presets (Cross / Brody slip-to-roll bounce).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum CourtSurface {
    Hard = 0,
    Clay = 1,
    Grass = 2,
}

impl CourtSurface {
    #[inline]
    pub const fn from_u32(v: u32) -> Self {
        match v {
            1 => Self::Clay,
            2 => Self::Grass,
            _ => Self::Hard,
        }
    }

    /// Returns `(e_n, mu)`: normal restitution and sliding Coulomb friction coefficient.
    #[inline]
    pub const fn params(self) -> (f32, f32) {
        match self {
            Self::Hard => (0.75, 0.65),
            Self::Clay => (0.80, 0.85),
            Self::Grass => (0.68, 0.45),
        }
    }
}

/// Analytical ITF regulation tennis court ground plane and net (top tape + compliant mesh).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Court {
    pub surface: CourtSurface,
    /// Optional flat ground plane height in court-local cells (`None` when using voxel-only court).
    pub ground_y: Option<f32>,
    /// Whether the tennis net is active.
    pub net_enabled: bool,
    /// X coordinate of the net center in court-local cells (`0.0` for whole-cell origins).
    pub net_x: f32,
    /// Z coordinate of the net plane in court-local cells.
    pub net_z: f32,
    /// Half-span of the net from center to each post (`6.4 m = 64.0` cells).
    pub net_half_span: f32,
    /// Net height above `net_base_y` at the center (`0.914 m = 9.14` cells).
    pub net_center_height: f32,
    /// Net height above `net_base_y` at the posts (`1.07 m = 10.7` cells).
    pub net_post_height: f32,
    /// Base elevation of the net bottom in cells.
    pub net_base_y: f32,
    /// Radius of the top net tape / cord capsule (`2.5 cm = 0.25` cells).
    pub net_tape_radius: f32,
    /// Half-thickness of the compliant net mesh slab (`0.5 cm = 0.05` cells).
    pub net_mesh_half_thick: f32,
}

impl Court {
    /// Standard ITF court with plane at `y = ground_y` and net centered at `(0, z = net_z)`.
    pub const fn regulation(surface: CourtSurface, ground_y: f32, net_z: f32) -> Self {
        Self::regulation_at(surface, 0.0, ground_y, net_z)
    }

    /// Standard ITF court with plane at `y = ground_y` and net centered at `(net_x, z = net_z)`.
    pub const fn regulation_at(surface: CourtSurface, net_x: f32, ground_y: f32, net_z: f32) -> Self {
        Self {
            surface,
            ground_y: Some(ground_y),
            net_enabled: true,
            net_x,
            net_z,
            net_half_span: 64.0,
            net_center_height: 9.14,
            net_post_height: 10.7,
            net_base_y: ground_y,
            net_tape_radius: 0.25,
            net_mesh_half_thick: 0.05,
        }
    }

    /// Flat ground plane only (no net), useful for pure bounce tests.
    pub const fn plane_only(surface: CourtSurface, ground_y: f32) -> Self {
        Self {
            surface,
            ground_y: Some(ground_y),
            net_enabled: false,
            net_x: 0.0,
            net_z: 0.0,
            net_half_span: 64.0,
            net_center_height: 9.14,
            net_post_height: 10.7,
            net_base_y: ground_y,
            net_tape_radius: 0.25,
            net_mesh_half_thick: 0.05,
        }
    }

    #[inline]
    pub fn net_height_at(&self, x: f32) -> f32 {
        let frac = ((x - self.net_x).abs() / self.net_half_span).min(1.0);
        self.net_base_y + self.net_center_height + (self.net_post_height - self.net_center_height) * frac
    }
}

/// Oriented elliptic disk prism racket geometry & stringbed response.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RacketSpec {
    /// Major semi-axis along racket local +X (`16 cm = 1.6` cells).
    pub semi_a: f32,
    /// Minor semi-axis along racket local +Y (`12.5 cm = 1.25` cells).
    pub semi_b: f32,
    /// Half-thickness along racket local +Z (`0.8 cm = 0.08` cells).
    pub half_thick: f32,
    /// Apparent coefficient of restitution at the sweet spot (`0.45`).
    pub e_center: f32,
    /// Apparent coefficient of restitution at the rim (`0.15`).
    pub e_rim: f32,
    /// Stringbed tangential friction / bite coefficient (`~0.35`).
    pub mu_string: f32,
}

impl RacketSpec {
    pub const TENNIS: Self = Self {
        semi_a: 1.6,
        semi_b: 1.25,
        half_thick: 0.08,
        e_center: 0.45,
        e_rim: 0.15,
        mu_string: 0.35,
    };

    /// Sweet-spot restitution `e_R(offset)` peaking at `e_center` (`0.45`) and dropping smoothly
    /// toward `e_rim` (`0.15`) as normalized elliptical radius `offset` goes from `0` to `1`.
    #[inline]
    pub fn restitution_at(&self, offset: f32) -> f32 {
        let clamped = offset.clamp(0.0, 1.0);
        self.e_center - (self.e_center - self.e_rim) * clamped * clamped
    }
}

/// Instantaneous pose of a racket head (center in cells, unit quaternion `[x, y, z, w]`).
/// Local +X is `semi_a`, local +Y is `semi_b`, local +Z is the stringbed face normal.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RacketPose {
    pub center: Vec3,
    pub quat: Quat,
}

impl RacketPose {
    #[inline]
    pub fn new(center: Vec3, quat: Quat) -> Self {
        Self {
            center,
            quat: quat_normalize(quat),
        }
    }

    #[inline]
    pub fn from_normal(center: Vec3, normal: Vec3, up_hint: Vec3) -> Self {
        Self {
            center,
            quat: quat_from_normal(normal, up_hint),
        }
    }
}

/// Swept racket motion across one full outer `1/120 s` tick (`prev` at `t = 0` to `curr` at `t = TICK_DT`).
///
/// The integrator subdivides `prev -> curr` across the 4 × 480 Hz substeps of the tick, so the
/// racket head's linear velocity is `(curr.center - prev.center) / TICK_DT` (`* 120`, NOT `* 480`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RacketSwing {
    pub prev: RacketPose,
    pub curr: RacketPose,
    pub spec: RacketSpec,
}

impl RacketSwing {
    #[inline]
    pub fn new(prev: RacketPose, curr: RacketPose) -> Self {
        Self {
            prev,
            curr,
            spec: RacketSpec::TENNIS,
        }
    }

    /// Interpolate a sub-interval `[u0, u1]` (fractions of the outer tick) for one 480 Hz substep.
    #[inline]
    fn sub_slice(&self, u0: f32, u1: f32) -> (RacketPose, RacketPose) {
        let c0 = add(self.prev.center, scale(sub(self.curr.center, self.prev.center), u0));
        let c1 = add(self.prev.center, scale(sub(self.curr.center, self.prev.center), u1));
        let q0 = quat_nlerp(self.prev.quat, self.curr.quat, u0);
        let q1 = quat_nlerp(self.prev.quat, self.curr.quat, u1);
        (RacketPose { center: c0, quat: q0 }, RacketPose { center: c1, quat: q1 })
    }
}

/// Active state of a sports ball.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SportsBall {
    pub pos: Vec3,
    pub vel: Vec3,
    pub spin: Vec3,
    pub spec: BallSpec,
}

impl SportsBall {
    #[inline]
    pub const fn new_tennis(pos: Vec3, vel: Vec3, spin: Vec3) -> Self {
        Self {
            pos,
            vel,
            spin,
            spec: BallSpec::TENNIS,
        }
    }

    #[inline]
    pub const fn snapshot(&self, tick: u32) -> BallSnapshot {
        BallSnapshot {
            tick,
            pos: self.pos,
            vel: self.vel,
            spin: self.spin,
        }
    }

    #[inline]
    pub fn apply_snapshot(&mut self, snap: &BallSnapshot) {
        self.pos = snap.pos;
        self.vel = snap.vel;
        self.spin = snap.spin;
    }
}

/// Diagnostics emitted for impacts resolved during a tick.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum ImpactKind {
    Voxel = 0,
    Court = 1,
    NetTape = 2,
    NetMesh = 3,
    Racket = 4,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ImpactEvent {
    pub kind: ImpactKind,
    /// Exact TOI ball center position (surface-projected if penetrated at `t = 0`), in court-local cells.
    pub pos: Vec3,
    pub normal: Vec3,
    /// Incoming normal closing speed (`-vn`, cells/s).
    pub speed_in: f32,
    /// Magnitude of post-impulse velocity change (`|v_after - v_before|`, cells/s).
    pub dv_mag: f32,
    /// Normalized elliptical offset on the racket face (`0` = center, `1` = rim; `0` for non-racket impacts).
    pub sweet_spot_offset: f32,
    /// Index into the tick's queued inputs (`>= 0` for swept `RacketSwing`, `<= -2` for direct
    /// `BallHit` encoded as `-(hit_idx + 2)`, `-1` for non-racket impacts).
    pub racket_idx: i32,
    /// Ball linear velocity immediately after this impact (cells/s).
    pub vel_after: Vec3,
    /// Ball angular velocity immediately after this impact (rad/s).
    pub spin_after: Vec3,
}

// ── Cross / Stepanek Aerodynamics ───────────────────────────────────────────

/// Smooth Cross drag coefficient `C_d(S)` as a function of spin ratio `S = r * |ω| / |v|`.
/// Purely algebraic (no `powf`), closely matching Stepanek/Cross wind-tunnel curves.
#[inline]
pub fn drag_coefficient(spin_ratio: f32) -> f32 {
    0.55 + 0.35 * spin_ratio / (1.0 + spin_ratio)
}

/// Cross / Stepanek Magnus lift coefficient `C_L(S) = 1 / (2.02 + 0.98 / S)` for `S > 1e-4`.
#[inline]
pub fn lift_coefficient(spin_ratio: f32) -> f32 {
    if spin_ratio > 1e-4 {
        1.0 / (2.02 + 0.98 / spin_ratio)
    } else {
        0.0
    }
}

/// Overflow-safe Euclidean norm of a 3-vector.
#[inline]
fn safe_len(v: Vec3) -> f32 {
    let m = v[0].abs().max(v[1].abs()).max(v[2].abs());
    if !m.is_finite() || m <= 0.0 {
        return if m.is_finite() { 0.0 } else { f32::INFINITY };
    }
    if m > 1e15 || m < 1e-15 {
        let inv = 1.0 / m;
        let s = scale(v, inv);
        len_sq(s).sqrt() * m
    } else {
        len_sq(v).sqrt()
    }
}

/// Compute aerodynamic linear velocity and spin after `dt` seconds.
///
/// Uses the exact closed-form / implicit quadratic drag update `v / (1 + aero_k * C_d * |v| * dt)`
/// and rational spin decay `w / (1 + spin_decay * |v| * dt)` so drag never overshoots, reverses
/// sign, or diverges at extreme speeds.
#[inline]
fn integrate_aero_and_gravity(ball: &mut SportsBall, dt: f32) {
    if !dt.is_finite() || dt <= 0.0 {
        return;
    }
    let v = ball.vel;
    let w = ball.spin;
    if !v[0].is_finite() || !v[1].is_finite() || !v[2].is_finite() {
        ball.vel = [0.0; 3];
        return;
    }
    let speed = safe_len(v);
    if !speed.is_finite() {
        ball.vel = [0.0; 3];
        return;
    }

    let mut next_v = v;
    if speed > 1e-4 {
        let inv_speed = 1.0 / speed;
        let w_valid = w[0].is_finite() && w[1].is_finite() && w[2].is_finite();
        let w_mag = if w_valid { safe_len(w) } else { 0.0 };

        let (cd, cl) = if w_mag > 1e-5 && w_mag.is_finite() {
            let s = ball.spec.radius * w_mag * inv_speed;
            let keep = 1.0 / (1.0 + ball.spec.spin_decay * speed * dt);
            ball.spin = [
                flush_subnormal(w[0] * keep),
                flush_subnormal(w[1] * keep),
                flush_subnormal(w[2] * keep),
            ];
            (drag_coefficient(s), lift_coefficient(s))
        } else {
            if !w_valid {
                ball.spin = [0.0; 3];
            }
            (0.55, 0.0)
        };

        // Exact analytical solution to dv/dt = -k |v| v: unconditionally stable for all speeds.
        let drag_factor = 1.0 / (1.0 + ball.spec.aero_k * cd * speed * dt);
        next_v = scale(v, drag_factor);

        // Apply Magnus lift using damped speed so |Δv_magnus| < (cl/cd) * |v_damped| < |v_damped|.
        if cl > 0.0 && w_mag > 1e-5 && w_mag.is_finite() {
            let v_unit = scale(v, inv_speed);
            let w_unit = scale(w, 1.0 / w_mag);
            let dir = cross(w_unit, v_unit);
            let dir2 = len_sq(dir);
            if dir2 > 1e-12 {
                let speed_damped = speed * drag_factor;
                let mag_dv = ball.spec.aero_k * cl * speed_damped * speed_damped * dt;
                let mag_scale = mag_dv / dir2.sqrt();
                next_v[0] += dir[0] * mag_scale;
                next_v[1] += dir[1] * mag_scale;
                next_v[2] += dir[2] * mag_scale;
            }
        }
    }

    next_v[1] -= G * dt;
    ball.vel = [
        flush_subnormal(next_v[0]),
        flush_subnormal(next_v[1]),
        flush_subnormal(next_v[2]),
    ];
}

// ── Cross / Brody Slip-to-Roll Bounce Impulse ───────────────────────────────

/// Apply Cross / Brody slip-to-roll contact impulse for a spinning sphere hitting a surface
/// moving at `surf_vel` with unit outward `normal`, restitution `e_n`, and friction `mu`.
///
/// Updates both `ball.vel` and `ball.spin` simultaneously using hollow-sphere inertia
/// `I = alpha * m * r²` (`1 + 1/alpha = 2.5` for `alpha = 2/3`).
pub fn apply_slip_to_roll_impulse(
    ball: &mut SportsBall,
    normal: Vec3,
    surf_vel: Vec3,
    e_n: f32,
    mu: f32,
) -> f32 {
    let v_rel = sub(ball.vel, surf_vel);
    let vn = dot(v_rel, normal);
    if vn >= 0.0 {
        return 0.0;
    }

    // Suppress infinite sub-millimetre micro-bounces when coming to rest on a flat surface.
    let e_eff = if -vn < MICRO_BOUNCE_SPEED { 0.0 } else { e_n };
    let j_n = -(1.0 + e_eff) * vn;

    // Contact patch tangential velocity: v_c = v_t + omega x (-r * n).
    let v_t = sub(v_rel, scale(normal, vn));
    let r = ball.spec.radius;
    let r_contact = scale(normal, -r);
    let v_c = add(v_t, cross(ball.spin, r_contact));

    // Pure-roll tangential impulse per unit mass: J_roll / m = -v_c / (1 + 1/alpha).
    let denom = 1.0 + 1.0 / ball.spec.inertia_alpha;
    let j_roll = scale(v_c, -1.0 / denom);
    let j_roll_mag = len(j_roll);
    let max_j_t = mu * j_n;

    let j_t = if j_roll_mag > max_j_t && j_roll_mag > 1e-12 {
        scale(j_roll, max_j_t / j_roll_mag)
    } else {
        j_roll
    };

    // Update linear velocity: dv = j_n * n + j_t.
    ball.vel[0] += normal[0] * j_n + j_t[0];
    ball.vel[1] += normal[1] * j_n + j_t[1];
    ball.vel[2] += normal[2] * j_n + j_t[2];

    // Update angular velocity: d_omega = ((-r * n) x J_t) / (alpha * m * r²) = (j_t x n) / (alpha * r).
    let inv_alpha_r = 1.0 / (ball.spec.inertia_alpha * r);
    let d_omega = scale(cross(j_t, normal), inv_alpha_r);
    ball.spin[0] += d_omega[0];
    ball.spin[1] += d_omega[1];
    ball.spin[2] += d_omega[2];

    -vn
}

// ── Exact Swept-Sphere TOI Solvers ──────────────────────────────────────────

#[derive(Clone, Copy)]
struct ToiCandidate {
    t: f32,
    normal: Vec3,
    kind: ImpactKind,
    surf_vel: Vec3,
    e_n: f32,
    mu: f32,
    penetration: f32,
    racket_idx: i32,
    sweet_spot_offset: f32,
}

/// Fast ray-vs-AABB slab test for ray `p0 + t * d`, `t in [0, t_max]`.
#[inline]
fn ray_hits_aabb(p0: Vec3, d: Vec3, bmin: Vec3, bmax: Vec3, t_max: f32) -> bool {
    let mut tmin = 0.0f32;
    let mut tmax = t_max;
    for a in 0..3 {
        if d[a].abs() < 1e-12 {
            if p0[a] < bmin[a] || p0[a] > bmax[a] {
                return false;
            }
        } else {
            let inv = 1.0 / d[a];
            let mut t0 = (bmin[a] - p0[a]) * inv;
            let mut t1 = (bmax[a] - p0[a]) * inv;
            if t0 > t1 {
                core::mem::swap(&mut t0, &mut t1);
            }
            if t0 > tmin {
                tmin = t0;
            }
            if t1 < tmax {
                tmax = t1;
            }
            if tmin > tmax {
                return false;
            }
        }
    }
    true
}

/// Suppress normal components pointing into solid neighbor voxels (coplanar seam welding).
#[inline]
fn weld_voxel_normal(raw_n: Vec3, mask: u8) -> Option<Vec3> {
    let mut n = raw_n;
    // Bit layout: 0 = -X, 1 = +X, 2 = -Y, 3 = +Y, 4 = -Z, 5 = +Z.
    if n[0] < 0.0 && (mask & 1) != 0 {
        n[0] = 0.0;
    } else if n[0] > 0.0 && (mask & 2) != 0 {
        n[0] = 0.0;
    }
    if n[1] < 0.0 && (mask & 4) != 0 {
        n[1] = 0.0;
    } else if n[1] > 0.0 && (mask & 8) != 0 {
        n[1] = 0.0;
    }
    if n[2] < 0.0 && (mask & 16) != 0 {
        n[2] = 0.0;
    } else if n[2] > 0.0 && (mask & 32) != 0 {
        n[2] = 0.0;
    }
    let l2 = len_sq(n);
    if l2 <= 1e-12 {
        None
    } else {
        Some(scale(n, 1.0 / l2.sqrt()))
    }
}

/// Exact swept-sphere vs single solid voxel `[ix, iy, iz]` with 6-neighbor coplanar welding.
fn swept_sphere_vs_voxel(
    p0: Vec3,
    d: Vec3,
    r: f32,
    v: [i32; 3],
    mask: u8,
    t_best: f32,
) -> Option<(f32, Vec3, f32)> {
    // Completely enclosed interior voxel cannot be hit.
    if mask == 0b11_1111 {
        return None;
    }

    let bmin = [v[0] as f32, v[1] as f32, v[2] as f32];
    let bmax = [bmin[0] + 1.0, bmin[1] + 1.0, bmin[2] + 1.0];

    // 1. Check existing overlap at t = 0.
    let q = [
        p0[0].clamp(bmin[0], bmax[0]),
        p0[1].clamp(bmin[1], bmax[1]),
        p0[2].clamp(bmin[2], bmax[2]),
    ];
    let delta = sub(p0, q);
    let dist2 = len_sq(delta);
    let r2 = r * r;
    if dist2 < r2 {
        let (raw_n, pen) = if dist2 > 1e-12 {
            let dist = dist2.sqrt();
            (scale(delta, 1.0 / dist), r - dist)
        } else {
            // Sphere center lies inside voxel: pick shallowest exposed face.
            let dists = [
                (p0[0] - bmin[0], 0u8, [-1.0, 0.0, 0.0]),
                (bmax[0] - p0[0], 1u8, [1.0, 0.0, 0.0]),
                (p0[1] - bmin[1], 2u8, [0.0, -1.0, 0.0]),
                (bmax[1] - p0[1], 3u8, [0.0, 1.0, 0.0]),
                (p0[2] - bmin[2], 4u8, [0.0, 0.0, -1.0]),
                (bmax[2] - p0[2], 5u8, [0.0, 0.0, 1.0]),
            ];
            let mut best_d = f32::INFINITY;
            let mut best_n = [0.0, 1.0, 0.0];
            for (fd, bit, fnrm) in dists {
                if (mask & (1 << bit)) == 0 && fd < best_d {
                    best_d = fd;
                    best_n = fnrm;
                }
            }
            (best_n, r + best_d)
        };
        if let Some(n) = weld_voxel_normal(raw_n, mask) {
            if dot(d, n) < 0.0 {
                return Some((0.0, n, pen));
            }
        }
        return None;
    }

    let mut best_t = t_best;
    let mut best_n = [0.0; 3];
    let mut hit = false;
    const FACE_EPS: f32 = 1e-6;

    // 2. Test the 6 exposed face rectangles (skipping any face whose neighbor is solid).
    for axis in 0..3 {
        let u = (axis + 1) % 3;
        let w = (axis + 2) % 3;
        // Negative face (bit = axis*2)
        if (mask & (1 << (axis * 2))) == 0 && d[axis] > 1e-12 {
            let plane = bmin[axis] - r;
            let t = (plane - p0[axis]) / d[axis];
            if t >= 0.0 && t <= best_t {
                let pu = p0[u] + t * d[u];
                let pw = p0[w] + t * d[w];
                if pu >= bmin[u] - FACE_EPS
                    && pu <= bmax[u] + FACE_EPS
                    && pw >= bmin[w] - FACE_EPS
                    && pw <= bmax[w] + FACE_EPS
                {
                    best_t = t;
                    best_n = [0.0; 3];
                    best_n[axis] = -1.0;
                    hit = true;
                }
            }
        }
        // Positive face (bit = axis*2 + 1)
        if (mask & (1 << (axis * 2 + 1))) == 0 && d[axis] < -1e-12 {
            let plane = bmax[axis] + r;
            let t = (plane - p0[axis]) / d[axis];
            if t >= 0.0 && t <= best_t {
                let pu = p0[u] + t * d[u];
                let pw = p0[w] + t * d[w];
                if pu >= bmin[u] - FACE_EPS
                    && pu <= bmax[u] + FACE_EPS
                    && pw >= bmin[w] - FACE_EPS
                    && pw <= bmax[w] + FACE_EPS
                {
                    best_t = t;
                    best_n = [0.0; 3];
                    best_n[axis] = 1.0;
                    hit = true;
                }
            }
        }
    }

    // 3. Test the 12 exterior convex edges (ONLY when BOTH adjacent face neighbors are empty;
    //    any edge with a solid face neighbor is either an internal coplanar seam or concave crease).
    for edge_axis in 0..3 {
        let a = (edge_axis + 1) % 3;
        let b = (edge_axis + 2) % 3;
        let da = d[a];
        let db = d[b];
        let qa = da * da + db * db;
        if qa <= 1e-12 {
            continue;
        }
        for sa in 0..2 {
            if (mask & (1 << (a * 2 + sa))) != 0 {
                continue;
            }
            let ca = if sa == 0 { bmin[a] } else { bmax[a] };
            let ma = p0[a] - ca;
            for sb in 0..2 {
                if (mask & (1 << (b * 2 + sb))) != 0 {
                    continue;
                }
                let cb = if sb == 0 { bmin[b] } else { bmax[b] };
                let mb = p0[b] - cb;
                let qb = ma * da + mb * db;
                if qb >= 0.0 {
                    continue;
                }
                let qc = ma * ma + mb * mb - r2;
                if qc <= 0.0 {
                    continue;
                }
                let disc = qb * qb - qa * qc;
                if disc < 0.0 {
                    continue;
                }
                let t = (-qb - disc.sqrt()) / qa;
                if t >= 0.0 && t <= best_t {
                    let pe = p0[edge_axis] + t * d[edge_axis];
                    if pe >= bmin[edge_axis] - FACE_EPS && pe <= bmax[edge_axis] + FACE_EPS {
                        let mut raw_n = [0.0; 3];
                        raw_n[a] = (ma + t * da) / r;
                        raw_n[b] = (mb + t * db) / r;
                        if let Some(n) = weld_voxel_normal(raw_n, mask) {
                            if dot(d, n) < 0.0 {
                                best_t = t;
                                best_n = n;
                                hit = true;
                            }
                        }
                    }
                }
            }
        }
    }

    // 4. Test the 8 exterior convex corners (ONLY when ALL THREE adjacent face neighbors are empty).
    let qa = len_sq(d);
    if qa > 1e-12 {
        for sx in 0..2 {
            if (mask & (1 << sx)) != 0 {
                continue;
            }
            let cx = if sx == 0 { bmin[0] } else { bmax[0] };
            for sy in 0..2 {
                if (mask & (1 << (2 + sy))) != 0 {
                    continue;
                }
                let cy = if sy == 0 { bmin[1] } else { bmax[1] };
                for sz in 0..2 {
                    if (mask & (1 << (4 + sz))) != 0 {
                        continue;
                    }
                    let cz = if sz == 0 { bmin[2] } else { bmax[2] };
                    let m = [p0[0] - cx, p0[1] - cy, p0[2] - cz];
                    let qb = dot(m, d);
                    if qb >= 0.0 {
                        continue;
                    }
                    let qc = len_sq(m) - r2;
                    if qc <= 0.0 {
                        continue;
                    }
                    let disc = qb * qb - qa * qc;
                    if disc < 0.0 {
                        continue;
                    }
                    let t = (-qb - disc.sqrt()) / qa;
                    if t >= 0.0 && t <= best_t {
                        let raw_n = [
                            (m[0] + t * d[0]) / r,
                            (m[1] + t * d[1]) / r,
                            (m[2] + t * d[2]) / r,
                        ];
                        if let Some(n) = weld_voxel_normal(raw_n, mask) {
                            if dot(d, n) < 0.0 {
                                best_t = t;
                                best_n = n;
                                hit = true;
                            }
                        }
                    }
                }
            }
        }
    }

    if hit {
        Some((best_t, best_n, 0.0))
    } else {
        None
    }
}

/// Sweep a sphere from `p0` by `d` against all solid voxels along the swept bounding box.
fn sweep_voxels(
    p0: Vec3,
    d: Vec3,
    r: f32,
    surface: CourtSurface,
    solid: &mut impl FnMut([i32; 3]) -> bool,
    best: &mut Option<ToiCandidate>,
) {
    if !p0[0].is_finite()
        || !p0[1].is_finite()
        || !p0[2].is_finite()
        || !d[0].is_finite()
        || !d[1].is_finite()
        || !d[2].is_finite()
        || !r.is_finite()
        || r < 0.0
    {
        return;
    }
    let (e_n, mu) = surface.params();
    let pad = (r as f64) + 1e-4;
    let t_limit = best.map_or(1.0, |c| c.t);
    if !t_limit.is_finite() || t_limit < 0.0 {
        return;
    }
    let p1 = add(p0, scale(d, t_limit));
    if !p1[0].is_finite() || !p1[1].is_finite() || !p1[2].is_finite() {
        return;
    }

    let to_cell = |v: f64| -> i64 { v.floor().clamp(-VOXEL_COORD_LIMIT, VOXEL_COORD_LIMIT) as i64 };
    let min_x = to_cell((p0[0].min(p1[0]) as f64) - pad);
    let max_x = to_cell((p0[0].max(p1[0]) as f64) + pad);
    let min_y = to_cell((p0[1].min(p1[1]) as f64) - pad);
    let max_y = to_cell((p0[1].max(p1[1]) as f64) + pad);
    let min_z = to_cell((p0[2].min(p1[2]) as f64) - pad);
    let max_z = to_cell((p0[2].max(p1[2]) as f64) + pad);

    let span_x = (max_x - min_x).saturating_add(1);
    let span_y = (max_y - min_y).saturating_add(1);
    let span_z = (max_z - min_z).saturating_add(1);
    if span_x <= 0 || span_y <= 0 || span_z <= 0 {
        return;
    }
    let vol = span_x.saturating_mul(span_y).saturating_mul(span_z);

    if vol <= MAX_DIRECT_VOXELS {
        sweep_voxel_box(
            p0,
            d,
            r,
            [min_x as i32, min_y as i32, min_z as i32],
            [max_x as i32, max_y as i32, max_z as i32],
            e_n,
            mu,
            solid,
            best,
        );
    } else {
        // Long high-speed segment: step along chunks of ~2 cells to stay O(length), strictly capped.
        let seg = scale(d, t_limit);
        let seg_len = safe_len(seg);
        if !seg_len.is_finite() || seg_len <= 0.0 {
            return;
        }
        let chunks = ((seg_len / 2.0).ceil().min(MAX_SWEEP_CHUNKS as f32) as i32).clamp(1, MAX_SWEEP_CHUNKS);
        let inv_chunks = t_limit / (chunks as f32);
        for c in 0..chunks {
            let ta = (c as f32) * inv_chunks;
            if let Some(cur) = *best {
                if ta > cur.t {
                    break;
                }
            }
            let tb = ((c + 1) as f32) * inv_chunks;
            let pa = add(p0, scale(d, ta));
            let pb = add(p0, scale(d, tb));
            if !pa[0].is_finite()
                || !pa[1].is_finite()
                || !pa[2].is_finite()
                || !pb[0].is_finite()
                || !pb[1].is_finite()
                || !pb[2].is_finite()
            {
                break;
            }
            let c_min_x = to_cell((pa[0].min(pb[0]) as f64) - pad);
            let c_max_x = to_cell((pa[0].max(pb[0]) as f64) + pad);
            let c_min_y = to_cell((pa[1].min(pb[1]) as f64) - pad);
            let c_max_y = to_cell((pa[1].max(pb[1]) as f64) + pad);
            let c_min_z = to_cell((pa[2].min(pb[2]) as f64) - pad);
            let c_max_z = to_cell((pa[2].max(pb[2]) as f64) + pad);
            let c_vol = (c_max_x - c_min_x)
                .saturating_add(1)
                .saturating_mul((c_max_y - c_min_y).saturating_add(1))
                .saturating_mul((c_max_z - c_min_z).saturating_add(1));
            if c_vol <= 0 || c_vol > MAX_CHUNK_BOX_VOXELS {
                continue;
            }
            let lo = [c_min_x as i32, c_min_y as i32, c_min_z as i32];
            let hi = [c_max_x as i32, c_max_y as i32, c_max_z as i32];
            sweep_voxel_box(p0, d, r, lo, hi, e_n, mu, solid, best);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn sweep_voxel_box(
    p0: Vec3,
    d: Vec3,
    r: f32,
    lo: [i32; 3],
    hi: [i32; 3],
    e_n: f32,
    mu: f32,
    solid: &mut impl FnMut([i32; 3]) -> bool,
    best: &mut Option<ToiCandidate>,
) {
    let inflate = r + 1e-4;
    for iy in lo[1]..=hi[1] {
        let by0 = iy as f32 - inflate;
        let by1 = (iy + 1) as f32 + inflate;
        for iz in lo[2]..=hi[2] {
            let bz0 = iz as f32 - inflate;
            let bz1 = (iz + 1) as f32 + inflate;
            for ix in lo[0]..=hi[0] {
                let t_cur = best.map_or(1.0, |c| c.t);
                let bmin = [ix as f32 - inflate, by0, bz0];
                let bmax = [(ix + 1) as f32 + inflate, by1, bz1];
                if !ray_hits_aabb(p0, d, bmin, bmax, t_cur) {
                    continue;
                }
                if !solid([ix, iy, iz]) {
                    continue;
                }
                let mut mask = 0u8;
                if solid([ix - 1, iy, iz]) { mask |= 1; }
                if solid([ix + 1, iy, iz]) { mask |= 2; }
                if solid([ix, iy - 1, iz]) { mask |= 4; }
                if solid([ix, iy + 1, iz]) { mask |= 8; }
                if solid([ix, iy, iz - 1]) { mask |= 16; }
                if solid([ix, iy, iz + 1]) { mask |= 32; }

                if let Some((t, normal, penetration)) = swept_sphere_vs_voxel(p0, d, r, [ix, iy, iz], mask, t_cur) {
                    if best.map_or(true, |c| t < c.t) {
                        *best = Some(ToiCandidate {
                            t,
                            normal,
                            kind: ImpactKind::Voxel,
                            surf_vel: [0.0; 3],
                            e_n,
                            mu,
                            penetration,
                            racket_idx: -1,
                            sweet_spot_offset: 0.0,
                        });
                    }
                }
            }
        }
    }
}

/// Exact swept-sphere vs 3D line segment capsule (used for the net top tape/cord).
fn swept_sphere_vs_capsule(
    p0: Vec3,
    d: Vec3,
    seg_a: Vec3,
    seg_b: Vec3,
    comb_r: f32,
    t_best: f32,
) -> Option<(f32, Vec3, f32)> {
    let ab = sub(seg_b, seg_a);
    let ab2 = len_sq(ab);
    if ab2 <= 1e-12 {
        return None;
    }
    let comb_r2 = comb_r * comb_r;

    // Overlap check at t = 0.
    let ap0 = sub(p0, seg_a);
    let u0 = (dot(ap0, ab) / ab2).clamp(0.0, 1.0);
    let closest0 = add(seg_a, scale(ab, u0));
    let diff0 = sub(p0, closest0);
    let dist2_0 = len_sq(diff0);
    if dist2_0 < comb_r2 {
        let dist = dist2_0.sqrt();
        let n = if dist > 1e-6 {
            scale(diff0, 1.0 / dist)
        } else {
            [0.0, 1.0, 0.0]
        };
        if dot(d, n) < 0.0 {
            return Some((0.0, n, comb_r - dist));
        }
        return None;
    }

    let mut best_t = t_best;
    let mut best_n = [0.0; 3];
    let mut hit = false;

    // Infinite cylinder component perpendicular to segment axis.
    let inv_ab2 = 1.0 / ab2;
    let d_perp = sub(d, scale(ab, dot(d, ab) * inv_ab2));
    let m_perp = sub(ap0, scale(ab, dot(ap0, ab) * inv_ab2));
    let qa = len_sq(d_perp);
    let qb = dot(m_perp, d_perp);
    let qc = len_sq(m_perp) - comb_r2;
    if qa > 1e-12 && qb < 0.0 && qc > 0.0 {
        let disc = qb * qb - qa * qc;
        if disc >= 0.0 {
            let t = (-qb - disc.sqrt()) / qa;
            if t >= 0.0 && t <= best_t {
                let p = add(p0, scale(d, t));
                let u = dot(sub(p, seg_a), ab) * inv_ab2;
                if u >= 0.0 && u <= 1.0 {
                    let c = add(seg_a, scale(ab, u));
                    best_t = t;
                    best_n = normalize_or(sub(p, c), [0.0, 1.0, 0.0]);
                    hit = true;
                }
            }
        }
    }

    // Endcap spheres at seg_a and seg_b.
    let d2 = len_sq(d);
    if d2 > 1e-12 {
        for end in [seg_a, seg_b] {
            let m = sub(p0, end);
            let eb = dot(m, d);
            let ec = len_sq(m) - comb_r2;
            if eb < 0.0 && ec > 0.0 {
                let disc = eb * eb - d2 * ec;
                if disc >= 0.0 {
                    let t = (-eb - disc.sqrt()) / d2;
                    if t >= 0.0 && t <= best_t {
                        let p = add(p0, scale(d, t));
                        best_t = t;
                        best_n = normalize_or(sub(p, end), [0.0, 1.0, 0.0]);
                        hit = true;
                    }
                }
            }
        }
    }

    if hit {
        Some((best_t, best_n, 0.0))
    } else {
        None
    }
}

/// Sweep sphere against analytical court plane and net (top tape + compliant mesh).
fn sweep_court(p0: Vec3, d: Vec3, r: f32, court: &Court, best: &mut Option<ToiCandidate>) {
    let (e_n, mu) = court.surface.params();

    // 1. Ground plane y = ground_y.
    if let Some(gy) = court.ground_y {
        let target_y = gy + r;
        if p0[1] <= target_y && d[1] < 0.0 {
            let pen = (target_y - p0[1]).max(0.0);
            if best.map_or(true, |c| 0.0 < c.t) {
                *best = Some(ToiCandidate {
                    t: 0.0,
                    normal: [0.0, 1.0, 0.0],
                    kind: ImpactKind::Court,
                    surf_vel: [0.0; 3],
                    e_n,
                    mu,
                    penetration: pen,
                    racket_idx: -1,
                    sweet_spot_offset: 0.0,
                });
            }
        } else if d[1] < -1e-12 {
            let t = (target_y - p0[1]) / d[1];
            let t_cur = best.map_or(1.0, |c| c.t);
            if t >= 0.0 && t <= t_cur {
                *best = Some(ToiCandidate {
                    t,
                    normal: [0.0, 1.0, 0.0],
                    kind: ImpactKind::Court,
                    surf_vel: [0.0; 3],
                    e_n,
                    mu,
                    penetration: 0.0,
                    racket_idx: -1,
                    sweet_spot_offset: 0.0,
                });
            }
        }
    }

    if !court.net_enabled {
        return;
    }

    // Fast broadphase rejection when the swept sphere stays clear of the net plane z = net_z.
    let net_reach = r + court.net_tape_radius.max(court.net_mesh_half_thick) + 1e-3;
    let p1z = p0[2] + d[2];
    if p0[2].max(p1z) + net_reach < court.net_z || p0[2].min(p1z) - net_reach > court.net_z {
        return;
    }

    // 2. Net top tape (two slightly sloped capsules meeting at center x = net_x).
    let left_post = [court.net_x - court.net_half_span, court.net_base_y + court.net_post_height, court.net_z];
    let center_top = [court.net_x, court.net_base_y + court.net_center_height, court.net_z];
    let right_post = [court.net_x + court.net_half_span, court.net_base_y + court.net_post_height, court.net_z];
    let tape_r = r + court.net_tape_radius;

    for (a, b) in [(left_post, center_top), (center_top, right_post)] {
        let t_cur = best.map_or(1.0, |c| c.t);
        if let Some((t, normal, pen)) = swept_sphere_vs_capsule(p0, d, a, b, tape_r, t_cur) {
            if best.map_or(true, |c| t < c.t) {
                *best = Some(ToiCandidate {
                    t,
                    normal,
                    kind: ImpactKind::NetTape,
                    surf_vel: [0.0; 3],
                    e_n: 0.35,
                    mu: 0.30,
                    penetration: pen,
                    racket_idx: -1,
                    sweet_spot_offset: 0.0,
                });
            }
        }
    }

    // 3. Compliant net mesh slab at z = net_z ± net_mesh_half_thick.
    let slab_r = r + court.net_mesh_half_thick;
    let dz = p0[2] - court.net_z;
    if dz.abs() < slab_r {
        let n_z = if dz >= 0.0 { 1.0 } else { -1.0 };
        if d[2] * n_z < 0.0
            && (p0[0] - court.net_x).abs() <= court.net_half_span + r
            && p0[1] >= court.net_base_y
            && p0[1] <= court.net_height_at(p0[0]) - court.net_tape_radius * 0.5
        {
            let pen = slab_r - dz.abs();
            if best.map_or(true, |c| 0.0 < c.t) {
                *best = Some(ToiCandidate {
                    t: 0.0,
                    normal: [0.0, 0.0, n_z],
                    kind: ImpactKind::NetMesh,
                    surf_vel: [0.0; 3],
                    e_n: 0.08,
                    mu: 0.85,
                    penetration: pen,
                    racket_idx: -1,
                    sweet_spot_offset: 0.0,
                });
            }
        }
    } else if d[2].abs() > 1e-12 {
        let (target_z, n_z) = if d[2] > 0.0 {
            (court.net_z - slab_r, -1.0)
        } else {
            (court.net_z + slab_r, 1.0)
        };
        let t = (target_z - p0[2]) / d[2];
        let t_cur = best.map_or(1.0, |c| c.t);
        if t >= 0.0 && t <= t_cur {
            let px = p0[0] + t * d[0];
            let py = p0[1] + t * d[1];
            if (px - court.net_x).abs() <= court.net_half_span + r
                && py >= court.net_base_y
                && py <= court.net_height_at(px) - court.net_tape_radius * 0.5
            {
                *best = Some(ToiCandidate {
                    t,
                    normal: [0.0, 0.0, n_z],
                    kind: ImpactKind::NetMesh,
                    surf_vel: [0.0; 3],
                    e_n: 0.08,
                    mu: 0.85,
                    penetration: 0.0,
                    racket_idx: -1,
                    sweet_spot_offset: 0.0,
                });
            }
        }
    }
}

/// Exact closest point on filled 2D ellipse `(x/a)² + (y/b)² <= 1` using strictly convex
/// Lagrange-multiplier Newton iteration (zero trig, converges to <1e-7 in 5 iterations).
#[inline]
fn closest_point_on_ellipse(x: f32, y: f32, a: f32, b: f32) -> (f32, f32) {
    let inv_a = 1.0 / a;
    let inv_b = 1.0 / b;
    let nx = x * inv_a;
    let ny = y * inv_b;
    if nx * nx + ny * ny <= 1.0 {
        return (x, y);
    }

    let ax = x.abs();
    let ay = y.abs();
    let a2 = a * a;
    let b2 = b * b;
    let a_ax = a * ax;
    let b_ay = b * ay;

    // Lower bound lambda0 with g(lambda0) >= 0; g is strictly decreasing and convex on [0, inf).
    let mut lam = (a_ax - a2).max(b_ay - b2).max(0.0);
    for _ in 0..6 {
        let da = a2 + lam;
        let db = b2 + lam;
        let ra = a_ax / da;
        let rb = b_ay / db;
        let g = ra * ra + rb * rb - 1.0;
        if g.abs() < 1e-7 {
            break;
        }
        let dg = -2.0 * (ra * ra / da + rb * rb / db);
        if dg.abs() < 1e-12 {
            break;
        }
        let next = lam - g / dg;
        lam = if next < 0.0 { 0.0 } else { next };
    }

    let ex = (a2 * ax) / (a2 + lam);
    let ey = (b2 * ay) / (b2 + lam);
    (ex.copysign(x), ey.copysign(y))
}

/// Closest point on oriented elliptic disk prism in its local frame `(a, b, z)`.
#[inline]
fn closest_point_on_racket_prism(u: Vec3, spec: &RacketSpec) -> Vec3 {
    let (ea, eb) = closest_point_on_ellipse(u[0], u[1], spec.semi_a, spec.semi_b);
    let ez = u[2].clamp(-spec.half_thick, spec.half_thick);
    [ea, eb, ez]
}

/// Exact swept-sphere vs moving & rotating elliptic disk prism via Mirtich/Redon Conservative
/// Advancement (mathematically zero-tunneling, purely algebraic).
#[allow(clippy::too_many_arguments)]
fn sweep_racket(
    p0: Vec3,
    dp: Vec3,
    ball_vel: Vec3,
    r: f32,
    pose0: RacketPose,
    pose1: RacketPose,
    spec: &RacketSpec,
    dt_sub: f32,
    racket_idx: i32,
    best: &mut Option<ToiCandidate>,
) {
    let dc = sub(pose1.center, pose0.center);
    let max_rad = (spec.semi_a * spec.semi_a + spec.half_thick * spec.half_thick).sqrt();

    // Cheap broadphase: minimum distance between relative swept sphere path and racket bounding sphere.
    let t_limit = best.map_or(1.0, |c| c.t);
    let rel0 = sub(p0, pose0.center);
    let d_rel = sub(dp, dc);
    let d_rel2 = len_sq(d_rel);
    let s_closest = if d_rel2 > 1e-12 {
        (-dot(rel0, d_rel) / d_rel2).clamp(0.0, t_limit)
    } else {
        0.0
    };
    let min_sep = add(rel0, scale(d_rel, s_closest));
    let broad_r = max_rad + r + 1e-3;
    if len_sq(min_sep) > broad_r * broad_r {
        return;
    }

    // Shortest-arc alignment of q0 and q1.
    let q0 = pose0.quat;
    let raw_dot = q0[0] * pose1.quat[0] + q0[1] * pose1.quat[1] + q0[2] * pose1.quat[2] + q0[3] * pose1.quat[3];
    let q1 = if raw_dot < 0.0 {
        [-pose1.quat[0], -pose1.quat[1], -pose1.quat[2], -pose1.quat[3]]
    } else {
        pose1.quat
    };
    let cos_half = raw_dot.abs().min(1.0);

    // Rigorous algebraic upper bound on rotational point displacement over s in [0, 1] under NLERP.
    let dq = [q1[0] - q0[0], q1[1] - q0[1], q1[2] - q0[2], q1[3] - q0[3]];
    let dq_len = (dq[0] * dq[0] + dq[1] * dq[1] + dq[2] * dq[2] + dq[3] * dq[3]).sqrt();
    let min_nlerp_norm = (0.5 * (1.0 + cos_half)).sqrt().max(0.5);
    let l_rot = 2.0 * max_rad * dq_len / min_nlerp_norm;

    // Compute racket linear & angular velocity for impact response (purely algebraic Pade angle).
    let inv_dt = if dt_sub > 1e-12 { 1.0 / dt_sub } else { 0.0 };
    let v_racket = scale(dc, inv_dt);
    let q_delta = quat_mul(q1, quat_conj(q0));
    let (qd_xyz, qd_w) = if q_delta[3] < 0.0 {
        ([-q_delta[0], -q_delta[1], -q_delta[2]], -q_delta[3])
    } else {
        ([q_delta[0], q_delta[1], q_delta[2]], q_delta[3])
    };
    // Snell/Pade algebraic approximation: theta = 2 * asin(|u|) ≈ 6 * |u| / (2 + w) (0.004% error at 30°).
    let rot_factor = (6.0 / (2.0 + qd_w)) * inv_dt;
    let w_racket = scale(qd_xyz, rot_factor);

    // Mirtich / Redon Conservative Advancement over s in [0, t_limit].
    let mut s = 0.0f32;
    for iter in 0..MAX_CA_ITERS {
        if s > t_limit {
            return;
        }
        let p_s = add(p0, scale(dp, s));
        let c_s = add(pose0.center, scale(dc, s));
        let q_s = quat_nlerp(q0, q1, s);
        let u = quat_inv_rotate(q_s, sub(p_s, c_s));
        let closest_local = closest_point_on_racket_prism(u, spec);
        let delta_local = sub(u, closest_local);
        let dist2 = len_sq(delta_local);
        let dist = dist2.sqrt();
        let phi = dist - r;

        if phi <= CA_TOI_EPS {
            // Compute outward contact normal in world space.
            let n_local = if dist > 1e-6 {
                scale(delta_local, 1.0 / dist)
            } else {
                // Sphere center penetrated inside thin prism: use face normal opposing approach.
                let v_rel_local = quat_inv_rotate(q_s, sub(ball_vel, v_racket));
                if u[2].abs() > 1e-5 {
                    [0.0, 0.0, if u[2] >= 0.0 { 1.0 } else { -1.0 }]
                } else {
                    [0.0, 0.0, if v_rel_local[2] <= 0.0 { 1.0 } else { -1.0 }]
                }
            };
            let n_world = normalize_or(quat_rotate(q_s, n_local), [0.0, 0.0, 1.0]);
            let contact_offset_world = quat_rotate(q_s, closest_local);
            let surf_vel = add(v_racket, cross(w_racket, contact_offset_world));
            let vn = dot(sub(ball_vel, surf_vel), n_world);

            // If touching at s = 0 and already separating, skip to prevent double-hit after bounce.
            if vn >= 0.0 {
                return;
            }

            let offset_a = closest_local[0] / spec.semi_a;
            let offset_b = closest_local[1] / spec.semi_b;
            let offset_norm = (offset_a * offset_a + offset_b * offset_b).sqrt().min(1.0);
            let e_n = spec.restitution_at(offset_norm);
            let pen = if phi < 0.0 { -phi } else { 0.0 };

            if best.map_or(true, |c| s < c.t) {
                *best = Some(ToiCandidate {
                    t: s,
                    normal: n_world,
                    kind: ImpactKind::Racket,
                    surf_vel,
                    e_n,
                    mu: spec.mu_string,
                    penetration: pen,
                    racket_idx,
                    sweet_spot_offset: offset_norm,
                });
            }
            return;
        }

        let n_world = quat_rotate(q_s, scale(delta_local, 1.0 / dist));
        let closing = -dot(d_rel, n_world);
        let rate = closing.max(0.0) + l_rot;
        if rate <= 1e-9 {
            return;
        }
        let ds = phi / rate;
        s += ds;

        // Safety valve if grazing a fast-rotating rim at tiny clearance.
        if iter + 1 == MAX_CA_ITERS && s <= t_limit && phi < 2e-3 && closing > 0.0 {
            let contact_offset_world = quat_rotate(q_s, closest_local);
            let surf_vel = add(v_racket, cross(w_racket, contact_offset_world));
            if dot(sub(ball_vel, surf_vel), n_world) < 0.0 && best.map_or(true, |c| s < c.t) {
                let offset_a = closest_local[0] / spec.semi_a;
                let offset_b = closest_local[1] / spec.semi_b;
                let offset_norm = (offset_a * offset_a + offset_b * offset_b).sqrt().min(1.0);
                *best = Some(ToiCandidate {
                    t: s,
                    normal: n_world,
                    kind: ImpactKind::Racket,
                    surf_vel,
                    e_n: spec.restitution_at(offset_norm),
                    mu: spec.mu_string,
                    penetration: 0.0,
                    racket_idx,
                    sweet_spot_offset: offset_norm,
                });
            }
        }
    }
}

// ── 480 Hz Micro-Substep Integrator ─────────────────────────────────────────

/// Step one ball forward by a single `1/120 s` tick (`4` × 480 Hz micro-substeps) with exact
/// swept-sphere TOI CCD against optional voxel world, optional court/net, and swept rackets.
pub fn step_ball_tick(
    ball: &mut SportsBall,
    court: Option<&Court>,
    rackets: &[RacketSwing],
    voxel_surface: CourtSurface,
    mut solid: impl FnMut([i32; 3]) -> bool,
    use_voxels: bool,
    mut impacts: Option<&mut Vec<ImpactEvent>>,
) {
    let inv_sub = 1.0 / (SUBSTEPS as f32);
    // At most one racket contact may apply to a ball within a single 120 Hz tick.
    let mut racket_hit_applied = false;

    for sub_idx in 0..SUBSTEPS {
        let u0 = (sub_idx as f32) * inv_sub;
        let u1 = ((sub_idx + 1) as f32) * inv_sub;

        // 1. Apply aerodynamic drag, Magnus lift, spin decay, and gravity for this 480 Hz substep.
        integrate_aero_and_gravity(ball, SUBSTEP_DT);

        // 2. Continuous TOI loop over remaining fraction of the substep.
        let mut frac_elapsed = 0.0f32;
        for _ in 0..MAX_TOI_ITERS {
            let rem_frac = 1.0 - frac_elapsed;
            if rem_frac <= 1e-6 {
                break;
            }
            let dt_rem = SUBSTEP_DT * rem_frac;
            let p0 = ball.pos;
            let d = scale(ball.vel, dt_rem);
            let mut best: Option<ToiCandidate> = None;

            if let Some(c) = court {
                sweep_court(p0, d, ball.spec.radius, c, &mut best);
            }
            if use_voxels {
                sweep_voxels(p0, d, ball.spec.radius, voxel_surface, &mut solid, &mut best);
            }
            if !racket_hit_applied && !rackets.is_empty() {
                let ru0 = u0 + frac_elapsed * inv_sub;
                let ru1 = u1;
                for (ridx, swing) in rackets.iter().enumerate() {
                    let (rp0, rp1) = swing.sub_slice(ru0, ru1);
                    sweep_racket(
                        p0,
                        d,
                        ball.vel,
                        ball.spec.radius,
                        rp0,
                        rp1,
                        &swing.spec,
                        dt_rem,
                        ridx as i32,
                        &mut best,
                    );
                }
            }

            let Some(hit) = best else {
                ball.pos = add(p0, d);
                break;
            };
            if hit.kind == ImpactKind::Racket {
                racket_hit_applied = true;
            }

            // Advance to exact surface-projected TOI and depenetrate slightly along contact normal.
            let toi_pos = add(add(p0, scale(d, hit.t)), scale(hit.normal, hit.penetration));
            ball.pos = add(toi_pos, scale(hit.normal, SKIN_EPS));

            let v_before = ball.vel;
            let speed_in = apply_slip_to_roll_impulse(ball, hit.normal, hit.surf_vel, hit.e_n, hit.mu);

            // Extra compliant energy absorption when slamming into the soft net mesh.
            if hit.kind == ImpactKind::NetMesh {
                let vn = dot(ball.vel, hit.normal);
                let vt = sub(ball.vel, scale(hit.normal, vn));
                ball.vel = add(scale(hit.normal, vn), scale(vt, 0.35));
                ball.spin = scale(ball.spin, 0.40);
            }

            if let Some(ref mut log) = impacts {
                // Skip resting/rolling micro-contacts (where e_eff == 0) so balls rolling on the
                // court or resting on the net tape never flood the per-step impact buffer.
                let is_resting_micro = matches!(
                    hit.kind,
                    ImpactKind::Court | ImpactKind::Voxel | ImpactKind::NetTape | ImpactKind::NetMesh
                ) && speed_in < MICRO_BOUNCE_SPEED;
                if !is_resting_micro {
                    let dv_mag = safe_len(sub(ball.vel, v_before));
                    log.push(ImpactEvent {
                        kind: hit.kind,
                        pos: toi_pos,
                        normal: hit.normal,
                        speed_in,
                        dv_mag,
                        sweet_spot_offset: hit.sweet_spot_offset,
                        racket_idx: hit.racket_idx,
                        vel_after: ball.vel,
                        spin_after: ball.spin,
                    });
                }
            }

            frac_elapsed += hit.t * rem_frac;
            // Ensure progress if resolving a t = 0 overlap.
            if hit.t <= 1e-6 {
                frac_elapsed += 1e-4;
            }
        }
    }
}

// ── Lossless 40-Byte Wire Snapshot & Deterministic Rollback Ring ────────────

/// Deterministic ball state snapshot (`40` bytes in memory and on the wire — lossless `f32`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BallSnapshot {
    pub tick: u32,
    pub pos: Vec3,
    pub vel: Vec3,
    pub spin: Vec3,
}

impl BallSnapshot {
    /// Wire size in bytes (`u32` tick + `3 × f32` pos + `3 × f32` vel + `3 × f32` spin).
    pub const WIRE_BYTES: usize = 40;

    /// Pack into an exact 40-byte little-endian lossless wire representation:
    /// - bytes `0..4`: `tick` (`u32`)
    /// - bytes `4..16`: `pos[0..3]` (`f32`)
    /// - bytes `16..28`: `vel[0..3]` (`f32`)
    /// - bytes `28..40`: `spin[0..3]` (`f32`)
    pub fn to_bytes(&self) -> [u8; 40] {
        let mut out = [0u8; 40];
        out[0..4].copy_from_slice(&self.tick.to_le_bytes());
        out[4..8].copy_from_slice(&self.pos[0].to_le_bytes());
        out[8..12].copy_from_slice(&self.pos[1].to_le_bytes());
        out[12..16].copy_from_slice(&self.pos[2].to_le_bytes());
        out[16..20].copy_from_slice(&self.vel[0].to_le_bytes());
        out[20..24].copy_from_slice(&self.vel[1].to_le_bytes());
        out[24..28].copy_from_slice(&self.vel[2].to_le_bytes());
        out[28..32].copy_from_slice(&self.spin[0].to_le_bytes());
        out[32..36].copy_from_slice(&self.spin[1].to_le_bytes());
        out[36..40].copy_from_slice(&self.spin[2].to_le_bytes());
        out
    }

    /// Unpack from the 40-byte lossless wire representation.
    pub fn from_bytes(bytes: [u8; 40]) -> Self {
        let read_f32 = |o: usize| f32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
        Self {
            tick: u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            pos: [read_f32(4), read_f32(8), read_f32(12)],
            vel: [read_f32(16), read_f32(20), read_f32(24)],
            spin: [read_f32(28), read_f32(32), read_f32(36)],
        }
    }

    /// Validate that all snapshot fields are finite and within physical FFI bounds.
    #[inline]
    pub fn is_valid(&self) -> bool {
        vec3_finite_bounded(self.pos, MAX_POS_CELLS)
            && vec3_finite_bounded(self.vel, MAX_VEL_CELLS)
            && vec3_finite_bounded(self.spin, MAX_SPIN_RAD)
    }

    /// Check whether two snapshots agree within position, velocity, and spin tolerances.
    #[inline]
    pub fn within(&self, other: &Self, pos_eps: f32, vel_eps: f32, spin_eps: f32) -> bool {
        if !self.is_valid() || !other.is_valid() {
            return false;
        }
        len_sq(sub(self.pos, other.pos)) <= pos_eps * pos_eps
            && len_sq(sub(self.vel, other.vel)) <= vel_eps * vel_eps
            && len_sq(sub(self.spin, other.spin)) <= spin_eps * spin_eps
    }
}

/// Outcome of reconciling an authoritative server snapshot against client prediction history.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ReconcileResult {
    /// Predicted state at `server_tick` matched within tolerance; no replay performed.
    Matched,
    /// Mismatch at `server_tick == latest_tick`: ball snapped to server state with 0 ticks replayed.
    Corrected {
        final_state: BallSnapshot,
    },
    /// Mismatch detected: rewound to `server_tick` and deterministically replayed `replayed_ticks` (> 0).
    Replayed {
        replayed_ticks: u32,
        final_state: BallSnapshot,
    },
    /// `server_tick` fell outside the stored ring window (too old or ahead of client).
    OutOfWindow,
    /// Snapshot contained non-finite or out-of-range values; ignored without modifying ball state.
    InvalidSnapshot,
    /// `server_tick <= last_server_tick`; stale or duplicate snapshot ignored.
    Stale,
}

#[derive(Clone, Debug)]
struct RingSlot<I> {
    valid: bool,
    tick: u32,
    input: I,
    state: BallSnapshot,
}

/// Fixed-capacity deterministic rollback ring buffer storing the last `CAP` ticks of ball state
/// and applied per-tick inputs (`CAP` typically 8 for 4–8 frame rollback or 16 for 100+ ms RTT).
#[derive(Clone, Debug)]
pub struct RollbackRing<const CAP: usize, I: Clone + Default> {
    slots: [RingSlot<I>; CAP],
    latest_tick: u32,
    has_any: bool,
    last_server_tick: Option<u32>,
}

impl<const CAP: usize, I: Clone + Default> Default for RollbackRing<CAP, I> {
    fn default() -> Self {
        Self::new()
    }
}

impl<const CAP: usize, I: Clone + Default> RollbackRing<CAP, I> {
    pub fn new() -> Self {
        assert!(CAP > 0, "RollbackRing capacity must be non-zero");
        let slots = core::array::from_fn(|_| RingSlot {
            valid: false,
            tick: 0,
            input: I::default(),
            state: BallSnapshot {
                tick: 0,
                pos: [0.0; 3],
                vel: [0.0; 3],
                spin: [0.0; 3],
            },
        });
        Self {
            slots,
            latest_tick: 0,
            has_any: false,
            last_server_tick: None,
        }
    }

    pub fn clear(&mut self) {
        for s in &mut self.slots {
            s.valid = false;
            s.input = I::default();
        }
        self.latest_tick = 0;
        self.has_any = false;
        self.last_server_tick = None;
    }

    /// Record the `input` applied to reach `tick` and the resulting `state` at `tick`.
    pub fn record(&mut self, tick: u32, input: I, state: BallSnapshot) {
        let idx = (tick as usize) % CAP;
        self.slots[idx] = RingSlot {
            valid: true,
            tick,
            input,
            state,
        };
        if !self.has_any || tick >= self.latest_tick {
            self.latest_tick = tick;
            self.has_any = true;
        }
    }

    /// Read the stored snapshot at `tick`, if still within the ring window.
    pub fn get(&self, tick: u32) -> Option<BallSnapshot> {
        let slot = &self.slots[(tick as usize) % CAP];
        if slot.valid && slot.tick == tick {
            Some(slot.state)
        } else {
            None
        }
    }

    /// Current newest tick stored in the ring.
    pub fn latest_tick(&self) -> Option<u32> {
        self.has_any.then_some(self.latest_tick)
    }

    /// Last applied authoritative server tick, if any.
    pub fn last_server_tick(&self) -> Option<u32> {
        self.last_server_tick
    }

    /// Explicitly update `last_server_tick` (used after external snap/replay).
    pub fn set_last_server_tick(&mut self, tick: Option<u32>) {
        self.last_server_tick = tick;
    }

    /// Reconcile an authoritative `server_snap` at `server_tick` against local prediction history.
    ///
    /// Rejects invalid snapshots (non-finite / out-of-range) and stale snapshots at or before
    /// `last_server_tick`. On mismatch beyond `(pos_eps, vel_eps, spin_eps)`, rewinds `ball` to
    /// `server_snap` and replays every tick `(server_tick + 1)..=latest_tick` via
    /// `replay_fn(&mut ball, tick, &input)`, updating the stored ring states along the way.
    pub fn reconcile(
        &mut self,
        ball: &mut SportsBall,
        server_tick: u32,
        server_snap: BallSnapshot,
        pos_eps: f32,
        vel_eps: f32,
        spin_eps: f32,
        mut replay_fn: impl FnMut(&mut SportsBall, u32, &I),
    ) -> ReconcileResult {
        if !server_snap.is_valid()
            || !pos_eps.is_finite()
            || !vel_eps.is_finite()
            || !spin_eps.is_finite()
            || pos_eps < 0.0
            || vel_eps < 0.0
            || spin_eps < 0.0
        {
            return ReconcileResult::InvalidSnapshot;
        }
        if let Some(last) = self.last_server_tick {
            if server_tick <= last {
                return ReconcileResult::Stale;
            }
        }
        if !self.has_any || server_tick > self.latest_tick {
            return ReconcileResult::OutOfWindow;
        }
        let span = self.latest_tick - server_tick;
        if (span as usize) >= CAP {
            return ReconcileResult::OutOfWindow;
        }
        let slot_idx = (server_tick as usize) % CAP;
        if !self.slots[slot_idx].valid || self.slots[slot_idx].tick != server_tick {
            return ReconcileResult::OutOfWindow;
        }

        if self.slots[slot_idx].state.within(&server_snap, pos_eps, vel_eps, spin_eps) {
            self.last_server_tick = Some(server_tick);
            return ReconcileResult::Matched;
        }

        // Rewind to authoritative server state at server_tick.
        self.slots[slot_idx].state = server_snap;
        ball.apply_snapshot(&server_snap);
        self.last_server_tick = Some(server_tick);

        if span == 0 {
            return ReconcileResult::Corrected {
                final_state: ball.snapshot(self.latest_tick),
            };
        }

        // Deterministically replay every subsequent tick up to latest_tick.
        for t in (server_tick + 1)..=self.latest_tick {
            let idx = (t as usize) % CAP;
            let input = if self.slots[idx].valid && self.slots[idx].tick == t {
                self.slots[idx].input.clone()
            } else {
                I::default()
            };
            replay_fn(ball, t, &input);
            let snap = ball.snapshot(t);
            self.slots[idx] = RingSlot {
                valid: true,
                tick: t,
                input,
                state: snap,
            };
        }

        ReconcileResult::Replayed {
            replayed_ticks: span,
            final_state: ball.snapshot(self.latest_tick),
        }
    }
}

// ── Multi-Ball World Container (for WASM Instance & Tests) ──────────────────

/// Direct deterministic ball strike (used by assisted swings) applied at the start of a tick,
/// recorded in `TickRacketInput` so rollback replay reproduces the hit bit-for-bit.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BallHit {
    pub ball_id: u32,
    pub vel: Vec3,
    pub spin: Vec3,
    /// Normalized elliptical offset on the racket face (`0` = sweet-spot center, `1` = rim) for foley.
    pub sweet_spot_offset: f32,
}

/// Applies at most one direct `BallHit` (the first queued for `ball_id`) on the current tick.
/// Returns `true` if a direct hit applied so swept racket contacts are suppressed on this ball
/// for the remainder of the tick.
fn apply_ball_hits(
    ball_id: u32,
    ball: &mut SportsBall,
    hits: &[BallHit],
    impacts: Option<&mut Vec<ImpactEvent>>,
) -> bool {
    let Some(hit) = hits.iter().find(|h| h.ball_id == ball_id) else {
        return false;
    };
    let v_before = ball.vel;
    ball.vel = [
        flush_subnormal(hit.vel[0]),
        flush_subnormal(hit.vel[1]),
        flush_subnormal(hit.vel[2]),
    ];
    ball.spin = [
        flush_subnormal(hit.spin[0]),
        flush_subnormal(hit.spin[1]),
        flush_subnormal(hit.spin[2]),
    ];
    if let Some(log) = impacts {
        let dv = sub(ball.vel, v_before);
        let dv_mag = safe_len(dv);
        let normal = normalize_or(dv, [0.0, 0.0, 1.0]);
        log.push(ImpactEvent {
            kind: ImpactKind::Racket,
            pos: ball.pos,
            normal,
            speed_in: dv_mag,
            dv_mag,
            sweet_spot_offset: hit.sweet_spot_offset.clamp(0.0, 1.0),
            // Per-ball direct-hit index is always 0 (at most one hit per ball per tick).
            racket_idx: -2,
            vel_after: ball.vel,
            spin_after: ball.spin,
        });
    }
    true
}

/// Per-tick input stored in `SportsWorld`'s rollback ring (records every swept racket swing and
/// direct assisted hit queued for that tick).
#[derive(Clone, Debug, Default)]
pub struct TickRacketInput {
    pub swings: Vec<RacketSwing>,
    pub hits: Vec<BallHit>,
}

impl<const CAP: usize> RollbackRing<CAP, TickRacketInput> {
    /// Shift every stored ball snapshot and racket swing center by whole-cell frame delta `[dx, dy, dz]`.
    pub fn shift_frame(&mut self, delta: [i32; 3]) -> bool {
        let shift_pt = |p: Vec3| -> Option<Vec3> {
            let out = [
                (p[0] as f64 + delta[0] as f64) as f32,
                (p[1] as f64 + delta[1] as f64) as f32,
                (p[2] as f64 + delta[2] as f64) as f32,
            ];
            vec3_finite_bounded(out, MAX_POS_CELLS).then_some(out)
        };
        for slot in &self.slots {
            if !slot.valid {
                continue;
            }
            if shift_pt(slot.state.pos).is_none() {
                return false;
            }
            for sw in &slot.input.swings {
                if shift_pt(sw.prev.center).is_none() || shift_pt(sw.curr.center).is_none() {
                    return false;
                }
            }
        }
        for slot in &mut self.slots {
            if !slot.valid {
                continue;
            }
            slot.state.pos = shift_pt(slot.state.pos).unwrap();
            for sw in &mut slot.input.swings {
                sw.prev.center = shift_pt(sw.prev.center).unwrap();
                sw.curr.center = shift_pt(sw.curr.center).unwrap();
            }
        }
        true
    }
}

struct BallEntry {
    id: u32,
    ball: SportsBall,
    ring: RollbackRing<16, TickRacketInput>,
}

/// Stateful sports simulation container held inside the WASM `Instance`.
pub struct SportsWorld {
    pub tick: u32,
    pub court: Option<Court>,
    pub voxel_surface: CourtSurface,
    /// Whole-cell world origin `[ox, oy, oz]` added back on voxel lookups (`lib.rs`).
    pub world_origin: [i32; 3],
    next_id: u32,
    balls: Vec<BallEntry>,
    pending_rackets: Vec<RacketSwing>,
    replay_rackets: Vec<RacketSwing>,
    pending_hits: Vec<BallHit>,
    replay_hits: Vec<BallHit>,
    /// Reusable buffer for `sports_ball_read` (`[px, py, pz, vx, vy, vz, wx, wy, wz]`).
    pub read_buf: [f32; 9],
    /// Reusable buffer for 40-byte lossless wire snapshot I/O.
    pub snap_buf: [u8; 40],
    /// Packed `ImpactEvent` records from the last `step()` call (`IMPACT_STRIDE` u32 words each).
    impact_words: Vec<u32>,
    impact_count: usize,
    /// Number of real impacts dropped during the last `step()` because `MAX_IMPACTS_PER_STEP` was reached.
    impact_overflow: u32,
}

impl Default for SportsWorld {
    fn default() -> Self {
        Self::new()
    }
}

impl SportsWorld {
    pub fn new() -> Self {
        Self {
            tick: 0,
            court: None,
            voxel_surface: CourtSurface::Hard,
            world_origin: [0, 0, 0],
            next_id: 1,
            balls: Vec::new(),
            pending_rackets: Vec::new(),
            replay_rackets: Vec::new(),
            pending_hits: Vec::new(),
            replay_hits: Vec::new(),
            read_buf: [0.0; 9],
            snap_buf: [0u8; 40],
            impact_words: Vec::new(),
            impact_count: 0,
            impact_overflow: 0,
        }
    }

    pub fn reset(&mut self) {
        self.tick = 0;
        self.next_id = 1;
        self.balls.clear();
        self.pending_rackets.clear();
        self.replay_rackets.clear();
        self.pending_hits.clear();
        self.replay_hits.clear();
        self.impact_words.clear();
        self.impact_count = 0;
        self.impact_overflow = 0;
    }

    /// Set the whole-cell world origin `[ox, oy, oz]` for voxel lookups.
    pub fn set_origin(&mut self, origin: [i32; 3]) {
        self.world_origin = origin;
    }

    pub fn set_court(&mut self, surface: CourtSurface, ground_y: f32, net_z: f32, enabled: bool) -> bool {
        self.set_court_at(surface, 0.0, ground_y, net_z, enabled)
    }

    pub fn set_court_at(
        &mut self,
        surface: CourtSurface,
        net_x: f32,
        ground_y: f32,
        net_z: f32,
        enabled: bool,
    ) -> bool {
        if !net_x.is_finite()
            || !ground_y.is_finite()
            || !net_z.is_finite()
            || net_x.abs() > MAX_POS_CELLS
            || ground_y.abs() > MAX_POS_CELLS
            || net_z.abs() > MAX_POS_CELLS
        {
            return false;
        }
        self.voxel_surface = surface;
        self.court = if enabled {
            Some(Court::regulation_at(surface, net_x, ground_y, net_z))
        } else {
            None
        };
        true
    }

    pub fn spawn(&mut self, pos: Vec3, vel: Vec3, spin: Vec3) -> u32 {
        if !vec3_finite_bounded(pos, MAX_POS_CELLS)
            || !vec3_finite_bounded(vel, MAX_VEL_CELLS)
            || !vec3_finite_bounded(spin, MAX_SPIN_RAD)
        {
            return 0;
        }
        let id = self.next_id;
        self.next_id = self.next_id.wrapping_add(1).max(1);
        let ball = SportsBall::new_tennis(pos, vel, spin);
        let mut ring = RollbackRing::<16, TickRacketInput>::new();
        ring.record(self.tick, TickRacketInput::default(), ball.snapshot(self.tick));
        self.balls.push(BallEntry { id, ball, ring });
        id
    }

    pub fn remove(&mut self, id: u32) -> bool {
        if let Some(i) = self.balls.iter().position(|e| e.id == id) {
            self.balls.swap_remove(i);
            true
        } else {
            false
        }
    }

    pub fn count(&self) -> usize {
        self.balls.len()
    }

    fn validate_swing(swing: &RacketSwing) -> bool {
        if !vec3_finite_bounded(swing.prev.center, MAX_POS_CELLS)
            || !vec3_finite_bounded(swing.curr.center, MAX_POS_CELLS)
            || !quat_finite(swing.prev.quat)
            || !quat_finite(swing.curr.quat)
        {
            return false;
        }
        let max_disp = MAX_VEL_CELLS * TICK_DT;
        let disp2 = len_sq(sub(swing.curr.center, swing.prev.center));
        disp2.is_finite() && disp2 <= max_disp * max_disp
    }

    fn validate_hit(hit: &BallHit) -> bool {
        hit.ball_id != 0
            && vec3_finite_bounded(hit.vel, MAX_VEL_CELLS)
            && vec3_finite_bounded(hit.spin, MAX_SPIN_RAD)
            && hit.sweet_spot_offset.is_finite()
    }

    pub fn queue_racket(&mut self, swing: RacketSwing) -> bool {
        if !Self::validate_swing(&swing) {
            return false;
        }
        self.pending_rackets.push(swing);
        true
    }

    pub fn queue_replay_racket(&mut self, swing: RacketSwing) -> bool {
        if !Self::validate_swing(&swing) {
            return false;
        }
        self.replay_rackets.push(swing);
        true
    }

    /// Queues a direct deterministic velocity/spin strike on ball `hit.ball_id` for the next
    /// `step` tick (recorded in that ball's rollback ring for exact deterministic replay).
    pub fn queue_ball_hit(&mut self, mut hit: BallHit) -> bool {
        if !Self::validate_hit(&hit) || !self.balls.iter().any(|e| e.id == hit.ball_id) {
            return false;
        }
        hit.sweet_spot_offset = hit.sweet_spot_offset.clamp(0.0, 1.0);
        self.pending_hits.push(hit);
        true
    }

    /// Queues a direct deterministic strike on ball `hit.ball_id` for the next single-ball
    /// `replay_ball_step` call without touching `pending_hits`.
    pub fn queue_replay_ball_hit(&mut self, mut hit: BallHit) -> bool {
        if !Self::validate_hit(&hit) || !self.balls.iter().any(|e| e.id == hit.ball_id) {
            return false;
        }
        hit.sweet_spot_offset = hit.sweet_spot_offset.clamp(0.0, 1.0);
        self.replay_hits.push(hit);
        true
    }

    pub fn clear_pending_rackets(&mut self) {
        self.pending_rackets.clear();
        self.pending_hits.clear();
    }

    pub fn clear_replay_rackets(&mut self) {
        self.replay_rackets.clear();
        self.replay_hits.clear();
    }

    fn push_impact_record(&mut self, ball_id: u32, tick: u32, ev: &ImpactEvent) {
        if self.impact_count >= MAX_IMPACTS_PER_STEP {
            self.impact_overflow = self.impact_overflow.saturating_add(1);
            return;
        }
        self.impact_words.extend_from_slice(&[
            ball_id,
            tick,
            ev.kind as u32,
            ev.racket_idx as u32,
            ev.pos[0].to_bits(),
            ev.pos[1].to_bits(),
            ev.pos[2].to_bits(),
            ev.normal[0].to_bits(),
            ev.normal[1].to_bits(),
            ev.normal[2].to_bits(),
            ev.speed_in.to_bits(),
            ev.dv_mag.to_bits(),
            ev.sweet_spot_offset.to_bits(),
            ev.vel_after[0].to_bits(),
            ev.vel_after[1].to_bits(),
            ev.vel_after[2].to_bits(),
            ev.spin_after[0].to_bits(),
            ev.spin_after[1].to_bits(),
            ev.spin_after[2].to_bits(),
            0,
        ]);
        self.impact_count += 1;
    }

    pub fn impacts_ptr(&self) -> *const u32 {
        if self.impact_count == 0 {
            core::ptr::null()
        } else {
            self.impact_words.as_ptr()
        }
    }

    pub fn impacts_count(&self) -> usize {
        self.impact_count
    }

    pub fn impacts_dropped(&self) -> u32 {
        self.impact_overflow
    }

    pub fn step(&mut self, ticks: u32, use_voxels: bool, mut solid: impl FnMut([i32; 3]) -> bool) -> u32 {
        self.impact_words.clear();
        self.impact_count = 0;
        self.impact_overflow = 0;
        if ticks == 0 {
            return self.tick;
        }
        let ticks = ticks.min(MAX_STEP_TICKS);
        let first_rackets = core::mem::take(&mut self.pending_rackets);
        let first_hits = core::mem::take(&mut self.pending_hits);
        let mut tick_impacts: Vec<ImpactEvent> = Vec::new();
        for step_i in 0..ticks {
            self.tick = self.tick.wrapping_add(1);
            let rackets: &[RacketSwing] = if step_i == 0 {
                &first_rackets
            } else {
                &[]
            };
            let hits: &[BallHit] = if step_i == 0 {
                &first_hits
            } else {
                &[]
            };
            let court = self.court;
            let surf = self.voxel_surface;
            let cur_tick = self.tick;
            for bi in 0..self.balls.len() {
                tick_impacts.clear();
                let ball_id = self.balls[bi].id;
                let direct_hit = apply_ball_hits(ball_id, &mut self.balls[bi].ball, hits, Some(&mut tick_impacts));
                let tick_rackets: &[RacketSwing] = if direct_hit { &[] } else { rackets };
                step_ball_tick(
                    &mut self.balls[bi].ball,
                    court.as_ref(),
                    tick_rackets,
                    surf,
                    &mut solid,
                    use_voxels,
                    Some(&mut tick_impacts),
                );
                let ball_hits: Vec<BallHit> = if direct_hit {
                    hits.iter().copied().find(|h| h.ball_id == ball_id).into_iter().collect()
                } else {
                    Vec::new()
                };
                let input = TickRacketInput {
                    swings: if tick_rackets.is_empty() {
                        Vec::new()
                    } else {
                        tick_rackets.to_vec()
                    },
                    hits: ball_hits,
                };
                let snap = self.balls[bi].ball.snapshot(cur_tick);
                self.balls[bi].ring.record(cur_tick, input, snap);
                for ev in &tick_impacts {
                    self.push_impact_record(ball_id, cur_tick, ev);
                }
            }
        }
        self.tick
    }

    /// Snaps a single ball `id` to `(pos, vel, spin)` and resets only its rollback ring at `snap_tick`,
    /// without resetting `self.tick`, `self.pending_rackets`, or any other ball in the world.
    /// Rejects `snap_tick > self.tick` so a ball's ring can never jump ahead of `SportsWorld::tick`.
    pub fn snap_ball(
        &mut self,
        id: u32,
        snap_tick: u32,
        pos: Vec3,
        vel: Vec3,
        spin: Vec3,
        mark_server_tick: bool,
    ) -> bool {
        if snap_tick > self.tick
            || !vec3_finite_bounded(pos, MAX_POS_CELLS)
            || !vec3_finite_bounded(vel, MAX_VEL_CELLS)
            || !vec3_finite_bounded(spin, MAX_SPIN_RAD)
        {
            return false;
        }
        let Some(entry) = self.balls.iter_mut().find(|e| e.id == id) else {
            return false;
        };
        entry.ball.pos = pos;
        entry.ball.vel = vel;
        entry.ball.spin = spin;
        entry.ring.clear();
        entry.ring.record(snap_tick, TickRacketInput::default(), entry.ball.snapshot(snap_tick));
        if mark_server_tick {
            entry.ring.set_last_server_tick(Some(snap_tick));
        }
        true
    }

    /// Replays a single tick on ball `id` only using `self.replay_rackets` and `self.replay_hits`
    /// (both consumed), recording into `id`'s ring at `record_tick` without advancing `self.tick`
    /// or touching other balls. Rejects `record_tick > self.tick` so replay can never leave the
    /// ring ahead of `SportsWorld::tick`.
    pub fn replay_ball_step(
        &mut self,
        id: u32,
        record_tick: u32,
        use_voxels: bool,
        mut solid: impl FnMut([i32; 3]) -> bool,
    ) -> bool {
        let rackets = core::mem::take(&mut self.replay_rackets);
        let hits = core::mem::take(&mut self.replay_hits);
        if record_tick > self.tick {
            return false;
        }
        let court = self.court;
        let surf = self.voxel_surface;
        let Some(entry) = self.balls.iter_mut().find(|e| e.id == id) else {
            return false;
        };
        let ball_hits: Vec<BallHit> = hits.into_iter().find(|h| h.ball_id == id).into_iter().collect();
        let direct_hit = apply_ball_hits(id, &mut entry.ball, &ball_hits, None);
        let tick_rackets: &[RacketSwing] = if direct_hit { &[] } else { &rackets };
        step_ball_tick(&mut entry.ball, court.as_ref(), tick_rackets, surf, &mut solid, use_voxels, None);
        let snap = entry.ball.snapshot(record_tick);
        let input = TickRacketInput {
            swings: if direct_hit { Vec::new() } else { rackets },
            hits: ball_hits,
        };
        entry.ring.record(record_tick, input, snap);
        true
    }

    /// Shifts ball `id` and every entry in its rollback ring by whole-cell frame delta `[dx, dy, dz]`.
    pub fn shift_ball_frame(&mut self, id: u32, delta: [i32; 3]) -> bool {
        let Some(entry) = self.balls.iter_mut().find(|e| e.id == id) else {
            return false;
        };
        let new_pos = [
            (entry.ball.pos[0] as f64 + delta[0] as f64) as f32,
            (entry.ball.pos[1] as f64 + delta[1] as f64) as f32,
            (entry.ball.pos[2] as f64 + delta[2] as f64) as f32,
        ];
        if !vec3_finite_bounded(new_pos, MAX_POS_CELLS) {
            return false;
        }
        if !entry.ring.shift_frame(delta) {
            return false;
        }
        entry.ball.pos = new_pos;
        true
    }

    pub fn read_ball(&mut self, id: u32) -> Option<*const f32> {
        let entry = self.balls.iter().find(|e| e.id == id)?;
        self.read_buf = [
            entry.ball.pos[0],
            entry.ball.pos[1],
            entry.ball.pos[2],
            entry.ball.vel[0],
            entry.ball.vel[1],
            entry.ball.vel[2],
            entry.ball.spin[0],
            entry.ball.spin[1],
            entry.ball.spin[2],
        ];
        Some(self.read_buf.as_ptr())
    }

    /// Reads ball `id`'s stored rollback-ring snapshot at `tick` into `read_buf`, or `None` if absent.
    pub fn read_ball_ring(&mut self, id: u32, tick: u32) -> Option<*const f32> {
        let entry = self.balls.iter().find(|e| e.id == id)?;
        let snap = entry.ring.get(tick)?;
        self.read_buf = [
            snap.pos[0],
            snap.pos[1],
            snap.pos[2],
            snap.vel[0],
            snap.vel[1],
            snap.vel[2],
            snap.spin[0],
            snap.spin[1],
            snap.spin[2],
        ];
        Some(self.read_buf.as_ptr())
    }

    pub fn write_snapshot(&mut self, id: u32) -> Option<*const u8> {
        let entry = self.balls.iter().find(|e| e.id == id)?;
        let snap = entry.ball.snapshot(self.tick);
        self.snap_buf = snap.to_bytes();
        Some(self.snap_buf.as_ptr())
    }

    pub fn rollback_from_buf(&mut self, id: u32, use_voxels: bool, mut solid: impl FnMut([i32; 3]) -> bool) -> i32 {
        let server_snap = BallSnapshot::from_bytes(self.snap_buf);
        if !server_snap.is_valid() {
            return ROLLBACK_INVALID_SNAPSHOT;
        }
        let court = self.court;
        let surf = self.voxel_surface;
        let Some(entry) = self.balls.iter_mut().find(|e| e.id == id) else {
            return ROLLBACK_OUT_OF_WINDOW;
        };
        let ball_id = entry.id;
        let res = entry.ring.reconcile(
            &mut entry.ball,
            server_snap.tick,
            server_snap,
            1e-3,
            5e-2,
            5e-2,
            |b, _t, inp| {
                let direct_hit = apply_ball_hits(ball_id, b, &inp.hits, None);
                let tick_rackets: &[RacketSwing] = if direct_hit { &[] } else { &inp.swings };
                step_ball_tick(b, court.as_ref(), tick_rackets, surf, &mut solid, use_voxels, None);
            },
        );
        match res {
            ReconcileResult::Matched => ROLLBACK_MATCHED,
            ReconcileResult::Corrected { .. } => ROLLBACK_CORRECTED,
            ReconcileResult::Replayed { replayed_ticks, .. } => replayed_ticks as i32,
            ReconcileResult::OutOfWindow => ROLLBACK_OUT_OF_WINDOW,
            ReconcileResult::InvalidSnapshot => ROLLBACK_INVALID_SNAPSHOT,
            ReconcileResult::Stale => ROLLBACK_STALE,
        }
    }
}

// ── Tests ───────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// Deterministic SplitMix64 PRNG for repeatable stress tests.
    struct Rng(u64);
    impl Rng {
        fn next_u64(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        }
        fn f32(&mut self) -> f32 {
            ((self.next_u64() >> 40) as f32) * (1.0 / ((1u32 << 24) as f32))
        }
        fn range(&mut self, lo: f32, hi: f32) -> f32 {
            lo + (hi - lo) * self.f32()
        }
    }

    /// 1. Zero-tunneling stress test:
    ///    1,000 randomized 200+ km/h (55.6+ m/s = 556+ cells/s) serves fired at:
    ///    (a) a 1-cell-thick voxel wall, and
    ///    (b) a thin moving & rotating elliptic racket (`half_thick = 0.08 cells`).
    ///    Assert 0 / 1,000 tunnels in both cases.
    #[test]
    fn zero_tunneling_200kmh_voxel_wall_and_moving_racket() {
        let mut rng = Rng(0x1660_7E11_5E4E);
        let speed_200 = kmh_to_cells_per_s(200.0); // 555.56 cells/s

        // (a) 1,000 serves vs 1-cell-thick voxel wall at iz == 10 (z in [10.0, 11.0]).
        let mut wall_tunnels = 0usize;
        for _ in 0..1000 {
            let speed = speed_200 * rng.range(1.0, 1.25); // 200..250 km/h
            let vx = rng.range(-60.0, 60.0);
            let vy = rng.range(-40.0, 40.0);
            let vz = (speed * speed - vx * vx - vy * vy).sqrt();
            let start_z = rng.range(2.0, 8.5);
            let mut ball = SportsBall::new_tennis(
                [rng.range(-5.0, 5.0), rng.range(6.0, 18.0), start_z],
                [vx, vy, vz],
                [rng.range(-300.0, 300.0), rng.range(-200.0, 200.0), rng.range(-200.0, 200.0)],
            );

            let mut tunneled = false;
            for _ in 0..8 {
                step_ball_tick(
                    &mut ball,
                    None,
                    &[],
                    CourtSurface::Hard,
                    |[ix, iy, iz]| iz == 10 && ix >= -30 && ix <= 30 && iy >= 0 && iy <= 40,
                    true,
                    None,
                );
                if ball.pos[2] > 10.0 {
                    tunneled = true;
                    break;
                }
            }
            if tunneled {
                wall_tunnels += 1;
            }
        }
        assert_eq!(wall_tunnels, 0, "expected 0/1000 tunnels through 1-cell voxel wall");

        // (b) 1,000 serves vs thin moving & rotating racket (`half_thick = 0.08` cells).
        let mut racket_tunnels = 0usize;
        for _ in 0..1000 {
            let speed = speed_200 * rng.range(1.0, 1.25); // 200..250 km/h
            // Aim ball through a random point inside the central 75% of the racket ellipse.
            let target_x = rng.range(-0.9, 0.9);
            let target_y = 10.0 + rng.range(-0.7, 0.7);
            // Randomize starting phase so impact lands anywhere inside the tick & substeps.
            let dt_to_hit = rng.range(0.0005, TICK_DT * 0.85);
            let vz = speed;
            let start_z = -vz * dt_to_hit;
            let mut ball = SportsBall::new_tennis(
                [target_x, target_y, start_z],
                [rng.range(-10.0, 10.0), rng.range(-10.0, 10.0), vz],
                [rng.range(-200.0, 200.0), 0.0, 0.0],
            );

            // Moving & slightly rotating racket sweeping toward the ball along -Z.
            let rz_vel = rng.range(-220.0, -40.0); // 14..79 km/h swing toward incoming serve
            let r_start_z = -rz_vel * dt_to_hit;
            let r_end_z = r_start_z + rz_vel * TICK_DT;
            let tilt_x0 = rng.range(-0.12, 0.12);
            let tilt_y0 = rng.range(-0.12, 0.12);
            let tilt_x1 = tilt_x0 + rng.range(-0.08, 0.08);
            let tilt_y1 = tilt_y0 + rng.range(-0.08, 0.08);

            let prev = RacketPose::from_normal([0.0, 10.0, r_start_z], [tilt_x0, tilt_y0, -1.0], [0.0, 1.0, 0.0]);
            let curr = RacketPose::from_normal([0.0, 10.0, r_end_z], [tilt_x1, tilt_y1, -1.0], [0.0, 1.0, 0.0]);
            let swing = RacketSwing::new(prev, curr);

            let mut impacts = Vec::new();
            step_ball_tick(
                &mut ball,
                None,
                &[swing],
                CourtSurface::Hard,
                |_| false,
                false,
                Some(&mut impacts),
            );

            let hit_racket = impacts.iter().any(|e| e.kind == ImpactKind::Racket);
            if !hit_racket || ball.vel[2] >= 0.0 {
                racket_tunnels += 1;
            }
        }
        assert_eq!(racket_tunnels, 0, "expected 0/1000 tunnels through thin moving racket");
    }

    /// 2. Coplanar voxel seam welding test:
    ///    100 low-angle skimming bounces across a flat 10 cm voxel court — assert zero phantom
    ///    vertical-seam deflections (every bounce normal == `[0, 1, 0]`).
    #[test]
    fn coplanar_voxel_seam_welding_flat_court() {
        let mut rng = Rng(0xC091_A4A2);
        let mut total_bounces = 0usize;

        for _ in 0..100 {
            let x0 = rng.range(-20.0, 20.0);
            let z0 = rng.range(-20.0, 20.0);
            let y0 = 1.0 + BallSpec::TENNIS.radius + rng.range(0.02, 0.6);
            // Low-angle skimming shot (shallow downward angle, fast horizontal sweep across many seams).
            let vx = rng.range(180.0, 420.0);
            let vz = rng.range(-250.0, 250.0);
            let vy = rng.range(-35.0, -8.0);
            let mut ball = SportsBall::new_tennis([x0, y0, z0], [vx, vy, vz], [0.0, 0.0, rng.range(-200.0, 200.0)]);

            let mut impacts = Vec::new();
            for _ in 0..60 {
                step_ball_tick(
                    &mut ball,
                    None,
                    &[],
                    CourtSurface::Hard,
                    |[_ix, iy, _iz]| iy <= 0, // Infinite flat 10 cm voxel court with top at y = 1.0
                    true,
                    Some(&mut impacts),
                );
            }

            assert!(!impacts.is_empty(), "expected at least one bounce per skimming shot");
            for ev in &impacts {
                assert_eq!(ev.kind, ImpactKind::Voxel);
                assert_eq!(
                    ev.normal,
                    [0.0, 1.0, 0.0],
                    "phantom seam normal {:?} at pos {:?}",
                    ev.normal,
                    ev.pos
                );
            }
            total_bounces += impacts.len();
        }
        assert!(total_bounces >= 100);
    }

    /// 3. Magnus aerodynamics test:
    ///    Identical launch speed with heavy topspin (+350 rad/s) vs flat (0) vs backspin (-350 rad/s).
    ///    Verify topspin lands significantly shorter/steeper and backspin carries significantly further.
    #[test]
    fn magnus_aerodynamics_topspin_vs_flat_vs_backspin() {
        let simulate_landing = |spin_z: f32| -> (f32, f32, f32) {
            // Launch a tennis groundstroke along +X from y = 12 cells (1.2 m) at ~26 m/s (260 cells/s).
            // Moving in +X: topspin has spin = (0, 0, -omega) so omega x v points -Y (downward);
            // backspin has spin = (0, 0, +omega) so omega x v points +Y (upward).
            let mut ball = SportsBall::new_tennis([0.0, 12.0, 0.0], [260.0, 25.0, 0.0], [0.0, 0.0, spin_z]);
            let court = Court::plane_only(CourtSurface::Hard, 0.0);
            let mut impacts = Vec::new();
            for _ in 0..600 {
                let pre_vx = ball.vel[0];
                step_ball_tick(&mut ball, Some(&court), &[], CourtSurface::Hard, |_| false, false, Some(&mut impacts));
                if let Some(first) = impacts.first() {
                    let landing_x = first.pos[0];
                    // Pre-bounce entry steepness: downward impact speed / incoming horizontal speed.
                    let steepness = first.speed_in / pre_vx.abs().max(1.0);
                    return (landing_x, steepness, first.speed_in);
                }
            }
            panic!("ball never landed");
        };

        let (x_top, steep_top, vy_top) = simulate_landing(-350.0); // heavy topspin (350 rad/s)
        let (x_flat, steep_flat, vy_flat) = simulate_landing(0.0); // flat
        let (x_back, _steep_back, vy_back) = simulate_landing(350.0); // heavy backspin (350 rad/s)

        assert!(
            x_top + 20.0 < x_flat,
            "topspin ({x_top:.1}) should land significantly shorter than flat ({x_flat:.1})"
        );
        assert!(
            x_back > x_flat + 30.0,
            "backspin ({x_back:.1}) should carry significantly further than flat ({x_flat:.1})"
        );
        assert!(
            steep_top > steep_flat,
            "topspin ({steep_top:.3}) should enter steeper than flat ({steep_flat:.3})"
        );
        assert!(
            vy_top > vy_flat && vy_flat > vy_back,
            "downward impact speed should order topspin ({vy_top:.1}) > flat ({vy_flat:.1}) > backspin ({vy_back:.1})"
        );
    }

    /// 4. Cross / Brody slip-to-roll bounce test:
    ///    Verify topspin kicks forward faster on grass than clay, topspin kicks faster than flat,
    ///    and high-spin backspin slows/checks hard on clay.
    #[test]
    fn slip_to_roll_bounce_grass_vs_clay_and_backspin_bite() {
        // Topspin rally shot hitting grass vs clay.
        let bounce_on = |surface: CourtSurface, vel: Vec3, spin: Vec3| -> SportsBall {
            let mut ball = SportsBall::new_tennis([0.0, BallSpec::TENNIS.radius + 0.01, 0.0], vel, spin);
            let (e_n, mu) = surface.params();
            apply_slip_to_roll_impulse(&mut ball, [0.0, 1.0, 0.0], [0.0; 3], e_n, mu);
            ball
        };

        let rally_v = [250.0, -70.0, 0.0]; // 25 m/s forward, 7 m/s downward
        let topspin = [0.0, 0.0, -250.0];  // ~2,387 RPM topspin

        let grass_top = bounce_on(CourtSurface::Grass, rally_v, topspin);
        let clay_top = bounce_on(CourtSurface::Clay, rally_v, topspin);
        let clay_flat = bounce_on(CourtSurface::Clay, rally_v, [0.0, 0.0, 0.0]);

        assert!(
            grass_top.vel[0] > clay_top.vel[0] + 10.0,
            "topspin should retain higher forward speed on grass ({:.1}) than clay ({:.1})",
            grass_top.vel[0],
            clay_top.vel[0]
        );
        assert!(
            grass_top.vel[1] < clay_top.vel[1],
            "grass bounce should stay lower ({:.1}) than clay ({:.1})",
            grass_top.vel[1],
            clay_top.vel[1]
        );
        assert!(
            clay_top.vel[0] > clay_flat.vel[0] + 25.0,
            "topspin ({:.1}) should kick forward faster than flat ({:.1}) on clay",
            clay_top.vel[0],
            clay_flat.vel[0]
        );

        // High-spin backspin drop shot checking/biting hard on clay.
        let drop_v = [100.0, -80.0, 0.0]; // 10 m/s forward, 8 m/s downward
        let heavy_backspin = [0.0, 0.0, 420.0]; // ~4,010 RPM backspin
        let clay_back = bounce_on(CourtSurface::Clay, drop_v, heavy_backspin);
        let grass_back = bounce_on(CourtSurface::Grass, drop_v, heavy_backspin);

        assert!(
            clay_back.vel[0] < 10.0,
            "heavy backspin on clay should check/bite dramatically (got vx = {:.1} cells/s)",
            clay_back.vel[0]
        );
        assert!(
            clay_back.vel[0] < grass_back.vel[0] - 25.0,
            "backspin should check much harder on clay ({:.1}) than grass ({:.1})",
            clay_back.vel[0],
            grass_back.vel[0]
        );
    }

    /// 5. Racket brushing topspin test:
    ///    Upward-brushing racket swing imparts > 200 rad/s topspin to an incoming flat ball,
    ///    and sweet-spot center returns higher speed than off-center rim contact.
    #[test]
    fn racket_brushing_imparts_topspin_and_sweet_spot_profile() {
        // Incoming flat ball traveling in -X at 15 m/s (`-150 cells/s`).
        let mut ball = SportsBall::new_tennis([1.5, 10.0, 0.0], [-150.0, 0.0, 0.0], [0.0, 0.0, 0.0]);
        // Racket swings forward (+X at 20 m/s) and upward (+Y at 20 m/s) across the tick.
        let prev = RacketPose::from_normal([0.0, 9.2, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]);
        let curr = RacketPose::from_normal(
            [200.0 * TICK_DT, 9.2 + 200.0 * TICK_DT, 0.0],
            [1.0, 0.0, 0.0],
            [0.0, 1.0, 0.0],
        );
        let swing = RacketSwing::new(prev, curr);
        let mut impacts = Vec::new();
        step_ball_tick(&mut ball, None, &[swing], CourtSurface::Hard, |_| false, false, Some(&mut impacts));

        assert!(impacts.iter().any(|e| e.kind == ImpactKind::Racket), "expected racket impact");
        assert!(ball.vel[0] > 200.0, "ball should be driven forward along +X (got {:.1})", ball.vel[0]);
        // Moving in +X, topspin is negative Z angular velocity.
        let topspin_rad_s = -ball.spin[2];
        assert!(
            topspin_rad_s > 200.0,
            "expected > 200 rad/s topspin from upward-brushing swing, got {:.1} rad/s ({:.0} RPM)",
            topspin_rad_s,
            rad_s_to_rpm(topspin_rad_s)
        );

        // Sweet-spot vs rim restitution check.
        let mut center_ball = SportsBall::new_tennis([0.8, 10.0, 0.0], [-200.0, 0.0, 0.0], [0.0; 3]);
        let mut rim_ball = SportsBall::new_tennis([0.8, 11.15, 0.0], [-200.0, 0.0, 0.0], [0.0; 3]);
        let static_racket = RacketSwing::new(
            RacketPose::from_normal([0.0, 10.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
            RacketPose::from_normal([0.0, 10.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]),
        );
        step_ball_tick(&mut center_ball, None, &[static_racket], CourtSurface::Hard, |_| false, false, None);
        step_ball_tick(&mut rim_ball, None, &[static_racket], CourtSurface::Hard, |_| false, false, None);
        assert!(
            center_ball.vel[0] > rim_ball.vel[0] + 25.0,
            "sweet-spot return ({:.1}) should exceed rim return ({:.1})",
            center_ball.vel[0],
            rim_ball.vel[0]
        );
    }

    /// 6. Net tape & compliant mesh test:
    ///    Verify a low shot into the net mesh loses energy and drops in front of the net,
    ///    and a 40-byte lossless wire snapshot round-trips bit-for-bit.
    #[test]
    fn net_mesh_damping_and_snapshot_40_byte_roundtrip() {
        let court = Court::regulation(CourtSurface::Hard, 0.0, 0.0);
        let mut ball = SportsBall::new_tennis([0.0, 4.0, -5.0], [0.0, 0.0, 500.0], [200.0, 0.0, 0.0]);
        let mut impacts = Vec::new();
        for _ in 0..6 {
            step_ball_tick(&mut ball, Some(&court), &[], CourtSurface::Hard, |_| false, false, Some(&mut impacts));
        }
        assert!(impacts.iter().any(|e| e.kind == ImpactKind::NetMesh), "expected net mesh impact");
        assert!(ball.pos[2] < 0.0, "ball should not pass through net mesh");
        assert!(len(ball.vel) < 120.0, "compliant net mesh should heavily damp a 500 cells/s shot (got {:.1})", len(ball.vel));

        // 40-byte lossless wire encoding roundtrip.
        let snap = BallSnapshot {
            tick: 123_456,
            pos: [12_345.678, 98.765, -43_210.125],
            vel: [555.56, -123.45, 0.0125],
            spin: [-380.25, 42.5, 310.75],
        };
        let bytes = snap.to_bytes();
        assert_eq!(bytes.len(), BallSnapshot::WIRE_BYTES);
        assert_eq!(bytes.len(), 40);
        let decoded = BallSnapshot::from_bytes(bytes);
        assert_eq!(decoded, snap, "40-byte lossless snapshot must round-trip bit-for-bit");
    }

    /// 7. Rollback convergence test:
    ///    Simulate 100 ms RTT (12 ticks at 120 Hz) with a client-predicted hit vs server-confirmed
    ///    correction — verify deterministic convergence to the exact server trajectory (both for
    ///    in-memory snapshots and 40-byte wire snapshots).
    #[test]
    fn rollback_100ms_rtt_deterministic_convergence() {
        let court = Court::regulation(CourtSurface::Clay, 0.0, 0.0);
        let initial = SportsBall::new_tennis([0.0, 12.0, -25.0], [15.0, 35.0, 320.0], [-220.0, 0.0, 0.0]);

        // Authoritative server: opponent hits the ball slightly differently at tick 2.
        let server_swing = RacketSwing::new(
            RacketPose::from_normal([0.0, 12.5, -19.0], [0.0, 0.1, -1.0], [0.0, 1.0, 0.0]),
            RacketPose::from_normal([0.0, 13.0, -20.5], [0.0, 0.15, -1.0], [0.0, 1.0, 0.0]),
        );
        // Client mispredicted no racket at tick 2 (or wrong timing), then swung its own racket at tick 9.
        let client_tick9_swing = RacketSwing::new(
            RacketPose::from_normal([0.5, 11.0, -40.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
            RacketPose::from_normal([0.5, 11.8, -38.5], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
        );

        let mut server_ball = initial;
        let mut client_ball = initial;
        let mut ring = RollbackRing::<16, Option<RacketSwing>>::new();
        ring.record(0, None, client_ball.snapshot(0));

        let mut server_snap_tick2 = None;

        // Run 14 ticks (server_tick = 2 arrives at client tick 14 => 12 ticks = 100 ms RTT!).
        for tick in 1..=14u32 {
            let srv_input = if tick == 2 {
                Some(server_swing)
            } else if tick == 9 {
                Some(client_tick9_swing)
            } else {
                None
            };
            let cli_input = if tick == 9 { Some(client_tick9_swing) } else { None };

            let srv_slice: &[RacketSwing] = srv_input.as_ref().map_or(&[], core::slice::from_ref);
            let cli_slice: &[RacketSwing] = cli_input.as_ref().map_or(&[], core::slice::from_ref);

            step_ball_tick(&mut server_ball, Some(&court), srv_slice, CourtSurface::Clay, |_| false, false, None);
            if tick == 2 {
                server_snap_tick2 = Some(server_ball.snapshot(2));
            }

            step_ball_tick(&mut client_ball, Some(&court), cli_slice, CourtSurface::Clay, |_| false, false, None);
            ring.record(tick, cli_input, client_ball.snapshot(tick));
        }

        // Before rollback, client and server have diverged wildly.
        let pre_err = len(sub(client_ball.pos, server_ball.pos));
        assert!(pre_err > 20.0, "expected large divergence before rollback (got {pre_err:.2})");

        // Reconcile with exact server snapshot from 12 ticks ago (100 ms RTT).
        let snap2 = server_snap_tick2.unwrap();
        let mut ring_wire = ring.clone();
        let mut client_wire = client_ball;

        let res = ring.reconcile(&mut client_ball, 2, snap2, 1e-4, 1e-4, 1e-4, |b, _t, inp| {
            let slice: &[RacketSwing] = inp.as_ref().map_or(&[], core::slice::from_ref);
            step_ball_tick(b, Some(&court), slice, CourtSurface::Clay, |_| false, false, None);
        });

        match res {
            ReconcileResult::Replayed { replayed_ticks, final_state } => {
                assert_eq!(replayed_ticks, 12);
                assert_eq!(final_state.pos, server_ball.pos, "expected bit-exact pos convergence");
                assert_eq!(final_state.vel, server_ball.vel, "expected bit-exact vel convergence");
                assert_eq!(final_state.spin, server_ball.spin, "expected bit-exact spin convergence");
            }
            other => panic!("expected Replayed(12), got {other:?}"),
        }

        // Reconcile via 40-byte lossless wire round-trip and confirm bit-exact convergence.
        let wire_snap2 = BallSnapshot::from_bytes(snap2.to_bytes());
        let wire_res = ring_wire.reconcile(&mut client_wire, 2, wire_snap2, 1e-3, 1e-2, 1e-2, |b, _t, inp| {
            let slice: &[RacketSwing] = inp.as_ref().map_or(&[], core::slice::from_ref);
            step_ball_tick(b, Some(&court), slice, CourtSurface::Clay, |_| false, false, None);
        });
        assert!(matches!(wire_res, ReconcileResult::Replayed { replayed_ticks: 12, .. }));
        assert_eq!(client_wire.pos, server_ball.pos, "40-byte wire rollback must converge bit-for-bit on pos");
        assert_eq!(client_wire.vel, server_ball.vel, "40-byte wire rollback must converge bit-for-bit on vel");
        assert_eq!(client_wire.spin, server_ball.spin, "40-byte wire rollback must converge bit-for-bit on spin");
    }

    /// 8. Performance benchmark test:
    ///    Stepping 20 active tennis balls for 1 full second (120 ticks = 480 substeps each)
    ///    takes < 0.5 ms total in release mode.
    #[test]
    fn perf_20_active_balls_1s_under_half_ms() {
        let court = Court::regulation(CourtSurface::Hard, 0.0, 0.0);
        let balls: Vec<SportsBall> = (0..20)
            .map(|i| {
                let f = i as f32;
                SportsBall::new_tennis(
                    [-30.0 + f * 3.0, 15.0 + (f % 4.0) * 2.0, -80.0 + (f % 5.0) * 10.0],
                    [20.0 + f * 4.0, 30.0 + (f % 3.0) * 15.0, 320.0 + f * 8.0],
                    [-260.0 + f * 15.0, 20.0, 15.0],
                )
            })
            .collect();

        // Warmup run so branch predictors and caches are hot.
        let mut warm = balls.clone();
        for _ in 0..10 {
            for b in &mut warm {
                step_ball_tick(b, Some(&court), &[], CourtSurface::Hard, |_| false, false, None);
            }
        }

        // Best of 5 runs from the same initial ball state, as melee.rs and nav/mod.rs time theirs:
        // one sample judged alone flakes when `cargo test --release` saturates every core (#374).
        let mut elapsed_ms = f64::INFINITY;
        let mut last_balls = Vec::new();
        for _ in 0..5 {
            let mut run = balls.clone();
            let start = std::time::Instant::now();
            for _ in 0..TICK_HZ {
                for b in &mut run {
                    step_ball_tick(b, Some(&court), &[], CourtSurface::Hard, |_| false, false, None);
                }
            }
            elapsed_ms = elapsed_ms.min(start.elapsed().as_secs_f64() * 1000.0);
            last_balls = run;
        }

        // Prevent dead-code elimination.
        let checksum: f32 = last_balls.iter().map(|b| b.pos[0] + b.pos[1] + b.pos[2]).sum();
        assert!(checksum.is_finite());
        eprintln!("[sports perf] 20 active balls x 1s (120 ticks / 480 substeps), best of 5: {elapsed_ms:.4} ms");

        // Enforce strict < 0.5 ms budget under release optimization (`!cfg!(debug_assertions)`).
        if !cfg!(debug_assertions) {
            assert!(
                elapsed_ms < 0.5,
                "20 balls x 1s (120 ticks / 480 substeps) best of 5 took {elapsed_ms:.3} ms (budget < 0.5 ms)"
            );
        }
    }

    /// 9. SportsWorld container lifecycle (spawn, swing, step, 40-byte snapshot, rollback, remove).
    #[test]
    fn sports_world_api_lifecycle() {
        let mut w = SportsWorld::new();
        w.set_court(CourtSurface::Grass, 0.0, 0.0, true);
        let id = w.spawn([0.0, 12.0, -10.0], [0.0, 10.0, 250.0], [-200.0, 0.0, 0.0]);
        assert_eq!(w.count(), 1);
        assert!(w.read_ball(id).is_some());

        let tick2 = w.step(2, false, |_| false);
        assert_eq!(tick2, 2);
        assert!(w.write_snapshot(id).is_some());
        let snap_at_2 = w.snap_buf;

        let tick3 = w.step(1, false, |_| false);
        assert_eq!(tick3, 3);
        assert!(w.write_snapshot(id).is_some());
        let snap_at_3 = w.snap_buf;

        let tick5 = w.step(2, false, |_| false);
        assert_eq!(tick5, 5);
        // Reconciling with exact 40-byte snapshot from tick 2 should match cleanly.
        w.snap_buf = snap_at_2;
        assert_eq!(w.rollback_from_buf(id, false, |_| false), ROLLBACK_MATCHED);
        // Re-applying tick 2 (<= last_server_tick) must be ignored as stale.
        assert_eq!(w.rollback_from_buf(id, false, |_| false), ROLLBACK_STALE);

        // Mutate server state at tick 3 and confirm rollback replays 2 ticks forward to tick 5.
        let mut mutated = BallSnapshot::from_bytes(snap_at_3);
        mutated.pos[1] += 0.5;
        w.snap_buf = mutated.to_bytes();
        assert_eq!(w.rollback_from_buf(id, false, |_| false), 2);

        assert!(w.remove(id));
        assert_eq!(w.count(), 0);
    }

    /// 10. FFI input validation (#317): non-finite or out-of-range inputs are rejected cleanly
    ///     at set_court, spawn, queue_racket, and rollback_from_buf without poisoning state.
    #[test]
    fn ffi_input_validation_rejects_non_finite_and_out_of_range() {
        let mut w = SportsWorld::new();
        assert!(w.set_court_at(CourtSurface::Hard, 0.0, 0.0, 0.0, true));
        let good_court = w.court;

        // Bad court inputs must be rejected and leave the previous court untouched.
        assert!(!w.set_court_at(CourtSurface::Clay, f32::NAN, 0.0, 0.0, true));
        assert!(!w.set_court_at(CourtSurface::Clay, 0.0, f32::INFINITY, 0.0, true));
        assert!(!w.set_court_at(CourtSurface::Clay, 0.0, 0.0, MAX_POS_CELLS * 2.0, true));
        assert_eq!(w.court, good_court);

        // Bad spawns return 0 and add no balls.
        assert_eq!(w.spawn([f32::NAN, 10.0, 0.0], [0.0; 3], [0.0; 3]), 0);
        assert_eq!(w.spawn([0.0, 10.0, 0.0], [f32::INFINITY, 0.0, 0.0], [0.0; 3]), 0);
        assert_eq!(w.spawn([0.0, 10.0, 0.0], [0.0; 3], [0.0, MAX_SPIN_RAD * 2.0, 0.0]), 0);
        assert_eq!(w.spawn([MAX_POS_CELLS * 2.0, 0.0, 0.0], [0.0; 3], [0.0; 3]), 0);
        assert_eq!(w.count(), 0);

        // Bad rackets are rejected.
        let bad_pose = RacketPose { center: [f32::NAN, 0.0, 0.0], quat: [0.0, 0.0, 0.0, 1.0] };
        let ok_pose = RacketPose::new([0.0, 10.0, 0.0], [0.0, 0.0, 0.0, 1.0]);
        assert!(!w.queue_racket(RacketSwing::new(bad_pose, ok_pose)));
        let bad_quat_pose = RacketPose { center: [0.0, 10.0, 0.0], quat: [f32::NAN, 0.0, 0.0, 1.0] };
        assert!(!w.queue_racket(RacketSwing::new(bad_quat_pose, ok_pose)));
        let huge_pose = RacketPose::new([0.0, 10.0, 5000.0], [0.0, 0.0, 0.0, 1.0]);
        assert!(!w.queue_racket(RacketSwing::new(ok_pose, huge_pose)));

        // Raw NaN snapshot in snap_buf must be rejected and leave the live ball unpoisoned.
        let id = w.spawn([0.0, 12.0, 0.0], [10.0, 0.0, 20.0], [0.0; 3]);
        assert_ne!(id, 0);
        w.step(2, false, |_| false);
        let before = w.balls[0].ball;
        let nan_snap = BallSnapshot {
            tick: 1,
            pos: [f32::NAN, 12.0, 0.0],
            vel: [10.0, 0.0, 20.0],
            spin: [0.0; 3],
        };
        w.snap_buf = nan_snap.to_bytes();
        assert_eq!(w.rollback_from_buf(id, false, |_| false), ROLLBACK_INVALID_SNAPSHOT);
        assert_eq!(w.balls[0].ball.pos, before.pos);
        assert!(w.balls[0].ball.pos.iter().all(|v| v.is_finite()));
    }

    /// 11. Bounded voxel sweep (#317): extreme coordinates/segments never overflow i32 or hang.
    #[test]
    fn sweep_voxels_bounded_against_huge_segments_and_i32_overflow() {
        // Segment spanning > i32::MAX cells (previously overflowed `max_x - min_x + 1` in i32).
        let mut ball = SportsBall::new_tennis([-1.5e9, 0.0, 0.0], [1.44e12, 0.0, 0.0], [0.0; 3]);
        let mut probes = 0usize;
        step_ball_tick(
            &mut ball,
            None,
            &[],
            CourtSurface::Hard,
            |_| {
                probes += 1;
                false
            },
            true,
            None,
        );
        assert!(probes < 100_000, "huge segment must stay bounded, probed {probes} voxels");
        assert!(ball.pos.iter().all(|v| v.is_finite()));
        assert!(ball.vel.iter().all(|v| v.is_finite()));

        // High-speed segment exceeding MAX_SWEEP_CHUNKS * 2 cells per substep stays capped.
        let mut fast = SportsBall::new_tennis([0.0, 10.0, 0.0], [400_000.0, 0.0, 0.0], [0.0; 3]);
        let mut fast_probes = 0usize;
        step_ball_tick(
            &mut fast,
            None,
            &[],
            CourtSurface::Hard,
            |_| {
                fast_probes += 1;
                false
            },
            true,
            None,
        );
        assert!(fast_probes < 200_000, "capped chunk sweep probed too many voxels: {fast_probes}");
    }

    /// 12. Implicit quadratic drag stability (#317): extreme speeds > 4.6e5 cells/s never reverse or diverge.
    #[test]
    fn drag_stable_at_extreme_speeds() {
        let mut ball = SportsBall::new_tennis([0.0, 20.0, 0.0], [600_000.0, 0.0, 0.0], [0.0, 0.0, -500.0]);
        for _ in 0..4 {
            step_ball_tick(&mut ball, None, &[], CourtSurface::Hard, |_| false, false, None);
            assert!(ball.vel.iter().all(|v| v.is_finite()), "velocity became non-finite: {:?}", ball.vel);
            assert!(ball.spin.iter().all(|v| v.is_finite()), "spin became non-finite: {:?}", ball.spin);
            assert!(
                ball.vel[0] > 0.0 && ball.vel[0] < 600_000.0,
                "drag must slow ball without reversing sign or diverging, got vx={}",
                ball.vel[0]
            );
        }
    }

    /// 13. Exact impact buffer (#317): SportsWorld::step records every impact (including same-tick
    ///     court bounce + racket hit) with exact TOI position, speed_in, sweet_spot_offset, and racket_idx.
    #[test]
    fn impact_buffer_exposes_exact_impacts_and_multi_hit_tick() {
        let mut w = SportsWorld::new();
        w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
        // Ball just above ground falling fast (-120 cells/s) so it bounces in substep 0 and rises into a racket.
        let id = w.spawn([0.0, BallSpec::TENNIS.radius + 0.15, -20.0], [0.0, -120.0, 0.0], [0.0; 3]);
        // Overhead flat racket facing -Y at y = 0.85 catches the rebounding ball in the same tick.
        let prev = RacketPose::from_normal([0.0, 0.90, -20.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0]);
        let curr = RacketPose::from_normal([0.0, 0.85, -20.0], [0.0, -1.0, 0.0], [0.0, 0.0, 1.0]);
        assert!(w.queue_racket(RacketSwing::new(prev, curr)));

        w.step(1, false, |_| false);
        assert!(w.impacts_count() >= 2, "expected both court and racket impacts in same tick, got {}", w.impacts_count());

        let words = unsafe { core::slice::from_raw_parts(w.impacts_ptr(), w.impacts_count() * IMPACT_STRIDE) };
        let mut court_hits = 0usize;
        let mut saw_racket = false;
        for k in 0..w.impacts_count() {
            let o = k * IMPACT_STRIDE;
            assert_eq!(words[o], id);
            assert_eq!(words[o + 1], 1);
            let kind = words[o + 2];
            let racket_idx = words[o + 3] as i32;
            let py = f32::from_bits(words[o + 5]);
            let speed_in = f32::from_bits(words[o + 10]);
            let dv_mag = f32::from_bits(words[o + 11]);
            let offset = f32::from_bits(words[o + 12]);
            if kind == ImpactKind::Court as u32 {
                if court_hits == 0 {
                    assert!(speed_in > 100.0, "first court impact speed_in should exceed 100, got {speed_in}");
                }
                court_hits += 1;
                assert!((py - BallSpec::TENNIS.radius).abs() < 1e-4, "court TOI y should equal radius, got {py}");
                assert!(speed_in > 10.0);
                assert_eq!(racket_idx, -1);
            } else if kind == ImpactKind::Racket as u32 {
                saw_racket = true;
                assert_eq!(racket_idx, 0);
                assert!(dv_mag > 50.0);
                assert!(offset < 0.1, "center hit should have near-zero offset, got {offset}");
            }
        }
        assert!(court_hits >= 1 && saw_racket, "expected both court ({court_hits}) and racket ({saw_racket}) impacts");
    }

    /// 14. Rollback ring records every swing of a tick, and step(0) preserves queued swings (#317).
    #[test]
    fn rollback_ring_records_all_swings_and_step_zero_preserves_queue() {
        // Part A: step(0) must NOT clear pending_rackets.
        let mut w0 = SportsWorld::new();
        w0.set_court(CourtSurface::Hard, 0.0, 0.0, true);
        let id0 = w0.spawn([0.0, 10.0, -79.2], [0.0, 0.0, -200.0], [0.0; 3]);
        let hit_swing = RacketSwing::new(
            RacketPose::from_normal([0.0, 10.0, -80.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
            RacketPose::from_normal([0.0, 10.0, -79.2], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
        );
        assert!(w0.queue_racket(hit_swing));
        assert_eq!(w0.step(0, false, |_| false), 0);
        w0.step(1, false, |_| false);
        assert!(w0.balls[0].ball.vel[2] > 0.0, "queued swing must survive step(0) and hit on step(1)");
        assert_eq!(id0, 1);

        // Part B: two swings queued in the same tick (swing 0 misses, swing 1 hits) — replay must keep swing 1.
        let mut w = SportsWorld::new();
        w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
        let id = w.spawn([0.0, 10.0, -79.2], [0.0, 0.0, -200.0], [0.0; 3]);
        assert!(w.write_snapshot(id).is_some());
        let snap0 = w.snap_buf;

        let miss_swing = RacketSwing::new(
            RacketPose::from_normal([40.0, 10.0, -80.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
            RacketPose::from_normal([40.0, 10.0, -79.2], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
        );
        assert!(w.queue_racket(miss_swing));
        assert!(w.queue_racket(hit_swing));
        w.step(3, false, |_| false);
        assert!(w.balls[0].ball.vel[2] > 0.0, "second swing should strike the ball");

        // Trigger rollback from tick 0 with a tiny x perturbation; replay must still apply swing 1.
        let mut srv0 = BallSnapshot::from_bytes(snap0);
        srv0.pos[0] += 0.05;
        w.snap_buf = srv0.to_bytes();
        assert_eq!(w.rollback_from_buf(id, false, |_| false), 3);
        assert!(
            w.balls[0].ball.vel[2] > 0.0,
            "replay dropped second swing of tick; got vz={}",
            w.balls[0].ball.vel[2]
        );
    }

    /// 15. Rollback return code for corrected-with-no-replay & stale snapshot rejection (#317).
    #[test]
    fn rollback_corrected_no_replay_code_and_stale_snapshot_ignored() {
        let mut w = SportsWorld::new();
        w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
        let id = w.spawn([0.0, 12.0, -20.0], [0.0, 0.0, 100.0], [0.0; 3]);
        w.step(1, false, |_| false);
        assert!(w.write_snapshot(id).is_some());
        let snap1 = w.snap_buf;

        w.step(2, false, |_| false);
        assert_eq!(w.tick, 3);
        assert!(w.write_snapshot(id).is_some());
        let mut srv3 = BallSnapshot::from_bytes(w.snap_buf);
        srv3.pos[0] += 0.75; // Mismatch at server_tick == latest_tick (3).
        w.snap_buf = srv3.to_bytes();

        // Must return ROLLBACK_CORRECTED (-4), NOT ROLLBACK_MATCHED (0).
        assert_eq!(w.rollback_from_buf(id, false, |_| false), ROLLBACK_CORRECTED);
        assert!((w.balls[0].ball.pos[0] - srv3.pos[0]).abs() < 1e-5);

        // Older snapshot (tick 1 < last_server_tick 3) must be ignored as stale without overwriting tick 3.
        let mut old1 = BallSnapshot::from_bytes(snap1);
        old1.pos[0] = -99.0;
        w.snap_buf = old1.to_bytes();
        assert_eq!(w.rollback_from_buf(id, false, |_| false), ROLLBACK_STALE);
        assert!((w.balls[0].ball.pos[0] - srv3.pos[0]).abs() < 1e-5);

        // Duplicate snapshot at tick 3 (== last_server_tick) must also be ignored as stale.
        srv3.pos[0] = -50.0;
        w.snap_buf = srv3.to_bytes();
        assert_eq!(w.rollback_from_buf(id, false, |_| false), ROLLBACK_STALE);
    }

    /// 16. Court `net_x` alignment & single-ball snap/replay isolation (#317).
    #[test]
    fn court_net_x_and_single_ball_replay_isolation() {
        // Net centered at x = 0.4 spans [-63.6, +64.4].
        let court = Court::regulation_at(CourtSurface::Hard, 0.4, 0.0, 0.0);
        // Shot at x = 64.2 (inside shifted right post, outside x = 0 net post 64.0) must hit net.
        let mut ball_in = SportsBall::new_tennis([64.2, 4.0, -2.0], [0.0, 0.0, 400.0], [0.0; 3]);
        let mut imp_in = Vec::new();
        for _ in 0..3 {
            step_ball_tick(&mut ball_in, Some(&court), &[], CourtSurface::Hard, |_| false, false, Some(&mut imp_in));
        }
        assert!(imp_in.iter().any(|e| e.kind == ImpactKind::NetMesh), "ball at x=64.2 should hit net centered at x=0.4");

        // Single-ball snap + replay must leave bystander ball and SportsWorld::tick untouched.
        let mut w = SportsWorld::new();
        w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
        let b1 = w.spawn([0.0, 12.0, -20.0], [0.0, 0.0, 100.0], [0.0; 3]);
        let b2 = w.spawn([10.0, 15.0, 20.0], [5.0, 0.0, -50.0], [0.0; 3]);
        w.step(5, false, |_| false);
        let b2_before = w.balls.iter().find(|e| e.id == b2).unwrap().ball;
        assert!(w.snap_ball(b1, 2, [0.0, 12.0, -18.0], [0.0, 0.0, 120.0], [0.0; 3], true));
        for t in 3..=5u32 {
            assert!(w.replay_ball_step(b1, t, false, |_| false));
        }
        assert_eq!(w.tick, 5);
        assert_eq!(w.count(), 2);
        assert_eq!(w.balls.iter().find(|e| e.id == b2).unwrap().ball, b2_before);
    }

    /// 17. F2/F4/F5/F7/F8/F9 review fixes (#317): future-tick rejection in snap/replay, zero-drift
    ///     40-byte wire snapshots, resting micro-contact suppression + impact overflow reporting,
    ///     frame shift, ring read, and pending-racket clear.
    #[test]
    fn review_flags_f2_f4_f5_f7_f8_f9() {
        // F2: snap_ball and replay_ball_step reject ticks ahead of SportsWorld::tick.
        {
            let mut w = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            let id = w.spawn([0.0, 12.0, -20.0], [0.0, 0.0, 100.0], [0.0; 3]);
            w.step(5, false, |_| false);
            assert!(!w.snap_ball(id, 6, [0.0, 12.0, -20.0], [0.0, 0.0, 100.0], [0.0; 3], false));
            assert!(!w.replay_ball_step(id, 6, false, |_| false));
            assert_eq!(w.balls[0].ring.latest_tick(), Some(5));
        }

        // F4: 40-byte wire snapshot gives bit-exact zero drift over 200 ticks after restart.
        {
            let mut a = SportsWorld::new();
            let mut b = SportsWorld::new();
            a.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            b.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            let ia = a.spawn([2.0, 20.0, -110.0], [11.5, 62.0, 265.0], [235.0, 14.0, -9.0]);
            a.step(10, false, |_| false);
            assert!(a.write_snapshot(ia).is_some());
            let decoded = BallSnapshot::from_bytes(a.snap_buf);
            let ib = b.spawn(decoded.pos, decoded.vel, decoded.spin);
            for _ in 0..200 {
                a.step(1, false, |_| false);
                b.step(1, false, |_| false);
                assert_eq!(a.balls[0].ball.pos, b.balls[0].ball.pos);
            }
            assert_eq!(ib, 1);
        }

        // F5: rolling ball emits 0 court impacts so multi-tick step never starves a flying ball,
        // and genuine overflow past MAX_IMPACTS_PER_STEP increments impacts_dropped().
        {
            let mut w = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            let _rolling = w.spawn([0.0, BallSpec::TENNIS.radius + 1e-4, -100.0], [0.0, 0.0, 20.0], [0.0; 3]);
            let flying = w.spawn([0.0, 10.0, -50.0], [0.0, 0.0, 100.0], [0.0; 3]);
            w.step(120, false, |_| false);
            assert_eq!(w.impacts_dropped(), 0);
            let words = unsafe { core::slice::from_raw_parts(w.impacts_ptr(), w.impacts_count() * IMPACT_STRIDE) };
            let multi_bounces: Vec<u32> = (0..w.impacts_count())
                .filter(|&k| words[k * IMPACT_STRIDE] == flying)
                .map(|k| words[k * IMPACT_STRIDE + 1])
                .collect();

            let mut w_ref = SportsWorld::new();
            w_ref.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            w_ref.spawn([0.0, BallSpec::TENNIS.radius + 1e-4, -100.0], [0.0, 0.0, 20.0], [0.0; 3]);
            let flying_ref = w_ref.spawn([0.0, 10.0, -50.0], [0.0, 0.0, 100.0], [0.0; 3]);
            let mut single_bounces = Vec::new();
            for _ in 0..120 {
                w_ref.step(1, false, |_| false);
                let n = w_ref.impacts_count();
                if n > 0 {
                    let rw = unsafe { core::slice::from_raw_parts(w_ref.impacts_ptr(), n * IMPACT_STRIDE) };
                    for k in 0..n {
                        if rw[k * IMPACT_STRIDE] == flying_ref {
                            single_bounces.push(rw[k * IMPACT_STRIDE + 1]);
                        }
                    }
                }
            }
            assert!(single_bounces.len() >= 3, "expected >= 3 flying impacts, got {single_bounces:?}");
            assert_eq!(multi_bounces, single_bounces, "step(120) must not drop flying-ball impacts behind rolling ball");

            // Force genuine overflow: 150 low-bouncing balls over 120 ticks -> > 256 real bounces.
            w.reset();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            for k in 0..150 {
                w.spawn([k as f32, BallSpec::TENNIS.radius + 0.5, -50.0], [0.0, -15.0, 0.0], [0.0; 3]);
            }
            w.step(120, false, |_| false);
            assert_eq!(w.impacts_count(), MAX_IMPACTS_PER_STEP);
            assert!(w.impacts_dropped() > 0, "genuine overflow must report dropped count");
        }

        // F7/F8/F9: shift_ball_frame, read_ball_ring, and clear_pending_rackets.
        {
            let mut w = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            let id = w.spawn([1.0, 12.0, -20.0], [0.0, 0.0, 120.0], [0.0; 3]);
            w.step(3, false, |_| false);
            let orig_t2 = w.balls[0].ring.get(2).unwrap();
            assert!(w.shift_ball_frame(id, [-10, 2, 5]));
            assert!((w.balls[0].ball.pos[0] - (orig_t2.pos[0] - 10.0)).abs() < 1.0);
            let ptr = w.read_ball_ring(id, 2).expect("ring entry at tick 2 must exist");
            let vals = unsafe { core::slice::from_raw_parts(ptr, 9) };
            assert!((vals[0] - (orig_t2.pos[0] - 10.0)).abs() < 1e-5);
            assert!((vals[1] - (orig_t2.pos[1] + 2.0)).abs() < 1e-5);
            assert!((vals[2] - (orig_t2.pos[2] + 5.0)).abs() < 1e-5);

            // F9: queued racket cleared before next step does not hit newly spawned ball.
            let hit_swing = RacketSwing::new(
                RacketPose::from_normal([0.0, 10.0, -80.0], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
                RacketPose::from_normal([0.0, 10.0, -79.2], [0.0, 0.0, 1.0], [0.0, 1.0, 0.0]),
            );
            assert!(w.queue_racket(hit_swing));
            w.clear_pending_rackets();
            let id2 = w.spawn([0.0, 10.0, -79.2], [0.0, 0.0, -200.0], [0.0; 3]);
            w.step(1, false, |_| false);
            let b2 = w.balls.iter().find(|e| e.id == id2).unwrap().ball;
            assert!(b2.vel[2] < -150.0, "cleared racket must not strike newly spawned ball, got vz={}", b2.vel[2]);
        }
    }

    /// 18. Direct assisted ball hit determinism, rollback replay parity, and net tape micro-contact
    ///     suppression (#317).
    #[test]
    fn direct_ball_hit_determinism_and_net_micro_suppression() {
        // Input validation: non-finite, out-of-range, or unknown ball id are rejected cleanly.
        {
            let mut w = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            let id = w.spawn([0.0, 10.0, -80.0], [0.0, -10.0, -200.0], [0.0; 3]);
            assert!(!w.queue_ball_hit(BallHit { ball_id: 0, vel: [0.0, 40.0, 280.0], spin: [220.0, 0.0, 0.0], sweet_spot_offset: 0.05 }));
            assert!(!w.queue_ball_hit(BallHit { ball_id: 99, vel: [0.0, 40.0, 280.0], spin: [220.0, 0.0, 0.0], sweet_spot_offset: 0.05 }));
            assert!(!w.queue_ball_hit(BallHit { ball_id: id, vel: [f32::NAN, 40.0, 280.0], spin: [220.0, 0.0, 0.0], sweet_spot_offset: 0.05 }));
            assert!(!w.queue_ball_hit(BallHit { ball_id: id, vel: [MAX_VEL_CELLS * 2.0, 0.0, 0.0], spin: [0.0; 3], sweet_spot_offset: 0.05 }));
            assert!(!w.queue_ball_hit(BallHit { ball_id: id, vel: [0.0, 40.0, 280.0], spin: [0.0; 3], sweet_spot_offset: f32::NAN }));
        }

        // Native rollback reproduces a direct BallHit bit-for-bit across a 10-tick RTT window,
        // and step(0) preserves queued direct hits.
        {
            let mut srv = SportsWorld::new();
            let mut cli = SportsWorld::new();
            srv.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            cli.set_court(CourtSurface::Hard, 0.0, 0.0, true);

            let init_pos = [0.0, 10.0, -80.0];
            let init_vel = [0.0, -10.0, -220.0];
            let init_spin = [-150.0, 0.0, 0.0];
            let sid = srv.spawn(init_pos, init_vel, init_spin);
            let cid = cli.spawn(init_pos, init_vel, init_spin);

            let hit_vel = [18.0, 52.0, 278.0];
            let hit_spin = [219.0, 0.0, -14.0];
            let mut snap_at_2 = [0u8; 40];

            for t in 1..=12u32 {
                if t == 2 {
                    // Server perturbation at tick 2 (unknown to client until tick 12).
                    let b = srv.balls[0].ball;
                    srv.snap_ball(sid, srv.tick, [b.pos[0] + 1.5, b.pos[1], b.pos[2]], b.vel, b.spin, false);
                }
                if t == 5 {
                    assert!(srv.queue_ball_hit(BallHit { ball_id: sid, vel: hit_vel, spin: hit_spin, sweet_spot_offset: 0.04 }));
                    assert!(cli.queue_ball_hit(BallHit { ball_id: cid, vel: hit_vel, spin: hit_spin, sweet_spot_offset: 0.04 }));
                    // step(0) must keep pending direct hits intact.
                    assert_eq!(cli.step(0, false, |_| false), 4);
                }
                srv.step(1, false, |_| false);
                cli.step(1, false, |_| false);
                if t == 5 {
                    assert_eq!(cli.impacts_count(), 1);
                    let w = unsafe { core::slice::from_raw_parts(cli.impacts_ptr(), IMPACT_STRIDE) };
                    assert_eq!(w[2], ImpactKind::Racket as u32);
                    assert_eq!(w[3] as i32, -2);
                }
                if t == 2 {
                    assert!(srv.write_snapshot(sid).is_some());
                    snap_at_2 = srv.snap_buf;
                }
            }

            assert_ne!(cli.balls[0].ball.pos, srv.balls[0].ball.pos);
            cli.snap_buf = snap_at_2;
            let rc = cli.rollback_from_buf(cid, false, |_| false);
            assert_eq!(rc, 10, "expected 10 replayed ticks across tick-5 BallHit");
            assert_eq!(cli.balls[0].ball.pos, srv.balls[0].ball.pos, "pos must match bit-for-bit after BallHit rollback");
            assert_eq!(cli.balls[0].ball.vel, srv.balls[0].ball.vel, "vel must match bit-for-bit after BallHit rollback");
            assert_eq!(cli.balls[0].ball.spin, srv.balls[0].ball.spin, "spin must match bit-for-bit after BallHit rollback");
        }

        // Extended single-ball replay_ball_step with queue_replay_ball_hit matches live step bit-for-bit.
        {
            let mut srv = SportsWorld::new();
            let mut cli = SportsWorld::new();
            srv.set_court(CourtSurface::Clay, 0.0, 0.0, true);
            cli.set_court(CourtSurface::Clay, 0.0, 0.0, true);
            let sid = srv.spawn([0.0, 8.0, -40.0], [0.0, -5.0, -180.0], [0.0; 3]);
            let cid = cli.spawn([0.0, 8.0, -40.0], [0.0, -5.0, -180.0], [0.0; 3]);
            let hit = BallHit { ball_id: cid, vel: [-12.0, 68.0, 260.0], spin: [200.0, 0.0, 10.0], sweet_spot_offset: 0.05 };
            for t in 1..=20u32 {
                if t == 8 {
                    assert!(srv.queue_ball_hit(BallHit { ball_id: sid, ..hit }));
                }
                srv.step(1, false, |_| false);
                cli.step(1, false, |_| false);
            }
            assert!(cli.snap_ball(cid, 0, [0.0, 8.0, -40.0], [0.0, -5.0, -180.0], [0.0; 3], true));
            for t in 1..=20u32 {
                if t == 8 {
                    assert!(cli.queue_replay_ball_hit(hit));
                }
                assert!(cli.replay_ball_step(cid, t, false, |_| false));
            }
            assert_eq!(cli.balls[0].ball.pos, srv.balls[0].ball.pos);
            assert_eq!(cli.balls[0].ball.vel, srv.balls[0].ball.vel);
            assert_eq!(cli.balls[0].ball.spin, srv.balls[0].ball.spin);
        }

        // Resting ball dropped onto dead-centre net tape stops emitting micro-contacts once settled
        // (zero impact buffer overflow over multi-tick stepping).
        {
            let mut w = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            w.spawn([0.0, 11.0, 0.0], [0.0, 0.0, 0.0], [0.0; 3]);
            // Let it bounce down to rest on the tape (~1 s).
            w.step(120, false, |_| false);
            assert_eq!(w.impacts_dropped(), 0);
            // Once resting on the tape, another full second emits 0 net micro-impacts.
            w.step(120, false, |_| false);
            assert_eq!(w.impacts_count(), 0, "resting ball on net tape must emit 0 micro-impacts");
            assert_eq!(w.impacts_dropped(), 0);
        }
    }

    /// 19. Round 3 F3: at most one hit applies to a ball per tick (direct + swept racket,
    ///     two direct hits, and two swept rackets), deterministically across live step and rollback.
    #[test]
    fn single_hit_per_ball_per_tick() {
        // Case A: Direct hit + swept racket in the same tick -> only the direct hit applies.
        {
            let mut w_combo = SportsWorld::new();
            let mut w_ref = SportsWorld::new();
            w_combo.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            w_ref.set_court(CourtSurface::Hard, 0.0, 0.0, true);

            let id_c = w_combo.spawn([0.0, 30.0, -80.0], [0.0, 0.0, -100.0], [0.0; 3]);
            let id_r = w_ref.spawn([0.0, 30.0, -80.0], [0.0, 0.0, -100.0], [0.0; 3]);
            let hit = BallHit { ball_id: id_c, vel: [0.0, 40.0, 280.0], spin: [0.0; 3], sweet_spot_offset: 0.05 };
            assert!(w_combo.queue_ball_hit(hit));
            assert!(w_ref.queue_ball_hit(BallHit { ball_id: id_r, ..hit }));

            // Swept racket face directly in front of the ball sweeping -Z.
            let q = [0.0, 1.0, 0.0, 0.0]; // rotates +Z normal to -Z
            let c0 = [0.0, 30.0, -80.0 + 0.335 + 0.08 + 0.3];
            let c1 = [c0[0], c0[1], c0[2] - 0.8];
            assert!(w_combo.queue_racket(RacketSwing {
                prev: RacketPose { center: c0, quat: q },
                curr: RacketPose { center: c1, quat: q },
                spec: RacketSpec::TENNIS,
            }));

            w_combo.step(1, false, |_| false);
            w_ref.step(1, false, |_| false);

            assert_eq!(w_combo.impacts_count(), 1, "direct hit + swept racket must emit exactly 1 impact");
            let words = unsafe { core::slice::from_raw_parts(w_combo.impacts_ptr(), IMPACT_STRIDE) };
            assert_eq!(words[2], ImpactKind::Racket as u32);
            assert_eq!(words[3] as i32, -2);
            assert_eq!(w_combo.balls[0].ball.pos, w_ref.balls[0].ball.pos);
            assert_eq!(w_combo.balls[0].ball.vel, w_ref.balls[0].ball.vel);
            assert!(w_combo.balls[0].ball.vel[2] > 270.0, "swept racket must not overwrite direct hit velocity");
        }

        // Case B: Two direct hits on the same ball in the same tick -> first wins deterministically.
        {
            let mut w = SportsWorld::new();
            let mut w_ref = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            w_ref.set_court(CourtSurface::Hard, 0.0, 0.0, true);

            let id = w.spawn([0.0, 30.0, -60.0], [0.0, 0.0, -100.0], [0.0; 3]);
            let id_r = w_ref.spawn([0.0, 30.0, -60.0], [0.0, 0.0, -100.0], [0.0; 3]);
            let first = BallHit { ball_id: id, vel: [0.0, 40.0, 280.0], spin: [100.0, 0.0, 0.0], sweet_spot_offset: 0.05 };
            let second = BallHit { ball_id: id, vel: [50.0, 40.0, 280.0], spin: [-50.0, 0.0, 0.0], sweet_spot_offset: 0.4 };
            assert!(w.queue_ball_hit(first));
            assert!(w.queue_ball_hit(second));
            assert!(w_ref.queue_ball_hit(BallHit { ball_id: id_r, ..first }));

            w.step(1, false, |_| false);
            w_ref.step(1, false, |_| false);

            assert_eq!(w.impacts_count(), 1, "two direct hits in same tick must emit exactly 1 impact");
            let words = unsafe { core::slice::from_raw_parts(w.impacts_ptr(), IMPACT_STRIDE) };
            assert_eq!(words[3] as i32, -2);
            assert_eq!(w.balls[0].ball.pos, w_ref.balls[0].ball.pos);
            assert_eq!(w.balls[0].ball.vel, w_ref.balls[0].ball.vel);
            assert_eq!(w.balls[0].ball.spin, w_ref.balls[0].ball.spin);
        }

        // Case C: Multi-ball direct hits each get per-ball racket_idx = -2 (also fixes F7).
        {
            let mut w = SportsWorld::new();
            w.set_court(CourtSurface::Hard, 0.0, 0.0, true);
            let b1 = w.spawn([-10.0, 30.0, -60.0], [0.0, 0.0, -100.0], [0.0; 3]);
            let b2 = w.spawn([10.0, 30.0, -60.0], [0.0, 0.0, -100.0], [0.0; 3]);
            assert!(w.queue_ball_hit(BallHit { ball_id: b1, vel: [0.0, 40.0, 280.0], spin: [0.0; 3], sweet_spot_offset: 0.05 }));
            assert!(w.queue_ball_hit(BallHit { ball_id: b2, vel: [0.0, 40.0, 260.0], spin: [0.0; 3], sweet_spot_offset: 0.05 }));
            w.step(1, false, |_| false);
            assert_eq!(w.impacts_count(), 2);
            let words = unsafe { core::slice::from_raw_parts(w.impacts_ptr(), 2 * IMPACT_STRIDE) };
            assert_eq!(words[3] as i32, -2);
            assert_eq!(words[IMPACT_STRIDE + 3] as i32, -2);
        }
    }
}
