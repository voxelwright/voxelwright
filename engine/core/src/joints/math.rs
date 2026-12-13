//! Scalar 3D, quaternion, 3x3 matrix, and 4-wide batch math for `joints`.

use std::collections::HashMap;
use std::f32::consts::{PI, TAU};
use std::hash::{BuildHasherDefault, Hasher};

// ── Deterministic fast hasher (same Mix pattern as bodies.rs) ───────────────

#[derive(Default, Clone, Copy)]
pub(super) struct IdMix(u64);

impl Hasher for IdMix {
    fn finish(&self) -> u64 {
        self.0
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0 ^ b as u64).wrapping_mul(0x100_0000_01b3);
        }
    }
    fn write_u32(&mut self, v: u32) {
        self.0 = (self.0.rotate_left(23) ^ v as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
}

pub(super) type IdMap<V> = HashMap<u32, V, BuildHasherDefault<IdMix>>;

pub(super) type V3 = [f32; 3];
pub(super) type Q4 = [f32; 4];
pub(super) type M3 = [[f32; 3]; 3];

pub(super) const ZERO3: V3 = [0.0, 0.0, 0.0];
pub(super) const ID_QUAT: Q4 = [0.0, 0.0, 0.0, 1.0];
pub(super) const ZERO_M3: M3 = [[0.0; 3]; 3];
pub(super) const FLAT_ID_LIMIT: usize = 8192;

// ── Scalar 3D & quaternion math (deterministic IEEE-754) ────────────────────

#[inline]
pub(super) fn v_add(a: V3, b: V3) -> V3 {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub(super) fn v_sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub(super) fn v_scale(a: V3, k: f32) -> V3 {
    [a[0] * k, a[1] * k, a[2] * k]
}

#[inline]
pub(super) fn v_neg(a: V3) -> V3 {
    [-a[0], -a[1], -a[2]]
}

#[inline]
pub(super) fn v_dot(a: V3, b: V3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub(super) fn v_cross(a: V3, b: V3) -> V3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
pub(super) fn v_len_sq(a: V3) -> f32 {
    v_dot(a, a)
}

#[inline]
pub(super) fn v_len(a: V3) -> f32 {
    v_len_sq(a).sqrt()
}

#[inline]
pub(super) fn v_unit_or(a: V3, fallback: V3) -> V3 {
    let l = v_len(a);
    if l > 1e-6 { v_scale(a, 1.0 / l) } else { fallback }
}

/// Deterministic orthonormal pair `(t1, t2)` perpendicular to unit vector `n`.
#[inline]
pub(super) fn ortho_basis(n: V3) -> (V3, V3) {
    let ref_v = if n[0].abs() < 0.8 { [1.0, 0.0, 0.0] } else { [0.0, 1.0, 0.0] };
    let t1 = v_unit_or(v_cross(n, ref_v), [0.0, 1.0, 0.0]);
    let t2 = v_cross(n, t1);
    (t1, t2)
}

/// Orthonormalizes `cand` perpendicular to unit vector `axis`, falling back deterministically.
#[inline]
pub(super) fn ortho_perp(axis: V3, cand: V3) -> V3 {
    let proj = v_sub(cand, v_scale(axis, v_dot(cand, axis)));
    let l = v_len(proj);
    if l > 1e-5 { v_scale(proj, 1.0 / l) } else { ortho_basis(axis).0 }
}

/// Hamilton quaternion product `a * b` with `[x, y, z, w]` layout.
#[inline]
pub fn quat_mul(a: Q4, b: Q4) -> Q4 {
    [
        a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
        a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
        a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
        a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
    ]
}

#[inline]
pub fn quat_conj(q: Q4) -> Q4 {
    [-q[0], -q[1], -q[2], q[3]]
}

#[inline]
pub(super) fn quat_dot(a: Q4, b: Q4) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
}

/// Angle (radians, `0..=PI`) of the turn from `a` to `b`.
#[inline]
pub fn quat_angle(a: Q4, b: Q4) -> f32 {
    let d = quat_mul(quat_conj(a), b);
    let v = (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]).sqrt();
    2.0 * v.atan2(d[3].abs())
}

#[inline]
pub fn quat_norm(q: Q4) -> Q4 {
    let l = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
    if l > 1e-8 && l.is_finite() {
        let inv = 1.0 / l;
        [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
    } else {
        ID_QUAT
    }
}

/// Rotates `v` by unit quaternion `q` (`q * v * q^-1`), matching `bodies::turn`.
#[inline]
pub fn quat_rotate(q: Q4, v: V3) -> V3 {
    let u = [q[0], q[1], q[2]];
    let t = v_scale(v_cross(u, v), 2.0);
    v_add(v_add(v, v_scale(t, q[3])), v_cross(u, t))
}

/// Rotates `v` by the inverse of unit quaternion `q`, matching `bodies::back`.
#[inline]
pub fn quat_inv_rotate(q: Q4, v: V3) -> V3 {
    quat_rotate(quat_conj(q), v)
}

/// Builds a unit quaternion rotating by `angle` radians around `axis`.
#[inline]
pub fn quat_from_axis_angle(axis: V3, angle: f32) -> Q4 {
    let a = v_unit_or(axis, [0.0, 1.0, 0.0]);
    let (s, c) = (0.5 * angle).sin_cos();
    [a[0] * s, a[1] * s, a[2] * s, c]
}

/// Builds a joint basis quaternion whose local `+X` axis aligns with `twist_axis`.
pub fn frame_from_twist_axis(twist_axis: V3) -> Q4 {
    let x = v_unit_or(twist_axis, [1.0, 0.0, 0.0]);
    let (y, z) = ortho_basis(x);
    // Rotation matrix with columns [x, y, z] -> quaternion.
    let m00 = x[0];
    let m01 = y[0];
    let m02 = z[0];
    let m10 = x[1];
    let m11 = y[1];
    let m12 = z[1];
    let m20 = x[2];
    let m21 = y[2];
    let m22 = z[2];
    let tr = m00 + m11 + m22;
    let q = if tr > 0.0 {
        let s = (tr + 1.0).sqrt() * 2.0;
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
    quat_norm(q)
}

/// Shortest world-space rotation vector `e` such that `q_current = exp(e / 2) * q_target`.
#[inline]
pub(super) fn quat_error_vec(q_current: Q4, q_target: Q4) -> V3 {
    let mut qe = quat_mul(q_current, quat_conj(q_target));
    if qe[3] < 0.0 {
        qe = [-qe[0], -qe[1], -qe[2], -qe[3]];
    }
    let v = [qe[0], qe[1], qe[2]];
    let sin_half = v_len(v);
    if sin_half < 1e-6 {
        v_scale(v, 2.0)
    } else {
        let angle = 2.0 * sin_half.atan2(qe[3]);
        v_scale(v, angle / sin_half)
    }
}

/// Integrates unit quaternion `q` by world angular velocity `omega` over `dt` using exact SO(3) exp.
#[inline]
pub(crate) fn quat_integrate(q: Q4, omega: V3, dt: f32) -> Q4 {
    let w_len = v_len(omega);
    let angle = w_len * dt;
    if angle < 1e-6 {
        let dq = [
            0.5 * dt * (omega[0] * q[3] + omega[1] * q[2] - omega[2] * q[1]),
            0.5 * dt * (omega[1] * q[3] + omega[2] * q[0] - omega[0] * q[2]),
            0.5 * dt * (omega[2] * q[3] + omega[0] * q[1] - omega[1] * q[0]),
            0.5 * dt * (-omega[0] * q[0] - omega[1] * q[1] - omega[2] * q[2]),
        ];
        quat_norm([q[0] + dq[0], q[1] + dq[1], q[2] + dq[2], q[3] + dq[3]])
    } else {
        let half = 0.5 * angle;
        let s = half.sin() / w_len;
        let c = half.cos();
        quat_norm(quat_mul([omega[0] * s, omega[1] * s, omega[2] * s, c], q))
    }
}

/// Wraps an angle difference into `(-PI, PI]` in O(1) time without looping.
#[inline]
pub(super) fn wrap_pi(a: f32) -> f32 {
    if !a.is_finite() {
        return 0.0;
    }
    if a > -PI && a <= PI {
        return a;
    }
    let w = ((a as f64 + std::f64::consts::PI).rem_euclid(std::f64::consts::TAU) - std::f64::consts::PI) as f32;
    if w <= -PI { w + TAU } else { w }
}

#[inline]
pub(super) fn m3_mul_v(m: &M3, v: V3) -> V3 {
    [v_dot(m[0], v), v_dot(m[1], v), v_dot(m[2], v)]
}

#[inline]
pub(super) fn m3_add(a: &M3, b: &M3) -> M3 {
    [
        [a[0][0] + b[0][0], a[0][1] + b[0][1], a[0][2] + b[0][2]],
        [a[1][0] + b[1][0], a[1][1] + b[1][1], a[1][2] + b[1][2]],
        [a[2][0] + b[2][0], a[2][1] + b[2][1], a[2][2] + b[2][2]],
    ]
}

/// Transforms a local-space inverse inertia tensor into world space: `R * I_local^-1 * R^T`.
pub fn world_inv_inertia(rot: Q4, inv_inertia_local: M3) -> M3 {
    let basis = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut cols = [ZERO3; 3];
    for j in 0..3 {
        let u = quat_inv_rotate(rot, basis[j]);
        let w = m3_mul_v(&inv_inertia_local, u);
        cols[j] = quat_rotate(rot, w);
    }
    // Symmetrize to remove 1-ULP float asymmetry.
    let m01 = 0.5 * (cols[1][0] + cols[0][1]);
    let m02 = 0.5 * (cols[2][0] + cols[0][2]);
    let m12 = 0.5 * (cols[2][1] + cols[1][2]);
    [
        [cols[0][0], m01, m02],
        [m01, cols[1][1], m12],
        [m02, m12, cols[2][2]],
    ]
}

/// Computes the 3×3 inverse effective mass matrix `K = (w_a + w_b) I + [r_a]_x^T I_a^-1 [r_a]_x + [r_b]_x^T I_b^-1 [r_b]_x`.
#[inline]
pub(super) fn point_k_matrix(inv_mass_sum: f32, ra: V3, ia: &M3, rb: V3, ib: &M3) -> M3 {
    let basis = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]];
    let mut cols = [ZERO3; 3];
    for j in 0..3 {
        let ua = v_cross(ra, basis[j]);
        let ta = m3_mul_v(ia, ua);
        let ca = v_cross(ta, ra);

        let ub = v_cross(rb, basis[j]);
        let tb = m3_mul_v(ib, ub);
        let cb = v_cross(tb, rb);

        cols[j] = v_add(ca, cb);
        cols[j][j] += inv_mass_sum;
    }
    let m01 = 0.5 * (cols[1][0] + cols[0][1]);
    let m02 = 0.5 * (cols[2][0] + cols[0][2]);
    let m12 = 0.5 * (cols[2][1] + cols[1][2]);
    [
        [cols[0][0], m01, m02],
        [m01, cols[1][1], m12],
        [m02, m12, cols[2][2]],
    ]
}

/// Safe 3×3 matrix inverse via cofactors; returns zero matrix if singular.
#[inline]
pub(super) fn m3_inv(m: &M3) -> M3 {
    let c0 = v_cross(m[1], m[2]);
    let c1 = v_cross(m[2], m[0]);
    let c2 = v_cross(m[0], m[1]);
    let det = v_dot(m[0], c0);
    if det.abs() <= 1e-12 {
        return ZERO_M3;
    }
    let inv = 1.0 / det;
    [
        [c0[0] * inv, c1[0] * inv, c2[0] * inv],
        [c0[1] * inv, c1[1] * inv, c2[1] * inv],
        [c0[2] * inv, c1[2] * inv, c2[2] * inv],
    ]
}

/// Safe symmetric 2×2 matrix inverse; returns `(0, 0, 0)` if singular.
#[inline]
pub(super) fn sym2_inv(m00: f32, m01: f32, m11: f32) -> (f32, f32, f32) {
    let det = m00 * m11 - m01 * m01;
    if det.abs() <= 1e-12 {
        return (0.0, 0.0, 0.0);
    }
    let inv = 1.0 / det;
    (m11 * inv, -m01 * inv, m00 * inv)
}

#[inline]
pub(super) fn linear_row_k(inv_mass_sum: f32, ra: V3, ia: &M3, rb: V3, ib: &M3, axis: V3) -> f32 {
    let rxa = v_cross(ra, axis);
    let rxb = v_cross(rb, axis);
    inv_mass_sum + v_dot(rxa, m3_mul_v(ia, rxa)) + v_dot(rxb, m3_mul_v(ib, rxb))
}

#[inline]
pub(super) fn angular_row_k(ia: &M3, ib: &M3, axis: V3) -> f32 {
    v_dot(axis, m3_mul_v(ia, axis)) + v_dot(axis, m3_mul_v(ib, axis))
}

// ── Explicit wasm32 SIMD (`core::arch::wasm32::f32x4`) with scalar fallback ─

/// 4-wide `f32` lane vector backed by `core::arch::wasm32::v128` on `wasm32 +simd128`
/// and `[f32; 4]` elsewhere, keeping identical IEEE-754 operations across both paths.
#[derive(Clone, Copy)]
struct F32x4 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    v: core::arch::wasm32::v128,
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    v: [f32; 4],
}

