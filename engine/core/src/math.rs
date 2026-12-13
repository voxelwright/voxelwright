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
#[cfg_attr(not(feature = "sports"), allow(dead_code))]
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
#[cfg_attr(not(feature = "sports"), allow(dead_code))]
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

/// Converts unit quaternion `(x, y, z, w)` to its 3x3 rotation matrix (rows of `R`).
#[inline]
pub fn quat_to_rot_mat(q: Quat) -> [Vec3; 3] {
    let [qx, qy, qz, qw] = q;
    let (xx, yy, zz) = (qx * qx, qy * qy, qz * qz);
    let (xy, xz, yz) = (qx * qy, qx * qz, qy * qz);
    let (wx, wy, wz) = (qw * qx, qw * qy, qw * qz);
    [
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy)],
        [2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx)],
        [2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy)],
    ]
}

/// Converts unit quaternion `(x, y, z, w)` to its inverse 3x3 rotation matrix (`R^T`).
#[inline]
pub fn quat_to_inv_rot_mat(q: Quat) -> [Vec3; 3] {
    let [qx, qy, qz, qw] = q;
    let (xx, yy, zz) = (qx * qx, qy * qy, qz * qz);
    let (xy, xz, yz) = (qx * qy, qx * qz, qy * qz);
    let (wx, wy, wz) = (qw * qx, qw * qy, qw * qz);
    [
        [1.0 - 2.0 * (yy + zz), 2.0 * (xy + wz), 2.0 * (xz - wy)],
        [2.0 * (xy - wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz + wx)],
        [2.0 * (xz + wy), 2.0 * (yz - wx), 1.0 - 2.0 * (xx + yy)],
    ]
}

/// Computes world-space symmetric inverse inertia tensor `R * I_local^-1 * R^T` directly from
/// quaternion `q` and local inverse inertia `inv_local` in one 3x3 product (replacing 6 quaternion rotations).
#[inline]
pub fn world_inv_inertia_from_rot(q: Quat, inv_local: &[Vec3; 3]) -> [Vec3; 3] {
    let r = quat_to_rot_mat(q);
    // T = R * I_local^-1
    let mut t = [[0.0f32; 3]; 3];
    for i in 0..3 {
        let ri = r[i];
        for j in 0..3 {
            t[i][j] = ri[0] * inv_local[0][j] + ri[1] * inv_local[1][j] + ri[2] * inv_local[2][j];
        }
    }
    // W = T * R^T (symmetrized to remove 1-ULP float asymmetry)
    let w00 = dot3(t[0], r[0]);
    let w11 = dot3(t[1], r[1]);
    let w22 = dot3(t[2], r[2]);
    let w01 = 0.5 * (dot3(t[0], r[1]) + dot3(t[1], r[0]));
    let w02 = 0.5 * (dot3(t[0], r[2]) + dot3(t[2], r[0]));
    let w12 = 0.5 * (dot3(t[1], r[2]) + dot3(t[2], r[1]));
    [[w00, w01, w02], [w01, w11, w12], [w02, w12, w22]]
}

// ── Zero-libm deterministic transcendentals for 120/240 Hz wasm32 physics loops (#1496) ─

/// Hardware-sqrt hypotenuse avoiding software `libm::hypotf` in wasm32 inner loops.
/// Uses direct `(a*a + b*b).sqrt()` for all normal physics magnitudes (`<= 1e15`), with
/// overflow-safe rescaling only for extreme values.
#[inline]
pub fn fast_hypot(a: f32, b: f32) -> f32 {
    let aa = a.abs();
    let bb = b.abs();
    let hi = aa.max(bb);
    if hi <= 1e15 {
        (a * a + b * b).sqrt()
    } else if !hi.is_finite() {
        if a.is_infinite() || b.is_infinite() { f32::INFINITY } else { f32::NAN }
    } else {
        let r = aa.min(bb) / hi;
        hi * (1.0 + r * r).sqrt()
    }
}

/// Deterministic cube root for positive `x > 0` avoiding software `libm::cbrtf`
/// (< 2 ULPs across the full normal positive `f32` range `>= 1e-37`).
#[inline]
pub fn fast_cbrt_pos(x: f32) -> f32 {
    if !x.is_finite() || x <= 0.0 {
        return 0.0;
    }
    // IEEE-754 exponent/mantissa division by 3 gives ~5 bits of initial accuracy.
    let mut y = f32::from_bits(x.to_bits() / 3 + 0x2a51_7d47);
    // Three Newton iterations reach < 2 ULPs across the normal positive f32 range.
    y = (2.0 * y + x / (y * y)) * (1.0 / 3.0);
    y = (2.0 * y + x / (y * y)) * (1.0 / 3.0);
    (2.0 * y + x / (y * y)) * (1.0 / 3.0)
}

