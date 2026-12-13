//! Shared 4-wide `wasm32::simd128` (`f32x4`) physics kernels with bit-exact scalar fallback (#1496).
//!
//! Single owner for `F32x4` / `Mask4` across `broadphase`, `bodies`, and `joints`.
//! Every kernel executes identical IEEE-754 arithmetic in identical lane order on both
//! `wasm32 +simd128` (`core::arch::wasm32::v128`) and native scalar (`[f32; 4]`) targets.

/// Compact 32-byte L1-cache-resident body velocity state used by the 4-wide contact solver.
/// Laid out as two 16-byte-aligned 4-lane vectors `(vx, vy, vz, inv_mass)` and `(wx, wy, wz, 0)`
/// so 4-wide SIMD gather/scatter runs via a single 4x4 `i32x4_shuffle` transpose.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C, align(16))]
pub struct SolverVel {
    pub vx: f32,
    pub vy: f32,
    pub vz: f32,
    pub inv_mass: f32,
    pub wx: f32,
    pub wy: f32,
    pub wz: f32,
    pub _pad: f32,
}

impl SolverVel {
    #[inline]
    pub const fn new(vel: [f32; 3], spin: [f32; 3], inv_mass: f32) -> Self {
        Self {
            vx: vel[0],
            vy: vel[1],
            vz: vel[2],
            inv_mass,
            wx: spin[0],
            wy: spin[1],
            wz: spin[2],
            _pad: 0.0,
        }
    }

    #[inline]
    pub const fn vel(&self) -> [f32; 3] {
        [self.vx, self.vy, self.vz]
    }

    #[inline]
    pub const fn spin(&self) -> [f32; 3] {
        [self.wx, self.wy, self.wz]
    }

    #[inline]
    fn load_lin(self) -> F32x4 {
        F32x4::from_array([self.vx, self.vy, self.vz, self.inv_mass])
    }

    #[inline]
    fn load_ang(self) -> F32x4 {
        F32x4::from_array([self.wx, self.wy, self.wz, self._pad])
    }

    #[inline]
    fn store_lin(&mut self, v: F32x4) {
        let a = v.to_array();
        self.vx = a[0];
        self.vy = a[1];
        self.vz = a[2];
        self.inv_mass = a[3];
    }

    #[inline]
    fn store_ang(&mut self, v: F32x4) {
        let a = v.to_array();
        self.wx = a[0];
        self.wy = a[1];
        self.wz = a[2];
        self._pad = a[3];
    }
}

/// 4-lane boolean mask (`0` = false, `0xFFFF_FFFF` = true per lane).
#[derive(Clone, Copy)]
pub struct Mask4 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    v: core::arch::wasm32::v128,
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    v: [u32; 4],
}

impl Mask4 {
    #[inline]
    pub fn and(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::v128_and(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0] & rhs.v[0],
                    self.v[1] & rhs.v[1],
                    self.v[2] & rhs.v[2],
                    self.v[3] & rhs.v[3],
                ],
            }
        }
    }

    #[inline]
    pub fn or(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::v128_or(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0] | rhs.v[0],
                    self.v[1] | rhs.v[1],
                    self.v[2] | rhs.v[2],
                    self.v[3] | rhs.v[3],
                ],
            }
        }
    }

    /// Returns a 4-bit mask where bit `k` is set iff lane `k` is true.
    #[inline]
    pub fn bitmask(self) -> u32 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            core::arch::wasm32::i32x4_bitmask(self.v) as u32
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            (self.v[0] & 1)
                | ((self.v[1] & 1) << 1)
                | ((self.v[2] & 1) << 2)
                | ((self.v[3] & 1) << 3)
        }
    }

    /// Returns true iff all 4 lanes are true.
    #[inline]
    pub fn all_true(self) -> bool {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            core::arch::wasm32::i32x4_all_true(self.v)
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            (self.v[0] & self.v[1] & self.v[2] & self.v[3]) != 0
        }
    }

    /// Per-lane conditional select: returns `if_true` where mask is set, else `if_false`.
    #[inline]
    pub fn select(self, if_true: F32x4, if_false: F32x4) -> F32x4 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            F32x4 { v: core::arch::wasm32::v128_bitselect(if_true.v, if_false.v, self.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            F32x4 {
                v: [
                    if self.v[0] != 0 { if_true.v[0] } else { if_false.v[0] },
                    if self.v[1] != 0 { if_true.v[1] } else { if_false.v[1] },
                    if self.v[2] != 0 { if_true.v[2] } else { if_false.v[2] },
                    if self.v[3] != 0 { if_true.v[3] } else { if_false.v[3] },
                ],
            }
        }
    }
}

/// 4-wide `f32` SIMD vector backed by `core::arch::wasm32::v128` on `wasm32 +simd128`
/// and `[f32; 4]` elsewhere, keeping identical IEEE-754 operations across both paths.
#[derive(Clone, Copy)]
pub struct F32x4 {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    v: core::arch::wasm32::v128,
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    v: [f32; 4],
}

impl F32x4 {
    #[inline]
    pub fn splat(x: f32) -> Self {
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
    pub fn from_array(a: [f32; 4]) -> Self {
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
    pub fn to_array(self) -> [f32; 4] {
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

    /// 4x4 in-register matrix transpose (`i32x4_shuffle` on `wasm32 +simd128`).
    #[inline]
    pub fn transpose4x4(r0: Self, r1: Self, r2: Self, r3: Self) -> (Self, Self, Self, Self) {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            use core::arch::wasm32::i32x4_shuffle;
            let t0 = i32x4_shuffle::<0, 1, 4, 5>(r0.v, r1.v);
            let t1 = i32x4_shuffle::<2, 3, 6, 7>(r0.v, r1.v);
            let t2 = i32x4_shuffle::<0, 1, 4, 5>(r2.v, r3.v);
            let t3 = i32x4_shuffle::<2, 3, 6, 7>(r2.v, r3.v);
            (
                Self { v: i32x4_shuffle::<0, 2, 4, 6>(t0, t2) },
                Self { v: i32x4_shuffle::<1, 3, 5, 7>(t0, t2) },
                Self { v: i32x4_shuffle::<0, 2, 4, 6>(t1, t3) },
                Self { v: i32x4_shuffle::<1, 3, 5, 7>(t1, t3) },
            )
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            (
                Self { v: [r0.v[0], r1.v[0], r2.v[0], r3.v[0]] },
                Self { v: [r0.v[1], r1.v[1], r2.v[1], r3.v[1]] },
                Self { v: [r0.v[2], r1.v[2], r2.v[2], r3.v[2]] },
                Self { v: [r0.v[3], r1.v[3], r2.v[3], r3.v[3]] },
            )
        }
    }

    #[inline]
    #[allow(clippy::should_implement_trait)]
    pub fn add(self, rhs: Self) -> Self {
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
    #[allow(clippy::should_implement_trait)]
    pub fn sub(self, rhs: Self) -> Self {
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
    #[allow(clippy::should_implement_trait)]
    pub fn mul(self, rhs: Self) -> Self {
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
    #[allow(clippy::should_implement_trait)]
    pub fn div(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_div(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    self.v[0] / rhs.v[0],
                    self.v[1] / rhs.v[1],
                    self.v[2] / rhs.v[2],
                    self.v[3] / rhs.v[3],
                ],
            }
        }
    }

    #[inline]
    #[allow(clippy::should_implement_trait)]
    pub fn neg(self) -> Self {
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
    pub fn abs(self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_abs(self.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [self.v[0].abs(), self.v[1].abs(), self.v[2].abs(), self.v[3].abs()],
            }
        }
    }

    #[inline]
    pub fn sqrt(self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_sqrt(self.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [self.v[0].sqrt(), self.v[1].sqrt(), self.v[2].sqrt(), self.v[3].sqrt()],
            }
        }
    }

    #[inline]
    pub fn pmin(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_pmin(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    if rhs.v[0] < self.v[0] { rhs.v[0] } else { self.v[0] },
                    if rhs.v[1] < self.v[1] { rhs.v[1] } else { self.v[1] },
                    if rhs.v[2] < self.v[2] { rhs.v[2] } else { self.v[2] },
                    if rhs.v[3] < self.v[3] { rhs.v[3] } else { self.v[3] },
                ],
            }
        }
    }