impl F32x4 {
    #[inline]
    fn splat(x: f32) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_splat(x) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self { v: [x, x, x, x] }
        }
    }

    #[inline]
    fn from_array(a: [f32; 4]) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4(a[0], a[1], a[2], a[3]) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self { v: a }
        }
    }

    #[inline]
    fn to_array(self) -> [f32; 4] {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::f32x4_extract_lane;
            [
                f32x4_extract_lane::<0>(self.v),
                f32x4_extract_lane::<1>(self.v),
                f32x4_extract_lane::<2>(self.v),
                f32x4_extract_lane::<3>(self.v),
            ]
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            self.v
        }
    }

    #[inline]
    fn add(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_add(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0] + rhs.v[0],
                    self.v[1] + rhs.v[1],
                    self.v[2] + rhs.v[2],
                    self.v[3] + rhs.v[3],
                ],
            }
        }
    }

    #[inline]
    fn sub(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_sub(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0] - rhs.v[0],
                    self.v[1] - rhs.v[1],
                    self.v[2] - rhs.v[2],
                    self.v[3] - rhs.v[3],
                ],
            }
        }
    }

    #[inline]
    fn mul(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_mul(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0] * rhs.v[0],
                    self.v[1] * rhs.v[1],
                    self.v[2] * rhs.v[2],
                    self.v[3] * rhs.v[3],
                ],
            }
        }
    }

    #[inline]
    fn neg(self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_neg(self.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self { v: [-self.v[0], -self.v[1], -self.v[2], -self.v[3]] }
        }
    }

    #[inline]
    fn clamp(self, lo: Self, hi: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::{f32x4_max, f32x4_min};
            Self { v: f32x4_min(f32x4_max(self.v, lo.v), hi.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0].max(lo.v[0]).min(hi.v[0]),
                    self.v[1].max(lo.v[1]).min(hi.v[1]),
                    self.v[2].max(lo.v[2]).min(hi.v[2]),
                    self.v[3].max(lo.v[3]).min(hi.v[3]),
                ],
            }
        }
    }
}

