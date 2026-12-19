//! Math, quaternion, inertia, and utility helpers for the active ragdoll engine.

use std::f32::consts::PI;

/// Gravity acceleration in Voxelwright cells/s^2 (`1 cell = 10 cm`).
pub const G: f32 = 98.0;

/// Fixed substep for XPBD ragdoll & detached-limb simulation (240 Hz).
pub const RAGDOLL_STEP: f32 = 1.0 / 240.0;

/// Maximum per-bone linear velocity (cells/s) and angular velocity (rad/s).
/// (Faster than any car goes, 252 km/h: someone who jumps out of one keeps its speed, #1405. A 240 Hz step of it is 2.9
/// cells, less than a trunk is thick.)
pub(super) const MAX_LIN_VEL: f32 = 700.0;
/// Over this (cells/s) a step is taken in two halves, and for someone thrown also with a limb whipping round faster
/// than that (rad/s).
pub(super) const HALVED_FROM: f32 = 400.0;
pub(super) const HALVED_FROM_SPIN: f32 = 30.0;
pub(super) const MAX_ANG_VEL: f32 = 40.0;

/// Number of bones in the standard humanoid skeleton.
pub const BONE_COUNT: usize = 13;

/// Number of parent-child joints in the 13-bone tree.
pub const JOINT_COUNT: usize = BONE_COUNT - 1;

/// Standing hip joint height above the floor in cells (`THIGH 4.5 + CALF 4.0 + SOLE 0.5`).
pub const STAND_HIP_HEIGHT: f32 = 9.0;

/// Standing pelvis center-of-mass height above the floor in cells.
pub const STAND_PELVIS_COM_HEIGHT: f32 = 9.45;

/// Nominal fine voxel pitch used by `people.ts` and `MidLimbSlice` (`2.5 cm = 0.25 cells`).
pub const SLICE_PITCH_CELLS: f32 = 0.25;

/// Width, depth, and length of the compact Tier-B mid-limb voxel slice grid (`10 x 10 x 16`).
pub const SLICE_NX: usize = 10;
pub const SLICE_NY: usize = 10;
pub const SLICE_NZ: usize = 16;
pub const SLICE_VOXELS: usize = SLICE_NX * SLICE_NY * SLICE_NZ;

/// Packed wire packet size in bytes:
/// 12 B pelvis pos + 52 B (13 * 4 B smallest-three quats) + 2 B `missing_limbs` + 1 B `mode`.
pub const POSE_WIRE_BYTES: usize = 12 + BONE_COUNT * 4 + 2 + 1;

/// 3D vector in cell units (`+X` right, `+Y` up, `+Z` back / `-Z` forward at `yaw = 0`).
pub type Vec3 = [f32; 3];

/// Unit quaternion stored as `[x, y, z, w]`.
pub type Quat = [f32; 4];

/// Identity quaternion `[0, 0, 0, 1]`.
pub const QUAT_IDENTITY: Quat = [0.0, 0.0, 0.0, 1.0];

// ── Vector & Quaternion Math ────────────────────────────────────────────────