    #[inline]
    pub fn pmax(self, rhs: Self) -> Self {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Self { v: core::arch::wasm32::f32x4_pmax(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Self {
                v: [
                    if self.v[0] < rhs.v[0] { rhs.v[0] } else { self.v[0] },
                    if self.v[1] < rhs.v[1] { rhs.v[1] } else { self.v[1] },
                    if self.v[2] < rhs.v[2] { rhs.v[2] } else { self.v[2] },
                    if self.v[3] < rhs.v[3] { rhs.v[3] } else { self.v[3] },
                ],
            }
        }
    }

    /// Lane-wise clamp to `[lo, hi]`, dropping NaN inputs consistently on both Wasm and scalar targets.
    #[inline]
    pub fn clamp(self, lo: Self, hi: Self) -> Self {
        // `lo.pmax(self)` = `lo < self ? self : lo` (returns `lo` if `self` is NaN),
        // then `hi.pmin(m)` = `m < hi ? m : hi` (matches `self.max(lo).min(hi)` bit-for-bit).
        hi.pmin(lo.pmax(self))
    }

    #[inline]
    pub fn le(self, rhs: Self) -> Mask4 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Mask4 { v: core::arch::wasm32::f32x4_le(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Mask4 {
                v: [
                    if self.v[0] <= rhs.v[0] { u32::MAX } else { 0 },
                    if self.v[1] <= rhs.v[1] { u32::MAX } else { 0 },
                    if self.v[2] <= rhs.v[2] { u32::MAX } else { 0 },
                    if self.v[3] <= rhs.v[3] { u32::MAX } else { 0 },
                ],
            }
        }
    }

    #[inline]
    pub fn ge(self, rhs: Self) -> Mask4 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Mask4 { v: core::arch::wasm32::f32x4_ge(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Mask4 {
                v: [
                    if self.v[0] >= rhs.v[0] { u32::MAX } else { 0 },
                    if self.v[1] >= rhs.v[1] { u32::MAX } else { 0 },
                    if self.v[2] >= rhs.v[2] { u32::MAX } else { 0 },
                    if self.v[3] >= rhs.v[3] { u32::MAX } else { 0 },
                ],
            }
        }
    }

    #[inline]
    pub fn lt(self, rhs: Self) -> Mask4 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Mask4 { v: core::arch::wasm32::f32x4_lt(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Mask4 {
                v: [
                    if self.v[0] < rhs.v[0] { u32::MAX } else { 0 },
                    if self.v[1] < rhs.v[1] { u32::MAX } else { 0 },
                    if self.v[2] < rhs.v[2] { u32::MAX } else { 0 },
                    if self.v[3] < rhs.v[3] { u32::MAX } else { 0 },
                ],
            }
        }
    }

    #[inline]
    pub fn gt(self, rhs: Self) -> Mask4 {
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            Mask4 { v: core::arch::wasm32::f32x4_gt(self.v, rhs.v) }
        }
        #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
        {
            Mask4 {
                v: [
                    if self.v[0] > rhs.v[0] { u32::MAX } else { 0 },
                    if self.v[1] > rhs.v[1] { u32::MAX } else { 0 },
                    if self.v[2] > rhs.v[2] { u32::MAX } else { 0 },
                    if self.v[3] > rhs.v[3] { u32::MAX } else { 0 },
                ],
            }
        }
    }

    /// Mask of lanes that are finite (`abs(x) < INFINITY`; false for NaN and ±Inf).
    #[inline]
    pub fn is_finite_mask(self) -> Mask4 {
        self.abs().lt(Self::splat(f32::INFINITY))
    }

    /// Horizontal maximum across all 4 lanes (finite values).
    #[inline]
    pub fn hmax(self) -> f32 {
        let a = self.to_array();
        a[0].max(a[1]).max(a[2].max(a[3]))
    }
}

/// Gathers 4 bodies' `(vx, vy, vz, inv_mass, wx, wy, wz)` via two 4x4 `v128` transposes.
#[inline]
fn gather_vel4(vels: &[SolverVel], slots: [u32; 4]) -> (F32x4, F32x4, F32x4, F32x4, F32x4, F32x4, F32x4) {
    let b0 = vels[slots[0] as usize];
    let b1 = vels[slots[1] as usize];
    let b2 = vels[slots[2] as usize];
    let b3 = vels[slots[3] as usize];
    let (vx, vy, vz, inv_m) = F32x4::transpose4x4(b0.load_lin(), b1.load_lin(), b2.load_lin(), b3.load_lin());
    let (wx, wy, wz, _) = F32x4::transpose4x4(b0.load_ang(), b1.load_ang(), b2.load_ang(), b3.load_ang());
    (vx, vy, vz, inv_m, wx, wy, wz)
}

/// Scatters 4 bodies' updated `(vx, vy, vz, inv_mass, wx, wy, wz)` via two 4x4 `v128` transposes.
#[inline]
#[allow(clippy::too_many_arguments)]
fn scatter_vel4(
    vels: &mut [SolverVel],
    slots: [u32; 4],
    vx: F32x4,
    vy: F32x4,
    vz: F32x4,
    inv_m: F32x4,
    wx: F32x4,
    wy: F32x4,
    wz: F32x4,
) {
    let zero = F32x4::splat(0.0);
    let (l0, l1, l2, l3) = F32x4::transpose4x4(vx, vy, vz, inv_m);
    let (a0, a1, a2, a3) = F32x4::transpose4x4(wx, wy, wz, zero);
    vels[slots[0] as usize].store_lin(l0);
    vels[slots[0] as usize].store_ang(a0);
    vels[slots[1] as usize].store_lin(l1);
    vels[slots[1] as usize].store_ang(a1);
    vels[slots[2] as usize].store_lin(l2);
    vels[slots[2] as usize].store_ang(a2);
    vels[slots[3] as usize].store_lin(l3);
    vels[slots[3] as usize].store_ang(a3);
}

// ── 4-Wide Vector & Quaternion Kernels ──────────────────────────────────────

/// 4-wide batched dot product `a · b`.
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

/// 4-wide batched cross product `a × b`.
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

/// 4-wide batched quaternion rotation `q * v * q^-1` (4 quaternions × 4 vectors).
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
    let tx = two.mul(uy.mul(vz).sub(uz.mul(vy)));
    let ty = two.mul(uz.mul(vx).sub(ux.mul(vz)));
    let tz = two.mul(ux.mul(vy).sub(uy.mul(vx)));
    let utx = uy.mul(tz).sub(uz.mul(ty));
    let uty = uz.mul(tx).sub(ux.mul(tz));
    let utz = ux.mul(ty).sub(uy.mul(tx));
    let ox = vx.add(w.mul(tx)).add(utx);
    let oy = vy.add(w.mul(ty)).add(uty);
    let oz = vz.add(w.mul(tz)).add(utz);
    (ox.to_array(), oy.to_array(), oz.to_array())
}

/// Rotates 4 points by the SAME unit quaternion `q` using the exact algebraic formula of `math::quat_rotate`.
#[inline]
pub fn quat_rotate_same4(q: [f32; 4], pts: &[[f32; 3]; 4]) -> [[f32; 3]; 4] {
    let two = F32x4::splat(2.0);
    let (ux, uy, uz, w) = (
        F32x4::splat(q[0]),
        F32x4::splat(q[1]),
        F32x4::splat(q[2]),
        F32x4::splat(q[3]),
    );
    let vx = F32x4::from_array([pts[0][0], pts[1][0], pts[2][0], pts[3][0]]);
    let vy = F32x4::from_array([pts[0][1], pts[1][1], pts[2][1], pts[3][1]]);
    let vz = F32x4::from_array([pts[0][2], pts[1][2], pts[2][2], pts[3][2]]);
    let tx = uy.mul(vz).sub(uz.mul(vy)).mul(two);
    let ty = uz.mul(vx).sub(ux.mul(vz)).mul(two);
    let tz = ux.mul(vy).sub(uy.mul(vx)).mul(two);
    let utx = uy.mul(tz).sub(uz.mul(ty));
    let uty = uz.mul(tx).sub(ux.mul(tz));
    let utz = ux.mul(ty).sub(uy.mul(tx));
    let ox = vx.add(tx.mul(w)).add(utx).to_array();
    let oy = vy.add(ty.mul(w)).add(uty).to_array();
    let oz = vz.add(tz.mul(w)).add(utz).to_array();
    [
        [ox[0], oy[0], oz[0]],
        [ox[1], oy[1], oz[1]],
        [ox[2], oy[2], oz[2]],
        [ox[3], oy[3], oz[3]],
    ]
}

/// Rotates 4 points by a precomputed 3x3 rotation matrix `R` (9 muls + 6 adds per vector in `f32x4`).
#[inline]
pub fn mat3_rotate_same4(r: &[[f32; 3]; 3], pts: &[[f32; 3]; 4]) -> [[f32; 3]; 4] {
    let vx = F32x4::from_array([pts[0][0], pts[1][0], pts[2][0], pts[3][0]]);
    let vy = F32x4::from_array([pts[0][1], pts[1][1], pts[2][1], pts[3][1]]);
    let vz = F32x4::from_array([pts[0][2], pts[1][2], pts[2][2], pts[3][2]]);
    let ox = F32x4::splat(r[0][0]).mul(vx)
        .add(F32x4::splat(r[0][1]).mul(vy))
        .add(F32x4::splat(r[0][2]).mul(vz))
        .to_array();
    let oy = F32x4::splat(r[1][0]).mul(vx)
        .add(F32x4::splat(r[1][1]).mul(vy))
        .add(F32x4::splat(r[1][2]).mul(vz))
        .to_array();
    let oz = F32x4::splat(r[2][0]).mul(vx)
        .add(F32x4::splat(r[2][1]).mul(vy))
        .add(F32x4::splat(r[2][2]).mul(vz))
        .to_array();
    [
        [ox[0], oy[0], oz[0]],
        [ox[1], oy[1], oz[1]],
        [ox[2], oy[2], oz[2]],
        [ox[3], oy[3], oz[3]],
    ]
}

// ── 4-Wide Broadphase AABB Overlap Kernels ──────────────────────────────────

/// Branchless SIMD AABB-vs-AABB overlap test (exact parity with scalar 6-compare `intersects`).
#[inline]
pub fn aabb_intersects_single(a_min: [f32; 3], a_max: [f32; 3], b_min: [f32; 3], b_max: [f32; 3]) -> bool {
    let amin = F32x4::from_array([a_min[0], a_min[1], a_min[2], 0.0]);
    let amax = F32x4::from_array([a_max[0], a_max[1], a_max[2], 0.0]);
    let bmin = F32x4::from_array([b_min[0], b_min[1], b_min[2], 0.0]);
    let bmax = F32x4::from_array([b_max[0], b_max[1], b_max[2], 0.0]);
    amin.le(bmax).and(amax.ge(bmin)).all_true()
}