/// 4-wide batched dot product `a · b`, SIMD-accelerated on `wasm32 +simd128`.
#[inline]
pub fn dot4(
    ax: [f32; 4],
    ay: [f32; 4],
    az: [f32; 4],
    bx: [f32; 4],
    by: [f32; 4],
    bz: [f32; 4],
) -> [f32; 4] {
    let x = F32x4::from_array(ax).mul(F32x4::from_array(bx));
    let y = F32x4::from_array(ay).mul(F32x4::from_array(by));
    let z = F32x4::from_array(az).mul(F32x4::from_array(bz));
    x.add(y).add(z).to_array()
}

/// 4-wide batched cross product `a × b`, SIMD-accelerated on `wasm32 +simd128`.
#[inline]
pub fn cross4(
    ax: [f32; 4],
    ay: [f32; 4],
    az: [f32; 4],
    bx: [f32; 4],
    by: [f32; 4],
    bz: [f32; 4],
) -> ([f32; 4], [f32; 4], [f32; 4]) {
    let (ax, ay, az) = (F32x4::from_array(ax), F32x4::from_array(ay), F32x4::from_array(az));
    let (bx, by, bz) = (F32x4::from_array(bx), F32x4::from_array(by), F32x4::from_array(bz));
    let cx = ay.mul(bz).sub(az.mul(by));
    let cy = az.mul(bx).sub(ax.mul(bz));
    let cz = ax.mul(by).sub(ay.mul(bx));
    (cx.to_array(), cy.to_array(), cz.to_array())
}

