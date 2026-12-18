//! True-surface mesh-to-voxel baker (#262).
//!
//! Converts any triangle mesh (positions, indices, optional vertex normals, UVs and PBR textures)
//! into Voxelwright's 2.5 cm fine-voxel grid plus exact, feature-preserving baked corner surface
//! words (`u32`, same bit layout as `fine.rs` and `pieces.ts`: 20-bit octahedral normal, 6-bit
//! corner move along normal, 5-bit ambient openness, 1-bit smooth flag) and hole-free 5-view
//! orthographic texture/normal/roughness projections.
//!
//! Unlike the prototype Python script (`bake.py`), which used random surface point clouds and
//! isotropic Gaussian blur (causing surface fur, horizontal streaks, pinholes, and washed-out
//! window recesses), this baker uses:
//!   1. Exact Akenine-Möller triangle-AABB rasterization at 2x sub-cell resolution (1.25 cm);
//!   2. Watertight outside-air flood + optional 6-axis closing and L/R symmetrization;
//!   3. Uniform 3D triangle-grid acceleration with exact Ericson point-to-triangle distance
//!      and angle-weighted vertex pseudo-normals (Bærentzen & Aanæs 2005);
//!   4. Normal-guided tangent-plane bilateral fairing (`sd_pred = sd_j + dot(p_i - p_j, n_j)`),
//!      which irons out high-frequency ripples on curved hoods and doors with zero shrinkage
//!      while preserving sharp window recesses and bumper creases;
//!   5. Anti-fold Lipschitz clamping so front-facing quads never invert into pinholes.

use crate::fine::{fold_oct, unfold_oct};

const FINE: usize = 2;
const OPEN_REACH: usize = 3;
const MAX_BAKE_CELLS: usize = 8_388_608;
/// Largest source mesh the bake and the hero topology stages take (#962). The 3D generator returns 3.3M–5M
/// triangles a car; fairing a 4.94M-triangle car grew wasm memory to 892 MiB, and 1118 MiB with two hero topology
/// checks of it in the same instance (as an erase or thicken run does); a linear estimate puts the limit near 1.4 GiB,
/// well under wasm32's 4 GiB. Raise it again only after measuring the same way.
/// `hero_topology_room` reads the same two numbers.
pub(crate) const MAX_SOURCE_VERTS: usize = 3_000_000;
pub(crate) const MAX_SOURCE_TRIS: usize = 6_000_000;

/// Why a source mesh of `vertices` and `triangles` is refused for size, or `None` when it is in range. The one owner
/// of these words, so an over-limit car is never reported as an empty one.
pub(crate) fn source_size_error(vertices: usize, triangles: usize) -> Option<String> {
    if vertices < 3 || triangles < 1 {
        return Some(format!("mesh is empty ({vertices} vertices, {triangles} triangles)"));
    }
    if vertices > MAX_SOURCE_VERTS || triangles > MAX_SOURCE_TRIS {
        return Some(format!(
            "mesh is too large: {vertices} vertices and {triangles} triangles, over the core's limit of \
             {MAX_SOURCE_VERTS} vertices and {MAX_SOURCE_TRIS} triangles (engine/core/src/bake.rs MAX_SOURCE_*)"
        ));
    }
    None
}

/// Configuration for baking a triangle mesh into fine cells and baked surface corners.
#[derive(Clone, Copy, Debug)]
pub struct BakeSpec {
    /// Target length in fine cells along `+x` (e.g. `188` for a 4.7 m car at 2.5 cm/cell).
    pub long: usize,
    /// Air padding cells around the posed mesh in X, Y (top), and Z (both sides).
    pub pad: usize,
    /// Which source axis is up (`0` = X, `1` = Y for GLB, `2` = Z).
    pub up_axis: usize,
    /// Flip front/rear after automatic cabin-centroid front detection.
    pub flip_front: bool,
    /// If `> 0.0`, scale height so `height / length == fit_tall`.
    pub fit_tall: f64,
    /// If `> 0.0`, scale lower-body width (below 45% height) so `width / length == fit_wide`.
    pub fit_wide: f64,
    /// Symmetrize the solid volume and baked surface across `z = d / 2` (ideal for vehicles).
    pub symmetrize: bool,
    /// Number of tangent-plane bilateral fairing passes (`3` is a good default).
    pub bilateral_iters: usize,
    /// Cosine threshold below which two neighboring corners are treated as a sharp crease (`0.72` ≈ 44°).
    pub crease_cos: f32,
    /// Default solid voxel kind (`STEEL | (grey << 8) | POLISHED`).
    pub paint_kind: u16,
}

impl Default for BakeSpec {
    fn default() -> Self {
        Self {
            long: 188,
            pad: 3,
            up_axis: 1,
            flip_front: false,
            fit_tall: 0.0,
            fit_wide: 0.0,
            symmetrize: true,
            bilateral_iters: 3,
            crease_cos: 0.72,
            paint_kind: 12 | (5 << 8) | 128,
        }
    }
}

/// Measurements emitted alongside every bake for automated checks and diagnostics.
#[derive(Clone, Copy, Debug, Default)]
pub struct BakeMetrics {
    pub raw_tall_ratio: f64,
    pub raw_wide_ratio: f64,
    pub final_tall_ratio: f64,
    pub final_wide_ratio: f64,
    pub yaw_deg: f64,
    pub front_was_plus: bool,
    pub leaky: bool,
    pub filled: usize,
    pub surface_corners: usize,
    pub median_off: f64,
    pub p95_off: f64,
    pub sides_alike: f64,
    /// Sliver faces the weld collapses, dropped before the largest component was taken (`largest_only`).
    pub dropped_slivers: usize,
    /// Pinched edges tolerated in that component (`largest_only`), see `hero_topology::LARGEST_BAD_SHARE`.
    pub bad_edges: usize,
}

/// Reusable scratch & output buffers held on `Instance` for zero-copy Wasm FFI.
#[derive(Default)]
pub struct BakeBuf {
    pub verts: Vec<f32>,
    pub indices: Vec<u32>,
    pub tri_kinds: Vec<u16>,
    pub uvs: Vec<f32>,
    pub vnormals: Vec<f32>,
    pub tex_rgba: Vec<u8>,
    pub mr_rgba: Vec<u8>,
    pub posed_verts: Vec<f32>,
    pub normal_axes: [[f32; 3]; 3],
    pub size: [usize; 3],
    pub metrics: [f64; 18],
    /// Five-view orthographic RGBA color, metallic-roughness RGBA, and encoded outward normal RGBA.
    /// Layout: concatenated slots `[right, left, top, front, rear]`, sizes recorded in `view_dims`.
    pub views_rgba: Vec<u8>,
    pub views_mr: Vec<u8>,
    pub views_norm: Vec<u8>,
    pub view_dims: [usize; 10],
    /// Why the last `bake_mesh` returned 0, when the bake knows (`bake_error_ptr`/`bake_error_len`); empty otherwise.
    pub error: String,
}

impl BakeBuf {
    pub fn new() -> Self {
        Self::default()
    }
}

/// Complete output of `bake_mesh_data`.
pub struct BakeOutput {
    pub size: [usize; 3],
    pub cells: Vec<u16>,
    /// Sorted interleaved `[corner_idx, smooth_word, ...]` where `corner_idx = cx + (w+1)*(cz + (d+1)*cy)`.
    pub surface: Vec<u32>,
    pub posed_verts: Vec<f32>,
    pub normal_axes: [[f32; 3]; 3],
    pub metrics: BakeMetrics,
}

// ── Small 3D vector helpers ─────────────────────────────────────────────────

#[inline]
fn v_add(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub(crate) fn v_sub(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
fn v_scale(a: [f32; 3], s: f32) -> [f32; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub(crate) fn v_dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub(crate) fn v_cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn v_len2(a: [f32; 3]) -> f32 {
    v_dot(a, a)
}

#[inline]
fn v_norm(a: [f32; 3]) -> [f32; 3] {
    let l = v_len2(a).sqrt();
    if l > 1e-12 {
        [a[0] / l, a[1] / l, a[2] / l]
    } else {
        [0.0, 1.0, 0.0]
    }
}

#[inline]
fn clamp_f32(v: f32, lo: f32, hi: f32) -> f32 {
    if v < lo {
        lo
    } else if v > hi {
        hi
    } else {
        v
    }
}

// ── Exact Akenine-Möller triangle-AABB overlap ──────────────────────────────

/// Returns `true` if triangle `(a, b, c)` overlaps the unit cube centered at `center` with half-size `half`.
#[inline]
fn tri_overlaps_box(a: [f32; 3], b: [f32; 3], c: [f32; 3], center: [f32; 3], half: f32) -> bool {
    let v0 = v_sub(a, center);
    let v1 = v_sub(b, center);
    let v2 = v_sub(c, center);

    // 1. Box face axes (X, Y, Z).
    for k in 0..3 {
        let lo = v0[k].min(v1[k]).min(v2[k]);
        let hi = v0[k].max(v1[k]).max(v2[k]);
        if lo > half || hi < -half {
            return false;
        }
    }

    let e0 = v_sub(v1, v0);
    let e1 = v_sub(v2, v1);
    let e2 = v_sub(v0, v2);

    // 2. Triangle plane vs box.
    let n = v_cross(e0, e1);
    let d = v_dot(n, v0);
    let r = half * (n[0].abs() + n[1].abs() + n[2].abs());
    if d.abs() > r {
        return false;
    }

    // 3. Nine cross-product axes (e_i × box_axis_j).
    let edges = [e0, e1, e2];
    for e in edges {
        // Axis = e × (1, 0, 0) = (0, e.z, -e.y)
        let p0 = e[2] * v0[1] - e[1] * v0[2];
        let p1 = e[2] * v1[1] - e[1] * v1[2];
        let p2 = e[2] * v2[1] - e[1] * v2[2];
        let rad = half * (e[2].abs() + e[1].abs());
        if p0.min(p1).min(p2) > rad || p0.max(p1).max(p2) < -rad {
            return false;
        }

        // Axis = e × (0, 1, 0) = (-e.z, 0, e.x)
        let p0 = -e[2] * v0[0] + e[0] * v0[2];
        let p1 = -e[2] * v1[0] + e[0] * v1[2];
        let p2 = -e[2] * v2[0] + e[0] * v2[2];
        let rad = half * (e[2].abs() + e[0].abs());
        if p0.min(p1).min(p2) > rad || p0.max(p1).max(p2) < -rad {
            return false;
        }

        // Axis = e × (0, 0, 1) = (e.y, -e.x, 0)
        let p0 = e[1] * v0[0] - e[0] * v0[1];
        let p1 = e[1] * v1[0] - e[0] * v1[1];
        let p2 = e[1] * v2[0] - e[0] * v2[1];
        let rad = half * (e[1].abs() + e[0].abs());
        if p0.min(p1).min(p2) > rad || p0.max(p1).max(p2) < -rad {
            return false;
        }
    }

    true
}

// ── Exact Ericson point-to-triangle closest point ───────────────────────────

/// Exact closest point `q` on triangle `(a, b, c)` to query point `p`, returning `(q, barycentric)`.
#[inline]
pub(crate) fn closest_point_on_triangle(p: [f32; 3], a: [f32; 3], b: [f32; 3], c: [f32; 3]) -> ([f32; 3], [f32; 3]) {
    let ab = v_sub(b, a);
    let ac = v_sub(c, a);
    let ap = v_sub(p, a);
    let d1 = v_dot(ab, ap);
    let d2 = v_dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return (a, [1.0, 0.0, 0.0]);
    }

    let bp = v_sub(p, b);
    let d3 = v_dot(ab, bp);
    let d4 = v_dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return (b, [0.0, 1.0, 0.0]);
    }

    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let denom = d1 - d3;
        let v = if denom.abs() > 1e-12 { d1 / denom } else { 0.0 };
        return (v_add(a, v_scale(ab, v)), [1.0 - v, v, 0.0]);
    }

    let cp = v_sub(p, c);
    let d5 = v_dot(ab, cp);
    let d6 = v_dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return (c, [0.0, 0.0, 1.0]);
    }

    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let denom = d2 - d6;
        let w = if denom.abs() > 1e-12 { d2 / denom } else { 0.0 };
        return (v_add(a, v_scale(ac, w)), [1.0 - w, 0.0, w]);
    }

    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let denom = (d4 - d3) + (d5 - d6);
        let w = if denom.abs() > 1e-12 { (d4 - d3) / denom } else { 0.0 };
        return (v_add(b, v_scale(v_sub(c, b), w)), [0.0, 1.0 - w, w]);
    }

    let denom = va + vb + vc;
    if denom.abs() <= 1e-12 {
        return (a, [1.0, 0.0, 0.0]);
    }
    let inv = 1.0 / denom;
    let v = vb * inv;
    let w = vc * inv;
    let u = 1.0 - v - w;
    let q = [
        a[0] * u + b[0] * v + c[0] * w,
        a[1] * u + b[1] * v + c[1] * w,
        a[2] * u + b[2] * v + c[2] * w,
    ];
    (q, [u, v, w])
}

// ── Pose, orient & fit ──────────────────────────────────────────────────────