/// Branchless SIMD AABB containment test (`outer` contains `inner`).
#[inline]
pub fn aabb_contains_single(outer_min: [f32; 3], outer_max: [f32; 3], inner_min: [f32; 3], inner_max: [f32; 3]) -> bool {
    let omin = F32x4::from_array([outer_min[0], outer_min[1], outer_min[2], 0.0]);
    let omax = F32x4::from_array([outer_max[0], outer_max[1], outer_max[2], 0.0]);
    let imin = F32x4::from_array([inner_min[0], inner_min[1], inner_min[2], 0.0]);
    let imax = F32x4::from_array([inner_max[0], inner_max[1], inner_max[2], 0.0]);
    omin.le(imin).and(omax.ge(imax)).all_true()
}

/// Branchless SIMD AABB union (`min(a.min, b.min)`, `max(a.max, b.max)`), dropping NaNs on either
/// operand identically to `f32::min`/`f32::max` so a corrupted leaf cannot poison a BVH root.
#[inline]
pub fn aabb_union_single(a_min: [f32; 3], a_max: [f32; 3], b_min: [f32; 3], b_max: [f32; 3]) -> ([f32; 3], [f32; 3]) {
    let amin = F32x4::from_array([a_min[0], a_min[1], a_min[2], 0.0]);
    let bmin = F32x4::from_array([b_min[0], b_min[1], b_min[2], 0.0]);
    let amax = F32x4::from_array([a_max[0], a_max[1], a_max[2], 0.0]);
    let bmax = F32x4::from_array([b_max[0], b_max[1], b_max[2], 0.0]);
    // `a.le(a)` is true iff `!a.is_nan()`; `pmin`/`pmax` drop NaN in `b`, and select drops NaN in `a`.
    let lo = amin.le(amin).select(amin.pmin(bmin), bmin).to_array();
    let hi = amax.le(amax).select(amax.pmax(bmax), bmax).to_array();
    ([lo[0], lo[1], lo[2]], [hi[0], hi[1], hi[2]])
}

/// SoA packet of 4 query AABBs for 4-wide `DynamicBvh` traversal.
#[derive(Clone, Copy)]
pub struct AabbPacket4 {
    pub min_x: F32x4,
    pub min_y: F32x4,
    pub min_z: F32x4,
    pub max_x: F32x4,
    pub max_y: F32x4,
    pub max_z: F32x4,
}

impl AabbPacket4 {
    #[inline]
    pub fn from_mins_maxs(mins: [[f32; 3]; 4], maxs: [[f32; 3]; 4]) -> Self {
        Self {
            min_x: F32x4::from_array([mins[0][0], mins[1][0], mins[2][0], mins[3][0]]),
            min_y: F32x4::from_array([mins[0][1], mins[1][1], mins[2][1], mins[3][1]]),
            min_z: F32x4::from_array([mins[0][2], mins[1][2], mins[2][2], mins[3][2]]),
            max_x: F32x4::from_array([maxs[0][0], maxs[1][0], maxs[2][0], maxs[3][0]]),
            max_y: F32x4::from_array([maxs[0][1], maxs[1][1], maxs[2][1], maxs[3][1]]),
            max_z: F32x4::from_array([maxs[0][2], maxs[1][2], maxs[2][2], maxs[3][2]]),
        }
    }

    /// Tests all 4 packed AABBs against one BVH node's `(n_min, n_max)` simultaneously.
    /// Returns a 4-bit mask where bit `k` is 1 iff query `k` overlaps the node.
    #[inline]
    pub fn intersects_node(&self, n_min: [f32; 3], n_max: [f32; 3]) -> u8 {
        let m0 = self.min_x.le(F32x4::splat(n_max[0]))
            .and(self.max_x.ge(F32x4::splat(n_min[0])));
        let m1 = self.min_y.le(F32x4::splat(n_max[1]))
            .and(self.max_y.ge(F32x4::splat(n_min[1])));
        let m2 = self.min_z.le(F32x4::splat(n_max[2]))
            .and(self.max_z.ge(F32x4::splat(n_min[2])));
        m0.and(m1).and(m2).bitmask() as u8
    }
}

// ── 4-Wide Narrowphase Point-in-Box / Point-in-Hull Filters ─────────────────

/// Filters 4 rotated body points against another body's bounding sphere and oriented local voxel box `[0, b_size)`.
/// Returns `(hit_mask_4bit, rb[4], q_local[4])`. When `hit_mask == 0`, all 4 points are rejected in SIMD.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn narrowphase_box_filter_4(
    dpos: [f32; 3],
    b_r2: f32,
    r0: [f32; 3],
    r1: [f32; 3],
    r2: [f32; 3],
    b_com: [f32; 3],
    b_size: [f32; 3],
    pts: &[[f32; 3]; 4],
) -> (u32, [[f32; 3]; 4], [[f32; 3]; 4]) {
    let rbx = F32x4::splat(dpos[0]).add(F32x4::from_array([pts[0][0], pts[1][0], pts[2][0], pts[3][0]]));
    let rby = F32x4::splat(dpos[1]).add(F32x4::from_array([pts[0][1], pts[1][1], pts[2][1], pts[3][1]]));
    let rbz = F32x4::splat(dpos[2]).add(F32x4::from_array([pts[0][2], pts[1][2], pts[2][2], pts[3][2]]));
    let dist2 = rbx.mul(rbx).add(rby.mul(rby)).add(rbz.mul(rbz));
    let sphere_mask = dist2.le(F32x4::splat(b_r2));
    if sphere_mask.bitmask() == 0 {
        return (0, [[0.0; 3]; 4], [[0.0; 3]; 4]);
    }
    let zero = F32x4::splat(0.0);
    let qx = F32x4::splat(r0[0]).mul(rbx)
        .add(F32x4::splat(r0[1]).mul(rby))
        .add(F32x4::splat(r0[2]).mul(rbz))
        .add(F32x4::splat(b_com[0]));
    let qy = F32x4::splat(r1[0]).mul(rbx)
        .add(F32x4::splat(r1[1]).mul(rby))
        .add(F32x4::splat(r1[2]).mul(rbz))
        .add(F32x4::splat(b_com[1]));
    let qz = F32x4::splat(r2[0]).mul(rbx)
        .add(F32x4::splat(r2[1]).mul(rby))
        .add(F32x4::splat(r2[2]).mul(rbz))
        .add(F32x4::splat(b_com[2]));
    let in_x = qx.ge(zero).and(qx.lt(F32x4::splat(b_size[0])));
    let in_y = qy.ge(zero).and(qy.lt(F32x4::splat(b_size[1])));
    let in_z = qz.ge(zero).and(qz.lt(F32x4::splat(b_size[2])));
    let hit = sphere_mask.and(in_x).and(in_y).and(in_z).bitmask();
    if hit == 0 {
        return (0, [[0.0; 3]; 4], [[0.0; 3]; 4]);
    }
    let (rbx_a, rby_a, rbz_a) = (rbx.to_array(), rby.to_array(), rbz.to_array());
    let (qx_a, qy_a, qz_a) = (qx.to_array(), qy.to_array(), qz.to_array());
    (
        hit,
        [
            [rbx_a[0], rby_a[0], rbz_a[0]],
            [rbx_a[1], rby_a[1], rbz_a[1]],
            [rbx_a[2], rby_a[2], rbz_a[2]],
            [rbx_a[3], rby_a[3], rbz_a[3]],
        ],
        [
            [qx_a[0], qy_a[0], qz_a[0]],
            [qx_a[1], qy_a[1], qz_a[1]],
            [qx_a[2], qy_a[2], qz_a[2]],
            [qx_a[3], qy_a[3], qz_a[3]],
        ],
    )
}