/// 4-wide batched quaternion vector rotation `q * v * q^-1`, SIMD-accelerated on `wasm32 +simd128`.
#[inline]
pub fn quat_rotate4(
    qx: [f32; 4],
    qy: [f32; 4],
    qz: [f32; 4],
    qw: [f32; 4],
    vx: [f32; 4],
    vy: [f32; 4],
    vz: [f32; 4],
) -> ([f32; 4], [f32; 4], [f32; 4]) {
    let two = F32x4::splat(2.0);
    let (ux, uy, uz, w) = (
        F32x4::from_array(qx),
        F32x4::from_array(qy),
        F32x4::from_array(qz),
        F32x4::from_array(qw),
    );
    let (vx, vy, vz) = (F32x4::from_array(vx), F32x4::from_array(vy), F32x4::from_array(vz));
    // t = 2 * (u × v)
    let tx = two.mul(uy.mul(vz).sub(uz.mul(vy)));
    let ty = two.mul(uz.mul(vx).sub(ux.mul(vz)));
    let tz = two.mul(ux.mul(vy).sub(uy.mul(vx)));
    // out = v + w * t + u × t
    let utx = uy.mul(tz).sub(uz.mul(ty));
    let uty = uz.mul(tx).sub(ux.mul(tz));
    let utz = ux.mul(ty).sub(uy.mul(tx));
    let ox = vx.add(w.mul(tx)).add(utx);
    let oy = vy.add(w.mul(ty)).add(uty);
    let oz = vz.add(w.mul(tz)).add(utz);
    (ox.to_array(), oy.to_array(), oz.to_array())
}