/// Fits the horizontal yaw angle (in degrees) of the mesh's left/right geometric mirror plane
/// by rasterizing the exact outermost +/-across surface envelope on a (along, up) side-view grid.
///
/// Unlike an area-weighted triangle histogram, the outer envelope at each (along, up) ray depends
/// strictly on the geometric surface and is invariant to side-to-side triangle density differences,
/// local re-cuts, and internal double-wall shells (#2003).
#[allow(clippy::too_many_arguments)]
fn mirror_plane_yaw_deg(
    verts: &[f32],
    indices: &[u32],
    o0: usize,
    o1: usize,
    up: usize,
    mean0: f64,
    mean1: f64,
    pca_deg: f64,
) -> f64 {
    const NX: usize = 96;
    const NY: usize = 32;
    const CELLS: usize = NX * NY;

    let v_count = verts.len() / 3;
    let t_count = indices.len() / 3;
    if v_count < 3 || t_count == 0 {
        return pca_deg;
    }

    // Precompute centered horizontal coordinates and height once.
    let mut vp0 = Vec::with_capacity(v_count);
    let mut vp1 = Vec::with_capacity(v_count);
    let mut v_up = Vec::with_capacity(v_count);
    let mut y_min = f64::INFINITY;
    let mut y_max = f64::NEG_INFINITY;
    for i in 0..v_count {
        let p0 = verts[i * 3 + o0] as f64 - mean0;
        let p1 = verts[i * 3 + o1] as f64 - mean1;
        let y = verts[i * 3 + up] as f64;
        if !(p0.is_finite() && p1.is_finite() && y.is_finite()) {
            return pca_deg;
        }
        vp0.push(p0);
        vp1.push(p1);
        v_up.push(y);
        if y < y_min {
            y_min = y;
        }
        if y > y_max {
            y_max = y;
        }
    }
    let y_span = y_max - y_min;
    if y_span <= 1e-9 {
        return pca_deg;
    }
    let inv_dy = (NY as f64) / y_span;
    let mut v_fy = Vec::with_capacity(v_count);
    for &y in &v_up {
        v_fy.push((y - y_min) * inv_dy - 0.5);
    }

    let mut v_al = vec![0.0f64; v_count];
    let mut v_fx = vec![0.0f64; v_count];
    let mut v_ac = vec![0.0f64; v_count];
    let mut max_ac = vec![f64::NEG_INFINITY; CELLS];
    let mut min_ac = vec![f64::INFINITY; CELLS];
    let mut pts: Vec<(f64, f64)> = Vec::with_capacity(CELLS);
    let mut scratch_mid: Vec<f64> = Vec::with_capacity(CELLS);

    let mut eval_at = |deg: f64| -> (f64, f64) {
        let rad = deg.to_radians();
        let cs = rad.cos();
        let sn = rad.sin();
        let mut al_min = f64::INFINITY;
        let mut al_max = f64::NEG_INFINITY;
        let mut ac_min = f64::INFINITY;
        let mut ac_max = f64::NEG_INFINITY;
        for i in 0..v_count {
            let al = vp0[i] * cs + vp1[i] * sn;
            let ac = -vp0[i] * sn + vp1[i] * cs;
            v_al[i] = al;
            v_ac[i] = ac;
            if al < al_min {
                al_min = al;
            }
            if al > al_max {
                al_max = al;
            }
            if ac < ac_min {
                ac_min = ac;
            }
            if ac > ac_max {
                ac_max = ac;
            }
        }
        let al_span = al_max - al_min;
        let ac_span = ac_max - ac_min;
        if al_span <= 1e-9 || ac_span <= 1e-9 {
            return (f64::INFINITY, 0.0);
        }
        let inv_dx = (NX as f64) / al_span;
        for i in 0..v_count {
            v_fx[i] = (v_al[i] - al_min) * inv_dx - 0.5;
        }
        max_ac.fill(f64::NEG_INFINITY);
        min_ac.fill(f64::INFINITY);

        let max_ix_f = (NX - 1) as f64;
        let max_iy_f = (NY - 1) as f64;
        for t in 0..t_count {
            let i0 = indices[t * 3] as usize;
            let i1 = indices[t * 3 + 1] as usize;
            let i2 = indices[t * 3 + 2] as usize;
            let x0 = v_fx[i0];
            let x1 = v_fx[i1];
            let x2 = v_fx[i2];
            let hi_x = x0.max(x1).max(x2);
            if hi_x < 0.0 {
                continue;
            }
            let lo_x = x0.min(x1).min(x2);
            if lo_x > max_ix_f {
                continue;
            }
            let ix0 = if lo_x <= 0.0 {
                0usize
            } else {
                let f = lo_x as usize;
                if (f as f64) < lo_x { f + 1 } else { f }
            };
            let ix1 = (hi_x as usize).min(NX - 1);
            if ix0 > ix1 {
                continue;
            }
            let y0 = v_fy[i0];
            let y1 = v_fy[i1];
            let y2 = v_fy[i2];
            let hi_y = y0.max(y1).max(y2);
            if hi_y < 0.0 {
                continue;
            }
            let lo_y = y0.min(y1).min(y2);
            if lo_y > max_iy_f {
                continue;
            }
            let iy0 = if lo_y <= 0.0 {
                0usize
            } else {
                let f = lo_y as usize;
                if (f as f64) < lo_y { f + 1 } else { f }
            };
            let iy1 = (hi_y as usize).min(NY - 1);
            if iy0 > iy1 {
                continue;
            }
            let e1x = x1 - x0;
            let e1y = y1 - y0;
            let e2x = x2 - x0;
            let e2y = y2 - y0;
            let denom = e1x * e2y - e2x * e1y;
            if denom.abs() <= 1e-12 {
                continue;
            }
            let inv_d = 1.0 / denom;
            let ac0 = v_ac[i0];
            let ac1 = v_ac[i1];
            let ac2 = v_ac[i2];
            for iy in iy0..=iy1 {
                let dy = iy as f64 - y0;
                let row = iy * NX;
                for ix in ix0..=ix1 {
                    let dx = ix as f64 - x0;
                    let w1 = (dx * e2y - e2x * dy) * inv_d;
                    if w1 < -1e-9 {
                        continue;
                    }
                    let w2 = (e1x * dy - dx * e1y) * inv_d;
                    if w2 < -1e-9 || w1 + w2 > 1.0 + 1e-9 {
                        continue;
                    }
                    let ac = (1.0 - w1 - w2) * ac0 + w1 * ac1 + w2 * ac2;
                    let cell = row + ix;
                    if ac > max_ac[cell] {
                        max_ac[cell] = ac;
                    }
                    if ac < min_ac[cell] {
                        min_ac[cell] = ac;
                    }
                }
            }
        }

        pts.clear();
        scratch_mid.clear();
        let min_width = 0.25 * ac_span;
        let dx_step = al_span / (NX as f64);
        for iy in 0..NY {
            let row = iy * NX;
            for ix in 0..NX {
                let hi = max_ac[row + ix];
                let lo = min_ac[row + ix];
                if hi.is_finite() && lo.is_finite() && (hi - lo) > min_width {
                    let al_c = al_min + (ix as f64 + 0.5) * dx_step;
                    let mid_c = 0.5 * (hi + lo);
                    pts.push((al_c, mid_c));
                    scratch_mid.push(mid_c);
                }
            }
        }
        if pts.len() < 8 {
            return (f64::INFINITY, 0.0);
        }

        // Median lateral offset + trimmed L1 mirror discrepancy (normalized by al_span).
        let mid_idx = scratch_mid.len() / 2;
        let (_, m_ref, _) = scratch_mid.select_nth_unstable_by(mid_idx, |a, b| a.total_cmp(b));
        let mut m = *m_ref;
        let tau = (0.015 * al_span).max(1e-9);
        let mut trimmed_sum = 0.0f64;
        for &(_, mid_c) in &pts {
            trimmed_sum += (mid_c - m).abs().min(tau);
        }
        let cost = trimmed_sum / (pts.len() as f64 * al_span);

        // Huber IRLS fit of mid_c = m + slope * al_c to get the mirror-plane angle step.
        let huber = (0.010 * al_span).max(1e-9);
        let mut slope = 0.0f64;
        for _ in 0..6 {
            let mut sw = 0.0f64;
            let mut swx = 0.0f64;
            let mut swxx = 0.0f64;
            let mut swy = 0.0f64;
            let mut swxy = 0.0f64;
            for &(x, y) in &pts {
                let r = (y - (m + slope * x)).abs();
                let w = if r <= huber { 1.0 } else { huber / r };
                sw += w;
                swx += w * x;
                swxx += w * x * x;
                swy += w * y;
                swxy += w * x * y;
            }
            let det = sw * swxx - swx * swx;
            if det.abs() <= 1e-18 {
                break;
            }
            m = (swxx * swy - swx * swxy) / det;
            slope = (sw * swxy - swx * swy) / det;
        }
        (cost, slope)
    };

    let mut best_deg = pca_deg;
    let mut best_cost = f64::INFINITY;

    let mut refine_from = |start_deg: f64, best_deg: &mut f64, best_cost: &mut f64| {
        let mut deg = start_deg;
        for _ in 0..7 {
            let (cost, slope) = eval_at(deg);
            if cost < *best_cost {
                *best_cost = cost;
                *best_deg = deg;
            }
            if !cost.is_finite() {
                break;
            }
            let step_deg = (0.85 * slope.atan().to_degrees()).clamp(-12.0, 12.0);
            if step_deg.abs() < 0.002 {
                break;
            }
            deg += step_deg;
        }
    };

    refine_from(pca_deg, &mut best_deg, &mut best_cost);
    // If PCA was severely skewed by non-car geometry or extreme density imbalance, probe wider basins.
    if !best_cost.is_finite() || best_cost > 0.015 {
        for &offset in &[-10.0, 10.0] {
            refine_from(pca_deg + offset, &mut best_deg, &mut best_cost);
        }
    }
    if !best_cost.is_finite() {
        return pca_deg;
    }
    // Already exact to < 0.05 mm on a 4.6 m body: no further golden-section polish needed.
    if best_cost < 1e-5 {
        return best_deg;
    }

    // Fine golden-section polish around best_deg (+/-0.15 deg -> ~0.01 deg precision)
    // directly minimizing the trimmed mirror-plane discrepancy.
    const INV_PHI: f64 = 0.618_033_988_749_894_9;
    let mut a = best_deg - 0.15;
    let mut b = best_deg + 0.15;
    let mut c = b - INV_PHI * (b - a);
    let mut d = a + INV_PHI * (b - a);
    let mut fc = eval_at(c).0;
    let mut fd = eval_at(d).0;
    if fc < best_cost {
        best_cost = fc;
        best_deg = c;
    }
    if fd < best_cost {
        best_cost = fd;
        best_deg = d;
    }
    for _ in 0..6 {
        if fc < fd {
            b = d;
            d = c;
            fd = fc;
            c = b - INV_PHI * (b - a);
            fc = eval_at(c).0;
            if fc < best_cost {
                best_cost = fc;
                best_deg = c;
            }
        } else {
            a = c;
            c = d;
            fc = fd;
            d = a + INV_PHI * (b - a);
            fd = eval_at(d).0;
            if fd < best_cost {
                best_cost = fd;
                best_deg = d;
            }
        }
    }
    best_deg
}

fn pose_and_fit(
    verts: &[f32],
    indices: &[u32],
    spec: &BakeSpec,
) -> Option<(Vec<f32>, [usize; 3], f64, f64, f64, bool, [[f32; 3]; 3])> {
    let v_count = verts.len() / 3;
    let t_count = indices.len() / 3;
    if source_size_error(v_count, t_count).is_some() {
        return None;
    }
    let up = spec.up_axis.min(2);
    let o0 = if up == 0 { 1 } else { 0 };
    let o1 = if up == 2 { 1 } else { 2 };

    // 1. Triangle centers & areas for area-weighted PCA in the horizontal plane.
    let mut tc0 = Vec::with_capacity(t_count);
    let mut tc1 = Vec::with_capacity(t_count);
    let mut areas = Vec::with_capacity(t_count);
    let mut sum_a = 0.0f64;
    let mut mean0 = 0.0f64;
    let mut mean1 = 0.0f64;

    for t in 0..t_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        if i0 >= v_count || i1 >= v_count || i2 >= v_count {
            return None;
        }
        let a = [verts[i0 * 3], verts[i0 * 3 + 1], verts[i0 * 3 + 2]];
        let b = [verts[i1 * 3], verts[i1 * 3 + 1], verts[i1 * 3 + 2]];
        let c = [verts[i2 * 3], verts[i2 * 3 + 1], verts[i2 * 3 + 2]];
        let cr = v_cross(v_sub(b, a), v_sub(c, a));
        let area = 0.5 * (v_len2(cr) as f64).sqrt();
        if !area.is_finite() || area <= 1e-12 {
            continue;
        }
        let c0 = (a[o0] as f64 + b[o0] as f64 + c[o0] as f64) / 3.0;
        let c1 = (a[o1] as f64 + b[o1] as f64 + c[o1] as f64) / 3.0;
        tc0.push(c0);
        tc1.push(c1);
        areas.push(area);
        sum_a += area;
        mean0 += c0 * area;
        mean1 += c1 * area;
    }
    if sum_a <= 1e-12 {
        return None;
    }
    mean0 /= sum_a;
    mean1 /= sum_a;

    // 2x2 area-weighted covariance -> principal axis angle.
    let mut cxx = 0.0f64;
    let mut cxy = 0.0f64;
    let mut cyy = 0.0f64;
    for i in 0..areas.len() {
        let p0 = tc0[i] - mean0;
        let p1 = tc1[i] - mean1;
        let a = areas[i];
        cxx += p0 * p0 * a;
        cxy += p0 * p1 * a;
        cyy += p1 * p1 * a;
    }
    let pca_rad = 0.5 * (2.0 * cxy).atan2(cxx - cyy);
    let pca_deg = pca_rad.to_degrees();

    // 2. Refine yaw by fitting the outer-envelope left/right mirror plane (#2003).
    // Rasterizing the full mesh's outermost +/-across envelope on a (along, up) grid is invariant
    // to triangle density and local re-cuts (unlike area-histogram overlap over subsampled faces).
    let best_deg = mirror_plane_yaw_deg(verts, indices, o0, o1, up, mean0, mean1, pca_deg);

    let yaw_in_file = ((best_deg + 45.0).rem_euclid(90.0)) - 45.0;
    let rad = best_deg.to_radians();
    let mut ax_x = [0.0f64; 3];
    ax_x[o0] = rad.cos();
    ax_x[o1] = rad.sin();
    let mut ax_y = [0.0f64; 3];
    ax_y[up] = 1.0;
    // Right-handed Z = X × Y.
    let ax_z = [
        ax_x[1] * ax_y[2] - ax_x[2] * ax_y[1],
        ax_x[2] * ax_y[0] - ax_x[0] * ax_y[2],
        ax_x[0] * ax_y[1] - ax_x[1] * ax_y[0],
    ];

    // 3. Rotate all vertices into (x = length, y = up, z = across).
    let mut q = vec![[0.0f64; 3]; v_count];
    let mut min_q = [f64::INFINITY; 3];
    let mut max_q = [f64::NEG_INFINITY; 3];
    for i in 0..v_count {
        let vx = verts[i * 3] as f64;
        let vy = verts[i * 3 + 1] as f64;
        let vz = verts[i * 3 + 2] as f64;
        let px = vx * ax_x[0] + vy * ax_x[1] + vz * ax_x[2];
        let py = vx * ax_y[0] + vy * ax_y[1] + vz * ax_y[2];
        let pz = vx * ax_z[0] + vy * ax_z[1] + vz * ax_z[2];
        if !(px.is_finite() && py.is_finite() && pz.is_finite()) {
            return None;
        }
        q[i] = [px, py, pz];
        for k in 0..3 {
            if q[i][k] < min_q[k] {
                min_q[k] = q[i][k];
            }
            if q[i][k] > max_q[k] {
                max_q[k] = q[i][k];
            }
        }
    }

    // 4. Front detection: cabin upper area sits behind x_mid -> front is +x.
    let x_mid = 0.5 * (min_q[0] + max_q[0]);
    let y_top = min_q[1] + 0.62 * (max_q[1] - min_q[1]);
    let mut upper_x = 0.0f64;
    let mut upper_a = 0.0f64;
    for t in 0..t_count {
        let a = q[indices[t * 3] as usize];
        let b = q[indices[t * 3 + 1] as usize];
        let c = q[indices[t * 3 + 2] as usize];
        let cy = (a[1] + b[1] + c[1]) / 3.0;
        if cy > y_top {
            let e0 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            let e1 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            let cx = e0[1] * e1[2] - e0[2] * e1[1];
            let cy2 = e0[2] * e1[0] - e0[0] * e1[2];
            let cz = e0[0] * e1[1] - e0[1] * e1[0];
            let area = 0.5 * (cx * cx + cy2 * cy2 + cz * cz).sqrt();
            upper_x += ((a[0] + b[0] + c[0]) / 3.0) * area;
            upper_a += area;
        }
    }
    let front_was_plus = upper_a <= 1e-12 || (upper_x / upper_a) < x_mid;
    let do_flip = (!front_was_plus) ^ spec.flip_front;
    if do_flip {
        for p in &mut q {
            p[0] = -p[0];
            p[2] = -p[2];
        }
    }

    // 5. Measure raw ratios and optionally fit to published height & width for length.
    min_q = [f64::INFINITY; 3];
    max_q = [f64::NEG_INFINITY; 3];
    for p in &q {
        for k in 0..3 {
            if p[k] < min_q[k] {
                min_q[k] = p[k];
            }
            if p[k] > max_q[k] {
                max_q[k] = p[k];
            }
        }
    }
    let long0 = (max_q[0] - min_q[0]).max(1e-9);
    let tall0 = (max_q[1] - min_q[1]).max(1e-9);
    let low_y_cut = min_q[1] + 0.45 * tall0;
    let mut low_z_min = f64::INFINITY;
    let mut low_z_max = f64::NEG_INFINITY;
    for p in &q {
        if p[1] < low_y_cut {
            if p[2] < low_z_min {
                low_z_min = p[2];
            }
            if p[2] > low_z_max {
                low_z_max = p[2];
            }
        }
    }
    let wide0 = if low_z_max > low_z_min {
        low_z_max - low_z_min
    } else {
        (max_q[2] - min_q[2]).max(1e-9)
    };
    let raw_tall_ratio = tall0 / long0;
    let raw_wide_ratio = wide0 / long0;

    let sy = if spec.fit_tall > 0.0 { spec.fit_tall / raw_tall_ratio } else { 1.0 };
    let sz = if spec.fit_wide > 0.0 { spec.fit_wide / raw_wide_ratio } else { 1.0 };
    let z_mid = 0.5 * (min_q[2] + max_q[2]);
    let scale = spec.long as f64 / long0;

    let mut max_y = 0.0f64;
    let mut max_abs_z = 0.0f64;
    for p in &mut q {
        p[0] = (p[0] - min_q[0]) * scale;
        p[1] = (p[1] - min_q[1]) * sy * scale;
        p[2] = (p[2] - z_mid) * sz * scale;
        if p[1] > max_y {
            max_y = p[1];
        }
        let az = p[2].abs();
        if az > max_abs_z {
            max_abs_z = az;
        }
    }

    let w = spec.long + 2 * spec.pad;
    let h = max_y.ceil() as usize + 2 * spec.pad;
    let d = (max_abs_z.ceil() as usize) * 2 + 2 * spec.pad;
    if w == 0 || h == 0 || d == 0 || w.checked_mul(h).and_then(|v| v.checked_mul(d)).is_none_or(|n| n > MAX_BAKE_CELLS) {
        return None;
    }

    let mut posed = Vec::with_capacity(v_count * 3);
    let pad_f = spec.pad as f64;
    let half_d = d as f64 * 0.5;
    for p in &q {
        posed.push((p[0] + pad_f) as f32);
        posed.push(p[1] as f32);
        posed.push((p[2] + half_d) as f32);
    }

    let sign = if do_flip { -1.0 } else { 1.0 };
    let normal_axes = [
        ax_x.map(|x| (x * sign) as f32),
        ax_y.map(|y| (y / sy) as f32),
        ax_z.map(|z| (z * sign / sz) as f32),
    ];
    Some((posed, [w, h, d], raw_tall_ratio, raw_wide_ratio, yaw_in_file, front_was_plus, normal_axes))
}

// ── Watertight outside-air flood on FINE=2 grid ─────────────────────────────

fn flood_outside_air(shell: &[u8], gw: usize, gh: usize, gd: usize) -> Vec<u8> {
    let gn = gw * gh * gd;
    let mut air = vec![0u8; gn];
    let mut queue: Vec<u32> = Vec::with_capacity(gn / 4);
    let push = |x: usize, y: usize, z: usize, air: &mut [u8], queue: &mut Vec<u32>| {
        let idx = (y * gd + z) * gw + x;
        if shell[idx] == 0 && air[idx] == 0 {
            air[idx] = 1;
            queue.push(idx as u32);
        }
    };
    // Seed all 6 boundary faces of the padded volume.
    for y in 0..gh {
        for z in 0..gd {
            push(0, y, z, &mut air, &mut queue);
            push(gw - 1, y, z, &mut air, &mut queue);
        }
    }
    for y in 0..gh {
        for x in 0..gw {
            push(x, y, 0, &mut air, &mut queue);
            push(x, y, gd - 1, &mut air, &mut queue);
        }
    }
    for z in 0..gd {
        for x in 0..gw {
            push(x, 0, z, &mut air, &mut queue);
            push(x, gh - 1, z, &mut air, &mut queue);
        }
    }

    let stride_z = gw;
    let stride_y = gw * gd;
    let mut head = 0usize;
    while head < queue.len() {
        let idx = queue[head] as usize;
        head += 1;
        let x = idx % gw;
        let rem = idx / gw;
        let z = rem % gd;
        let y = rem / gd;
        if x > 0 {
            let j = idx - 1;
            if shell[j] == 0 && air[j] == 0 {
                air[j] = 1;
                queue.push(j as u32);
            }
        }
        if x + 1 < gw {
            let j = idx + 1;
            if shell[j] == 0 && air[j] == 0 {
                air[j] = 1;
                queue.push(j as u32);
            }
        }
        if z > 0 {
            let j = idx - stride_z;
            if shell[j] == 0 && air[j] == 0 {
                air[j] = 1;
                queue.push(j as u32);
            }
        }
        if z + 1 < gd {
            let j = idx + stride_z;
            if shell[j] == 0 && air[j] == 0 {
                air[j] = 1;
                queue.push(j as u32);
            }
        }
        if y > 0 {
            let j = idx - stride_y;
            if shell[j] == 0 && air[j] == 0 {
                air[j] = 1;
                queue.push(j as u32);
            }
        }
        if y + 1 < gh {
            let j = idx + stride_y;
            if shell[j] == 0 && air[j] == 0 {
                air[j] = 1;
                queue.push(j as u32);
            }
        }
    }
    air
}