/// Filters 4 rotated vehicle/body points against another vehicle's bounding sphere and OBB hull bounds
/// `|local - mid| <= half + 1e-4`. Returns `(hit_mask_4bit, from[4], local[4])`.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn hull_points_filter_4(
    apart: [f32; 3],
    other_r2: f32,
    r0: [f32; 3],
    r1: [f32; 3],
    r2: [f32; 3],
    hull_mid: [f32; 3],
    hull_half: [f32; 3],
    pts: &[[f32; 3]; 4],
) -> (u32, [[f32; 3]; 4], [[f32; 3]; 4]) {
    let fx = F32x4::splat(apart[0]).add(F32x4::from_array([pts[0][0], pts[1][0], pts[2][0], pts[3][0]]));
    let fy = F32x4::splat(apart[1]).add(F32x4::from_array([pts[0][1], pts[1][1], pts[2][1], pts[3][1]]));
    let fz = F32x4::splat(apart[2]).add(F32x4::from_array([pts[0][2], pts[1][2], pts[2][2], pts[3][2]]));
    let dist2 = fx.mul(fx).add(fy.mul(fy)).add(fz.mul(fz));
    let sphere_mask = dist2.le(F32x4::splat(other_r2));
    if sphere_mask.bitmask() == 0 {
        return (0, [[0.0; 3]; 4], [[0.0; 3]; 4]);
    }
    let lx = F32x4::splat(r0[0]).mul(fx)
        .add(F32x4::splat(r0[1]).mul(fy))
        .add(F32x4::splat(r0[2]).mul(fz));
    let ly = F32x4::splat(r1[0]).mul(fx)
        .add(F32x4::splat(r1[1]).mul(fy))
        .add(F32x4::splat(r1[2]).mul(fz));
    let lz = F32x4::splat(r2[0]).mul(fx)
        .add(F32x4::splat(r2[1]).mul(fy))
        .add(F32x4::splat(r2[2]).mul(fz));
    let in_x = lx.sub(F32x4::splat(hull_mid[0])).abs().le(F32x4::splat(hull_half[0] + 1e-4));
    let in_y = ly.sub(F32x4::splat(hull_mid[1])).abs().le(F32x4::splat(hull_half[1] + 1e-4));
    let in_z = lz.sub(F32x4::splat(hull_mid[2])).abs().le(F32x4::splat(hull_half[2] + 1e-4));
    let hit = sphere_mask.and(in_x).and(in_y).and(in_z).bitmask();
    if hit == 0 {
        return (0, [[0.0; 3]; 4], [[0.0; 3]; 4]);
    }
    let (fx_a, fy_a, fz_a) = (fx.to_array(), fy.to_array(), fz.to_array());
    let (lx_a, ly_a, lz_a) = (lx.to_array(), ly.to_array(), lz.to_array());
    (
        hit,
        [
            [fx_a[0], fy_a[0], fz_a[0]],
            [fx_a[1], fy_a[1], fz_a[1]],
            [fx_a[2], fy_a[2], fz_a[2]],
            [fx_a[3], fy_a[3], fz_a[3]],
        ],
        [
            [lx_a[0], ly_a[0], lz_a[0]],
            [lx_a[1], ly_a[1], lz_a[1]],
            [lx_a[2], ly_a[2], lz_a[2]],
            [lx_a[3], ly_a[3], lz_a[3]],
        ],
    )
}

// ── 4-Wide TGS-Soft Contact Solver Batch Kernels (Native v128 SoA) ──────────

/// Sentinel index for static world ground (`body_b`) inside a `ContactBatch4`.
pub const STATIC_SLOT: u32 = u32::MAX;

/// Compact 4-wide static-world contact batch (`body_b == static world`, native `F32x4`/`v128` fields).
/// Omits all `b`-body fields (~45% smaller than `ContactBatch4` with zero dynamic-B branches).
#[derive(Clone, Copy)]
pub struct WorldContactBatch4 {
    pub touch_idx: [usize; 4],
    pub a_slot: [u32; 4],
    pub nx: F32x4,
    pub ny: F32x4,
    pub nz: F32x4,
    pub t1x: F32x4,
    pub t1y: F32x4,
    pub t1z: F32x4,
    pub t2x: F32x4,
    pub t2y: F32x4,
    pub t2z: F32x4,
    pub rax: F32x4,
    pub ray: F32x4,
    pub raz: F32x4,
    pub sa0x: F32x4,
    pub sa0y: F32x4,
    pub sa0z: F32x4,
    pub sa1x: F32x4,
    pub sa1y: F32x4,
    pub sa1z: F32x4,
    pub sa2x: F32x4,
    pub sa2y: F32x4,
    pub sa2z: F32x4,
    pub inv_w0: F32x4,
    pub inv_w1: F32x4,
    pub inv_w2: F32x4,
    pub w0: F32x4,
    pub w1: F32x4,
    pub w2: F32x4,
    pub rub: F32x4,
    pub target_n: F32x4,
    pub sub_jn: F32x4,
    pub sub_jt0: F32x4,
    pub sub_jt1: F32x4,
}

/// Solves 4 mutually-disjoint static-world TGS-Soft contacts in parallel in native `v128` registers
/// using 4x4 transposed `SolverVel` gather/scatter.
#[inline]
pub fn solve_world_contact_batch_4(batch: &mut WorldContactBatch4, vels: &mut [SolverVel]) -> f32 {
    let (mut vax, mut vay, mut vaz, inv_ma, mut wax, mut way, mut waz) = gather_vel4(vels, batch.a_slot);
    let zero = F32x4::splat(0.0);

    // 1. World contact velocity: va + wa × ra
    let vrel_x = vax.add(way.mul(batch.raz).sub(waz.mul(batch.ray)));
    let vrel_y = vay.add(waz.mul(batch.rax).sub(wax.mul(batch.raz)));
    let vrel_z = vaz.add(wax.mul(batch.ray).sub(way.mul(batch.rax)));

    // 2. Normal impulse with accumulated clamp `>= 0` and finite/zero-weight guard.
    let vn = vrel_x.mul(batch.nx).add(vrel_y.mul(batch.ny)).add(vrel_z.mul(batch.nz));
    let was_jn = batch.sub_jn;
    let raw_jn = was_jn.sub(vn.sub(batch.target_n).mul(batch.inv_w0));
    let jn_valid = batch.inv_w0.gt(zero).and(raw_jn.is_finite_mask());
    let now_jn = jn_valid.select(raw_jn.pmax(zero), was_jn);
    let djn = now_jn.sub(was_jn);
    batch.sub_jn = now_jn;

    let djn_ma = djn.mul(inv_ma);
    vax = vax.add(batch.nx.mul(djn_ma));
    vay = vay.add(batch.ny.mul(djn_ma));
    vaz = vaz.add(batch.nz.mul(djn_ma));
    wax = wax.add(batch.sa0x.mul(djn));
    way = way.add(batch.sa0y.mul(djn));
    waz = waz.add(batch.sa0z.mul(djn));

    // 3. Post-normal sliding velocity & isotropic Coulomb circle friction.
    let sl_x = vax.add(way.mul(batch.raz).sub(waz.mul(batch.ray)));
    let sl_y = vay.add(waz.mul(batch.rax).sub(wax.mul(batch.raz)));
    let sl_z = vaz.add(wax.mul(batch.ray).sub(way.mul(batch.rax)));

    let vt1 = sl_x.mul(batch.t1x).add(sl_y.mul(batch.t1y)).add(sl_z.mul(batch.t1z));
    let vt2 = sl_x.mul(batch.t2x).add(sl_y.mul(batch.t2y)).add(sl_z.mul(batch.t2z));
    let was_jt0 = batch.sub_jt0;
    let was_jt1 = batch.sub_jt1;
    let cand0 = batch.inv_w1.gt(zero).select(was_jt0.sub(vt1.mul(batch.inv_w1)), was_jt0);
    let cand1 = batch.inv_w2.gt(zero).select(was_jt1.sub(vt2.mul(batch.inv_w2)), was_jt1);
    let jt_finite = cand0.is_finite_mask().and(cand1.is_finite_mask());
    let mut next0 = jt_finite.select(cand0, was_jt0);
    let mut next1 = jt_finite.select(cand1, was_jt1);

    let most = batch.rub.mul(now_jn);
    let long = next0.mul(next0).add(next1.mul(next1)).sqrt();
    let over = long.gt(most);
    let one = F32x4::splat(1.0);
    let long_pos = long.gt(zero);
    let k = long_pos.select(most.div(long_pos.select(long, one)), zero);
    let scale = over.select(k, one);
    next0 = next0.mul(scale);
    next1 = next1.mul(scale);

    let djt0 = next0.sub(was_jt0);
    let djt1 = next1.sub(was_jt1);
    batch.sub_jt0 = next0;
    batch.sub_jt1 = next1;

    let djt0_ma = djt0.mul(inv_ma);
    let djt1_ma = djt1.mul(inv_ma);
    vax = vax.add(batch.t1x.mul(djt0_ma)).add(batch.t2x.mul(djt1_ma));
    vay = vay.add(batch.t1y.mul(djt0_ma)).add(batch.t2y.mul(djt1_ma));
    vaz = vaz.add(batch.t1z.mul(djt0_ma)).add(batch.t2z.mul(djt1_ma));
    wax = wax.add(batch.sa1x.mul(djt0)).add(batch.sa2x.mul(djt1));
    way = way.add(batch.sa1y.mul(djt0)).add(batch.sa2y.mul(djt1));
    waz = waz.add(batch.sa1z.mul(djt0)).add(batch.sa2z.mul(djt1));

    scatter_vel4(vels, batch.a_slot, vax, vay, vaz, inv_ma, wax, way, waz);

    let dv0 = djn.abs().mul(batch.w0);
    let dv1 = djt0.abs().mul(batch.w1);
    let dv2 = djt1.abs().mul(batch.w2);
    dv0.pmax(dv1).pmax(dv2).hmax()
}

/// 4-wide SoA dynamic body-body contact constraint batch (mutually disjoint `(a_slot, b_slot)` lanes).
#[derive(Clone, Copy)]
pub struct ContactBatch4 {
    pub touch_idx: [usize; 4],
    pub a_slot: [u32; 4],
    pub b_slot: [u32; 4],
    pub nx: F32x4,
    pub ny: F32x4,
    pub nz: F32x4,
    pub t1x: F32x4,
    pub t1y: F32x4,
    pub t1z: F32x4,
    pub t2x: F32x4,
    pub t2y: F32x4,
    pub t2z: F32x4,
    pub rax: F32x4,
    pub ray: F32x4,
    pub raz: F32x4,
    pub rbx: F32x4,
    pub rby: F32x4,
    pub rbz: F32x4,
    pub sa0x: F32x4,
    pub sa0y: F32x4,
    pub sa0z: F32x4,
    pub sa1x: F32x4,
    pub sa1y: F32x4,
    pub sa1z: F32x4,
    pub sa2x: F32x4,
    pub sa2y: F32x4,
    pub sa2z: F32x4,
    pub sb0x: F32x4,
    pub sb0y: F32x4,
    pub sb0z: F32x4,
    pub sb1x: F32x4,
    pub sb1y: F32x4,
    pub sb1z: F32x4,
    pub sb2x: F32x4,
    pub sb2y: F32x4,
    pub sb2z: F32x4,
    pub inv_w0: F32x4,
    pub inv_w1: F32x4,
    pub inv_w2: F32x4,
    pub w0: F32x4,
    pub w1: F32x4,
    pub w2: F32x4,
    pub rub: F32x4,
    pub target_n: F32x4,
    pub sub_jn: F32x4,
    pub sub_jt0: F32x4,
    pub sub_jt1: F32x4,
}

