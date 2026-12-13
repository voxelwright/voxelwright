//! Constants and inline vector/quaternion math helpers for the melee & lightsaber solver.

/// Simulation tick duration (120 Hz, matching `bodies::STEP`).
pub const TICK_DT: f32 = 1.0 / 120.0;
/// Number of CCD substeps executed per 120 Hz tick.
pub const SUBSTEPS_PER_TICK: usize = 2;
/// Substep duration (240 Hz).
pub const SUBSTEP_DT: f32 = 1.0 / 240.0;
/// Duration (seconds) for an incandescent plasma-cut voxel face to cool from `1.0` to `0.0`.
pub const COOLING_DURATION: f32 = 4.0;
/// Minimum cosine alignment `dot(normalize(v_rel), blade_axis)` to pierce and enter `StabBind`.
pub const STAB_ALIGNMENT_THRESHOLD: f32 = 0.72;
/// Default world gravity in cells/s² (matching `bodies::G`).
pub const DEFAULT_GRAVITY: [f32; 3] = [0.0, -98.0, 0.0];
/// Lightsaber blade ignition / retraction speed (full extension per second).
pub const BLADE_EXTEND_RATE: f32 = 4.0;
/// Base viscous drag coefficient per unit `kinds::breaks_at` hardness for plasma kerf cuts.
pub const PLASMA_DRAG_PER_HARDNESS: f32 = 0.055;
/// Maximum glowing cells tracked simultaneously in `CoolingGlowMap`.
pub(super) const MAX_GLOW_CELLS: usize = 4096;
/// Fixed open-addressed visited table size for zero-alloc per-substep solid-voxel deduplication.
pub(super) const VISITED_CAP: usize = 512;
pub(super) const VISITED_MASK: usize = VISITED_CAP - 1;

pub(super) type V = [f32; 3];
pub(super) type Q = [f32; 4];

// ── Inline vector & quaternion math ──────────────────────────────────────────

pub(super) use crate::math::{
    add3 as add, cross3 as cross, dot3 as dot, len3 as len, len_sq3 as len_sq, lerp3,
    quat_conj as q_conj, quat_mul as q_mul, quat_rotate, scale3 as scale, sub3 as sub,
};

#[inline]
pub(super) fn unit_or(a: V, fallback: V) -> V {
    let l2 = len_sq(a);
    if l2 > 1e-12 {
        scale(a, l2.sqrt().recip())
    } else {
        fallback
    }
}

#[inline]
pub(super) fn clamp_len(a: V, max_len: f32) -> V {
    if max_len <= 0.0 {
        return [0.0; 3];
    }
    crate::math::clamp_len3(a, max_len)
}

/// Identity quaternion `[0, 0, 0, 1]`.
#[inline]
pub const fn quat_identity() -> [f32; 4] {
    [0.0, 0.0, 0.0, 1.0]
}

/// Constructs a unit quaternion `[x, y, z, w]` from a rotation axis and angle (radians).
#[inline]
pub fn quat_from_axis_angle(axis: [f32; 3], angle: f32) -> [f32; 4] {
    let n = unit_or(axis, [0.0, 1.0, 0.0]);
    let half = angle * 0.5;
    let (s, c) = half.sin_cos();
    [n[0] * s, n[1] * s, n[2] * s, c]
}