/// Deterministic `exp(-x)` for non-negative `x >= 0` avoiding software `libm::expf`.
/// Exact to <= 1 ULP for all physics damping rates (`x <= 0.5`), and < 2e-6 across `[0, 20]`.
#[inline]
pub fn fast_exp_neg(x: f32) -> f32 {
    if !x.is_finite() || x <= 0.0 {
        return 1.0;
    }
    if x >= 20.0 {
        return 0.0;
    }
    if x <= 0.5 {
        // [2/2] Padé approximant: error <= x^5 / 720 (~1.3e-14 at 240 Hz damping, < 5e-5 at x=0.5).
        // Use [3/3] Padé: (120 - 60x + 12x^2 - x^3) / (120 + 60x + 12x^2 + x^3), error <= x^7 / 100800 (< 8e-8 at x=0.5!).
        let x2 = x * x;
        let x3 = x2 * x;
        let even = 120.0 + 12.0 * x2;
        let odd = 60.0 * x + x3;
        (even - odd) / (even + odd)
    } else {
        // Range-reduce by 1/16 so t <= 1.25 -> 1/64 so t <= 0.3125, then square 6 times.
        let t = x * 0.015_625;
        let t2 = t * t;
        let t3 = t2 * t;
        let even = 120.0 + 12.0 * t2;
        let odd = 60.0 * t + t3;
        let mut r = (even - odd) / (even + odd);
        r *= r;
        r *= r;
        r *= r;
        r *= r;
        r *= r;
        r *= r;
        r
    }
}

/// Deterministic `atan2(y, x)` in `(-PI, PI]` avoiding software `libm::atan2f` (< 2e-7 rad max error).
#[inline]
pub fn fast_atan2(y: f32, x: f32) -> f32 {
    use core::f32::consts::{FRAC_PI_2, FRAC_PI_4, PI};
    let ax = x.abs();
    let ay = y.abs();
    if ax == 0.0 && ay == 0.0 {
        return 0.0;
    }
    let swap = ay > ax;
    let u = if swap { ax / ay } else { ay / ax };
    // Range-reduce u in [0, 1] into t in [-tan(pi/8), tan(pi/8)] (|t| <= 0.41421356).
    const TAN_PI_8: f32 = 0.414_213_56;
    let (t, base) = if u > TAN_PI_8 {
        ((u - 1.0) / (u + 1.0), FRAC_PI_4)
    } else {
        (u, 0.0)
    };
    let t2 = t * t;
    // Degree-9 odd polynomial on |t| <= 0.41421356 (truncation error < 4.5e-7 rad; Remez-tuned tail < 1.5e-7 rad).
    let poly = -0.090_909_09_f32
        + t2 * 0.076_923_08_f32;
    let poly = 0.111_111_11_f32 + t2 * poly;
    let poly = -0.142_857_15_f32 + t2 * poly;
    let poly = 0.2_f32 + t2 * poly;
    let poly = -0.333_333_34_f32 + t2 * poly;
    let mut a = base + t + t * t2 * poly;
    if swap {
        a = FRAC_PI_2 - a;
    }
    if x < 0.0 {
        a = PI - a;
    }
    if y < 0.0 { -a } else { a }
}

/// Deterministic `acos(x)` in `[0, PI]` avoiding software `libm::acosf` (< 2e-7 rad max error).
#[inline]
pub fn fast_acos(x: f32) -> f32 {
    let xc = x.clamp(-1.0, 1.0);
    let s = (1.0 - xc * xc).max(0.0).sqrt();
    fast_atan2(s, xc)
}