/// Solves 4 mutually-disjoint dynamic body-body TGS-Soft contact constraints in parallel
/// using native `v128` fields and 4x4 transposed `SolverVel` gather/scatter.
#[inline]
pub fn solve_contact_batch_4(batch: &mut ContactBatch4, vels: &mut [SolverVel]) -> f32 {
    let (mut vax, mut vay, mut vaz, inv_ma, mut wax, mut way, mut waz) = gather_vel4(vels, batch.a_slot);
    let (mut vbx, mut vby, mut vbz, inv_mb, mut wbx, mut wby, mut wbz) = gather_vel4(vels, batch.b_slot);
    let zero = F32x4::splat(0.0);

    // 1. Relative velocity at contact point: vrel = (va + wa × ra) - (vb + wb × rb)
    let vrel_x = vax.add(way.mul(batch.raz).sub(waz.mul(batch.ray)))
        .sub(vbx.add(wby.mul(batch.rbz).sub(wbz.mul(batch.rby))));
    let vrel_y = vay.add(waz.mul(batch.rax).sub(wax.mul(batch.raz)))
        .sub(vby.add(wbz.mul(batch.rbx).sub(wbx.mul(batch.rbz))));
    let vrel_z = vaz.add(wax.mul(batch.ray).sub(way.mul(batch.rax)))
        .sub(vbz.add(wbx.mul(batch.rby).sub(wby.mul(batch.rbx))));

    // 2. Normal impulse with accumulated clamp `>= 0` and finite/zero-weight guard.
    let vn = vrel_x.mul(batch.nx).add(vrel_y.mul(batch.ny)).add(vrel_z.mul(batch.nz));
    let was_jn = batch.sub_jn;
    let raw_jn = was_jn.sub(vn.sub(batch.target_n).mul(batch.inv_w0));
    let jn_valid = batch.inv_w0.gt(zero).and(raw_jn.is_finite_mask());
    let now_jn = jn_valid.select(raw_jn.pmax(zero), was_jn);
    let djn = now_jn.sub(was_jn);
    batch.sub_jn = now_jn;

    let djn_ma = djn.mul(inv_ma);
    vax = vax.add(batch.nx.mul(djn_ma));
    vay = vay.add(batch.ny.mul(djn_ma));
    vaz = vaz.add(batch.nz.mul(djn_ma));
    wax = wax.add(batch.sa0x.mul(djn));
    way = way.add(batch.sa0y.mul(djn));
    waz = waz.add(batch.sa0z.mul(djn));

    let djn_mb = djn.mul(inv_mb);
    vbx = vbx.sub(batch.nx.mul(djn_mb));
    vby = vby.sub(batch.ny.mul(djn_mb));
    vbz = vbz.sub(batch.nz.mul(djn_mb));
    wbx = wbx.sub(batch.sb0x.mul(djn));
    wby = wby.sub(batch.sb0y.mul(djn));
    wbz = wbz.sub(batch.sb0z.mul(djn));

    // 3. Recompute post-normal sliding velocity for isotropic Coulomb circle friction.
    let sl_x = vax.add(way.mul(batch.raz).sub(waz.mul(batch.ray)))
        .sub(vbx.add(wby.mul(batch.rbz).sub(wbz.mul(batch.rby))));
    let sl_y = vay.add(waz.mul(batch.rax).sub(wax.mul(batch.raz)))
        .sub(vby.add(wbz.mul(batch.rbx).sub(wbx.mul(batch.rbz))));
    let sl_z = vaz.add(wax.mul(batch.ray).sub(way.mul(batch.rax)))
        .sub(vbz.add(wbx.mul(batch.rby).sub(wby.mul(batch.rbx))));

    let vt1 = sl_x.mul(batch.t1x).add(sl_y.mul(batch.t1y)).add(sl_z.mul(batch.t1z));
    let vt2 = sl_x.mul(batch.t2x).add(sl_y.mul(batch.t2y)).add(sl_z.mul(batch.t2z));
    let was_jt0 = batch.sub_jt0;
    let was_jt1 = batch.sub_jt1;
    let cand0 = batch.inv_w1.gt(zero).select(was_jt0.sub(vt1.mul(batch.inv_w1)), was_jt0);
    let cand1 = batch.inv_w2.gt(zero).select(was_jt1.sub(vt2.mul(batch.inv_w2)), was_jt1);
    let jt_finite = cand0.is_finite_mask().and(cand1.is_finite_mask());
    let mut next0 = jt_finite.select(cand0, was_jt0);
    let mut next1 = jt_finite.select(cand1, was_jt1);

    let most = batch.rub.mul(now_jn);
    let long = next0.mul(next0).add(next1.mul(next1)).sqrt();
    let over = long.gt(most);
    let one = F32x4::splat(1.0);
    let long_pos = long.gt(zero);
    let k = long_pos.select(most.div(long_pos.select(long, one)), zero);
    let scale = over.select(k, one);
    next0 = next0.mul(scale);
    next1 = next1.mul(scale);

    let djt0 = next0.sub(was_jt0);
    let djt1 = next1.sub(was_jt1);
    batch.sub_jt0 = next0;
    batch.sub_jt1 = next1;

    let djt0_ma = djt0.mul(inv_ma);
    let djt1_ma = djt1.mul(inv_ma);
    vax = vax.add(batch.t1x.mul(djt0_ma)).add(batch.t2x.mul(djt1_ma));
    vay = vay.add(batch.t1y.mul(djt0_ma)).add(batch.t2y.mul(djt1_ma));
    vaz = vaz.add(batch.t1z.mul(djt0_ma)).add(batch.t2z.mul(djt1_ma));
    wax = wax.add(batch.sa1x.mul(djt0)).add(batch.sa2x.mul(djt1));
    way = way.add(batch.sa1y.mul(djt0)).add(batch.sa2y.mul(djt1));
    waz = waz.add(batch.sa1z.mul(djt0)).add(batch.sa2z.mul(djt1));

    let djt0_mb = djt0.mul(inv_mb);
    let djt1_mb = djt1.mul(inv_mb);
    vbx = vbx.sub(batch.t1x.mul(djt0_mb)).sub(batch.t2x.mul(djt1_mb));
    vby = vby.sub(batch.t1y.mul(djt0_mb)).sub(batch.t2y.mul(djt1_mb));
    vbz = vbz.sub(batch.t1z.mul(djt0_mb)).sub(batch.t2z.mul(djt1_mb));
    wbx = wbx.sub(batch.sb1x.mul(djt0)).sub(batch.sb2x.mul(djt1));
    wby = wby.sub(batch.sb1y.mul(djt0)).sub(batch.sb2y.mul(djt1));
    wbz = wbz.sub(batch.sb1z.mul(djt0)).sub(batch.sb2z.mul(djt1));

    scatter_vel4(vels, batch.a_slot, vax, vay, vaz, inv_ma, wax, way, waz);
    scatter_vel4(vels, batch.b_slot, vbx, vby, vbz, inv_mb, wbx, wby, wbz);

    let dv0 = djn.abs().mul(batch.w0);
    let dv1 = djt0.abs().mul(batch.w1);
    let dv2 = djt1.abs().mul(batch.w2);
    dv0.pmax(dv1).pmax(dv2).hmax()
}