#[inline]
pub(super) fn q_norm(q: Q) -> Q {
    let l2 = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if l2 > 1e-12 {
        let inv = l2.sqrt().recip();
        [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
    } else {
        quat_identity()
    }
}

/// Rotates vector `v` by unit quaternion `q` (`[x, y, z, w]`).
#[inline]
pub fn quat_turn(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    quat_rotate(q, v)
}

/// Rotates vector `v` by the inverse of unit quaternion `q`.
#[inline]
pub fn quat_back(q: [f32; 4], v: [f32; 3]) -> [f32; 3] {
    quat_turn(q_conj(q), v)
}

/// Integrates quaternion `q` forward by angular velocity `spin` (world rad/s) over `dt`.
#[inline]
pub(super) fn q_integrate(q: Q, spin: V, dt: f32) -> Q {
    let w2 = len_sq(spin);
    if w2 < 1e-14 || dt <= 0.0 {
        return q;
    }
    let half_dt = 0.5 * dt;
    if w2 * dt * dt <= 0.04 {
        // Fast normalized first-order exponential map (error < 0.13% at 240 Hz).
        let dq = q_mul([spin[0] * half_dt, spin[1] * half_dt, spin[2] * half_dt, 0.0], q);
        q_norm([q[0] + dq[0], q[1] + dq[1], q[2] + dq[2], q[3] + dq[3]])
    } else {
        let w = w2.sqrt();
        let dq = quat_from_axis_angle(scale(spin, w.recip()), w * dt);
        q_norm(q_mul(dq, q))
    }
}

/// Shortest-arc normalized linear interpolation between two unit quaternions.
#[inline]
pub(super) fn q_nlerp(a: Q, b: Q, t: f32) -> Q {
    let dot_ab = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    let s = if dot_ab < 0.0 { -1.0 } else { 1.0 };
    q_norm([
        a[0] + (b[0] * s - a[0]) * t,
        a[1] + (b[1] * s - a[1]) * t,
        a[2] + (b[2] * s - a[2]) * t,
        a[3] + (b[3] * s - a[3]) * t,
    ])
}

/// Builds a 3x3 column-major rotation matrix `[col0, col1, col2]` from unit quaternion `q`.
#[inline]
pub(super) fn q_to_mat3(q: Q) -> [V; 3] {
    let (x, y, z, w) = (q[0], q[1], q[2], q[3]);
    let (x2, y2, z2) = (x + x, y + y, z + z);
    let (xx, xy, xz) = (x * x2, x * y2, x * z2);
    let (yy, yz, zz) = (y * y2, y * z2, z * z2);
    let (wx, wy, wz) = (w * x2, w * y2, w * z2);
    [
        [1.0 - (yy + zz), xy + wz, xz - wy],
        [xy - wz, 1.0 - (xx + zz), yz + wx],
        [xz + wy, yz - wx, 1.0 - (xx + yy)],
    ]
}

#[inline]
pub(super) fn mat3_mul(m: &[V; 3], v: V) -> V {
    [
        m[0][0] * v[0] + m[1][0] * v[1] + m[2][0] * v[2],
        m[0][1] * v[0] + m[1][1] * v[1] + m[2][1] * v[2],
        m[0][2] * v[0] + m[1][2] * v[1] + m[2][2] * v[2],
    ]
}

#[inline]
pub(super) fn mat3_mul_t(m: &[V; 3], v: V) -> V {
    [dot(m[0], v), dot(m[1], v), dot(m[2], v)]
}

/// Shortest-arc world-space rotation error vector (radians) taking `current` to `target`.
#[inline]
pub(super) fn q_error_vec(target: Q, current: Q) -> V {
    let mut qe = q_mul(target, q_conj(current));
    if qe[3] < 0.0 {
        qe = [-qe[0], -qe[1], -qe[2], -qe[3]];
    }
    let v = [qe[0], qe[1], qe[2]];
    let s2 = len_sq(v);
    if s2 <= 0.25 {
        // Fast minimax polynomial for 2 * asin(s) / s (error < 0.015% for |angle| <= 60°):
        // avoids sqrt and libm atan2f on the hot hand-spring tracking path.
        let k = 2.0 * (1.0 + s2 * ((1.0 / 6.0) + s2 * ((3.0 / 40.0) + s2 * (5.0 / 112.0))));
        scale(v, k)
    } else {
        let sin_half = s2.sqrt();
        let angle = 2.0 * sin_half.atan2(qe[3]);
        scale(v, angle / sin_half)
    }
}

// ── Fast zero-dependency deterministic hasher for cell maps ──────────────────

pub(super) type CellMap<T> = crate::hash::FastMap<[i32; 3], T>;