/// 5-direction visibility hull (skin above + all 4 sides, open below for open-bottom car meshes).
fn visibility_hull(shell: &[u8], gw: usize, gh: usize, gd: usize) -> Vec<u8> {
    let gn = gw * gh * gd;
    // Bitflags: 1=+x, 2=-x, 4=+z, 8=-z, 16=+y (above).
    let mut mask = vec![0u8; gn];
    for y in 0..gh {
        for z in 0..gd {
            let row = (y * gd + z) * gw;
            let mut seen = false;
            for x in 0..gw {
                if shell[row + x] != 0 {
                    seen = true;
                }
                if seen {
                    mask[row + x] |= 1;
                }
            }
            seen = false;
            for x in (0..gw).rev() {
                if shell[row + x] != 0 {
                    seen = true;
                }
                if seen {
                    mask[row + x] |= 2;
                }
            }
        }
    }
    for y in 0..gh {
        for x in 0..gw {
            let mut seen = false;
            for z in 0..gd {
                let idx = (y * gd + z) * gw + x;
                if shell[idx] != 0 {
                    seen = true;
                }
                if seen {
                    mask[idx] |= 4;
                }
            }
            seen = false;
            for z in (0..gd).rev() {
                let idx = (y * gd + z) * gw + x;
                if shell[idx] != 0 {
                    seen = true;
                }
                if seen {
                    mask[idx] |= 8;
                }
            }
        }
    }
    for z in 0..gd {
        for x in 0..gw {
            let mut seen = false;
            for y in (0..gh).rev() {
                let idx = (y * gd + z) * gw + x;
                if shell[idx] != 0 {
                    seen = true;
                }
                if seen {
                    mask[idx] |= 16;
                }
            }
        }
    }
    let mut whole = vec![0u8; gn];
    for i in 0..gn {
        if shell[i] != 0 || mask[i] == 31 {
            whole[i] = 1;
        }
    }
    whole
}

/// One 6-connected binary closing step (dilate then erode) to seal sub-cell pinholes in leaky meshes.
fn close_6(src: &[u8], gw: usize, gh: usize, gd: usize) -> Vec<u8> {
    let gn = gw * gh * gd;
    let sy = gw * gd;
    let mut dil = vec![0u8; gn];
    for y in 0..gh {
        for z in 0..gd {
            let row = (y * gd + z) * gw;
            for x in 0..gw {
                let i = row + x;
                if src[i] != 0
                    || (x > 0 && src[i - 1] != 0)
                    || (x + 1 < gw && src[i + 1] != 0)
                    || (z > 0 && src[i - gw] != 0)
                    || (z + 1 < gd && src[i + gw] != 0)
                    || (y > 0 && src[i - sy] != 0)
                    || (y + 1 < gh && src[i + sy] != 0)
                {
                    dil[i] = 1;
                }
            }
        }
    }
    let mut out = vec![0u8; gn];
    for y in 1..gh.saturating_sub(1) {
        for z in 1..gd.saturating_sub(1) {
            let row = (y * gd + z) * gw;
            for x in 1..gw.saturating_sub(1) {
                let i = row + x;
                if dil[i] != 0
                    && dil[i - 1] != 0
                    && dil[i + 1] != 0
                    && dil[i - gw] != 0
                    && dil[i + gw] != 0
                    && dil[i - sy] != 0
                    && dil[i + sy] != 0
                {
                    out[i] = 1;
                }
            }
        }
    }
    out
}

// ── Uniform 3D triangle bucket grid (2-cell buckets) ────────────────────────

struct TriGrid {
    bw: usize,
    bh: usize,
    bd: usize,
    /// CSR offsets of length `bw * bh * bd + 1`.
    offsets: Vec<u32>,
    /// Triangle indices stored contiguously per bucket.
    tris: Vec<u32>,
}

impl TriGrid {
    fn build(posed: &[f32], indices: &[u32], outer_tris: &[u32], [w, h, d]: [usize; 3]) -> Self {
        let bw = w.div_ceil(2) + 1;
        let bh = h.div_ceil(2) + 1;
        let bd = d.div_ceil(2) + 1;
        let bn = bw * bh * bd;
        let mut counts = vec![0u32; bn];

        let b_range = |lo: f32, hi: f32, max_b: usize| -> (usize, usize) {
            let b0 = ((lo * 0.5).floor().max(0.0) as usize).min(max_b - 1);
            let b1 = ((hi * 0.5).floor().max(0.0) as usize).min(max_b - 1);
            (b0, b1)
        };

        for &ti in outer_tris {
            let t = ti as usize;
            let i0 = indices[t * 3] as usize;
            let i1 = indices[t * 3 + 1] as usize;
            let i2 = indices[t * 3 + 2] as usize;
            let x0 = posed[i0 * 3].min(posed[i1 * 3]).min(posed[i2 * 3]);
            let x1 = posed[i0 * 3].max(posed[i1 * 3]).max(posed[i2 * 3]);
            let y0 = posed[i0 * 3 + 1].min(posed[i1 * 3 + 1]).min(posed[i2 * 3 + 1]);
            let y1 = posed[i0 * 3 + 1].max(posed[i1 * 3 + 1]).max(posed[i2 * 3 + 1]);
            let z0 = posed[i0 * 3 + 2].min(posed[i1 * 3 + 2]).min(posed[i2 * 3 + 2]);
            let z1 = posed[i0 * 3 + 2].max(posed[i1 * 3 + 2]).max(posed[i2 * 3 + 2]);
            let (bx0, bx1) = b_range(x0, x1, bw);
            let (by0, by1) = b_range(y0, y1, bh);
            let (bz0, bz1) = b_range(z0, z1, bd);
            for by in by0..=by1 {
                for bz in bz0..=bz1 {
                    let row = (by * bd + bz) * bw;
                    for bx in bx0..=bx1 {
                        counts[row + bx] += 1;
                    }
                }
            }
        }

        let mut offsets = vec![0u32; bn + 1];
        let mut total = 0u32;
        for i in 0..bn {
            offsets[i] = total;
            total += counts[i];
        }
        offsets[bn] = total;

        let mut cursor = offsets[..bn].to_vec();
        let mut tris = vec![0u32; total as usize];
        for &ti in outer_tris {
            let t = ti as usize;
            let i0 = indices[t * 3] as usize;
            let i1 = indices[t * 3 + 1] as usize;
            let i2 = indices[t * 3 + 2] as usize;
            let x0 = posed[i0 * 3].min(posed[i1 * 3]).min(posed[i2 * 3]);
            let x1 = posed[i0 * 3].max(posed[i1 * 3]).max(posed[i2 * 3]);
            let y0 = posed[i0 * 3 + 1].min(posed[i1 * 3 + 1]).min(posed[i2 * 3 + 1]);
            let y1 = posed[i0 * 3 + 1].max(posed[i1 * 3 + 1]).max(posed[i2 * 3 + 1]);
            let z0 = posed[i0 * 3 + 2].min(posed[i1 * 3 + 2]).min(posed[i2 * 3 + 2]);
            let z1 = posed[i0 * 3 + 2].max(posed[i1 * 3 + 2]).max(posed[i2 * 3 + 2]);
            let (bx0, bx1) = b_range(x0, x1, bw);
            let (by0, by1) = b_range(y0, y1, bh);
            let (bz0, bz1) = b_range(z0, z1, bd);
            for by in by0..=by1 {
                for bz in bz0..=bz1 {
                    let row = (by * bd + bz) * bw;
                    for bx in bx0..=bx1 {
                        let b = row + bx;
                        let dst = cursor[b] as usize;
                        tris[dst] = ti;
                        cursor[b] += 1;
                    }
                }
            }
        }

        Self { bw, bh, bd, offsets, tris }
    }

    /// Expanding bucket shell search for the exact closest point on any outer triangle to `p`.
    fn query(
        &self,
        p: [f32; 3],
        posed: &[f32],
        indices: &[u32],
        max_rad_buckets: isize,
    ) -> Option<(u32, [f32; 3], [f32; 3], f32)> {
        let bx = ((p[0] * 0.5).floor() as isize).clamp(0, self.bw as isize - 1);
        let by = ((p[1] * 0.5).floor() as isize).clamp(0, self.bh as isize - 1);
        let bz = ((p[2] * 0.5).floor() as isize).clamp(0, self.bd as isize - 1);

        let mut best_d2 = f32::INFINITY;
        let mut best_t = 0u32;
        let mut best_q = [0.0f32; 3];
        let mut best_bary = [1.0f32, 0.0, 0.0];
        let mut found = false;

        for rad in 0..=max_rad_buckets {
            // Minimum possible distance from `p` to any bucket at Chebyshev shell `rad`.
            if rad > 0 && found {
                let min_shell_d = ((rad - 1) as f32) * 2.0;
                if best_d2 <= min_shell_d * min_shell_d {
                    break;
                }
            }
            let y0 = (by - rad).max(0) as usize;
            let y1 = (by + rad).min(self.bh as isize - 1) as usize;
            let z0 = (bz - rad).max(0) as usize;
            let z1 = (bz + rad).min(self.bd as isize - 1) as usize;
            let x0 = (bx - rad).max(0) as usize;
            let x1 = (bx + rad).min(self.bw as isize - 1) as usize;

            for cy in y0..=y1 {
                let dy_shell = (cy as isize - by).abs();
                for cz in z0..=z1 {
                    let dz_shell = (cz as isize - bz).abs();
                    let row = (cy * self.bd + cz) * self.bw;
                    for cx in x0..=x1 {
                        let dx_shell = (cx as isize - bx).abs();
                        if rad > 0 && dx_shell.max(dy_shell).max(dz_shell) != rad {
                            continue;
                        }
                        let b = row + cx;
                        let start = self.offsets[b] as usize;
                        let end = self.offsets[b + 1] as usize;
                        for &ti in &self.tris[start..end] {
                            let t = ti as usize;
                            let i0 = indices[t * 3] as usize;
                            let i1 = indices[t * 3 + 1] as usize;
                            let i2 = indices[t * 3 + 2] as usize;
                            let a = [posed[i0 * 3], posed[i0 * 3 + 1], posed[i0 * 3 + 2]];
                            let b_v = [posed[i1 * 3], posed[i1 * 3 + 1], posed[i1 * 3 + 2]];
                            let c = [posed[i2 * 3], posed[i2 * 3 + 1], posed[i2 * 3 + 2]];
                            let (q, bary) = closest_point_on_triangle(p, a, b_v, c);
                            let d2 = v_len2(v_sub(q, p));
                            if d2 < best_d2 {
                                best_d2 = d2;
                                best_t = ti;
                                best_q = q;
                                best_bary = bary;
                                found = true;
                            }
                        }
                    }
                }
            }
        }

        if found {
            Some((best_t, best_q, best_bary, best_d2.sqrt()))
        } else {
            None
        }
    }
}

// ── 3D prefix sum for exact ambient openness (matches fine.rs OPEN_REACH=3) ─

fn build_open_prefix(cells: &[u16], [w, h, d]: [usize; 3]) -> (Vec<i32>, usize, usize, usize, usize) {
    let pad = OPEN_REACH + 2;
    let pw = w + 2 * pad;
    let ph = h + 2 * pad;
    let pd = d + 2 * pad;
    let sy = pw * pd;
    let mut sum = vec![0i32; pw * ph * pd];
    for y in 0..h {
        for z in 0..d {
            let src = (y * d + z) * w;
            let dst = ((y + pad) * pd + (z + pad)) * pw + pad;
            for x in 0..w {
                if cells[src + x] != 0 {
                    sum[dst + x] = 1;
                }
            }
        }
    }
    for y in 0..ph {
        let yb = y * sy;
        for z in 0..pd {
            let row = &mut sum[yb + z * pw..yb + (z + 1) * pw];
            let mut acc = row[0];
            for v in &mut row[1..] {
                acc += *v;
                *v = acc;
            }
            if z > 0 {
                let (prev, curr) = sum[yb + (z - 1) * pw..yb + (z + 1) * pw].split_at_mut(pw);
                for i in 0..pw {
                    curr[i] += prev[i];
                }
            }
        }
        if y > 0 {
            let (prev, curr) = sum[(y - 1) * sy..(y + 1) * sy].split_at_mut(sy);
            for i in 0..sy {
                curr[i] += prev[i];
            }
        }
    }
    (sum, pw, ph, pd, pad)
}

#[inline]
fn corner_openness(sum: &[i32], pw: usize, pd: usize, pad: usize, cx: usize, cy: usize, cz: usize) -> u32 {
    let r = OPEN_REACH;
    let x1 = cx + pad + r - 1;
    let y1 = cy + pad + r - 1;
    let z1 = cz + pad + r - 1;
    let x0 = cx + pad - r - 1;
    let y0 = cy + pad - r - 1;
    let z0 = cz + pad - r - 1;
    let sy = pw * pd;
    let at = |x: usize, y: usize, z: usize| -> i32 { sum[y * sy + z * pw + x] };
    let filled = at(x1, y1, z1)
        - at(x0, y1, z1)
        - at(x1, y0, z1)
        - at(x1, y1, z0)
        + at(x0, y0, z1)
        + at(x0, y1, z0)
        + at(x1, y0, z0)
        - at(x0, y0, z0);
    let box_vol = ((2 * r).pow(3)) as f64;
    let open = (2.0 * (1.0 - filled as f64 / box_vol)).clamp(0.0, 1.0);
    ((open * 31.0 + 0.5).floor() as i32).clamp(0, 31) as u32
}

// ── Main Rust baker entry point ─────────────────────────────────────────────

/// Output of `pose_selected_mesh`: posed vertices & rest-grid size without 2.5 cm fine voxelization (#1213).
pub struct PoseOutput {
    pub size: [usize; 3],
    pub posed_verts: Vec<f32>,
    pub normal_axes: [[f32; 3]; 3],
    pub metrics: BakeMetrics,
}

/// Output of `voxelize_coarse_mesh`: direct 10 cm coarse voxel core (`Body.cells`, #1213).
pub struct CoarseCoreOutput {
    pub size: [usize; 3],
    pub cells: Vec<u16>,
    pub filled: usize,
    pub leaky: bool,
    pub components_before: usize,
    pub components_after: usize,
    pub dropped_cells: usize,
}

/// Poses and fits a source mesh into the fine rest coordinate frame without rasterizing 2.5 cm fine voxels (#1213).
pub(crate) fn pose_selected_mesh(
    verts: &[f32], indices: &[u32], spec: &BakeSpec, largest_only: bool,
) -> Option<PoseOutput> {
    let (posed, size, raw_tall_ratio, raw_wide_ratio, yaw_deg, front_was_plus, normal_axes) =
        pose_and_fit(verts, indices, spec)?;
    let (mut dropped_slivers, mut bad_edges) = (0, 0);
    if largest_only {
        let largest = crate::hero_topology::largest_component(&posed, indices)?;
        (dropped_slivers, bad_edges) = (largest.dropped_slivers, largest.bad_edges);
    }
    let metrics = BakeMetrics {
        raw_tall_ratio,
        raw_wide_ratio,
        final_tall_ratio: if spec.fit_tall > 0.0 { spec.fit_tall } else { raw_tall_ratio },
        final_wide_ratio: if spec.fit_wide > 0.0 { spec.fit_wide } else { raw_wide_ratio },
        yaw_deg,
        front_was_plus,
        leaky: false,
        filled: 0,
        surface_corners: 0,
        median_off: 0.0,
        p95_off: 0.0,
        sides_alike: 1.0,
        dropped_slivers,
        bad_edges,
    };
    Some(PoseOutput {
        size,
        posed_verts: posed,
        normal_axes,
        metrics,
    })
}