/// 4-wide SoA batch of scalar distance / rope / cable / winch constraint rows.
#[derive(Clone, Copy, Debug)]
pub struct DistanceBatch4 {
    /// Unit constraint direction `n` pointing from anchor A to anchor B.
    pub nx: [f32; 4],
    pub ny: [f32; 4],
    pub nz: [f32; 4],
    /// World lever arms `r_a = p_a - x_a`, `r_b = p_b - x_b`.
    pub rax: [f32; 4],
    pub ray: [f32; 4],
    pub raz: [f32; 4],
    pub rbx: [f32; 4],
    pub rby: [f32; 4],
    pub rbz: [f32; 4],
    /// Precomputed angular impulse responses `I_a^-1 (r_a × n)` and `I_b^-1 (r_b × n)`.
    pub i_rxa_x: [f32; 4],
    pub i_rxa_y: [f32; 4],
    pub i_rxa_z: [f32; 4],
    pub i_rxb_x: [f32; 4],
    pub i_rxb_y: [f32; 4],
    pub i_rxb_z: [f32; 4],
    /// Inverse masses of A and B (`0.0` for static).
    pub inv_ma: [f32; 4],
    pub inv_mb: [f32; 4],
    /// Scalar effective mass `1 / K` (0.0 if degenerate/inactive).
    pub eff_mass: [f32; 4],
    /// TGS-Soft coefficients for each lane.
    pub bias_rate: [f32; 4],
    pub mass_coeff: [f32; 4],
    pub impulse_coeff: [f32; 4],
    /// Constraint error `C`, target relative velocity (e.g. `-winch_speed`), impulse bounds.
    pub error: [f32; 4],
    pub target_vel: [f32; 4],
    pub lambda_min: [f32; 4],
    pub lambda_max: [f32; 4],
    /// Accumulated impulse per lane (updated in place).
    pub lambda: [f32; 4],
}

/// 4-wide SoA body velocities updated by [`solve_distance_batch_4`].
#[derive(Clone, Copy, Debug)]
pub struct BodyVelBatch4 {
    pub vax: [f32; 4],
    pub vay: [f32; 4],
    pub vaz: [f32; 4],
    pub wax: [f32; 4],
    pub way: [f32; 4],
    pub waz: [f32; 4],
    pub vbx: [f32; 4],
    pub vby: [f32; 4],
    pub vbz: [f32; 4],
    pub wbx: [f32; 4],
    pub wby: [f32; 4],
    pub wbz: [f32; 4],
}