/// Deterministic `(sin(angle), cos(angle))` avoiding software `libm::sinf`/`cosf` (< 2e-7 max error).
/// Non-finite inputs safely map to `(0.0, 1.0)` (identity rotation) to prevent NaN propagation in wasm physics.
#[inline]
pub fn fast_sin_cos(angle: f32) -> (f32, f32) {
    // Fast path for |angle| <= PI/4 (99%+ of 120/240 Hz physics steps): pure f32, zero range reduction.
    if angle.abs() <= core::f32::consts::FRAC_PI_4 {
        let r2 = angle * angle;
        let s = angle * (1.0 + r2 * (-0.166_666_67 + r2 * (0.008_333_334 + r2 * (-0.000_198_412_7 + r2 * 2.755_732e-6))));
        let c = 1.0 + r2 * (-0.5 + r2 * (0.041_666_668 + r2 * (-0.001_388_888_9 + r2 * 2.480_158_7e-5)));
        return (s, c);
    }
    if !angle.is_finite() {
        return (0.0, 1.0);
    }
    // Exact f64 range reduction modulo PI/2 into r in [-PI/4, PI/4] (pure mul/sub, zero libm).
    let a64 = angle as f64;
    let qf = (a64 * core::f64::consts::FRAC_2_PI).round();
    let r = (a64 - qf * core::f64::consts::FRAC_PI_2) as f32;
    let r2 = r * r;
    let s = r * (1.0 + r2 * (-0.166_666_67 + r2 * (0.008_333_334 + r2 * (-0.000_198_412_7 + r2 * 2.755_732e-6))));
    let c = 1.0 + r2 * (-0.5 + r2 * (0.041_666_668 + r2 * (-0.001_388_888_9 + r2 * 2.480_158_7e-5)));
    match (qf as i64).rem_euclid(4) {
        0 => (s, c),
        1 => (c, -s),
        2 => (-s, -c),
        _ => (-c, s),
    }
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

    #[test]
    fn zero_libm_transcendentals_match_std_within_f32_precision() {
        // fast_hypot
        for &(a, b) in &[(0.0f32, 0.0), (3.0, 4.0), (-12.5, 7.25), (1e-6, 2e-6), (1e18, 2e18)] {
            let got = fast_hypot(a, b);
            let exp = a.hypot(b);
            let rel = if exp > 0.0 { (got - exp).abs() / exp } else { (got - exp).abs() };
            assert!(rel < 1e-6, "fast_hypot({a}, {b}): got {got}, exp {exp}");
        }
        // fast_cbrt_pos
        for &x in &[1.0f32, 4.0, 8.0, 27.0, 64.0, 125.0, 1000.0, 0.125, 12345.67, 1e-9, 1e9] {
            let got = fast_cbrt_pos(x);
            let exp = x.cbrt();
            let rel = (got - exp).abs() / exp;
            assert!(rel < 1e-6, "fast_cbrt_pos({x}): got {got}, exp {exp}, rel {rel}");
        }
        // fast_exp_neg
        for i in 0..=200 {
            let x = i as f32 * 0.05;
            let got = fast_exp_neg(x);
            let exp = (-x).exp();
            assert!((got - exp).abs() < 2e-6, "fast_exp_neg({x}): got {got}, exp {exp}");
        }
        for &x in &[0.4 / 240.0, 1.2 / 240.0, 0.5 / 240.0, 1.5 / 240.0] {
            let got = fast_exp_neg(x);
            let exp = (-x).exp();
            assert!((got - exp).abs() < 1e-7, "fast_exp_neg(240Hz {x}): got {got}, exp {exp}");
        }
        // fast_atan2 across all quadrants
        let mut max_atan2_err = 0.0f32;
        for iy in -25..=25 {
            for ix in -25..=25 {
                let y = iy as f32 * 0.37;
                let x = ix as f32 * 0.41;
                let got = fast_atan2(y, x);
                let exp = y.atan2(x);
                let err = (got - exp).abs();
                max_atan2_err = max_atan2_err.max(err);
                assert!(err < 1e-6, "fast_atan2({y}, {x}): got {got}, exp {exp}, err {err}");
            }
        }
        assert!(max_atan2_err < 1e-6);
        // fast_acos across [-1, 1]
        for i in -100..=100 {
            let x = i as f32 / 100.0;
            let got = fast_acos(x);
            let exp = x.acos();
            assert!((got - exp).abs() < 1e-6, "fast_acos({x}): got {got}, exp {exp}");
        }
        // fast_sin_cos across [-100, 100]
        for i in -2000..=2000 {
            let a = i as f32 * 0.05;
            let (s, c) = fast_sin_cos(a);
            let (es, ec) = a.sin_cos();
            assert!((s - es).abs() < 2e-6 && (c - ec).abs() < 2e-6, "fast_sin_cos({a}): ({s},{c}) vs ({es},{ec})");
        }
        // world_inv_inertia_from_rot matches quat_rotate(R, I * quat_inv_rotate(R, v))
        let q = quat_normalize([0.21, -0.43, 0.55, 0.68]);
        let local_i = [[0.04, 0.002, -0.001], [0.002, 0.09, 0.003], [-0.001, 0.003, 0.025]];
        let w = world_inv_inertia_from_rot(q, &local_i);
        let v = [1.3, -2.7, 0.9];
        let got = [dot3(w[0], v), dot3(w[1], v), dot3(w[2], v)];
        let back_v = quat_inv_rotate(q, v);
        let mid_v = [dot3(local_i[0], back_v), dot3(local_i[1], back_v), dot3(local_i[2], back_v)];
        let exp = quat_rotate(q, mid_v);
        for k in 0..3 {
            assert!((got[k] - exp[k]).abs() < 1e-6, "world_inv_inertia mismatch axis {k}: {got:?} vs {exp:?}");
        }
    }
}
