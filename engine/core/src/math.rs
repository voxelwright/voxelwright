//! Shared 3D vector, quaternion, and scalar math primitives for `engine/core` (#1499).
//!
//! Single owner for `[f32; 3]` and `[f32; 4]` (XYZW quaternion) algebraic operations previously
//! duplicated across `bodies`, `melee`, `sports`, `ballistics`, `beams`, `water`, `fire`, `bake`,
//! and `crash_field`. All functions are `#[inline]` and purely algebraic (no platform-divergent
//! trig calls).

pub type Vec3 = [f32; 3];
pub type Quat = [f32; 4];

#[inline]
pub fn add3(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn sub3(a: Vec3, b: Vec3) -> Vec3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn scale3(a: Vec3, k: f32) -> Vec3 {
    [a[0] * k, a[1] * k, a[2] * k]
}

#[inline]
pub fn add_scaled3(a: Vec3, b: Vec3, k: f32) -> Vec3 {
    [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k]
}

#[inline]
pub fn dot3(a: Vec3, b: Vec3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn cross3(a: Vec3, b: Vec3) -> Vec3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub fn len_sq3(a: Vec3) -> f32 {
    dot3(a, a)
}

#[inline]
pub fn len3(a: Vec3) -> f32 {
    dot3(a, a).sqrt()
}

#[inline]
pub fn lerp3(a: Vec3, b: Vec3, t: f32) -> Vec3 {
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

#[inline]
pub fn clamp_len3(a: Vec3, max_len: f32) -> Vec3 {
    let l2 = len_sq3(a);
    if l2 > max_len * max_len && l2 > 1e-12 {
        scale3(a, max_len / l2.sqrt())
    } else {
        a
    }
}

#[inline]
pub fn normalize_or3(a: Vec3, fallback: Vec3) -> Vec3 {
    let l2 = dot3(a, a);
    if l2.is_finite() && l2 > 1e-12 {
        scale3(a, 1.0 / l2.sqrt())
    } else {
        fallback
    }
}

#[inline]
pub fn quat_conj(q: Quat) -> Quat {
    [-q[0], -q[1], -q[2], q[3]]
}

#[inline]
pub fn quat_normalize(q: Quat) -> Quat {
    let l2 = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
    if l2.is_finite() && l2 > 1e-12 {
        let inv = 1.0 / l2.sqrt();
        [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}

#[inline]
pub fn quat_mul(a: Quat, b: Quat) -> Quat {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

/// Rotates a vector by a unit quaternion `(x, y, z, w)`.
#[inline]
pub fn quat_rotate(q: Quat, v: Vec3) -> Vec3 {
    let u = [q[0], q[1], q[2]];
    let t = scale3(cross3(u, v), 2.0);
    add3(add3(v, scale3(t, q[3])), cross3(u, t))
}

#[inline]
pub fn quat_inv_rotate(q: Quat, v: Vec3) -> Vec3 {
    quat_rotate(quat_conj(q), v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vec_and_quat_identities() {
        let a = [1.0, 2.0, 3.0];
        let b = [4.0, -5.0, 6.0];
        assert_eq!(add3(a, b), [5.0, -3.0, 9.0]);
        assert_eq!(sub3(a, b), [-3.0, 7.0, -3.0]);
        assert_eq!(dot3(a, b), 12.0);
        let c = cross3(a, b);
        assert!(dot3(c, a).abs() < 1e-5 && dot3(c, b).abs() < 1e-5);
        // 90° around Y maps +X to -Z
        let half = core::f32::consts::FRAC_1_SQRT_2;
        let q = [0.0, half, 0.0, half];
        let r = quat_rotate(q, [1.0, 0.0, 0.0]);
        assert!(r[0].abs() < 1e-5 && r[1].abs() < 1e-5 && (r[2] + 1.0).abs() < 1e-5);
        let back = quat_inv_rotate(q, r);
        assert!((back[0] - 1.0).abs() < 1e-5 && back[1].abs() < 1e-5 && back[2].abs() < 1e-5);
    }
}