/// 4-wide substep separation delta `dot((dp_a + dtheta_a × ra) - (dp_b + dtheta_b × rb), n)`.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn substep_sep_delta_4(
    dpa_x: [f32; 4],
    dpa_y: [f32; 4],
    dpa_z: [f32; 4],
    dta_x: [f32; 4],
    dta_y: [f32; 4],
    dta_z: [f32; 4],
    ra_x: [f32; 4],
    ra_y: [f32; 4],
    ra_z: [f32; 4],
    dpb_x: [f32; 4],
    dpb_y: [f32; 4],
    dpb_z: [f32; 4],
    dtb_x: [f32; 4],
    dtb_y: [f32; 4],
    dtb_z: [f32; 4],
    rb_x: [f32; 4],
    rb_y: [f32; 4],
    rb_z: [f32; 4],
    nx: [f32; 4],
    ny: [f32; 4],
    nz: [f32; 4],
) -> [f32; 4] {
    let (dta_x, dta_y, dta_z) = (F32x4::from_array(dta_x), F32x4::from_array(dta_y), F32x4::from_array(dta_z));
    let (ra_x, ra_y, ra_z) = (F32x4::from_array(ra_x), F32x4::from_array(ra_y), F32x4::from_array(ra_z));
    let (dtb_x, dtb_y, dtb_z) = (F32x4::from_array(dtb_x), F32x4::from_array(dtb_y), F32x4::from_array(dtb_z));
    let (rb_x, rb_y, rb_z) = (F32x4::from_array(rb_x), F32x4::from_array(rb_y), F32x4::from_array(rb_z));

    let va_x = F32x4::from_array(dpa_x).add(dta_y.mul(ra_z).sub(dta_z.mul(ra_y)));
    let va_y = F32x4::from_array(dpa_y).add(dta_z.mul(ra_x).sub(dta_x.mul(ra_z)));
    let va_z = F32x4::from_array(dpa_z).add(dta_x.mul(ra_y).sub(dta_y.mul(ra_x)));

    let vb_x = F32x4::from_array(dpb_x).add(dtb_y.mul(rb_z).sub(dtb_z.mul(rb_y)));
    let vb_y = F32x4::from_array(dpb_y).add(dtb_z.mul(rb_x).sub(dtb_x.mul(rb_z)));
    let vb_z = F32x4::from_array(dpb_z).add(dtb_x.mul(rb_y).sub(dtb_y.mul(rb_x)));

    va_x.sub(vb_x)
        .mul(F32x4::from_array(nx))
        .add(va_y.sub(vb_y).mul(F32x4::from_array(ny)))
        .add(va_z.sub(vb_z).mul(F32x4::from_array(nz)))
        .to_array()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::math::{add3, cross3, dot3, quat_normalize, quat_rotate, quat_to_rot_mat, scale3, sub3};

    #[test]
    fn simd_transpose4x4_roundtrips_bit_exact() {
        let r0 = F32x4::from_array([1.0, 2.0, 3.0, 4.0]);
        let r1 = F32x4::from_array([5.0, 6.0, 7.0, 8.0]);
        let r2 = F32x4::from_array([9.0, 10.0, 11.0, 12.0]);
        let r3 = F32x4::from_array([13.0, 14.0, 15.0, 16.0]);
        let (c0, c1, c2, c3) = F32x4::transpose4x4(r0, r1, r2, r3);
        assert_eq!(c0.to_array(), [1.0, 5.0, 9.0, 13.0]);
        assert_eq!(c1.to_array(), [2.0, 6.0, 10.0, 14.0]);
        assert_eq!(c2.to_array(), [3.0, 7.0, 11.0, 15.0]);
        assert_eq!(c3.to_array(), [4.0, 8.0, 12.0, 16.0]);
        let (b0, b1, b2, b3) = F32x4::transpose4x4(c0, c1, c2, c3);
        assert_eq!(b0.to_array(), r0.to_array());
        assert_eq!(b1.to_array(), r1.to_array());
        assert_eq!(b2.to_array(), r2.to_array());
        assert_eq!(b3.to_array(), r3.to_array());
    }

    #[test]
    fn simd_quat_and_mat3_rotate_same4_match_scalar() {
        let q = quat_normalize([0.31, -0.52, 0.44, 0.66]);
        let r_mat = quat_to_rot_mat(q);
        let pts = [
            [1.25, -3.5, 4.75],
            [-2.1, 0.5, -1.9],
            [0.0, 8.25, -0.125],
            [6.4, -7.2, 2.3],
        ];
        let got_q = quat_rotate_same4(q, &pts);
        let got_m = mat3_rotate_same4(&r_mat, &pts);
        for i in 0..4 {
            let exp = quat_rotate(q, pts[i]);
            for k in 0..3 {
                assert_eq!(got_q[i][k].to_bits(), exp[k].to_bits(), "quat lane {i} axis {k}");
                assert!((got_m[i][k] - exp[k]).abs() < 1e-5, "mat3 lane {i} axis {k}: {} vs {}", got_m[i][k], exp[k]);
            }
        }
    }

    #[test]
    fn simd_aabb_packet4_matches_scalar_intersects() {
        let mins = [
            [0.0, 0.0, 0.0],
            [10.0, 0.0, 0.0],
            [-5.0, 2.0, -5.0],
            [1.0, 1.0, 1.0],
        ];
        let maxs = [
            [5.0, 5.0, 5.0],
            [15.0, 5.0, 5.0],
            [0.0, 6.0, 0.0],
            [2.0, 2.0, 2.0],
        ];
        let pkt = AabbPacket4::from_mins_maxs(mins, maxs);
        let nodes = [
            ([2.0, 2.0, 2.0], [11.0, 4.0, 4.0]),
            ([-1.0, 3.0, -1.0], [0.5, 4.0, 0.5]),
            ([20.0, 20.0, 20.0], [30.0, 30.0, 30.0]),
            ([1.5, 1.5, 1.5], [1.6, 1.6, 1.6]),
        ];
        for (n_min, n_max) in nodes {
            let mask = pkt.intersects_node(n_min, n_max);
            let mut exp_mask = 0u8;
            for lane in 0..4 {
                let ov = mins[lane][0] <= n_max[0]
                    && maxs[lane][0] >= n_min[0]
                    && mins[lane][1] <= n_max[1]
                    && maxs[lane][1] >= n_min[1]
                    && mins[lane][2] <= n_max[2]
                    && maxs[lane][2] >= n_min[2];
                assert_eq!(ov, aabb_intersects_single(mins[lane], maxs[lane], n_min, n_max));
                if ov {
                    exp_mask |= 1 << lane;
                }
            }
            assert_eq!(mask, exp_mask, "packet mask mismatch for node ({n_min:?}, {n_max:?})");
        }
    }

    #[test]
    fn simd_world_and_pair_contact_batch4_are_bit_exact_with_scalar() {
        let mut vels_simd = vec![
            SolverVel::new([3.0, -12.0, 4.0], [0.5, -0.2, 0.8], 0.05),
            SolverVel::new([-2.0, -8.0, 1.5], [-0.3, 0.4, -0.1], 0.02),
            SolverVel::new([10.0, -25.0, -6.0], [1.2, 0.0, -0.7], 0.08),
            SolverVel::new([-4.0, -15.0, 2.0], [0.1, -0.5, 0.3], 0.01),
            SolverVel::new([1.0, 2.0, -1.0], [0.0, 0.2, -0.2], 0.04),
            SolverVel::new([-1.5, 0.5, 3.0], [-0.4, 0.1, 0.2], 0.03),
            SolverVel::new([2.5, -1.0, 0.5], [0.2, -0.3, 0.1], 0.06),
            SolverVel::new([-0.5, 1.5, -2.0], [-0.1, 0.2, -0.4], 0.025),
        ];
        let mut vels_scalar = vels_simd.clone();

        let normals = [[0.0, 1.0, 0.0], [0.6, 0.8, 0.0], [0.0, 1.0, 0.0], [0.0, 0.6, 0.8]];
        let t1s = [[1.0, 0.0, 0.0], [-0.8, 0.6, 0.0], [1.0, 0.0, 0.0], [1.0, 0.0, 0.0]];
        let t2s = [[0.0, 0.0, -1.0], [0.0, 0.0, -1.0], [0.0, 0.0, -1.0], [0.0, 0.8, -0.6]];
        let ras = [[1.0, -2.0, 0.5], [-1.5, -1.0, 2.0], [0.5, -3.0, -1.0], [2.0, -0.5, 1.5]];
        let rbs = [[0.5, 1.0, -0.5], [1.0, 1.5, -0.5], [-1.0, 0.5, 0.5], [-0.5, 2.0, -1.0]];
        let a_slot = [0u32, 1, 2, 3];
        let b_slot = [4u32, 5, 6, 7];
        let rubs = [0.7f32, 0.24, 0.7, 0.5];
        let targets = [0.0f32, 1.5, -0.4, 0.0];

        let mut sa0 = [[0.0f32; 3]; 4];
        let mut sa1 = [[0.0f32; 3]; 4];
        let mut sa2 = [[0.0f32; 3]; 4];
        let mut sb0 = [[0.0f32; 3]; 4];
        let mut sb1 = [[0.0f32; 3]; 4];
        let mut sb2 = [[0.0f32; 3]; 4];
        let mut ww0 = [0.0f32; 4];
        let mut ww1 = [0.0f32; 4];
        let mut ww2 = [0.0f32; 4];
        let mut pw0 = [0.0f32; 4];
        let mut pw1 = [0.0f32; 4];
        let mut pw2 = [0.0f32; 4];
        for i in 0..4 {
            let ia = 0.01 * (i as f32 + 1.0);
            let ib = 0.008 * (i as f32 + 1.0);
            let ds = [normals[i], t1s[i], t2s[i]];
            sa0[i] = scale3(cross3(ras[i], ds[0]), ia);
            sa1[i] = scale3(cross3(ras[i], ds[1]), ia);
            sa2[i] = scale3(cross3(ras[i], ds[2]), ia);
            sb0[i] = scale3(cross3(rbs[i], ds[0]), ib);
            sb1[i] = scale3(cross3(rbs[i], ds[1]), ib);
            sb2[i] = scale3(cross3(rbs[i], ds[2]), ib);
            let ma = vels_simd[a_slot[i] as usize].inv_mass;
            let mb = vels_simd[b_slot[i] as usize].inv_mass;
            ww0[i] = ma + dot3(cross3(sa0[i], ras[i]), ds[0]);
            ww1[i] = ma + dot3(cross3(sa1[i], ras[i]), ds[1]);
            ww2[i] = ma + dot3(cross3(sa2[i], ras[i]), ds[2]);
            pw0[i] = ww0[i] + mb + dot3(cross3(sb0[i], rbs[i]), ds[0]);
            pw1[i] = ww1[i] + mb + dot3(cross3(sb1[i], rbs[i]), ds[1]);
            pw2[i] = ww2[i] + mb + dot3(cross3(sb2[i], rbs[i]), ds[2]);
        }
        let inv4 = |w: [f32; 4]| F32x4::from_array([1.0 / w[0], 1.0 / w[1], 1.0 / w[2], 1.0 / w[3]]);
        let v3c = |arr: &[[f32; 3]; 4], k: usize| F32x4::from_array([arr[0][k], arr[1][k], arr[2][k], arr[3][k]]);

        // 1. Test WorldContactBatch4 (static world) bit-exactness.
        let mut wbatch = WorldContactBatch4 {
            touch_idx: [0, 1, 2, 3],
            a_slot,
            nx: v3c(&normals, 0), ny: v3c(&normals, 1), nz: v3c(&normals, 2),
            t1x: v3c(&t1s, 0), t1y: v3c(&t1s, 1), t1z: v3c(&t1s, 2),
            t2x: v3c(&t2s, 0), t2y: v3c(&t2s, 1), t2z: v3c(&t2s, 2),
            rax: v3c(&ras, 0), ray: v3c(&ras, 1), raz: v3c(&ras, 2),
            sa0x: v3c(&sa0, 0), sa0y: v3c(&sa0, 1), sa0z: v3c(&sa0, 2),
            sa1x: v3c(&sa1, 0), sa1y: v3c(&sa1, 1), sa1z: v3c(&sa1, 2),
            sa2x: v3c(&sa2, 0), sa2y: v3c(&sa2, 1), sa2z: v3c(&sa2, 2),
            inv_w0: inv4(ww0), inv_w1: inv4(ww1), inv_w2: inv4(ww2),
            w0: F32x4::from_array(ww0), w1: F32x4::from_array(ww1), w2: F32x4::from_array(ww2),
            rub: F32x4::from_array(rubs),
            target_n: F32x4::from_array(targets),
            sub_jn: F32x4::splat(0.0),
            sub_jt0: F32x4::splat(0.0),
            sub_jt1: F32x4::splat(0.0),
        };
        let mut sc_jn = [0.0f32; 4];
        let mut sc_jt = [[0.0f32; 2]; 4];
        for _ in 0..8 {
            let dv_simd = solve_world_contact_batch_4(&mut wbatch, &mut vels_simd);
            let mut dv_scalar = 0.0f32;
            for i in 0..4 {
                let a = a_slot[i] as usize;
                let ds = [normals[i], t1s[i], t2s[i]];
                let sa = [sa0[i], sa1[i], sa2[i]];
                let rel = |v: &[SolverVel]| add3(v[a].vel(), cross3(v[a].spin(), ras[i]));
                let vn = dot3(rel(&vels_scalar), ds[0]);
                let now = (sc_jn[i] - (vn - targets[i]) * (1.0 / ww0[i])).max(0.0);
                let djn = now - sc_jn[i];
                sc_jn[i] = now;
                let va = &mut vels_scalar[a];
                let dv = scale3(ds[0], djn * va.inv_mass);
                let dw = scale3(sa[0], djn);
                va.vx += dv[0]; va.vy += dv[1]; va.vz += dv[2];
                va.wx += dw[0]; va.wy += dw[1]; va.wz += dw[2];
                let sl = rel(&vels_scalar);
                let mut next = [
                    sc_jt[i][0] - dot3(sl, ds[1]) * (1.0 / ww1[i]),
                    sc_jt[i][1] - dot3(sl, ds[2]) * (1.0 / ww2[i]),
                ];
                let most = rubs[i] * now;
                let long = (next[0] * next[0] + next[1] * next[1]).sqrt();
                if long > most {
                    let k = if long > 0.0 { most / long } else { 0.0 };
                    next = [next[0] * k, next[1] * k];
                }
                let djt0 = next[0] - sc_jt[i][0];
                let djt1 = next[1] - sc_jt[i][1];
                sc_jt[i] = next;
                let va = &mut vels_scalar[a];
                let m0 = djt0 * va.inv_mass;
                let m1 = djt1 * va.inv_mass;
                va.vx = (va.vx + ds[1][0] * m0) + ds[2][0] * m1;
                va.vy = (va.vy + ds[1][1] * m0) + ds[2][1] * m1;
                va.vz = (va.vz + ds[1][2] * m0) + ds[2][2] * m1;
                va.wx = (va.wx + sa[1][0] * djt0) + sa[2][0] * djt1;
                va.wy = (va.wy + sa[1][1] * djt0) + sa[2][1] * djt1;
                va.wz = (va.wz + sa[1][2] * djt0) + sa[2][2] * djt1;
                dv_scalar = dv_scalar.max((djn.abs() * ww0[i]).max(djt0.abs() * ww1[i]).max(djt1.abs() * ww2[i]));
            }
            assert_eq!(dv_simd.to_bits(), dv_scalar.to_bits());
            let (jn, jt0, jt1) = (wbatch.sub_jn.to_array(), wbatch.sub_jt0.to_array(), wbatch.sub_jt1.to_array());
            for i in 0..4 {
                assert_eq!(jn[i].to_bits(), sc_jn[i].to_bits());
                assert_eq!(jt0[i].to_bits(), sc_jt[i][0].to_bits());
                assert_eq!(jt1[i].to_bits(), sc_jt[i][1].to_bits());
            }
        }

        // 2. Test ContactBatch4 (dynamic body-body pairs) bit-exactness.
        let mut pbatch = ContactBatch4 {
            touch_idx: [0, 1, 2, 3],
            a_slot,
            b_slot,
            nx: v3c(&normals, 0), ny: v3c(&normals, 1), nz: v3c(&normals, 2),
            t1x: v3c(&t1s, 0), t1y: v3c(&t1s, 1), t1z: v3c(&t1s, 2),
            t2x: v3c(&t2s, 0), t2y: v3c(&t2s, 1), t2z: v3c(&t2s, 2),
            rax: v3c(&ras, 0), ray: v3c(&ras, 1), raz: v3c(&ras, 2),
            rbx: v3c(&rbs, 0), rby: v3c(&rbs, 1), rbz: v3c(&rbs, 2),
            sa0x: v3c(&sa0, 0), sa0y: v3c(&sa0, 1), sa0z: v3c(&sa0, 2),
            sa1x: v3c(&sa1, 0), sa1y: v3c(&sa1, 1), sa1z: v3c(&sa1, 2),
            sa2x: v3c(&sa2, 0), sa2y: v3c(&sa2, 1), sa2z: v3c(&sa2, 2),
            sb0x: v3c(&sb0, 0), sb0y: v3c(&sb0, 1), sb0z: v3c(&sb0, 2),
            sb1x: v3c(&sb1, 0), sb1y: v3c(&sb1, 1), sb1z: v3c(&sb1, 2),
            sb2x: v3c(&sb2, 0), sb2y: v3c(&sb2, 1), sb2z: v3c(&sb2, 2),
            inv_w0: inv4(pw0), inv_w1: inv4(pw1), inv_w2: inv4(pw2),
            w0: F32x4::from_array(pw0), w1: F32x4::from_array(pw1), w2: F32x4::from_array(pw2),
            rub: F32x4::from_array(rubs),
            target_n: F32x4::from_array(targets),
            sub_jn: F32x4::splat(0.0),
            sub_jt0: F32x4::splat(0.0),
            sub_jt1: F32x4::splat(0.0),
        };
        sc_jn = [0.0; 4];
        sc_jt = [[0.0; 2]; 4];
        for _ in 0..8 {
            let dv_simd = solve_contact_batch_4(&mut pbatch, &mut vels_simd);
            let mut dv_scalar = 0.0f32;
            for i in 0..4 {
                let a = a_slot[i] as usize;
                let b = b_slot[i] as usize;
                let ds = [normals[i], t1s[i], t2s[i]];
                let sa = [sa0[i], sa1[i], sa2[i]];
                let sb = [sb0[i], sb1[i], sb2[i]];
                let rel = |v: &[SolverVel]| {
                    let va = add3(v[a].vel(), cross3(v[a].spin(), ras[i]));
                    let vb = add3(v[b].vel(), cross3(v[b].spin(), rbs[i]));
                    sub3(va, vb)
                };
                let vn = dot3(rel(&vels_scalar), ds[0]);
                let now = (sc_jn[i] - (vn - targets[i]) * (1.0 / pw0[i])).max(0.0);
                let djn = now - sc_jn[i];
                sc_jn[i] = now;
                let va = &mut vels_scalar[a];
                let dv = scale3(ds[0], djn * va.inv_mass);
                let dw = scale3(sa[0], djn);
                va.vx += dv[0]; va.vy += dv[1]; va.vz += dv[2];
                va.wx += dw[0]; va.wy += dw[1]; va.wz += dw[2];
                let vb = &mut vels_scalar[b];
                let dv = scale3(ds[0], djn * vb.inv_mass);
                let dw = scale3(sb[0], djn);
                vb.vx -= dv[0]; vb.vy -= dv[1]; vb.vz -= dv[2];
                vb.wx -= dw[0]; vb.wy -= dw[1]; vb.wz -= dw[2];
                let sl = rel(&vels_scalar);
                let mut next = [
                    sc_jt[i][0] - dot3(sl, ds[1]) * (1.0 / pw1[i]),
                    sc_jt[i][1] - dot3(sl, ds[2]) * (1.0 / pw2[i]),
                ];
                let most = rubs[i] * now;
                let long = (next[0] * next[0] + next[1] * next[1]).sqrt();
                if long > most {
                    let k = if long > 0.0 { most / long } else { 0.0 };
                    next = [next[0] * k, next[1] * k];
                }
                let djt0 = next[0] - sc_jt[i][0];
                let djt1 = next[1] - sc_jt[i][1];
                sc_jt[i] = next;
                let va = &mut vels_scalar[a];
                let m0 = djt0 * va.inv_mass;
                let m1 = djt1 * va.inv_mass;
                va.vx = (va.vx + ds[1][0] * m0) + ds[2][0] * m1;
                va.vy = (va.vy + ds[1][1] * m0) + ds[2][1] * m1;
                va.vz = (va.vz + ds[1][2] * m0) + ds[2][2] * m1;
                va.wx = (va.wx + sa[1][0] * djt0) + sa[2][0] * djt1;
                va.wy = (va.wy + sa[1][1] * djt0) + sa[2][1] * djt1;
                va.wz = (va.wz + sa[1][2] * djt0) + sa[2][2] * djt1;
                let vb = &mut vels_scalar[b];
                let m0 = djt0 * vb.inv_mass;
                let m1 = djt1 * vb.inv_mass;
                vb.vx = (vb.vx - ds[1][0] * m0) - ds[2][0] * m1;
                vb.vy = (vb.vy - ds[1][1] * m0) - ds[2][1] * m1;
                vb.vz = (vb.vz - ds[1][2] * m0) - ds[2][2] * m1;
                vb.wx = (vb.wx - sb[1][0] * djt0) - sb[2][0] * djt1;
                vb.wy = (vb.wy - sb[1][1] * djt0) - sb[2][1] * djt1;
                vb.wz = (vb.wz - sb[1][2] * djt0) - sb[2][2] * djt1;
                dv_scalar = dv_scalar.max((djn.abs() * pw0[i]).max(djt0.abs() * pw1[i]).max(djt1.abs() * pw2[i]));
            }
            assert_eq!(dv_simd.to_bits(), dv_scalar.to_bits());
            let (jn, jt0, jt1) = (pbatch.sub_jn.to_array(), pbatch.sub_jt0.to_array(), pbatch.sub_jt1.to_array());
            for i in 0..4 {
                assert_eq!(jn[i].to_bits(), sc_jn[i].to_bits());
                assert_eq!(jt0[i].to_bits(), sc_jt[i][0].to_bits());
                assert_eq!(jt1[i].to_bits(), sc_jt[i][1].to_bits());
            }
        }
        for (idx, (vs, vc)) in vels_simd.iter().zip(&vels_scalar).enumerate() {
            assert_eq!((vs.vx.to_bits(), vs.vy.to_bits(), vs.vz.to_bits()), (vc.vx.to_bits(), vc.vy.to_bits(), vc.vz.to_bits()), "vel body {idx}");
            assert_eq!((vs.wx.to_bits(), vs.wy.to_bits(), vs.wz.to_bits()), (vc.wx.to_bits(), vc.wy.to_bits(), vc.wz.to_bits()), "spin body {idx}");
        }
    }

    #[test]
    fn simd_narrowphase_hull_and_substep_sep_match_scalar_bit_exact() {
        let q = quat_normalize([0.15, -0.45, 0.35, 0.80]);
        let [r0, r1, r2] = crate::math::quat_to_inv_rot_mat(q);
        let dpos = [1.5, -0.5, 2.0];
        let b_r2 = 100.0;
        let b_com = [4.0, 4.0, 4.0];
        let b_size = [8.0, 8.0, 8.0];
        let pts = [
            [0.2, 0.3, -0.5],     // inside
            [20.0, 0.0, 0.0],     // outside sphere
            [-1.0, 1.2, -1.5],    // inside
            [5.0, 5.0, 5.0],      // inside sphere, outside box
        ];
        let (mask, rbs, qs) = narrowphase_box_filter_4(dpos, b_r2, r0, r1, r2, b_com, b_size, &pts);
        let mut exp_mask = 0u32;
        for i in 0..4 {
            let rb = add3(dpos, pts[i]);
            if dot3(rb, rb) <= b_r2 {
                let ql = [dot3(r0, rb) + b_com[0], dot3(r1, rb) + b_com[1], dot3(r2, rb) + b_com[2]];
                if ql[0] >= 0.0 && ql[0] < b_size[0] && ql[1] >= 0.0 && ql[1] < b_size[1] && ql[2] >= 0.0 && ql[2] < b_size[2] {
                    exp_mask |= 1 << i;
                    assert_eq!((rbs[i][0].to_bits(), rbs[i][1].to_bits(), rbs[i][2].to_bits()), (rb[0].to_bits(), rb[1].to_bits(), rb[2].to_bits()));
                    assert_eq!((qs[i][0].to_bits(), qs[i][1].to_bits(), qs[i][2].to_bits()), (ql[0].to_bits(), ql[1].to_bits(), ql[2].to_bits()));
                }
            }
        }
        assert_eq!(mask, exp_mask);

        // Hull filter parity
        let (hmask, froms, locals) = hull_points_filter_4(dpos, b_r2, r0, r1, r2, [0.0; 3], [4.0; 3], &pts);
        let mut exp_hmask = 0u32;
        for i in 0..4 {
            let fr = add3(dpos, pts[i]);
            if dot3(fr, fr) <= b_r2 {
                let loc = [dot3(r0, fr), dot3(r1, fr), dot3(r2, fr)];
                if (0..3).all(|k| loc[k].abs() <= 4.0 + 1e-4) {
                    exp_hmask |= 1 << i;
                    assert_eq!((froms[i][0].to_bits(), froms[i][1].to_bits(), froms[i][2].to_bits()), (fr[0].to_bits(), fr[1].to_bits(), fr[2].to_bits()));
                    assert_eq!((locals[i][0].to_bits(), locals[i][1].to_bits(), locals[i][2].to_bits()), (loc[0].to_bits(), loc[1].to_bits(), loc[2].to_bits()));
                }
            }
        }
        assert_eq!(hmask, exp_hmask);

        // Substep separation delta parity
        let dpa = [[0.1, -0.2, 0.3], [-0.4, 0.5, -0.1], [0.0, -0.3, 0.2], [0.25, 0.1, -0.15]];
        let dta = [[0.01, 0.02, -0.01], [-0.02, 0.0, 0.03], [0.01, -0.01, 0.02], [0.0, 0.04, -0.02]];
        let ra = [[1.0, -2.0, 0.5], [-1.5, 1.0, 2.0], [0.5, -3.0, -1.0], [2.0, -0.5, 1.5]];
        let dpb = [[0.0; 3], [0.2, -0.1, 0.1], [0.0; 3], [-0.1, 0.2, 0.05]];
        let dtb = [[0.0; 3], [0.01, -0.02, 0.01], [0.0; 3], [-0.01, 0.01, 0.0]];
        let rb = [[0.0; 3], [1.0, 1.5, -0.5], [0.0; 3], [-0.5, 2.0, -1.0]];
        let n = [[0.0, 1.0, 0.0], [0.6, 0.8, 0.0], [0.0, 1.0, 0.0], [0.0, 0.6, 0.8]];
        let got = substep_sep_delta_4(
            [dpa[0][0], dpa[1][0], dpa[2][0], dpa[3][0]],
            [dpa[0][1], dpa[1][1], dpa[2][1], dpa[3][1]],
            [dpa[0][2], dpa[1][2], dpa[2][2], dpa[3][2]],
            [dta[0][0], dta[1][0], dta[2][0], dta[3][0]],
            [dta[0][1], dta[1][1], dta[2][1], dta[3][1]],
            [dta[0][2], dta[1][2], dta[2][2], dta[3][2]],
            [ra[0][0], ra[1][0], ra[2][0], ra[3][0]],
            [ra[0][1], ra[1][1], ra[2][1], ra[3][1]],
            [ra[0][2], ra[1][2], ra[2][2], ra[3][2]],
            [dpb[0][0], dpb[1][0], dpb[2][0], dpb[3][0]],
            [dpb[0][1], dpb[1][1], dpb[2][1], dpb[3][1]],
            [dpb[0][2], dpb[1][2], dpb[2][2], dpb[3][2]],
            [dtb[0][0], dtb[1][0], dtb[2][0], dtb[3][0]],
            [dtb[0][1], dtb[1][1], dtb[2][1], dtb[3][1]],
            [dtb[0][2], dtb[1][2], dtb[2][2], dtb[3][2]],
            [rb[0][0], rb[1][0], rb[2][0], rb[3][0]],
            [rb[0][1], rb[1][1], rb[2][1], rb[3][1]],
            [rb[0][2], rb[1][2], rb[2][2], rb[3][2]],
            [n[0][0], n[1][0], n[2][0], n[3][0]],
            [n[0][1], n[1][1], n[2][1], n[3][1]],
            [n[0][2], n[1][2], n[2][2], n[3][2]],
        );
        for i in 0..4 {
            let va = add3(dpa[i], cross3(dta[i], ra[i]));
            let vb = add3(dpb[i], cross3(dtb[i], rb[i]));
            let exp = dot3(sub3(va, vb), n[i]);
            assert_eq!(got[i].to_bits(), exp.to_bits(), "sep delta lane {i}");
        }
    }
}