/// Directly voxelizes a triangle mesh onto the 10 cm coarse core grid (`Body.cells`, #1213),
/// bypassing 2.5 cm fine voxelization and smooth-surface fairing.
///
/// Each input vertex `v` is mapped to coarse cell coordinates via `v * scale + offset`.
/// Rasterizes at 2x sub-coarse resolution (5 cm) using exact triangle-AABB overlap, extracts
/// a watertight interior solid, optionally symmetrizes across Z, downsamples to 10 cm cells
/// with per-triangle surface kinds (`MAT_GLASS` preserved for windscreen/window checks),
/// and enforces a single 6-connected component.
pub(crate) fn voxelize_coarse_mesh(
    verts: &[f32],
    indices: &[u32],
    tri_kinds: &[u16],
    size: [usize; 3],
    scale: f32,
    offset: [f32; 3],
    mirror_z_coarse: f32,
    symmetrize: bool,
    single_component: bool,
    hollow_cabin: bool,
    paint_kind: u16,
    interior_kind: u16,
) -> Option<CoarseCoreOutput> {
    const MAT_GLASS: u16 = 11;
    const MAX_COARSE_CELLS: usize = 262_144;
    let [cw, ch, cd] = size;
    let n_coarse = cw.checked_mul(ch)?.checked_mul(cd)?;
    if n_coarse == 0 || n_coarse > MAX_COARSE_CELLS {
        return None;
    }
    let v_count = verts.len() / 3;
    let t_count = indices.len() / 3;
    if v_count < 3 || t_count < 1 || !scale.is_finite() || scale <= 0.0 || !offset.iter().all(|v| v.is_finite()) {
        return None;
    }
    let use_kinds = tri_kinds.len() >= t_count;
    let fallback_kind = if paint_kind != 0 { paint_kind } else { 12 | (5 << 8) | 128 };
    let inner_kind = if interior_kind != 0 { interior_kind } else { fallback_kind };

    // 1. Exact triangle-AABB rasterization onto 2x sub-coarse grid (5 cm sub-cells).
    let gw = cw * 2;
    let gh = ch * 2;
    let gd = cd * 2;
    let gn = gw.checked_mul(gh)?.checked_mul(gd)?;
    let mut shell = vec![0u8; gn];
    let mut shell_kind = vec![0u16; gn];
    let mut shell_glass = vec![0u16; gn];
    let mut shell_nonglass = vec![0u8; gn];

    let s2 = scale * 2.0;
    let ox2 = offset[0] * 2.0;
    let oy2 = offset[1] * 2.0;
    let oz2 = offset[2] * 2.0;

    for t in 0..t_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        if i0 >= v_count || i1 >= v_count || i2 >= v_count {
            return None;
        }
        let a = [verts[i0 * 3] * s2 + ox2, verts[i0 * 3 + 1] * s2 + oy2, verts[i0 * 3 + 2] * s2 + oz2];
        let b = [verts[i1 * 3] * s2 + ox2, verts[i1 * 3 + 1] * s2 + oy2, verts[i1 * 3 + 2] * s2 + oz2];
        let c = [verts[i2 * 3] * s2 + ox2, verts[i2 * 3 + 1] * s2 + oy2, verts[i2 * 3 + 2] * s2 + oz2];
        if !(a[0].is_finite() && a[1].is_finite() && a[2].is_finite()
            && b[0].is_finite() && b[1].is_finite() && b[2].is_finite()
            && c[0].is_finite() && c[1].is_finite() && c[2].is_finite())
        {
            return None;
        }
        let min_x = a[0].min(b[0]).min(c[0]);
        let max_x = a[0].max(b[0]).max(c[0]);
        let min_y = a[1].min(b[1]).min(c[1]);
        let max_y = a[1].max(b[1]).max(c[1]);
        let min_z = a[2].min(b[2]).min(c[2]);
        let max_z = a[2].max(b[2]).max(c[2]);
        if max_x < 0.0 || min_x >= gw as f32 || max_y < 0.0 || min_y >= gh as f32 || max_z < 0.0 || min_z >= gd as f32 {
            continue;
        }
        let x0 = (min_x.floor().max(0.0) as usize).min(gw - 1);
        let x1 = (max_x.floor().max(0.0) as usize).min(gw - 1);
        let y0 = (min_y.floor().max(0.0) as usize).min(gh - 1);
        let y1 = (max_y.floor().max(0.0) as usize).min(gh - 1);
        let z0 = (min_z.floor().max(0.0) as usize).min(gd - 1);
        let z1 = (max_z.floor().max(0.0) as usize).min(gd - 1);

        let tk = if use_kinds && tri_kinds[t] != 0 { tri_kinds[t] } else { fallback_kind };
        let is_glass = (tk & 15) == MAT_GLASS;

        if x0 == x1 && y0 == y1 && z0 == z1 {
            let idx = (y0 * gd + z0) * gw + x0;
            shell[idx] = 1;
            if is_glass {
                shell_glass[idx] = tk;
            } else {
                shell_nonglass[idx] = 1;
                if shell_kind[idx] == 0 {
                    shell_kind[idx] = tk;
                }
            }
            continue;
        }
        for y in y0..=y1 {
            let cy = y as f32 + 0.5;
            for z in z0..=z1 {
                let cz = z as f32 + 0.5;
                let row = (y * gd + z) * gw;
                for x in x0..=x1 {
                    let idx = row + x;
                    let already = shell[idx] != 0 && ((is_glass && shell_glass[idx] != 0) || (!is_glass && shell_nonglass[idx] != 0));
                    if already {
                        continue;
                    }
                    if tri_overlaps_box(a, b, c, [x as f32 + 0.5, cy, cz], 0.5) {
                        shell[idx] = 1;
                        if is_glass {
                            shell_glass[idx] = tk;
                        } else {
                            shell_nonglass[idx] = 1;
                            if shell_kind[idx] == 0 {
                                shell_kind[idx] = tk;
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. Watertight solid extraction on the 5 cm sub-grid (with leaky-mesh fallback).
    let air_raw = flood_outside_air(&shell, gw, gh, gd);
    let mut solid_raw_count = 0usize;
    for i in 0..gn {
        if shell[i] != 0 || air_raw[i] == 0 {
            solid_raw_count += 1;
        }
    }
    let whole = visibility_hull(&shell, gw, gh, gd);
    let whole_count = whole.iter().filter(|&&v| v != 0).count();
    let leaky = solid_raw_count * 5 < whole_count * 4;

    let mut solid_sub = vec![0u8; gn];
    if leaky {
        let closed = close_6(&whole, gw, gh, gd);
        let air_closed = flood_outside_air(&closed, gw, gh, gd);
        for i in 0..gn {
            if whole[i] != 0 || air_closed[i] == 0 {
                solid_sub[i] = 1;
            }
        }
    } else {
        for i in 0..gn {
            if shell[i] != 0 || air_raw[i] == 0 {
                solid_sub[i] = 1;
            }
        }
    }

    // 3. Optional L/R symmetrization across Z.
    // `mirror_z_coarse` is the mesh's Z symmetry plane in 10 cm coarse cells (<= 0 defaults to `cd / 2`).
    // In 5 cm sub-cells, sub-cell `z` (center `z + 0.5`) reflects to `mz = round(mirror_z_coarse * 4) - 1 - z`.
    if symmetrize {
        let mirror_sum: isize = if mirror_z_coarse.is_finite() && mirror_z_coarse > 0.0 {
            (mirror_z_coarse * 4.0).round() as isize
        } else {
            gd as isize
        };
        let half_z = ((mirror_sum / 2).max(0) as usize).min(gd);
        let orig = solid_sub.clone();
        for y in 0..gh {
            for z in 0..half_z {
                let mz_i = mirror_sum - 1 - z as isize;
                if mz_i < 0 || (mz_i as usize) >= gd {
                    continue;
                }
                let mz = mz_i as usize;
                let row = (y * gd + z) * gw;
                let mrow = (y * gd + mz) * gw;
                for x in 0..gw {
                    let a = orig[row + x];
                    let b = orig[mrow + x];
                    if a != b {
                        let mut sup = a + b;
                        if x > 0 {
                            sup += orig[row + x - 1] + orig[mrow + x - 1];
                        }
                        if x + 1 < gw {
                            sup += orig[row + x + 1] + orig[mrow + x + 1];
                        }
                        let v = if sup >= 3 { 1 } else { 0 };
                        solid_sub[row + x] = v;
                        solid_sub[mrow + x] = v;
                    }
                    if shell[row + x] != shell[mrow + x] {
                        let sv = if solid_sub[row + x] != 0 { 1 } else { 0 };
                        shell[row + x] = sv;
                        shell[mrow + x] = sv;
                    }
                    if shell_kind[row + x] == 0 && shell_kind[mrow + x] != 0 {
                        shell_kind[row + x] = shell_kind[mrow + x];
                    } else if shell_kind[mrow + x] == 0 && shell_kind[row + x] != 0 {
                        shell_kind[mrow + x] = shell_kind[row + x];
                    }
                    if shell_glass[row + x] == 0 && shell_glass[mrow + x] != 0 {
                        shell_glass[row + x] = shell_glass[mrow + x];
                    } else if shell_glass[mrow + x] == 0 && shell_glass[row + x] != 0 {
                        shell_glass[mrow + x] = shell_glass[row + x];
                    }
                    if shell_nonglass[row + x] == 0 && shell_nonglass[mrow + x] != 0 {
                        shell_nonglass[row + x] = shell_nonglass[mrow + x];
                    } else if shell_nonglass[mrow + x] == 0 && shell_nonglass[row + x] != 0 {
                        shell_nonglass[mrow + x] = shell_nonglass[row + x];
                    }
                }
            }
        }
    }

    // 4. Downsample 2x2x2 sub-cells (5 cm) -> 10 cm coarse cells `[cw, ch, cd]`.
    let mut cells = vec![0u16; n_coarse];
    let mut coarse_shell = vec![0u8; n_coarse];
    for cy in 0..ch {
        for cz in 0..cd {
            for cx in 0..cw {
                let mut n_solid = 0u8;
                let mut n_shell = 0u8;
                let mut n_glass = 0u8;
                let mut n_nonglass = 0u8;
                let mut glass_k = 0u16;
                let mut kinds_arr = [0u16; 8];
                let mut kinds_len = 0usize;
                for dy in 0..2 {
                    for dz in 0..2 {
                        let base = ((cy * 2 + dy) * gd + (cz * 2 + dz)) * gw + cx * 2;
                        for dx in 0..2 {
                            let idx = base + dx;
                            if solid_sub[idx] != 0 {
                                n_solid += 1;
                            }
                            if shell[idx] != 0 {
                                n_shell += 1;
                            }
                            if shell_glass[idx] != 0 {
                                n_glass += 1;
                                if glass_k == 0 {
                                    glass_k = shell_glass[idx];
                                }
                            }
                            if shell_nonglass[idx] != 0 {
                                n_nonglass += 1;
                                if shell_kind[idx] != 0 && kinds_len < 8 {
                                    kinds_arr[kinds_len] = shell_kind[idx];
                                    kinds_len += 1;
                                }
                            }
                        }
                    }
                }
                if n_solid >= 2 || (n_solid >= 1 && n_shell >= 1) {
                    let chosen = if n_glass > 0 && n_glass >= n_nonglass {
                        glass_k
                    } else if kinds_len > 0 {
                        // Deterministic mode among non-glass surface kinds (lowest kind breaks ties).
                        let mut best_k = kinds_arr[0];
                        let mut best_c = 0usize;
                        for i in 0..kinds_len {
                            let k = kinds_arr[i];
                            let mut c = 0usize;
                            for j in 0..kinds_len {
                                if kinds_arr[j] == k {
                                    c += 1;
                                }
                            }
                            if c > best_c || (c == best_c && k < best_k) {
                                best_c = c;
                                best_k = k;
                            }
                        }
                        best_k
                    } else if n_shell > 0 {
                        fallback_kind
                    } else {
                        inner_kind
                    };
                    let cidx = (cy * cd + cz) * cw + cx;
                    cells[cidx] = chosen;
                    if n_shell > 0 {
                        coarse_shell[cidx] = 1;
                    }
                }
            }
        }
    }

    // 4b. Optional hollow-cabin pass: removes strictly deep interior steel cells in the passenger
    // greenhouse while keeping a 2-cell (20 cm) outer shell (Chebyshev distance <= 2 from air),
    // every cell touched directly by the exterior mesh (`coarse_shell`, so recessed bumpers and
    // pockets stay backed on cuts, #1228), a 2-cell (20 cm) lower floor/chassis pan, and a front
    // powertrain block so vehicle mass, CoM height, and front/rear suspension pitch balance stay
    // realistic instead of turning the greenhouse into solid steel (#1213).
    if hollow_cabin {
        let mut min_y = ch;
        let mut max_y = 0usize;
        for cy in 0..ch {
            let y_off = cy * cw * cd;
            for idx in y_off..(y_off + cw * cd) {
                if cells[idx] != 0 {
                    min_y = min_y.min(cy);
                    max_y = max_y.max(cy);
                }
            }
        }
        if min_y < max_y {
            let span_y = max_y - min_y;
            let eng_x0 = ((cw as f32) * 0.62).floor() as usize;
            let eng_y1 = min_y + ((span_y as f32) * 0.50).floor() as usize;
            let mid_z = if mirror_z_coarse.is_finite() && mirror_z_coarse > 0.0 {
                mirror_z_coarse
            } else {
                cd as f32 * 0.5
            };
            let eng_half_z = (cd as f32) * 0.24;
            let orig_cells = cells.clone();
            let sy = cw * cd;
            for cy in (min_y + 2)..ch {
                for cz in 0..cd {
                    let in_eng_z = ((cz as f32 + 0.5) - mid_z).abs() <= eng_half_z;
                    for cx in 0..cw {
                        let idx = cy * sy + cz * cw + cx;
                        if orig_cells[idx] == 0 {
                            continue;
                        }
                        if coarse_shell[idx] != 0 {
                            continue;
                        }
                        if cx >= eng_x0 && cy <= eng_y1 && in_eng_z {
                            continue;
                        }
                        // Keep a 2-cell (20 cm) wall around outside air (Chebyshev distance <= 2)
                        // and a 1-cell backing layer behind any mesh-touched cell (`coarse_shell`,
                        // Chebyshev distance <= 1) so exterior mesh vertices stepping inward along
                        // `-n` (`heroBackingStep`), including recessed bumpers and license pockets,
                        // always hit solid core cells and never vanish on a cut (#1228).
                        let mut exposed = cx < 2 || cx + 2 >= cw || cy < 2 || cy + 2 >= ch || cz < 2 || cz + 2 >= cd;
                        if !exposed {
                            'nb: for dy in -2isize..=2 {
                                let ny = (cy as isize + dy) as usize;
                                for dz in -2isize..=2 {
                                    let nz = (cz as isize + dz) as usize;
                                    let row = ny * sy + nz * cw;
                                    let near_yz = dy.abs() <= 1 && dz.abs() <= 1;
                                    for dx in -2isize..=2 {
                                        let nx = (cx as isize + dx) as usize;
                                        let nidx = row + nx;
                                        if orig_cells[nidx] == 0 || (near_yz && dx.abs() <= 1 && coarse_shell[nidx] != 0) {
                                            exposed = true;
                                            break 'nb;
                                        }
                                    }
                                }
                            }
                        }
                        if exposed {
                            continue;
                        }
                        cells[idx] = 0;
                    }
                }
            }
        }
    }

    // 5. 6-connected component analysis; keep largest component when `single_component` is set.
    let mut comp = vec![0u32; n_coarse];
    let mut queue = Vec::with_capacity(n_coarse / 4);
    let mut comp_sizes: Vec<usize> = Vec::new();
    let stride_y = cw * cd;
    for start in 0..n_coarse {
        if cells[start] == 0 || comp[start] != 0 {
            continue;
        }
        let cid = (comp_sizes.len() + 1) as u32;
        comp[start] = cid;
        queue.clear();
        queue.push(start);
        let mut head = 0usize;
        while head < queue.len() {
            let cur = queue[head];
            head += 1;
            let cy = cur / stride_y;
            let rem = cur - cy * stride_y;
            let cz = rem / cw;
            let cx = rem - cz * cw;
            if cx > 0 {
                let nb = cur - 1;
                if cells[nb] != 0 && comp[nb] == 0 {
                    comp[nb] = cid;
                    queue.push(nb);
                }
            }
            if cx + 1 < cw {
                let nb = cur + 1;
                if cells[nb] != 0 && comp[nb] == 0 {
                    comp[nb] = cid;
                    queue.push(nb);
                }
            }
            if cz > 0 {
                let nb = cur - cw;
                if cells[nb] != 0 && comp[nb] == 0 {
                    comp[nb] = cid;
                    queue.push(nb);
                }
            }
            if cz + 1 < cd {
                let nb = cur + cw;
                if cells[nb] != 0 && comp[nb] == 0 {
                    comp[nb] = cid;
                    queue.push(nb);
                }
            }
            if cy > 0 {
                let nb = cur - stride_y;
                if cells[nb] != 0 && comp[nb] == 0 {
                    comp[nb] = cid;
                    queue.push(nb);
                }
            }
            if cy + 1 < ch {
                let nb = cur + stride_y;
                if cells[nb] != 0 && comp[nb] == 0 {
                    comp[nb] = cid;
                    queue.push(nb);
                }
            }
        }
        comp_sizes.push(queue.len());
    }

    let components_before = comp_sizes.len();
    let mut dropped_cells = 0usize;
    let mut components_after = components_before;
    if single_component && components_before > 1 {
        let mut best_id = 1u32;
        let mut best_len = comp_sizes[0];
        for (idx, &sz) in comp_sizes.iter().enumerate().skip(1) {
            if sz > best_len {
                best_len = sz;
                best_id = (idx + 1) as u32;
            }
        }
        for i in 0..n_coarse {
            if cells[i] != 0 && comp[i] != best_id {
                cells[i] = 0;
                dropped_cells += 1;
            }
        }
        components_after = 1;
    }

    let filled = cells.iter().filter(|&&k| k != 0).count();
    if filled == 0 {
        return None;
    }

    Some(CoarseCoreOutput {
        size,
        cells,
        filled,
        leaky,
        components_before,
        components_after,
        dropped_cells,
    })
}

/// Bakes a triangle mesh into fine cells plus exact, feature-preserving baked corner surface words.
#[cfg(test)]
fn bake_mesh_data(verts: &[f32], indices: &[u32], spec: &BakeSpec) -> Option<BakeOutput> {
    bake_selected_mesh(verts, indices, spec, false)
}

pub(crate) fn bake_selected_mesh(
    verts: &[f32], indices: &[u32], spec: &BakeSpec, largest_only: bool,
) -> Option<BakeOutput> {
    let (posed, size, raw_tall_ratio, raw_wide_ratio, yaw_deg, front_was_plus, normal_axes) =
        pose_and_fit(verts, indices, spec)?;
    let selected;
    let (mut dropped_slivers, mut bad_edges) = (0, 0);
    let indices = if largest_only {
        let largest = crate::hero_topology::largest_component(&posed, indices)?;
        (dropped_slivers, bad_edges) = (largest.dropped_slivers, largest.bad_edges);
        selected = largest.faces;
        &selected
    } else {
        indices
    };
    let [w, h, d] = size;
    let v_count = posed.len() / 3;
    let t_count = indices.len() / 3;

    // 1. Exact triangle-AABB rasterization onto 2x fine grid (`gw x gh x gd`).
    let gw = w * FINE;
    let gh = h * FINE;
    let gd = d * FINE;
    let gn = gw.checked_mul(gh)?.checked_mul(gd)?;
    let mut shell = vec![0u8; gn];
    let fine_f = FINE as f32;

    for t in 0..t_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        let a = [posed[i0 * 3] * fine_f, posed[i0 * 3 + 1] * fine_f, posed[i0 * 3 + 2] * fine_f];
        let b = [posed[i1 * 3] * fine_f, posed[i1 * 3 + 1] * fine_f, posed[i1 * 3 + 2] * fine_f];
        let c = [posed[i2 * 3] * fine_f, posed[i2 * 3 + 1] * fine_f, posed[i2 * 3 + 2] * fine_f];

        let x0 = (a[0].min(b[0]).min(c[0]).floor().max(0.0) as usize).min(gw - 1);
        let x1 = (a[0].max(b[0]).max(c[0]).floor().max(0.0) as usize).min(gw - 1);
        let y0 = (a[1].min(b[1]).min(c[1]).floor().max(0.0) as usize).min(gh - 1);
        let y1 = (a[1].max(b[1]).max(c[1]).floor().max(0.0) as usize).min(gh - 1);
        let z0 = (a[2].min(b[2]).min(c[2]).floor().max(0.0) as usize).min(gd - 1);
        let z1 = (a[2].max(b[2]).max(c[2]).floor().max(0.0) as usize).min(gd - 1);

        if x0 == x1 && y0 == y1 && z0 == z1 {
            shell[(y0 * gd + z0) * gw + x0] = 1;
            continue;
        }
        for y in y0..=y1 {
            let cy = y as f32 + 0.5;
            for z in z0..=z1 {
                let cz = z as f32 + 0.5;
                let row = (y * gd + z) * gw;
                for x in x0..=x1 {
                    if shell[row + x] != 0 {
                        continue;
                    }
                    if tri_overlaps_box(a, b, c, [x as f32 + 0.5, cy, cz], 0.5) {
                        shell[row + x] = 1;
                    }
                }
            }
        }
    }

    // 2. Watertight solid extraction (with leaky-mesh fallback).
    let air_raw = flood_outside_air(&shell, gw, gh, gd);
    let mut solid_raw_count = 0usize;
    for i in 0..gn {
        if shell[i] != 0 || air_raw[i] == 0 {
            solid_raw_count += 1;
        }
    }
    let whole = visibility_hull(&shell, gw, gh, gd);
    let whole_count = whole.iter().filter(|&&v| v != 0).count();
    let leaky = solid_raw_count * 5 < whole_count * 4;

    let mut solid_fine = vec![0u8; gn];
    if leaky {
        let closed = close_6(&whole, gw, gh, gd);
        let air_closed = flood_outside_air(&closed, gw, gh, gd);
        for i in 0..gn {
            if whole[i] != 0 || air_closed[i] == 0 {
                solid_fine[i] = 1;
            }
        }
    } else {
        for i in 0..gn {
            if shell[i] != 0 || air_raw[i] == 0 {
                solid_fine[i] = 1;
            }
        }
    }

    // Measure raw L/R symmetry before optional symmetrization.
    let mut both_sym = 0usize;
    let mut either_sym = 0usize;
    for y in 0..gh {
        for z in 0..gd {
            let mz = gd - 1 - z;
            let row = (y * gd + z) * gw;
            let mrow = (y * gd + mz) * gw;
            for x in 0..gw {
                let a = solid_fine[row + x] != 0;
                let b = solid_fine[mrow + x] != 0;
                if a && b {
                    both_sym += 1;
                }
                if a || b {
                    either_sym += 1;
                }
            }
        }
    }
    let sides_alike = if either_sym > 0 { both_sym as f64 / either_sym as f64 } else { 1.0 };

    if spec.symmetrize {
        // Mirror using union where at least one side + neighbor agrees (cleanly fills small holes without bloating).
        let orig = solid_fine.clone();
        for y in 0..gh {
            for z in 0..gd / 2 {
                let mz = gd - 1 - z;
                let row = (y * gd + z) * gw;
                let mrow = (y * gd + mz) * gw;
                for x in 0..gw {
                    let a = orig[row + x];
                    let b = orig[mrow + x];
                    if a != b {
                        // Keep if supported by its own horizontal neighbors on the other side, else keep majority in 3x3.
                        let mut sup = a as u8 + b as u8;
                        if x > 0 {
                            sup += orig[row + x - 1] + orig[mrow + x - 1];
                        }
                        if x + 1 < gw {
                            sup += orig[row + x + 1] + orig[mrow + x + 1];
                        }
                        let v = if sup >= 3 { 1 } else { 0 };
                        solid_fine[row + x] = v;
                        solid_fine[mrow + x] = v;
                    }
                }
            }
        }
    }

    // 3. Downsample 2x2x2 sub-cells -> fine cells (`>= 4/8` solid).
    let n_cells = w * h * d;
    let mut cells = vec![0u16; n_cells];
    let mut filled = 0usize;
    for y in 0..h {
        for z in 0..d {
            for x in 0..w {
                let mut cnt = 0u8;
                for dy in 0..FINE {
                    for dz in 0..FINE {
                        let base = ((y * FINE + dy) * gd + (z * FINE + dz)) * gw + x * FINE;
                        for dx in 0..FINE {
                            cnt += solid_fine[base + dx];
                        }
                    }
                }
                if cnt >= 4 {
                    cells[(y * d + z) * w + x] = spec.paint_kind;
                    filled += 1;
                }
            }
        }
    }

    // Measure final proportions of the voxelized car.
    let mut fx0 = w;
    let mut fx1 = 0usize;
    let mut ftop = 0usize;
    let mut fz0 = d;
    let mut fz1 = 0usize;
    let low_cut_y = (h as f64 * 0.45) as usize;
    for y in 0..h {
        for z in 0..d {
            let row = (y * d + z) * w;
            for x in 0..w {
                if cells[row + x] != 0 {
                    if x < fx0 { fx0 = x; }
                    if x > fx1 { fx1 = x; }
                    if y > ftop { ftop = y; }
                    if y < low_cut_y {
                        if z < fz0 { fz0 = z; }
                        if z > fz1 { fz1 = z; }
                    }
                }
            }
        }
    }
    let final_len = (fx1.saturating_sub(fx0) + 1) as f64;
    let final_tall_ratio = (ftop + 1) as f64 / final_len;
    let final_wide_ratio = if fz1 >= fz0 { (fz1 - fz0 + 1) as f64 / final_len } else { 0.0 };

    // 4. Identify outer surface triangles (touching 26-neighborhood of outside air) + angle-weighted vertex normals.
    let air_fine = flood_outside_air(&solid_fine, gw, gh, gd);
    let mut touched = vec![0u8; gn];
    for y in 0..gh {
        let y0 = y.saturating_sub(1);
        let y1 = (y + 1).min(gh - 1);
        for z in 0..gd {
            let z0 = z.saturating_sub(1);
            let z1 = (z + 1).min(gd - 1);
            for x in 0..gw {
                let i = (y * gd + z) * gw + x;
                if solid_fine[i] == 0 {
                    continue;
                }
                if x == 0 || x + 1 == gw || y == 0 || y + 1 == gh || z == 0 || z + 1 == gd {
                    touched[i] = 1;
                    continue;
                }
                let x0 = x - 1;
                let x1 = x + 1;
                'nb: for ny in y0..=y1 {
                    for nz in z0..=z1 {
                        let r = (ny * gd + nz) * gw;
                        for nx in x0..=x1 {
                            if air_fine[r + nx] != 0 {
                                touched[i] = 1;
                                break 'nb;
                            }
                        }
                    }
                }
            }
        }
    }

    let mut outer_tris = Vec::with_capacity(t_count);
    let mut tri_normals = vec![[0.0f32; 3]; t_count];
    let mut vert_normals = vec![[0.0f32; 3]; v_count];

    for t in 0..t_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        let a = [posed[i0 * 3], posed[i0 * 3 + 1], posed[i0 * 3 + 2]];
        let b = [posed[i1 * 3], posed[i1 * 3 + 1], posed[i1 * 3 + 2]];
        let c = [posed[i2 * 3], posed[i2 * 3 + 1], posed[i2 * 3 + 2]];
        let e01 = v_sub(b, a);
        let e02 = v_sub(c, a);
        let cr = v_cross(e01, e02);
        let area2 = v_len2(cr).sqrt();
        if area2 <= 1e-10 {
            continue;
        }
        let mut fnrm = v_scale(cr, 1.0 / area2);

        // Check if triangle centroid or any vertex touches the outer shell.
        let cen = [(a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0, (a[2] + b[2] + c[2]) / 3.0];
        let is_outer = [cen, a, b, c].iter().any(|p| {
            let sx = ((p[0] * fine_f).floor() as isize).clamp(0, gw as isize - 1) as usize;
            let sy = ((p[1] * fine_f).floor() as isize).clamp(0, gh as isize - 1) as usize;
            let sz = ((p[2] * fine_f).floor() as isize).clamp(0, gd as isize - 1) as usize;
            touched[(sy * gd + sz) * gw + sx] != 0
        });
        if !is_outer {
            continue;
        }

        // Orient face normal outward using `solid_fine` probe on both sides of the centroid.
        let probe_solid = |pt: [f32; 3]| -> bool {
            let sx = (pt[0] * fine_f).floor() as isize;
            let sy = (pt[1] * fine_f).floor() as isize;
            let sz = (pt[2] * fine_f).floor() as isize;
            if sx < 0 || sy < 0 || sz < 0 || sx >= gw as isize || sy >= gh as isize || sz >= gd as isize {
                return false;
            }
            solid_fine[(sy as usize * gd + sz as usize) * gw + sx as usize] != 0
        };
        let p_out = v_add(cen, v_scale(fnrm, 0.75));
        let p_in = v_sub(cen, v_scale(fnrm, 0.75));
        if probe_solid(p_out) && !probe_solid(p_in) {
            fnrm = v_scale(fnrm, -1.0);
        }

        tri_normals[t] = fnrm;
        outer_tris.push(t as u32);

        // Accumulate angle-weighted vertex pseudo-normals (Bærentzen & Aanæs 2005).
        let u01 = v_norm(e01);
        let u02 = v_norm(e02);
        let u12 = v_norm(v_sub(c, b));
        let a0 = clamp_f32(v_dot(u01, u02), -1.0, 1.0).acos();
        let a1 = clamp_f32(v_dot(v_scale(u01, -1.0), u12), -1.0, 1.0).acos();
        let a2 = (std::f32::consts::PI - a0 - a1).max(0.0);
        vert_normals[i0] = v_add(vert_normals[i0], v_scale(fnrm, a0));
        vert_normals[i1] = v_add(vert_normals[i1], v_scale(fnrm, a1));
        vert_normals[i2] = v_add(vert_normals[i2], v_scale(fnrm, a2));
    }
    for vn in &mut vert_normals {
        *vn = v_norm(*vn);
    }

    // 5. Build uniform 3D triangle bucket grid & find all outside surface lattice corners.
    let grid = TriGrid::build(&posed, indices, &outer_tris, size);
    let cw = w + 1;
    let ch = h + 1;
    let cd = d + 1;
    let cn = cw * ch * cd;

    // Outside air on the voxel grid (so interior hollow pockets never get baked words).
    let cell_mask: Vec<u8> = cells.iter().map(|&k| if k != 0 { 1 } else { 0 }).collect();
    let cell_air = flood_outside_air(&cell_mask, w, h, d);

    let mut corner_slot = vec![0u32; cn];
    let mut corner_coords: Vec<[u16; 3]> = Vec::new();
    let mut corner_idx_list: Vec<u32> = Vec::new();

    for cy in 0..ch {
        for cz in 0..cd {
            for cx in 0..cw {
                let mut has_solid = false;
                let mut has_out_air = false;
                for dy in 0..2usize {
                    let yy = cy as isize + dy as isize - 1;
                    for dz in 0..2usize {
                        let zz = cz as isize + dz as isize - 1;
                        for dx in 0..2usize {
                            let xx = cx as isize + dx as isize - 1;
                            if xx < 0 || yy < 0 || zz < 0 || xx >= w as isize || yy >= h as isize || zz >= d as isize {
                                has_out_air = true;
                            } else {
                                let ci = (yy as usize * d + zz as usize) * w + xx as usize;
                                if cells[ci] != 0 {
                                    has_solid = true;
                                } else if cell_air[ci] != 0 {
                                    has_out_air = true;
                                }
                            }
                        }
                    }
                }
                if has_solid && has_out_air {
                    let c_idx = (cy * cd + cz) * cw + cx;
                    let id = corner_coords.len() as u32;
                    corner_slot[c_idx] = id + 1;
                    corner_coords.push([cx as u16, cy as u16, cz as u16]);
                    corner_idx_list.push(c_idx as u32);
                }
            }
        }
    }

    let n_corners = corner_coords.len();
    let mut sd = vec![0.0f32; n_corners];
    let mut nrm = vec![[0.0f32, 1.0, 0.0]; n_corners];
    let mut valid = vec![false; n_corners];
    let mut raw_dists = Vec::with_capacity(n_corners);

    // 6. Query exact closest point & smooth angle-weighted normal for each surface corner.
    let fine_solid_at = |fx: isize, fy: isize, fz: isize| -> u8 {
        if fx < 0 || fy < 0 || fz < 0 || fx >= gw as isize || fy >= gh as isize || fz >= gd as isize {
            0
        } else {
            solid_fine[(fy as usize * gd + fz as usize) * gw + fx as usize]
        }
    };

    for i in 0..n_corners {
        let [cx, cy, cz] = corner_coords[i];
        let p = [cx as f32, cy as f32, cz as f32];
        let Some((ti, q, bary, dist)) = grid.query(p, &posed, indices, 2) else {
            continue;
        };
        if dist >= 2.0 {
            continue;
        }
        raw_dists.push(dist as f64);

        let t = ti as usize;
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        let fnrm = tri_normals[t];
        let crease_cos = spec.crease_cos.clamp(0.0, 0.99);
        let vn0 = if v_dot(vert_normals[i0], fnrm) >= crease_cos { vert_normals[i0] } else { fnrm };
        let vn1 = if v_dot(vert_normals[i1], fnrm) >= crease_cos { vert_normals[i1] } else { fnrm };
        let vn2 = if v_dot(vert_normals[i2], fnrm) >= crease_cos { vert_normals[i2] } else { fnrm };
        let interp = v_norm([
            vn0[0] * bary[0] + vn1[0] * bary[1] + vn2[0] * bary[2],
            vn0[1] * bary[0] + vn1[1] * bary[1] + vn2[1] * bary[2],
            vn0[2] * bary[0] + vn1[2] * bary[1] + vn2[2] * bary[2],
        ]);
        let mut n = if v_dot(interp, fnrm) >= 0.25 { interp } else { fnrm };

        // Double-check outward normal orientation at `q` using `solid_fine`.
        let p_out = v_add(q, v_scale(n, 0.75));
        let p_in = v_sub(q, v_scale(n, 0.75));
        let out_s = fine_solid_at((p_out[0] * fine_f).floor() as isize, (p_out[1] * fine_f).floor() as isize, (p_out[2] * fine_f).floor() as isize);
        let in_s = fine_solid_at((p_in[0] * fine_f).floor() as isize, (p_in[1] * fine_f).floor() as isize, (p_in[2] * fine_f).floor() as isize);
        if out_s != 0 && in_s == 0 {
            n = v_scale(n, -1.0);
        }

        // Signed distance projected along outward `n` (Bærentzen & Aanæs 2005 pseudo-normal sign).
        // `solid_fine` includes the 0.5-cell rasterized `shell`, which dilates it outward and flips
        // `inside_cnt` for exterior corners within ~0.35 cells of the surface, so only fall back to
        // `inside_cnt` when `p - q` is nearly tangent to `n`.
        let vec_pq = v_sub(p, q);
        let proj = v_dot(vec_pq, n);
        let sign = if proj.abs() > dist * 0.25 {
            if proj >= 0.0 { 1.0f32 } else { -1.0f32 }
        } else {
            let fx0 = (cx as isize) * 2 - 1;
            let fy0 = (cy as isize) * 2 - 1;
            let fz0 = (cz as isize) * 2 - 1;
            let mut inside_cnt = 0u8;
            for dy in 0..2 {
                for dz in 0..2 {
                    for dx in 0..2 {
                        inside_cnt += fine_solid_at(fx0 + dx, fy0 + dy, fz0 + dz);
                    }
                }
            }
            if inside_cnt >= 5 {
                -1.0f32
            } else if inside_cnt <= 3 || proj >= 0.0 {
                1.0f32
            } else {
                -1.0f32
            }
        };
        let signed_d = if proj.abs() > dist * 0.5 {
            proj
        } else {
            sign * dist
        };

        sd[i] = signed_d;
        nrm[i] = n;
        valid[i] = true;
    }

    // Optional L/R symmetrization of the baked corner `(sd, n)` field.
    if spec.symmetrize {
        let sd_orig = sd.clone();
        let nrm_orig = nrm.clone();
        for i in 0..n_corners {
            if !valid[i] {
                continue;
            }
            let [cx, cy, cz] = corner_coords[i];
            let mcz = d - cz as usize;
            let mc_idx = (cy as usize * cd + mcz) * cw + cx as usize;
            let ms = corner_slot[mc_idx];
            if ms == 0 {
                continue;
            }
            let j = (ms - 1) as usize;
            if !valid[j] {
                continue;
            }
            let mn = [nrm_orig[j][0], nrm_orig[j][1], -nrm_orig[j][2]];
            if v_dot(nrm_orig[i], mn) > 0.5 {
                sd[i] = 0.5 * (sd_orig[i] + sd_orig[j]);
                nrm[i] = v_norm(v_add(nrm_orig[i], mn));
            }
        }
    }

    // 7. Feature-preserving tangent-plane bilateral fairing:
    //    `sd_pred = sd_j + dot(p_i - p_j, n_j)` keeps flat & curved panels zero-shrinkage while
    //    `dot(n_i, n_j) < crease_cos` isolates sharp window recesses and bumper creases cleanly.
    let crease_cos = spec.crease_cos.clamp(0.0, 0.99);
    let inv_crease = 1.0 / (1.0 - crease_cos).max(1e-4);
    let mut sd_next = vec![0.0f32; n_corners];
    let mut nrm_next = vec![[0.0f32; 3]; n_corners];
    let nbrs: [(isize, isize, isize); 6] = [(-1, 0, 0), (1, 0, 0), (0, -1, 0), (0, 1, 0), (0, 0, -1), (0, 0, 1)];

    for _ in 0..spec.bilateral_iters {
        for i in 0..n_corners {
            if !valid[i] {
                continue;
            }
            let [cx, cy, cz] = corner_coords[i];
            let ni = nrm[i];
            let mut sum_w = 2.0f32;
            let mut sum_sd = sd[i] * 2.0;
            let mut sum_n = v_scale(ni, 2.0);

            for &(dx, dy, dz) in &nbrs {
                let nx = cx as isize + dx;
                let ny = cy as isize + dy;
                let nz = cz as isize + dz;
                if nx < 0 || ny < 0 || nz < 0 || nx >= cw as isize || ny >= ch as isize || nz >= cd as isize {
                    continue;
                }
                let sl = corner_slot[(ny as usize * cd + nz as usize) * cw + nx as usize];
                if sl == 0 {
                    continue;
                }
                let j = (sl - 1) as usize;
                if !valid[j] {
                    continue;
                }
                let nj = nrm[j];
                let cos_sim = v_dot(ni, nj);
                if cos_sim <= crease_cos {
                    continue;
                }
                let t_sim = (cos_sim - crease_cos) * inv_crease;
                let wt = t_sim * t_sim;
                // Tangent-plane continuation of signed distance from neighbor `j` to `i` using midpoint normal.
                let n_mid = v_norm(v_add(ni, nj));
                let dp = [-(dx as f32), -(dy as f32), -(dz as f32)];
                let sd_pred = sd[j] + v_dot(dp, n_mid);
                sum_sd += wt * sd_pred;
                sum_n = v_add(sum_n, v_scale(nj, wt));
                sum_w += wt;
            }

            sd_next[i] = sum_sd / sum_w;
            nrm_next[i] = v_norm(sum_n);
        }
        sd.copy_from_slice(&sd_next);
        nrm.copy_from_slice(&nrm_next);
    }

    // 8. Corner displacement along `n` with Lipschitz anti-fold ease.
    //    Negative signed distance (corner inside mesh) moves outward (+n); positive (outside) moves inward (-n).
    let mut moves = vec![0.0f32; n_corners];
    for i in 0..n_corners {
        if !valid[i] {
            continue;
        }
        moves[i] = clamp_f32(-sd[i], -1.45, 1.45);
    }

    // Lipschitz ease across smooth 6-connected neighbors prevents quad folding & black pinholes.
    let mut eased = vec![0.0f32; n_corners];
    for _ in 0..2 {
        for i in 0..n_corners {
            if !valid[i] {
                eased[i] = 0.0;
                continue;
            }
            let [cx, cy, cz] = corner_coords[i];
            let ni = nrm[i];
            let mut lo = -1.45f32;
            let mut hi = 1.45f32;
            for &(dx, dy, dz) in &nbrs {
                let nx = cx as isize + dx;
                let ny = cy as isize + dy;
                let nz = cz as isize + dz;
                if nx < 0 || ny < 0 || nz < 0 || nx >= cw as isize || ny >= ch as isize || nz >= cd as isize {
                    continue;
                }
                let sl = corner_slot[(ny as usize * cd + nz as usize) * cw + nx as usize];
                if sl == 0 {
                    continue;
                }
                let j = (sl - 1) as usize;
                if !valid[j] || v_dot(ni, nrm[j]) < 0.82 {
                    continue;
                }
                // Tangent-aware move difference along the surface step.
                let step_proj = dx as f32 * ni[0] + dy as f32 * ni[1] + dz as f32 * ni[2];
                let expected = moves[j] + step_proj;
                lo = lo.max(expected - 0.65);
                hi = hi.min(expected + 0.65);
            }
            eased[i] = if lo <= hi { clamp_f32(moves[i], lo, hi) } else { moves[i] };
        }
        moves.copy_from_slice(&eased);
    }

    // 9. Ambient openness (exact OPEN_REACH=3 3D prefix sum) and final packed surface words.
    let (open_sum, opw, _oph, opd, opad) = build_open_prefix(&cells, size);
    let mut surface = Vec::with_capacity(n_corners * 2);
    let mut valid_count = 0usize;

    for i in 0..n_corners {
        if !valid[i] {
            continue;
        }
        let [cx, cy, cz] = corner_coords[i];
        let n = nrm[i];
        let oct = fold_oct(n[0] as f64, n[1] as f64, n[2] as f64);
        let moved = (((moves[i] as f64) * 64.0 / 3.0 + 0.5).floor() as i32 + 32).clamp(0, 63) as u32;
        let open = corner_openness(&open_sum, opw, opd, opad, cx as usize, cy as usize, cz as usize);
        let word = oct | (moved << 20) | (open << 26) | 0x8000_0000;
        surface.push(corner_idx_list[i]);
        surface.push(word);
        valid_count += 1;
    }

    raw_dists.sort_by(|a, b| a.total_cmp(b));
    let median_off = if raw_dists.is_empty() { 0.0 } else { raw_dists[raw_dists.len() / 2] };
    let p95_off = if raw_dists.is_empty() {
        0.0
    } else {
        raw_dists[((raw_dists.len() as f64 * 0.95) as usize).min(raw_dists.len() - 1)]
    };

    Some(BakeOutput {
        size,
        cells,
        surface,
        posed_verts: posed,
        normal_axes,
        metrics: BakeMetrics {
            raw_tall_ratio,
            raw_wide_ratio,
            final_tall_ratio,
            final_wide_ratio,
            yaw_deg,
            front_was_plus,
            leaky,
            filled,
            surface_corners: valid_count,
            median_off,
            p95_off,
            sides_alike,
            dropped_slivers,
            bad_edges,
        },
    })
}

// ── Exact 5-view orthographic triangle rasterizer ───────────────────────────

#[inline]
fn sample_bilinear(rgba: &[u8], w: usize, h: usize, u: f32, v: f32) -> [u8; 4] {
    if rgba.len() < w * h * 4 || w == 0 || h == 0 {
        return [128, 128, 128, 255];
    }
    let uu = u.rem_euclid(1.0);
    // glTF V=0 is top of image (`1.0 - v` in trimesh UV space -> `v` directly in glTF!).
    let vv = v.rem_euclid(1.0);
    let fx = uu * (w as f32) - 0.5;
    let fy = vv * (h as f32) - 0.5;
    let x0 = (fx.floor() as isize).clamp(0, w as isize - 1) as usize;
    let y0 = (fy.floor() as isize).clamp(0, h as isize - 1) as usize;
    let x1 = (x0 + 1).min(w - 1);
    let y1 = (y0 + 1).min(h - 1);
    let ax = (fx - fx.floor()).clamp(0.0, 1.0);
    let ay = (fy - fy.floor()).clamp(0.0, 1.0);
    let i00 = (y0 * w + x0) * 4;
    let i10 = (y0 * w + x1) * 4;
    let i01 = (y1 * w + x0) * 4;
    let i11 = (y1 * w + x1) * 4;
    let w00 = (1.0 - ax) * (1.0 - ay);
    let w10 = ax * (1.0 - ay);
    let w01 = (1.0 - ax) * ay;
    let w11 = ax * ay;
    let mut out = [0u8; 4];
    for c in 0..4 {
        let val = rgba[i00 + c] as f32 * w00
            + rgba[i10 + c] as f32 * w10
            + rgba[i01 + c] as f32 * w01
            + rgba[i11 + c] as f32 * w11;
        out[c] = val.round().clamp(0.0, 255.0) as u8;
    }
    out
}

pub(crate) fn view_layout([w, h, d]: [usize; 3], scale: usize) -> ([(usize, usize); 5], [usize; 5], usize) {
    let [w, h, d] = [w, h, d].map(|n| n * scale);
    let dims = [(w, h), (w, h), (w, d), (d, h), (d, h)];
    let mut offsets = [0; 5];
    let mut len = 0;
    for (offset, (width, height)) in offsets.iter_mut().zip(dims) {
        *offset = len;
        len += width * height;
    }
    (dims, offsets, len)
}

pub(crate) fn rasterize_view_ids(
    positions: &[[f32; 3]],
    faces: &[[u32; 3]],
    size: [usize; 3],
    scale: usize,
) -> Option<Vec<u32>> {
    let (dims, offsets, len) = view_layout(size, scale);
    let mut depth = vec![f32::INFINITY; len];
    let mut ids = vec![u32::MAX; len];
    for (id, &[a, b, c]) in faces.iter().enumerate() {
        let corners = [*positions.get(a as usize)?, *positions.get(b as usize)?, *positions.get(c as usize)?];
        if corners.iter().flatten().any(|v| !v.is_finite()) {
            return None;
        }
        sample_triangle_views(corners, size.map(|s| s as f32), scale as f32, &dims, &offsets, |pixel, z, _| {
            if z < depth[pixel] {
                depth[pixel] = z;
                ids[pixel] = id as u32;
            }
        });
    }
    Some(ids)
}

// Both texture evidence and triangle identity use the same projection, pixel
// centers and edge test. The caller owns visibility and pixel payload.
#[inline]
pub(crate) fn sample_triangle_views(
    [p0, p1, p2]: [[f32; 3]; 3],
    [wf, hf, df]: [f32; 3],
    sf: f32,
    dims: &[(usize, usize); 5],
    offsets: &[usize; 5],
    mut sample: impl FnMut(usize, f32, [f32; 3]),
) {
    for vi in 0..5usize {
        let (vw, vh) = dims[vi];
        let base_px = offsets[vi];
        let proj = |p: [f32; 3]| -> [f32; 3] {
            match vi {
                0 => [p[0] * sf, p[1] * sf, df - p[2]], // right (+z)
                1 => [p[0] * sf, p[1] * sf, p[2]],      // left  (-z)
                2 => [p[0] * sf, p[2] * sf, hf - p[1]], // top   (+y)
                3 => [p[2] * sf, p[1] * sf, wf - p[0]], // front (+x)
                _ => [p[2] * sf, p[1] * sf, p[0]],      // rear  (-x)
            }
        };
        let a = proj(p0);
        let b = proj(p1);
        let c = proj(p2);
        let area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        if area.abs() < 1e-6 {
            continue;
        }
        let inv_area = 1.0 / area;
        let x0 = (a[0].min(b[0]).min(c[0]).floor().max(0.0) as usize).min(vw - 1);
        let x1 = (a[0].max(b[0]).max(c[0]).ceil().max(0.0) as usize).min(vw - 1);
        let y0 = (a[1].min(b[1]).min(c[1]).floor().max(0.0) as usize).min(vh - 1);
        let y1 = (a[1].max(b[1]).max(c[1]).ceil().max(0.0) as usize).min(vh - 1);

        for py in y0..=y1 {
            let fy = py as f32 + 0.5;
            for px in x0..=x1 {
                let fx = px as f32 + 0.5;
                let w0 = ((b[0] - fx) * (c[1] - fy) - (b[1] - fy) * (c[0] - fx)) * inv_area;
                let w1 = ((c[0] - fx) * (a[1] - fy) - (c[1] - fy) * (a[0] - fx)) * inv_area;
                let w2 = 1.0 - w0 - w1;
                if w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4 {
                    continue;
                }
                let z = w0 * a[2] + w1 * b[2] + w2 * c[2];
                sample(base_px + py * vw + px, z, [w0, w1, w2]);
            }
        }
    }
}

/// Rasterizes the posed mesh into 5 orthographic views (`right, left, top, front, rear`) at `scale`
/// pixels per cell, matching `pieces.ts` / `detail.mjs` coordinate conventions:
/// - `right`: `a = x`, `b = y`, seen from `+z` (`depth = d - z`), dim `w*scale × h*scale`
/// - `left`:  `a = x`, `b = y`, seen from `-z` (`depth = z`),     dim `w*scale × h*scale`
/// - `top`:   `a = x`, `b = z`, seen from `+y` (`depth = h - y`), dim `w*scale × d*scale`
/// - `front`: `a = z`, `b = y`, seen from `+x` (`depth = w - x`), dim `d*scale × h*scale`
/// - `rear`:  `a = z`, `b = y`, seen from `-x` (`depth = x`),     dim `d*scale × h*scale`
///
/// Output pixels are stored row `b = 0` first (matching `pieces.ts` `detailAt`, where `y = 0` is ground).
pub fn rasterize_five_views(
    posed: &[f32],
    indices: &[u32],
    uvs: &[f32],
    tex_rgba: &[u8],
    tex_w: usize,
    tex_h: usize,
    mr_rgba: &[u8],
    mr_w: usize,
    mr_h: usize,
    size: [usize; 3],
    scale: usize,
    out_rgba: &mut Vec<u8>,
    out_mr: &mut Vec<u8>,
    out_norm: &mut Vec<u8>,
    view_dims: &mut [usize; 10],
) -> bool {
    let [w, h, d] = size;
    let v_count = posed.len() / 3;
    let t_count = indices.len() / 3;
    if v_count < 3 || t_count < 1 || scale == 0 || scale > 8 {
        return false;
    }
    let has_uv = uvs.len() >= v_count * 2 && tex_w > 0 && tex_h > 0 && tex_rgba.len() >= tex_w * tex_h * 4;
    let has_mr = has_uv && mr_w > 0 && mr_h > 0 && mr_rgba.len() >= mr_w * mr_h * 4;

    let (dims, view_offsets, total_px) = view_layout([w, h, d], scale);
    for (vi, &(vw, vh)) in dims.iter().enumerate() {
        view_dims[vi * 2] = vw;
        view_dims[vi * 2 + 1] = vh;
    }
    out_rgba.clear();
    out_rgba.resize(total_px * 4, 0);
    out_mr.clear();
    out_mr.resize(total_px * 4, 0);
    out_norm.clear();
    out_norm.resize(total_px * 4, 0);

    let mut depth = vec![f32::INFINITY; total_px];
    let sf = scale as f32;
    let (wf, hf, df) = (w as f32, h as f32, d as f32);

    for t in 0..t_count {
        let i0 = indices[t * 3] as usize;
        let i1 = indices[t * 3 + 1] as usize;
        let i2 = indices[t * 3 + 2] as usize;
        if i0 >= v_count || i1 >= v_count || i2 >= v_count {
            return false;
        }
        let p0 = [posed[i0 * 3], posed[i0 * 3 + 1], posed[i0 * 3 + 2]];
        let p1 = [posed[i1 * 3], posed[i1 * 3 + 1], posed[i1 * 3 + 2]];
        let p2 = [posed[i2 * 3], posed[i2 * 3 + 1], posed[i2 * 3 + 2]];
        let fnrm = v_norm(v_cross(v_sub(p1, p0), v_sub(p2, p0)));
        let enc_n = [
            ((fnrm[0] * 0.5 + 0.5) * 255.0).round().clamp(0.0, 255.0) as u8,
            ((fnrm[1] * 0.5 + 0.5) * 255.0).round().clamp(0.0, 255.0) as u8,
            ((fnrm[2] * 0.5 + 0.5) * 255.0).round().clamp(0.0, 255.0) as u8,
            255u8,
        ];
        let (uv0, uv1, uv2) = if has_uv {
            (
                [uvs[i0 * 2], uvs[i0 * 2 + 1]],
                [uvs[i1 * 2], uvs[i1 * 2 + 1]],
                [uvs[i2 * 2], uvs[i2 * 2 + 1]],
            )
        } else {
            ([0.0, 0.0], [0.0, 0.0], [0.0, 0.0])
        };

        sample_triangle_views([p0, p1, p2], [wf, hf, df], sf, &dims, &view_offsets, |idx, z, [w0, w1, w2]| {
            if z >= depth[idx] {
                return;
            }
            depth[idx] = z;
            let o = idx * 4;
            if has_uv {
                let u = w0 * uv0[0] + w1 * uv1[0] + w2 * uv2[0];
                let v = w0 * uv0[1] + w1 * uv1[1] + w2 * uv2[1];
                let col = sample_bilinear(tex_rgba, tex_w, tex_h, u, v);
                out_rgba[o] = col[0];
                out_rgba[o + 1] = col[1];
                out_rgba[o + 2] = col[2];
                out_rgba[o + 3] = 255;
                if has_mr {
                    let mr = sample_bilinear(mr_rgba, mr_w, mr_h, u, v);
                    out_mr[o] = mr[0];
                    out_mr[o + 1] = mr[1];
                    out_mr[o + 2] = mr[2];
                    out_mr[o + 3] = 255;
                }
            } else {
                out_rgba[o] = 180;
                out_rgba[o + 1] = 180;
                out_rgba[o + 2] = 180;
                out_rgba[o + 3] = 255;
            }
            out_norm[o] = enc_n[0];
            out_norm[o + 1] = enc_n[1];
            out_norm[o + 2] = enc_n[2];
            out_norm[o + 3] = 255;
        });
    }

    true
}

/// Unpacks a smooth word into `(unit_normal, move_cells, openness_0_to_31)`.
pub fn unpack_word(word: u32) -> ([f64; 3], f64, u32) {
    let n = unfold_oct(word);
    let mv = ((((word >> 20) & 63) as i32) - 32) as f64 * (3.0 / 64.0);
    let open = (word >> 26) & 31;
    (n, mv, open)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Generates an icosphere/UV-sphere mesh centered at `(0, 0, 0)` with given radii `(rx, ry, rz)`.
    fn ellipsoid_mesh(rx: f32, ry: f32, rz: f32, stacks: usize, slices: usize) -> (Vec<f32>, Vec<u32>) {
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        for i in 0..=stacks {
            let phi = std::f32::consts::PI * (i as f32) / (stacks as f32);
            let sp = phi.sin();
            let cp = phi.cos();
            for j in 0..=slices {
                let theta = 2.0 * std::f32::consts::PI * (j as f32) / (slices as f32);
                verts.push(rx * sp * theta.cos());
                verts.push(ry * cp);
                verts.push(rz * sp * theta.sin());
            }
        }
        let ring = slices + 1;
        for i in 0..stacks {
            for j in 0..slices {
                let a = (i * ring + j) as u32;
                let b = a + 1;
                let c = a + ring as u32;
                let d = c + 1;
                if i > 0 {
                    indices.extend_from_slice(&[a, c, b]);
                }
                if i + 1 < stacks {
                    indices.extend_from_slice(&[b, c, d]);
                }
            }
        }
        (verts, indices)
    }

    /// Generates an axis-aligned box `[x0..x1, y0..y1, z0..z1]` with outward CCW triangles.
    fn box_mesh(x0: f32, x1: f32, y0: f32, y1: f32, z0: f32, z1: f32) -> (Vec<f32>, Vec<u32>) {
        let verts = vec![
            x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0,
            x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1,
        ];
        let indices = vec![
            0, 2, 1, 0, 3, 2, // -z
            4, 5, 6, 4, 6, 7, // +z
            0, 1, 5, 0, 5, 4, // -y
            3, 7, 6, 3, 6, 2, // +y
            0, 4, 7, 0, 7, 3, // -x
            1, 2, 6, 1, 6, 5, // +x
        ];
        (verts, indices)
    }

    #[test]
    fn sphere_bake_places_corners_on_true_surface_with_exact_normals() {
        let (verts, indices) = ellipsoid_mesh(1.0, 1.0, 1.0, 32, 64);
        let spec = BakeSpec {
            long: 40,
            pad: 3,
            symmetrize: true,
            bilateral_iters: 2,
            ..Default::default()
        };
        let out = bake_mesh_data(&verts, &indices, &spec).expect("sphere bake");
        let [w, h, d] = out.size;
        assert_eq!(w, 46);
        assert!(out.metrics.filled > 25_000, "filled {}", out.metrics.filled);
        assert!(out.metrics.surface_corners > 4_000);

        // True sphere center & radius in cell coordinates.
        let cx0 = spec.pad as f64 + 20.0;
        let cy0 = 20.0;
        let cz0 = d as f64 * 0.5;
        let r_true = 20.0;

        let cw = w + 1;
        let cd = d + 1;
        let mut rad_errs = Vec::new();
        let mut ang_errs = Vec::new();
        for pair in out.surface.as_chunks::<2>().0 {
            let idx = pair[0] as usize;
            let word = pair[1];
            let x = (idx % cw) as f64;
            let rem = idx / cw;
            let z = (rem % cd) as f64;
            let y = (rem / cd) as f64;
            let (n, mv, _) = unpack_word(word);
            let px = x + n[0] * mv;
            let py = y + n[1] * mv;
            let pz = z + n[2] * mv;
            let dx = px - cx0;
            let dy = py - cy0;
            let dz = pz - cz0;
            let r = (dx * dx + dy * dy + dz * dz).sqrt();
            rad_errs.push((r - r_true).abs());
            let tn = [dx / r, dy / r, dz / r];
            let dot = (n[0] * tn[0] + n[1] * tn[1] + n[2] * tn[2]).clamp(-1.0, 1.0);
            ang_errs.push(dot.acos().to_degrees());
        }
        rad_errs.sort_by(|a, b| a.total_cmp(b));
        ang_errs.sort_by(|a, b| a.total_cmp(b));
        let med_r = rad_errs[rad_errs.len() / 2];
        let p95_r = rad_errs[(rad_errs.len() as f64 * 0.95) as usize];
        let max_r = *rad_errs.last().unwrap();
        let med_a = ang_errs[ang_errs.len() / 2];
        let p95_a = ang_errs[(ang_errs.len() as f64 * 0.95) as usize];
        assert!(
            med_r < 0.06 && p95_r < 0.14 && max_r < 0.15,
            "sphere radius err med={med_r:.3} p95={p95_r:.3} max={max_r:.3}"
        );
        assert!(med_a < 1.5 && p95_a < 3.5, "sphere angle err med={med_a:.2}° p95={p95_a:.2}°");
        assert!(h >= 46);
    }

    #[test]
    fn sharp_box_preserves_crisp_90_degree_faces_under_bilateral_fairing() {
        let (verts, indices) = box_mesh(-2.0, 2.0, 0.0, 1.0, -1.0, 1.0);
        let spec = BakeSpec {
            long: 40,
            pad: 3,
            symmetrize: true,
            bilateral_iters: 3,
            crease_cos: 0.72,
            ..Default::default()
        };
        let out = bake_mesh_data(&verts, &indices, &spec).expect("box bake");
        let [w, _h, d] = out.size;
        let cw = w + 1;
        let cd = d + 1;
        // Interior top-face corners (away from the 90° edges) must stay pointing straight +Y.
        let mut top_checked = 0usize;
        let mut top_bad = 0usize;
        for pair in out.surface.as_chunks::<2>().0 {
            let idx = pair[0] as usize;
            let x = idx % cw;
            let rem = idx / cw;
            let z = rem % cd;
            let y = rem / cd;
            if y == 10 && x >= 6 && x <= 40 && z >= 6 && z <= d - 6 {
                let (n, mv, _) = unpack_word(pair[1]);
                top_checked += 1;
                if n[1] < 0.99 || mv.abs() > 0.15 {
                    if top_bad == 0 {
                        eprintln!("first bad top corner at ({x},{y},{z}): n={n:?} mv={mv:.4}");
                    }
                    top_bad += 1;
                }
            }
        }
        assert!(top_checked > 100 && top_bad == 0, "top_checked={top_checked}, top_bad={top_bad}");
    }

    #[test]
    fn five_view_rasterizer_fills_box_without_holes() {
        let (verts, indices) = box_mesh(-2.0, 2.0, 0.0, 1.0, -1.0, 1.0);
        let spec = BakeSpec { long: 20, pad: 2, ..Default::default() };
        let out = bake_mesh_data(&verts, &indices, &spec).expect("box bake");
        let mut rgba = Vec::new();
        let mut mr = Vec::new();
        let mut norm = Vec::new();
        let mut dims = [0usize; 10];
        let ok = rasterize_five_views(
            &out.posed_verts,
            &indices,
            &[],
            &[],
            0,
            0,
            &[],
            0,
            0,
            out.size,
            4,
            &mut rgba,
            &mut mr,
            &mut norm,
            &mut dims,
        );
        assert!(ok);
        // Right view is dims[0] x dims[1]; the 20 x 5 box should fill ~3200 pixels at 4x scale with zero holes inside.
        let (rw, rh) = (dims[0], dims[1]);
        let mut filled_px = 0usize;
        for py in 0..rh {
            for px in 0..rw {
                if rgba[(py * rw + px) * 4 + 3] == 255 {
                    filled_px += 1;
                }
            }
        }
        assert!(filled_px >= 1400 && filled_px <= 1900, "right view filled_px={filled_px} in {rw}x{rh}");
    }

    #[test]
    fn recessed_window_preserves_recess_depth_and_crisp_frame() {
        // A 4x2x2 box with a 1.5-cell-deep recessed window pocket on the +Z side.
        let mut verts = Vec::new();
        let mut indices = Vec::new();
        let mut push_quad = |a: [f32; 3], b: [f32; 3], c: [f32; 3], d: [f32; 3]| {
            let base = (verts.len() / 3) as u32;
            for p in [a, b, c, d] {
                verts.extend_from_slice(&p);
            }
            indices.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
        };
        // Main box outer faces except +Z (split around recessed window x in [-0.8, 0.8], y in [0.5, 1.5], depth 0.15).
        let (x0, x1, y0, y1, z0, z1) = (-2.0, 2.0, 0.0, 2.0, -1.0, 1.0);
        let (wx0, wx1, wy0, wy1, wz) = (-0.8, 0.8, 0.5, 1.5, 0.85);
        push_quad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]); // -Z
        push_quad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]); // -Y
        push_quad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0]); // +Y
        push_quad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]); // -X
        push_quad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1]); // +X
        // +Z frame around window (4 strips).
        push_quad([x0, y0, z1], [x1, y0, z1], [x1, wy0, z1], [x0, wy0, z1]);
        push_quad([x0, wy1, z1], [x1, wy1, z1], [x1, y1, z1], [x0, y1, z1]);
        push_quad([x0, wy0, z1], [wx0, wy0, z1], [wx0, wy1, z1], [x0, wy1, z1]);
        push_quad([wx1, wy0, z1], [x1, wy0, z1], [x1, wy1, z1], [wx1, wy1, z1]);
        // Recessed window back pane at z = wz (+Z outward).
        push_quad([wx0, wy0, wz], [wx1, wy0, wz], [wx1, wy1, wz], [wx0, wy1, wz]);
        // 4 reveal walls of the recess.
        push_quad([wx0, wy0, z1], [wx1, wy0, z1], [wx1, wy0, wz], [wx0, wy0, wz]); // bottom (+Y)
        push_quad([wx0, wy1, wz], [wx1, wy1, wz], [wx1, wy1, z1], [wx0, wy1, z1]); // top (-Y)
        push_quad([wx0, wy0, wz], [wx0, wy1, wz], [wx0, wy1, z1], [wx0, wy0, z1]); // left (+X)
        push_quad([wx1, wy0, z1], [wx1, wy1, z1], [wx1, wy1, wz], [wx1, wy0, wz]); // right (-X)

        let spec = BakeSpec {
            long: 40,
            pad: 3,
            symmetrize: false,
            bilateral_iters: 2,
            crease_cos: 0.72,
            ..Default::default()
        };
        let out = bake_mesh_data(&verts, &indices, &spec).expect("recessed box bake");
        let [w, _h, d] = out.size;
        let cw = w + 1;
        let cd = d + 1;
        // Scale is 10 cells per world unit (long=40 over x=-2..2), so recess depth 0.15 => 1.5 cells.
        let mut pane_z = Vec::new();
        let mut frame_z = Vec::new();
        for pair in out.surface.as_chunks::<2>().0 {
            let idx = pair[0] as usize;
            let x = idx % cw;
            let rem = idx / cw;
            let z = rem % cd;
            let y = rem / cd;
            let (n, mv, _) = unpack_word(pair[1]);
            if n[2] < 0.95 {
                continue;
            }
            let pz = z as f64 + n[2] * mv;
            // Center of window: x in [18..28], y in [7..13].
            if x >= 19 && x <= 27 && y >= 7 && y <= 13 && z > d / 2 {
                pane_z.push(pz);
            }
            // Solid frame beside window: x in [6..12], y in [7..13].
            if x >= 6 && x <= 12 && y >= 7 && y <= 13 && z > d / 2 {
                frame_z.push(pz);
            }
        }
        assert!(!pane_z.is_empty() && !frame_z.is_empty(), "pane={} frame={}", pane_z.len(), frame_z.len());
        let mean_pane = pane_z.iter().sum::<f64>() / pane_z.len() as f64;
        let mean_frame = frame_z.iter().sum::<f64>() / frame_z.len() as f64;
        let depth = mean_frame - mean_pane;
        assert!((depth - 1.5).abs() < 0.25, "expected ~1.5-cell recess depth, got {depth:.3} (frame={mean_frame:.2} pane={mean_pane:.2})");
    }

    #[test]
    fn surface_b64_roundtrip_and_baked_mesher_carved_fallback() {
        let (verts, indices) = ellipsoid_mesh(1.0, 1.0, 1.0, 20, 40);
        let spec = BakeSpec { long: 24, pad: 3, symmetrize: true, ..Default::default() };
        let out = bake_mesh_data(&verts, &indices, &spec).expect("bake");

        // Encode/decode base64 delta-LEB128 surface round-trip must be bit-exact.
        let mut buf = crate::fine::FineBuf::default();
        let mut raw = Vec::new();
        crate::fine::encode_surface_b64(&out.surface, &mut raw, &mut buf.bytes);
        let pairs = crate::fine::decode_surface_b64(&mut buf);
        assert_eq!(pairs as usize * 2, out.surface.len());
        assert_eq!(buf.surface, out.surface);

        // Meshing with baked surface must inject exact baked words onto untouched corners.
        let [w, h, d] = out.size;
        buf.cells = out.cells.clone();
        let face_count = crate::fine::faces_with_smooth_baked(&mut buf, w, h, d, 5);
        assert!(face_count > 0 && buf.smooth.len() == face_count * 4);
        assert!(buf.smooth.iter().all(|&word| word != 0));

        // Now carve a pocket out of the cells and strip baked corners touching the carved region:
        // meshing must still succeed with valid non-zero fallback smooth words on carved faces.
        let mut carved = out.cells.clone();
        for y in 0..h / 2 {
            for z in 0..d / 2 {
                for x in 0..w / 2 {
                    carved[(y * d + z) * w + x] = 0;
                }
            }
        }
        let cw = w + 1;
        let cd = d + 1;
        let mut filtered = Vec::new();
        for pair in out.surface.as_chunks::<2>().0 {
            let idx = pair[0] as usize;
            let x = idx % cw;
            let rem = idx / cw;
            let z = rem % cd;
            let y = rem / cd;
            if x <= w / 2 && y <= h / 2 && z <= d / 2 {
                continue;
            }
            filtered.push(pair[0]);
            filtered.push(pair[1]);
        }
        buf.cells = carved;
        buf.surface = filtered;
        let carved_faces = crate::fine::faces_with_smooth_baked(&mut buf, w, h, d, 5);
        assert!(carved_faces > 0 && buf.smooth.len() == carved_faces * 4);
        let nonzero = buf.smooth.iter().filter(|&&word| word != 0).count();
        assert_eq!(nonzero, buf.smooth.len(), "expected all carved/untouched outside face corners smoothed");
    }

    /// #962: a 4.94M-triangle generated car was refused as "no triangles" by the old 2M/4M limits.
    #[test]
    fn source_size_limit_names_counts_and_accepts_a_generated_car() {
        let why = source_size_error(MAX_SOURCE_VERTS + 1, 7_000_000).expect("over the limit");
        assert!(why.contains("too large"), "{why}");
        assert!(why.contains(&format!("{} vertices and 7000000 triangles", MAX_SOURCE_VERTS + 1)), "{why}");
        assert!(why.contains(&format!("{MAX_SOURCE_VERTS} vertices and {MAX_SOURCE_TRIS} triangles")), "{why}");
        assert!(source_size_error(0, 0).expect("empty").contains("empty"));
        // Between the old limits (2M, 4M) and the new ones: the car that failed.
        assert_eq!(source_size_error(2_550_000, 4_940_000), None);

        // The pose takes a mesh of that size: one ellipsoid's faces repeated past 4M triangles over 2.1M vertices.
        let (mut verts, faces) = ellipsoid_mesh(2.3, 0.7, 0.9, 24, 48);
        let base = verts.clone();
        while verts.len() < 2_100_000 * 3 {
            verts.extend_from_slice(&base);
        }
        let mut indices = Vec::with_capacity(4_100_000 * 3 + faces.len());
        while indices.len() < 4_100_000 * 3 {
            indices.extend_from_slice(&faces);
        }
        let spec = BakeSpec { long: 64, ..BakeSpec::default() };
        assert!(pose_and_fit(&verts, &indices, &spec).is_some(), "a 4.1M-triangle mesh must pose");
    }

    #[test]
    fn bake_and_topology_report_an_over_limit_mesh() {
        crate::bake_verts_room((MAX_SOURCE_VERTS + 1) * 3);
        crate::bake_indices_room(3);
        assert_eq!(crate::bake_mesh(64, 3, 1, 2, 0.0, 0.0, 1, 0.72, 0), 0);
        let why = crate::INSTANCE.with_borrow(|i| i.bake_buf.error.clone());
        assert!(why.contains("too large") && why.contains(&MAX_SOURCE_VERTS.to_string()), "{why}");
        crate::bake_verts_room(0);
        crate::bake_indices_room(0);

        assert!(crate::hero_topology::hero_topology_room(MAX_SOURCE_VERTS + 1, 3).is_null());
        assert!(crate::hero_topology::hero_topology_room(3, MAX_SOURCE_TRIS + 1).is_null());
        assert!(!crate::hero_topology::hero_topology_room(2_550_000, 4_940_000).is_null());
        crate::hero_topology::hero_topology_room(3, 1);
    }

    #[test]
    fn pose_selected_matches_bake_selected_geometry() {
        let (verts, indices) = ellipsoid_mesh(2.3, 0.7, 0.9, 12, 20);
        let spec = BakeSpec { long: 64, pad: 2, symmetrize: true, ..BakeSpec::default() };
        for largest_only in [false, true] {
            let full = bake_selected_mesh(&verts, &indices, &spec, largest_only).expect("full bake");
            let posed = pose_selected_mesh(&verts, &indices, &spec, largest_only).expect("pose only");
            assert_eq!(posed.size, full.size);
            assert_eq!(posed.posed_verts, full.posed_verts);
            assert_eq!(posed.normal_axes, full.normal_axes);
        }
    }

    #[test]
    fn voxelize_coarse_mesh_emits_single_component_with_glass_and_prunes_dust() {
        // Build a closed box in fine cells [8..168, 4..56, 8..80] -> coarse [2..42, 1..14, 2..20] inside 44x16x22.
        let (mut verts, mut indices) = box_mesh(8.0, 168.0, 4.0, 55.5, 8.0, 80.0);
        let box_tris = indices.len() / 3;
        let paint: u16 = 12 | (1 << 8) | 128;
        let glass: u16 = 11 | (13 << 8);
        let interior: u16 = 12 | (7 << 8);
        let mut tri_kinds = vec![paint; box_tris];
        // Tag top face triangles (+Y) as glass.
        for t in 0..box_tris {
            let i0 = indices[t * 3] as usize;
            let i1 = indices[t * 3 + 1] as usize;
            let i2 = indices[t * 3 + 2] as usize;
            let avg_y = (verts[i0 * 3 + 1] + verts[i1 * 3 + 1] + verts[i2 * 3 + 1]) / 3.0;
            if avg_y > 55.0 {
                tri_kinds[t] = glass;
            }
        }
        // Append a small detached box far from the hull (survives symmetrization; must be pruned by 6-connected filter).
        let (dust_v, dust_i) = box_mesh(0.2, 3.8, 0.2, 3.8, 42.0, 46.0);
        let base_v = (verts.len() / 3) as u32;
        verts.extend_from_slice(&dust_v);
        indices.extend(dust_i.iter().map(|&idx| idx + base_v));
        tri_kinds.resize(indices.len() / 3, paint);

        let out = voxelize_coarse_mesh(
            &verts, &indices, &tri_kinds, [44, 16, 22], 0.25, [0.0, 0.0, 0.0], 0.0, true, true, false, paint, interior,
        ).expect("coarse core");
        assert_eq!(out.size, [44, 16, 22]);
        assert!(out.components_before >= 2, "detached dust must be detected before pruning");
        assert_eq!(out.components_after, 1, "coarse core must be one 6-connected component");
        assert!(out.dropped_cells >= 1, "detached dust cell must be dropped");
        assert!(out.filled > 5000, "expected watertight interior solid, got {}", out.filled);
        // Interior cell at center of box must carry interior_kind.
        let center = out.cells[(7 * 22 + 11) * 44 + 22];
        assert_eq!(center, interior);
        // Top surface cell must carry glass.
        let top_glass = out.cells[(13 * 22 + 11) * 44 + 22];
        assert_eq!(top_glass, glass);
        // Corner (0,0,0) where detached dust sat must be empty.
        assert_eq!(out.cells[0], 0);
    }

    #[test]
    fn voxelize_coarse_mesh_respects_mirror_z_when_d_fine_mod_4_eq_2() {
        // Fine grid d = 90 -> coarse cd = ceil(90/4) = 23, true mesh center z_fine = 45 -> z_coarse = 11.25.
        // A symmetric box in fine z [3..87] -> coarse z [0.75..21.75] must NOT bloat into coarse cz = 22.
        let (verts, indices) = box_mesh(8.0, 168.0, 4.0, 52.0, 3.0, 87.0);
        let paint: u16 = 12 | (9 << 8) | 128;
        let interior: u16 = 12 | (7 << 8);
        let out = voxelize_coarse_mesh(
            &verts, &indices, &[], [44, 15, 23], 0.25, [0.0, 0.0, 0.0], 11.25, true, true, true, paint, interior,
        ).expect("coarse core d=90");
        let [cw, ch, cd] = out.size;
        let mut min_z = cd;
        let mut max_z = 0usize;
        for y in 0..ch {
            for z in 0..cd {
                for x in 0..cw {
                    if out.cells[(y * cd + z) * cw + x] != 0 {
                        min_z = min_z.min(z);
                        max_z = max_z.max(z);
                    }
                }
            }
        }
        assert_eq!(min_z, 0, "min occupied coarse Z should be 0");
        assert_eq!(max_z, 21, "cz = 22 must stay empty (no +Z bloat on d % 4 == 2)");
        // Hollow cabin: deep cabin interior at mid-height is air (0), while the 2-cell (20 cm) outer
        // shell (#1228), lower floor pan, and front powertrain block stay solid.
        // Box top y=52 fine -> coarse y=13 is outer roof, y=12 is 2nd cell inward, y=11 is hollow.
        assert_eq!(out.cells[(7 * cd + 11) * cw + 20], 0, "passenger cabin interior must be hollow");
        assert_ne!(out.cells[(7 * cd + 1) * cw + 20], 0, "2nd cell inward from side wall must stay solid (#1228)");
        assert_ne!(out.cells[(12 * cd + 11) * cw + 20], 0, "2nd cell inward from roof must stay solid (#1228)");
        assert_eq!(out.cells[(11 * cd + 11) * cw + 20], 0, "3rd cell inward from roof must be hollow");
        assert_ne!(out.cells[(2 * cd + 11) * cw + 20], 0, "lower floor pan must stay solid");
        assert_ne!(out.cells[(4 * cd + 11) * cw + 34], 0, "central front powertrain block must stay solid");
    }

    #[test]
    fn voxelize_coarse_mesh_handles_small_grids_and_backs_recessed_shell() {
        let paint: u16 = 12 | (9 << 8) | 128;
        let interior: u16 = 12 | (7 << 8);
        // 1. Small grids (< 5 cells per axis) with hollow_cabin = true must never underflow or panic.
        let (sv, si) = box_mesh(1.0, 11.0, 1.0, 11.0, 1.0, 11.0);
        let small = voxelize_coarse_mesh(
            &sv, &si, &[], [3, 3, 3], 0.25, [0.0, 0.0, 0.0], 0.0, true, true, true, paint, interior,
        ).expect("3x3x3 coarse core");
        assert_eq!(small.components_after, 1);
        assert!(small.filled > 0);

        // 2. A recessed exterior sheet sitting at Chebyshev distance 3 from outside air (inside an
        //    outer box) keeps both its mesh-touched cell (`coarse_shell`) and the 1-cell layer
        //    inward behind it solid while the deeper cabin interior remains hollow (#1228).
        let (mut verts, mut indices) = box_mesh(4.0, 164.0, 4.0, 56.0, 4.0, 84.0);
        // Add a recessed rear panel at x=16.5 fine (coarse cx=4, dist 4 from air at cx=0) spanning
        // y=[24..36] (cy=6..8) and z=[28..56] (cz=7..13) inside the outer hull.
        let base = (verts.len() / 3) as u32;
        verts.extend_from_slice(&[
            16.5, 24.0, 28.0,
            16.5, 36.0, 28.0,
            16.5, 36.0, 56.0,
            16.5, 24.0, 56.0,
        ]);
        indices.extend_from_slice(&[base, base + 1, base + 2, base, base + 2, base + 3]);
        let out = voxelize_coarse_mesh(
            &verts, &indices, &[], [42, 16, 22], 0.25, [0.0, 0.0, 0.0], 0.0, true, true, true, paint, interior,
        ).expect("recessed coarse core");
        let [cw, _ch, cd] = out.size;
        // Mesh-touched cell at (4, 7, 10) and its 1-cell inward backing neighbor (5, 7, 10) stay solid.
        assert_ne!(out.cells[(7 * cd + 10) * cw + 4], 0, "mesh-touched recessed cell must stay solid (#1228)");
        assert_ne!(out.cells[(7 * cd + 10) * cw + 5], 0, "1-cell backing behind recessed cell must stay solid (#1228)");
        // Deep cabin interior well away from the recess stays hollow.
        assert_eq!(out.cells[(7 * cd + 10) * cw + 20], 0, "deep cabin interior must stay hollow");
    }

    /// #2003: `pose_and_fit` yaw must agree with the geometric mirror plane even under uneven
    /// side-to-side triangle density, and must not jump when 3-4% of triangles are re-cut.
    #[test]
    fn pose_yaw_is_stable_under_uneven_triangle_density_and_recut() {
        // Build a closed, strictly mirror-symmetric (across z = 0) car-proportioned hull
        // (length 4.6 along X, height 1.3 along Y, width 1.9 along Z) by lofting symmetric
        // cross-sections, then subdivide triangles unevenly across left/right and front/rear
        // without changing the geometric surface at all.
        let mut base_verts: Vec<[f32; 3]> = Vec::new();
        let mut base_tris: Vec<[usize; 3]> = Vec::new();
        // Longitudinal stations: (x, y_bot, y_top, half_w_bot, half_w_mid, half_w_top)
        let stations: [(f32, f32, f32, f32, f32, f32); 9] = [
            (-2.30, 0.12, 0.85, 0.72, 0.82, 0.62),
            (-1.85, 0.05, 1.18, 0.88, 0.95, 0.68),
            (-1.10, 0.02, 1.32, 0.92, 0.96, 0.66),
            (-0.20, 0.02, 1.34, 0.93, 0.96, 0.65),
            ( 0.55, 0.02, 1.24, 0.93, 0.96, 0.67),
            ( 1.05, 0.03, 0.92, 0.92, 0.95, 0.82),
            ( 1.65, 0.05, 0.82, 0.88, 0.91, 0.78),
            ( 2.10, 0.08, 0.72, 0.78, 0.82, 0.68),
            ( 2.30, 0.14, 0.58, 0.58, 0.64, 0.52),
        ];
        // 8-point symmetric ring per station (CCW viewed from +X):
        // 0: (y_bot, 0), 1: (y_bot, +wb), 2: (y_mid, +wm), 3: (y_top, +wt),
        // 4: (y_top, 0), 5: (y_top, -wt), 6: (y_mid, -wm), 7: (y_bot, -wb)
        let ring_n = 8usize;
        for &(x, yb, yt, wb, wm, wt) in &stations {
            let ym = yb + 0.52 * (yt - yb);
            base_verts.push([x, yb, 0.0]);
            base_verts.push([x, yb, wb]);
            base_verts.push([x, ym, wm]);
            base_verts.push([x, yt, wt]);
            base_verts.push([x, yt, 0.0]);
            base_verts.push([x, yt, -wt]);
            base_verts.push([x, ym, -wm]);
            base_verts.push([x, yb, -wb]);
        }
        for s in 0..(stations.len() - 1) {
            let a0 = s * ring_n;
            let b0 = (s + 1) * ring_n;
            for r in 0..ring_n {
                let rn = (r + 1) % ring_n;
                base_tris.push([a0 + r, b0 + r, b0 + rn]);
                base_tris.push([a0 + r, b0 + rn, a0 + rn]);
            }
        }
        // Cap rear (-X) and front (+X) ends symmetrically around their centerlines.
        let rear_c = base_verts.len();
        base_verts.push([-2.30, 0.48, 0.0]);
        for r in 0..ring_n {
            let rn = (r + 1) % ring_n;
            base_tris.push([rear_c, rn, r]);
        }
        let front_c = base_verts.len();
        let last0 = (stations.len() - 1) * ring_n;
        base_verts.push([2.30, 0.36, 0.0]);
        for r in 0..ring_n {
            let rn = (r + 1) % ring_n;
            base_tris.push([front_c, last0 + r, last0 + rn]);
        }

        // Recursively subdivide a triangle `depth` times on its exact plane (zero geometry change).
        fn subdivide(
            p0: [f32; 3],
            p1: [f32; 3],
            p2: [f32; 3],
            depth: u32,
            verts: &mut Vec<f32>,
            indices: &mut Vec<u32>,
        ) {
            if depth == 0 {
                let base = (verts.len() / 3) as u32;
                verts.extend_from_slice(&p0);
                verts.extend_from_slice(&p1);
                verts.extend_from_slice(&p2);
                indices.extend_from_slice(&[base, base + 1, base + 2]);
                return;
            }
            let mid = |a: [f32; 3], b: [f32; 3]| [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]), 0.5 * (a[2] + b[2])];
            let m01 = mid(p0, p1);
            let m12 = mid(p1, p2);
            let m20 = mid(p2, p0);
            subdivide(p0, m01, m20, depth - 1, verts, indices);
            subdivide(m01, p1, m12, depth - 1, verts, indices);
            subdivide(m20, m12, p2, depth - 1, verts, indices);
            subdivide(m01, m12, m20, depth - 1, verts, indices);
        }

        let build_mesh = |recut_extra: bool, rot_deg: f64| -> (Vec<f32>, Vec<u32>) {
            let mut verts = Vec::new();
            let mut indices = Vec::new();
            for &[i0, i1, i2] in &base_tris {
                let p0 = base_verts[i0];
                let p1 = base_verts[i1];
                let p2 = base_verts[i2];
                let cx = (p0[0] + p1[0] + p2[0]) / 3.0;
                let cz = (p0[2] + p1[2] + p2[2]) / 3.0;
                // Uneven side-to-side triangle density: front-right & rear-left dense (4^5 = 1024x),
                // opposite diagonal coarse (4^2 = 16x), creating >60x density imbalance across z = 0
                // while keeping the exact geometric surface 100% mirror-symmetric.
                let mut depth = if (cx >= 0.0 && cz >= 0.0) || (cx < 0.0 && cz < 0.0) { 5 } else { 2 };
                // Re-cut ~3-4% of triangles on one quarter without moving the surface.
                if recut_extra && cx > 0.5 && cx < 1.7 && cz < -0.2 {
                    depth += 2;
                }
                subdivide(p0, p1, p2, depth, &mut verts, &mut indices);
            }
            if rot_deg != 0.0 {
                let rad = rot_deg.to_radians();
                let (cs, sn) = (rad.cos(), rad.sin());
                for chunk in verts.as_chunks_mut::<3>().0 {
                    let x = chunk[0] as f64;
                    let z = chunk[2] as f64;
                    chunk[0] = (x * cs - z * sn) as f32;
                    chunk[2] = (x * sn + z * cs) as f32;
                }
            }
            (verts, indices)
        };

        let spec = BakeSpec { long: 184, ..BakeSpec::default() };
        let (v0, i0) = build_mesh(false, 0.0);
        let (_, _, _, _, yaw0, _, _) = pose_and_fit(&v0, &i0, &spec).expect("pose uneven mesh");
        assert!(
            yaw0.abs() <= 0.05,
            "mirror-symmetric mesh with uneven triangle density must pose within 0.05 deg of 0, got {yaw0:.4} deg"
        );

        let (v1, i1) = build_mesh(true, 0.0);
        let (_, _, _, _, yaw1, _, _) = pose_and_fit(&v1, &i1, &spec).expect("pose recut mesh");
        assert!(
            yaw1.abs() <= 0.05 && (yaw1 - yaw0).abs() <= 0.05,
            "re-cutting a few percent of triangles must stay within 0.05 deg of 0 and prior yaw: yaw0={yaw0:.4}, yaw1={yaw1:.4}"
        );

        // Also verify non-zero yaw recovery on both X-longitudinal (+4.25°) and Z-longitudinal (90° - 1.35°).
        let (v_rot, i_rot) = build_mesh(false, 4.25);
        let (_, _, _, _, yaw_rot, _, _) = pose_and_fit(&v_rot, &i_rot, &spec).expect("pose +4.25 deg");
        assert!(
            (yaw_rot - 4.25).abs() <= 0.05,
            "expected recovered yaw ~4.25 deg, got {yaw_rot:.4} deg"
        );

        let (v_z, i_z) = build_mesh(false, 90.0 - 1.35);
        let (_, _, _, _, yaw_z, _, _) = pose_and_fit(&v_z, &i_z, &spec).expect("pose Z-long -1.35 deg");
        assert!(
            (yaw_z - (-1.35)).abs() <= 0.05,
            "expected recovered yaw ~-1.35 deg on Z-longitudinal mesh, got {yaw_z:.4} deg"
        );
    }
}