#[inline]
pub fn v_add(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn v_sub(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn v_scale(a: Vec3, s: f32) -> Vec3 {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn v_neg(a: Vec3) -> Vec3 {
    [-a[0], -a[1], -a[2]]
}

#[inline]
pub fn v_dot(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn v_cross(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn v_len_sq(a: Vec3) -> f32 {
    v_dot(a, a)
}

#[inline]
pub fn v_len(a: Vec3) -> f32 {
    v_dot(a, a).sqrt()
}

#[inline]
pub fn v_unit_or(a: Vec3, fallback: Vec3) -> Vec3 {
    let l2 = v_len_sq(a);
    if l2 > 1e-12 {
        v_scale(a, l2.sqrt().recip())
    } else {
        fallback
    }
}

#[inline]
pub(super) fn v_clamp_len(a: Vec3, max_len: f32) -> Vec3 {
    let l2 = v_len_sq(a);
    if l2 > max_len * max_len && l2 > 1e-12 {
        v_scale(a, max_len / l2.sqrt())
    } else {
        a
    }
}

#[inline]
pub(super) fn v_perp(n: Vec3) -> Vec3 {
    let other = if n[0].abs() < 0.8 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
    v_unit_or(v_cross(n, other), [0.0, 0.0, 1.0])
}

#[inline]
pub fn q_conj(q: Quat) -> Quat {
    [-q[0], -q[1], -q[2], q[3]]
}

#[inline]
pub fn q_norm(q: Quat) -> Quat {
    let l2 = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if l2 > 1e-12 && l2.is_finite() {
        let inv = l2.sqrt().recip();
        [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
    } else {
        QUAT_IDENTITY
    }
}

#[inline]
pub fn q_mul(a: Quat, b: Quat) -> Quat {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

#[inline]
pub fn q_rotate(q: Quat, v: Vec3) -> Vec3 {
    let u = [q[0], q[1], q[2]];
    let t = v_scale(v_cross(u, v), 2.0);
    v_add(v_add(v, v_scale(t, q[3])), v_cross(u, t))
}

#[inline]
pub fn q_inv_rotate(q: Quat, v: Vec3) -> Vec3 {
    q_rotate(q_conj(q), v)
}

#[inline]
pub fn q_from_axis_angle(axis: Vec3, angle: f32) -> Quat {
    let a = v_unit_or(axis, [0.0, 1.0, 0.0]);
    let half = 0.5 * angle;
    let (s, c) = half.sin_cos();
    [a[0] * s, a[1] * s, a[2] * s, c]
}

/// Exponential map from a 3D rotation vector `rv = axis * angle` to a unit quaternion.
#[inline]
pub fn q_from_rotvec(rv: Vec3) -> Quat {
    let theta2 = v_len_sq(rv);
    if theta2 < 1e-3 {
        // Exact 4th-order Taylor expansion for small 240 Hz steps (< 1 ULP, zero sqrt/trig).
        let k = 0.5 - theta2 * (1.0 / 48.0);
        let c = 1.0 - theta2 * 0.125 + theta2 * theta2 * (1.0 / 384.0);
        q_norm([rv[0] * k, rv[1] * k, rv[2] * k, c])
    } else {
        let theta = theta2.sqrt();
        let (sin_h, cos_h) = crate::math::fast_sin_cos(0.5 * theta);
        let k = sin_h / theta;
        [rv[0] * k, rv[1] * k, rv[2] * k, cos_h]
    }
}

/// Shortest-arc rotation vector `axis * angle` in `[0, pi]` for unit quaternion `q`.
#[inline]
pub fn q_to_rotvec(q: Quat) -> Vec3 {
    let q = if q[3] < 0.0 { [-q[0], -q[1], -q[2], -q[3]] } else { q };
    let v = [q[0], q[1], q[2]];
    let v2 = v_len_sq(v);
    if v2 < 1e-4 * q[3] * q[3] {
        // Small-angle exact expansion: 2*atan(v/w)/v = (2/w)*(1 - (v/w)^2/3), < 1 ULP, zero sqrt/atan2.
        let inv_w = 1.0 / q[3].max(1e-8);
        let t2 = v2 * inv_w * inv_w;
        let k = 2.0 * inv_w * (1.0 - t2 * (1.0 / 3.0));
        v_scale(v, k)
    } else {
        let v_len = v2.sqrt();
        if v_len < 1e-6 {
            v_scale(v, 2.0)
        } else {
            let angle = 2.0 * crate::math::fast_atan2(v_len, q[3]);
            v_scale(v, angle / v_len)
        }
    }
}

/// Geodesic angular distance in radians `[0, pi]` between two unit quaternions.
#[inline]
pub fn q_angle_between(a: Quat, b: Quat) -> f32 {
    let dot = (a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]).abs().min(1.0);
    2.0 * crate::math::fast_acos(dot)
}

/// Spherical linear interpolation along the shortest arc.
#[inline]
pub fn q_slerp(a: Quat, b: Quat, t: f32) -> Quat {
    let t = t.clamp(0.0, 1.0);
    let mut dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    let b = if dot < 0.0 {
        dot = -dot;
        [-b[0], -b[1], -b[2], -b[3]]
    } else {
        b
    };
    if dot > 0.9995 {
        return q_norm([
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t,
            a[3] + (b[3] - a[3]) * t,
        ]);
    }
    let theta = crate::math::fast_acos(dot.clamp(-1.0, 1.0));
    let inv_sin = crate::math::fast_sin_cos(theta).0.recip();
    let wa = crate::math::fast_sin_cos((1.0 - t) * theta).0 * inv_sin;
    let wb = crate::math::fast_sin_cos(t * theta).0 * inv_sin;
    q_norm([
        a[0] * wa + b[0] * wb,
        a[1] * wa + b[1] * wb,
        a[2] * wa + b[2] * wb,
        a[3] * wa + b[3] * wb,
    ])
}

/// Left-multiplies `q` by a world-space angular displacement `omega * dt`.
#[inline]
pub(super) fn q_integrate(q: Quat, omega: Vec3, dt: f32) -> Quat {
    let rv = v_scale(omega, dt);
    if v_len_sq(rv) < 1e-16 {
        return q;
    }
    q_norm(q_mul(q_from_rotvec(rv), q))
}

/// Applies world-space inverse inertia `I_world^-1 * v = R * diag(inv_i) * R^T * v`.
#[inline]
pub(super) fn inv_inertia_mul(q: Quat, inv_i_local: Vec3, v: Vec3) -> Vec3 {
    let vl = q_inv_rotate(q, v);
    q_rotate(q, [vl[0] * inv_i_local[0], vl[1] * inv_i_local[1], vl[2] * inv_i_local[2]])
}

/// Scalar effective inverse angular inertia `axis^T * I_world^-1 * axis`.
#[inline]
pub(super) fn inv_inertia_scalar(q: Quat, inv_i_local: Vec3, axis: Vec3) -> f32 {
    let vl = q_inv_rotate(q, axis);
    vl[0] * vl[0] * inv_i_local[0] + vl[1] * vl[1] * inv_i_local[1] + vl[2] * vl[2] * inv_i_local[2]
}

/// Builds the 3x3 symmetric world-space inverse inertia tensor `R * diag(inv_i) * R^T`.
#[inline]
pub(super) fn inv_inertia_world_mat(q: Quat, inv_i: Vec3) -> [[f32; 3]; 3] {
    let r0 = q_rotate(q, [1.0, 0.0, 0.0]);
    let r1 = q_rotate(q, [0.0, 1.0, 0.0]);
    let r2 = q_rotate(q, [0.0, 0.0, 1.0]);
    let mut m = [[0.0f32; 3]; 3];
    for i in 0..3 {
        for j in 0..3 {
            m[i][j] = r0[i] * r0[j] * inv_i[0]
                + r1[i] * r1[j] * inv_i[1]
                + r2[i] * r2[j] * inv_i[2];
        }
    }
    m
}

/// Solves a 3x3 symmetric positive-definite linear system `A * x = b` via Cholesky `L * L^T`.
#[inline]
pub(super) fn solve_spd_3x3(a: [[f32; 3]; 3], b: Vec3) -> Vec3 {
    let l00 = a[0][0].max(1e-12).sqrt();
    let l10 = a[1][0] / l00;
    let l20 = a[2][0] / l00;
    let l11 = (a[1][1] - l10 * l10).max(1e-12).sqrt();
    let l21 = (a[2][1] - l20 * l10) / l11;
    let l22 = (a[2][2] - l20 * l20 - l21 * l21).max(1e-12).sqrt();

    // Forward substitution L * y = b
    let y0 = b[0] / l00;
    let y1 = (b[1] - l10 * y0) / l11;
    let y2 = (b[2] - l20 * y0 - l21 * y1) / l22;

    // Back substitution L^T * x = y
    let x2 = y2 / l22;
    let x1 = (y1 - l21 * x2) / l11;
    let x0 = (y0 - l10 * x1 - l20 * x2) / l00;
    [x0, x1, x2]
}

#[inline]
pub(super) fn smoothstep(t: f32) -> f32 {
    let c = t.clamp(0.0, 1.0);
    c * c * (3.0 - 2.0 * c)
}

/// Analytical solid-capsule principal moments of inertia in local bone space.
///
/// Enforces a modest roll-inertia floor (`>= 0.35 * I_perp`) so thin distal
/// limbs (feet, forearms) stay numerically crisp under grazing tangential blows.
pub(super) fn capsule_inertia_diag(mass: f32, length: f32, radius: f32, axis: Vec3) -> Vec3 {
    let r = radius.max(0.1);
    let h_cyl = (length - 2.0 * r).max(0.0);
    let v_cyl = PI * r * r * h_cyl;
    let v_sph = (4.0 / 3.0) * PI * r * r * r;
    let v_tot = (v_cyl + v_sph).max(1e-6);
    let m_c = mass * (v_cyl / v_tot);
    let m_s = mass - m_c;

    let i_axis_raw = m_c * (0.5 * r * r) + m_s * (0.4 * r * r);
    let i_perp = m_c * (h_cyl * h_cyl / 12.0 + 0.25 * r * r)
        + m_s * (0.4 * r * r + 0.25 * h_cyl * h_cyl + 0.375 * h_cyl * r);
    let i_perp = i_perp.max(0.25);
    let i_axis = i_axis_raw.max(0.35 * i_perp).max(0.18);

    // Axis is always one of the cardinal axes (+/-X, +/-Y, +/-Z).
    if axis[0].abs() > 0.5 {
        [i_axis, i_perp, i_perp]
    } else if axis[2].abs() > 0.5 {
        [i_perp, i_perp, i_axis]
    } else {
        [i_perp, i_axis, i_perp]
    }
}


/// Safe helper to obtain mutable references to two distinct slice indices without `unsafe`.
#[inline]
pub(super) fn split_two_mut<T>(slice: &mut [T], i: usize, j: usize) -> (&mut T, &mut T) {
    debug_assert_ne!(i, j);
    if i < j {
        let (left, right) = slice.split_at_mut(j);
        (&mut left[i], &mut right[0])
    } else {
        let (left, right) = slice.split_at_mut(i);
        (&mut right[0], &mut left[j])
    }
}