/// Evaluates and applies 4 distance/rope/cable/winch TGS-Soft constraint rows in parallel
/// using 4-wide `f32x4` SIMD on `wasm32 +simd128` (and identical scalar fallback on native).
/// Returns the applied delta impulses `[f32; 4]`.
pub fn solve_distance_batch_4(batch: &mut DistanceBatch4, vel: &mut BodyVelBatch4) -> [f32; 4] {
    let (wa_x_ra_x, wa_x_ra_y, wa_x_ra_z) = cross4(
        vel.wax, vel.way, vel.waz, batch.rax, batch.ray, batch.raz,
    );
    let (wb_x_rb_x, wb_x_rb_y, wb_x_rb_z) = cross4(
        vel.wbx, vel.wby, vel.wbz, batch.rbx, batch.rby, batch.rbz,
    );

    let vrel_x = F32x4::from_array(vel.vbx)
        .add(F32x4::from_array(wb_x_rb_x))
        .sub(F32x4::from_array(vel.vax).add(F32x4::from_array(wa_x_ra_x)));
    let vrel_y = F32x4::from_array(vel.vby)
        .add(F32x4::from_array(wb_x_rb_y))
        .sub(F32x4::from_array(vel.vay).add(F32x4::from_array(wa_x_ra_y)));
    let vrel_z = F32x4::from_array(vel.vbz)
        .add(F32x4::from_array(wb_x_rb_z))
        .sub(F32x4::from_array(vel.vaz).add(F32x4::from_array(wa_x_ra_z)));

    let jv = F32x4::from_array(dot4(
        vrel_x.to_array(),
        vrel_y.to_array(),
        vrel_z.to_array(),
        batch.nx,
        batch.ny,
        batch.nz,
    ));

    let old_l = F32x4::from_array(batch.lambda);
    let rhs = jv
        .sub(F32x4::from_array(batch.target_vel))
        .add(F32x4::from_array(batch.bias_rate).mul(F32x4::from_array(batch.error)));
    let dl_raw = F32x4::from_array(batch.eff_mass)
        .mul(F32x4::from_array(batch.mass_coeff))
        .mul(rhs)
        .neg()
        .sub(F32x4::from_array(batch.impulse_coeff).mul(old_l));

    let new_l = old_l
        .add(dl_raw)
        .clamp(F32x4::from_array(batch.lambda_min), F32x4::from_array(batch.lambda_max));
    let dl = new_l.sub(old_l);
    batch.lambda = new_l.to_array();

    let (nx, ny, nz) = (
        F32x4::from_array(batch.nx),
        F32x4::from_array(batch.ny),
        F32x4::from_array(batch.nz),
    );
    let dl_ma = dl.mul(F32x4::from_array(batch.inv_ma));
    let dl_mb = dl.mul(F32x4::from_array(batch.inv_mb));

    vel.vax = F32x4::from_array(vel.vax).sub(nx.mul(dl_ma)).to_array();
    vel.vay = F32x4::from_array(vel.vay).sub(ny.mul(dl_ma)).to_array();
    vel.vaz = F32x4::from_array(vel.vaz).sub(nz.mul(dl_ma)).to_array();

    vel.vbx = F32x4::from_array(vel.vbx).add(nx.mul(dl_mb)).to_array();
    vel.vby = F32x4::from_array(vel.vby).add(ny.mul(dl_mb)).to_array();
    vel.vbz = F32x4::from_array(vel.vbz).add(nz.mul(dl_mb)).to_array();

    vel.wax = F32x4::from_array(vel.wax)
        .sub(F32x4::from_array(batch.i_rxa_x).mul(dl))
        .to_array();
    vel.way = F32x4::from_array(vel.way)
        .sub(F32x4::from_array(batch.i_rxa_y).mul(dl))
        .to_array();
    vel.waz = F32x4::from_array(vel.waz)
        .sub(F32x4::from_array(batch.i_rxa_z).mul(dl))
        .to_array();

    vel.wbx = F32x4::from_array(vel.wbx)
        .add(F32x4::from_array(batch.i_rxb_x).mul(dl))
        .to_array();
    vel.wby = F32x4::from_array(vel.wby)
        .add(F32x4::from_array(batch.i_rxb_y).mul(dl))
        .to_array();
    vel.wbz = F32x4::from_array(vel.wbz)
        .add(F32x4::from_array(batch.i_rxb_z).mul(dl))
        .to_array();

    dl.to_array()
}

