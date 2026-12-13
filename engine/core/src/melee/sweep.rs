//! Continuous collision detection (swept capsule/AABB TOI), material thresholds, and voxel traversal.

use crate::kinds::{EARTH, GLASS, GRASS, LEAVES, PLASTER, ROOFING, SAND, WOOD};
use crate::tree::Kind;
use super::math::*;
use super::types::TargetKind;

// ── Continuous Collision Detection Geometry ──────────────────────────────────

#[derive(Debug, Clone, Copy)]
pub(super) struct SweepHit {
    pub(super) t: f32,
    pub(super) s_a: f32,
    pub(super) s_b: f32,
    pub(super) pos: V,
    /// Unit normal pointing from B (surface/other) toward A (weapon).
    pub(super) normal: V,
    pub(super) penetration: f32,
}

#[inline]
pub(super) fn aabb_overlap(a_lo: V, a_hi: V, b_lo: V, b_hi: V) -> bool {
    a_lo[0] <= b_hi[0]
        && a_hi[0] >= b_lo[0]
        && a_lo[1] <= b_hi[1]
        && a_hi[1] >= b_lo[1]
        && a_lo[2] <= b_hi[2]
        && a_hi[2] >= b_lo[2]
}

#[inline]
pub(super) fn quad_swept_aabb(a0_p: V, a1_p: V, a0_c: V, a1_c: V, radius: f32) -> (V, V) {
    let lo = [
        a0_p[0].min(a1_p[0]).min(a0_c[0]).min(a1_c[0]) - radius,
        a0_p[1].min(a1_p[1]).min(a0_c[1]).min(a1_c[1]) - radius,
        a0_p[2].min(a1_p[2]).min(a0_c[2]).min(a1_c[2]) - radius,
    ];
    let hi = [
        a0_p[0].max(a1_p[0]).max(a0_c[0]).max(a1_c[0]) + radius,
        a0_p[1].max(a1_p[1]).max(a0_c[1]).max(a1_c[1]) + radius,
        a0_p[2].max(a1_p[2]).max(a0_c[2]).max(a1_c[2]) + radius,
    ];
    (lo, hi)
}

/// Exact closest points between two 3D line segments `[p1, q1]` and `[p2, q2]` (Ericson §5.1.9).
/// Returns `(dist_sq, s, t, c1, c2)`.
#[inline]
pub(super) fn closest_points_segments(p1: V, q1: V, p2: V, q2: V) -> (f32, f32, f32, V, V) {
    let d1 = sub(q1, p1);
    let d2 = sub(q2, p2);
    let r = sub(p1, p2);
    let a = dot(d1, d1);
    let e = dot(d2, d2);
    let f = dot(d2, r);
    const EPS: f32 = 1e-10;

    let (s, t) = if a <= EPS && e <= EPS {
        (0.0, 0.0)
    } else if a <= EPS {
        (0.0, (f / e).clamp(0.0, 1.0))
    } else {
        let c = dot(d1, r);
        if e <= EPS {
            ((-c / a).clamp(0.0, 1.0), 0.0)
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            let mut s = if denom > EPS * a * e {
                ((b * f - c * e) / denom).clamp(0.0, 1.0)
            } else {
                // Parallel or antiparallel segments: pick the midpoint of their overlap interval
                // so blade-vs-blade contact occurs at mid-blade rather than arbitrarily at the pommel.
                let inv_a = a.recip();
                let s_p2 = dot(sub(p2, p1), d1) * inv_a;
                let s_q2 = dot(sub(q2, p1), d1) * inv_a;
                let s_lo = s_p2.min(s_q2).clamp(0.0, 1.0);
                let s_hi = s_p2.max(s_q2).clamp(0.0, 1.0);
                0.5 * (s_lo + s_hi)
            };
            let mut t = (b * s + f) / e;
            if t < 0.0 {
                t = 0.0;
                s = (-c / a).clamp(0.0, 1.0);
            } else if t > 1.0 {
                t = 1.0;
                s = ((b - c) / a).clamp(0.0, 1.0);
            }
            (s, t)
        }
    };

    let c1 = add(p1, scale(d1, s));
    let c2 = add(p2, scale(d2, t));
    (len_sq(sub(c1, c2)), s, t, c1, c2)
}

#[inline]
pub(super) fn clamp_point_aabb(p: V, lo: V, hi: V) -> V {
    [
        p[0].clamp(lo[0], hi[0]),
        p[1].clamp(lo[1], hi[1]),
        p[2].clamp(lo[2], hi[2]),
    ]
}

/// Exact distance & closest points between 3D line segment `[a0, a1]` and AABB `[lo, hi]`.
///
/// Minimizes the piecewise-quadratic convex function `dist_sq(a0 + s*d, [lo, hi])` across
/// all axis-slab breakpoints in `[0, 1]`. Returns `(dist_sq, s_best, p_seg, p_box, normal)`.
pub(super) fn closest_segment_aabb(a0: V, a1: V, lo: V, hi: V) -> (f32, f32, V, V, V) {
    let d = sub(a1, a0);
    let mut cuts = [0.0f32; 8];
    cuts[0] = 0.0;
    cuts[1] = 1.0;
    let mut n_cuts = 2usize;

    for i in 0..3 {
        if d[i].abs() > 1e-8 {
            let inv = 1.0 / d[i];
            let t0 = (lo[i] - a0[i]) * inv;
            if t0 > 0.0 && t0 < 1.0 {
                cuts[n_cuts] = t0;
                n_cuts += 1;
            }
            let t1 = (hi[i] - a0[i]) * inv;
            if t1 > 0.0 && t1 < 1.0 {
                cuts[n_cuts] = t1;
                n_cuts += 1;
            }
        }
    }

    // Insertion sort tiny array (<= 8 elements).
    for i in 1..n_cuts {
        let key = cuts[i];
        let mut j = i;
        while j > 0 && cuts[j - 1] > key {
            cuts[j] = cuts[j - 1];
            j -= 1;
        }
        cuts[j] = key;
    }

    let mut best_d2 = f32::INFINITY;
    let mut best_s = 0.0f32;
    let mut best_p_seg = a0;
    let mut best_p_box = clamp_point_aabb(a0, lo, hi);

    for k in 0..n_cuts - 1 {
        let s0 = cuts[k];
        let s1 = cuts[k + 1];
        if s1 - s0 < 1e-9 {
            continue;
        }
        let sm = 0.5 * (s0 + s1);
        let pm = add(a0, scale(d, sm));
        // On (s0, s1), each axis stays strictly below lo, inside [lo, hi], or above hi.
        let mut c2 = 0.0f32;
        let mut c1 = 0.0f32;
        for i in 0..3 {
            if pm[i] < lo[i] {
                let diff = a0[i] - lo[i];
                c2 += d[i] * d[i];
                c1 += 2.0 * d[i] * diff;
            } else if pm[i] > hi[i] {
                let diff = a0[i] - hi[i];
                c2 += d[i] * d[i];
                c1 += 2.0 * d[i] * diff;
            }
        }
        let s_cand = if c2 > 1e-12 {
            (-0.5 * c1 / c2).clamp(s0, s1)
        } else {
            sm
        };
        let p_seg = add(a0, scale(d, s_cand));
        let p_box = clamp_point_aabb(p_seg, lo, hi);
        let d2 = len_sq(sub(p_seg, p_box));
        if d2 < best_d2 {
            best_d2 = d2;
            best_s = s_cand;
            best_p_seg = p_seg;
            best_p_box = p_box;
            if best_d2 == 0.0 {
                break;
            }
        }
    }

    // Also test endpoints explicitly when segment is degenerate.
    if best_d2.is_infinite() {
        best_p_seg = a0;
        best_p_box = clamp_point_aabb(a0, lo, hi);
        best_d2 = len_sq(sub(best_p_seg, best_p_box));
    }

    let normal = if best_d2 > 1e-10 {
        scale(sub(best_p_seg, best_p_box), best_d2.sqrt().recip())
    } else {
        // Point lies inside the AABB: pick nearest face normal pointing outward.
        let mut min_pen = f32::INFINITY;
        let mut n = [0.0, 1.0, 0.0];
        for i in 0..3 {
            let d_lo = (best_p_seg[i] - lo[i]).abs();
            if d_lo < min_pen {
                min_pen = d_lo;
                n = [0.0; 3];
                n[i] = -1.0;
            }
            let d_hi = (hi[i] - best_p_seg[i]).abs();
            if d_hi < min_pen {
                min_pen = d_hi;
                n = [0.0; 3];
                n[i] = 1.0;
            }
        }
        n
    };

    (best_d2, best_s, best_p_seg, best_p_box, normal)
}

/// Exact Lipschitz-bounded continuous collision detection between two swept capsules.
#[inline]
#[allow(clippy::too_many_arguments)]
pub(super) fn swept_capsule_capsule_toi(
    a0_p: V,
    a1_p: V,
    a0_c: V,
    a1_c: V,
    r_a: f32,
    b0_p: V,
    b1_p: V,
    b0_c: V,
    b1_c: V,
    r_b: f32,
) -> Option<SweepHit> {
    let r_sum = r_a + r_b;
    let r_sum_sq = r_sum * r_sum;

    let (d2_0, sa_0, sb_0, pa_0, pb_0) = closest_points_segments(a0_p, a1_p, b0_p, b1_p);
    let prev_sep_vec = sub(pa_0, pb_0);

    if d2_0 <= r_sum_sq {
        let dist = d2_0.sqrt();
        let normal = if dist > 1e-5 {
            scale(prev_sep_vec, dist.recip())
        } else {
            let da0 = sub(a0_c, a0_p);
            let da1 = sub(a1_c, a1_p);
            let db0 = sub(b0_c, b0_p);
            let db1 = sub(b1_c, b1_p);
            let fallback_rel = sub(lerp3(da0, da1, sa_0), lerp3(db0, db1, sb_0));
            if len_sq(fallback_rel) > 1e-10 {
                scale(unit_or(fallback_rel, [0.0, 1.0, 0.0]), -1.0)
            } else {
                unit_or(cross(sub(a1_c, a0_c), sub(b1_c, b0_c)), [0.0, 1.0, 0.0])
            }
        };
        let pos = add(pb_0, scale(normal, r_b + 0.5 * (dist - r_sum)));
        return Some(SweepHit {
            t: 0.0,
            s_a: sa_0,
            s_b: sb_0,
            pos,
            normal,
            penetration: (r_sum - dist).max(0.0),
        });
    }

    let da0 = sub(a0_c, a0_p);
    let da1 = sub(a1_c, a1_p);
    let db0 = sub(b0_c, b0_p);
    let db1 = sub(b1_c, b1_p);

    let build_hit = |t: f32, d2: f32, s_a: f32, s_b: f32, p_a: V, p_b: V| -> SweepHit {
        let dist = d2.sqrt();
        let normal = if dist > 1e-5 {
            scale(sub(p_a, p_b), dist.recip())
        } else if d2_0 > 1e-10 {
            unit_or(prev_sep_vec, [0.0, 1.0, 0.0])
        } else {
            let fallback_rel = sub(lerp3(da0, da1, s_a), lerp3(db0, db1, s_b));
            if len_sq(fallback_rel) > 1e-10 {
                scale(unit_or(fallback_rel, [0.0, 1.0, 0.0]), -1.0)
            } else {
                unit_or(cross(sub(a1_c, a0_c), sub(b1_c, b0_c)), [0.0, 1.0, 0.0])
            }
        };
        let pos = add(p_b, scale(normal, r_b + 0.5 * (dist - r_sum)));
        SweepHit {
            t,
            s_a,
            s_b,
            pos,
            normal,
            penetration: (r_sum - dist).max(0.0),
        }
    };

    // Exact separating-hyperplane early-out at t = 0:
    // Because pa_0, pb_0 are closest points of two convex segments, `sep_n = unit(pa_0 - pb_0)`
    // separates them by `dist_0`. Any motion along `sep_n` closes by at most `close_n`.
    let dist_0 = d2_0.sqrt();
    let sep_0 = dist_0 - r_sum;
    if dist_0 > 1e-6 {
        let sep_n = scale(prev_sep_vec, dist_0.recip());
        let a_min_n = dot(da0, sep_n).min(dot(da1, sep_n));
        let b_max_n = dot(db0, sep_n).max(dot(db1, sep_n));
        let close_n = b_max_n - a_min_n;
        if close_n <= sep_0 {
            return None;
        }
    }

    // Exact global Lipschitz bound on d/dt |P_A(s_a, t) - P_B(s_b, t)| over [0, 1]^2.
    let l_bound_sq = len_sq(sub(da0, db0))
        .max(len_sq(sub(da0, db1)))
        .max(len_sq(sub(da1, db0)))
        .max(len_sq(sub(da1, db1)));
    if l_bound_sq <= 1e-14 {
        return None;
    }
    let l_bound = l_bound_sq.sqrt();
    if sep_0 > l_bound {
        return None;
    }

    let eval = |t: f32| {
        let a0 = lerp3(a0_p, a0_c, t);
        let a1 = lerp3(a1_p, a1_c, t);
        let b0 = lerp3(b0_p, b0_c, t);
        let b1 = lerp3(b1_p, b1_c, t);
        closest_points_segments(a0, a1, b0, b1)
    };

    // Safe step floor (0.25 * r_sum / L) cannot tunnel across a crossing of width 2 * r_sum / L.
    let min_step = (0.25 * r_sum / l_bound).clamp(1e-4, 0.25);
    let mut t_prev = 0.0f32;
    let mut sep = sep_0;

    for _ in 0..64 {
        let step = (sep / l_bound).max(min_step);
        let t_next = (t_prev + step).min(1.0);
        let (d2, s_a, s_b, p_a, p_b) = eval(t_next);
        if d2 <= r_sum_sq {
            // Bisect [t_prev, t_next] for accurate TOI and surface normal.
            let mut lo = t_prev;
            let mut hi = t_next;
            let mut best = (hi, d2, s_a, s_b, p_a, p_b);
            for _ in 0..4 {
                let mid = 0.5 * (lo + hi);
                let (md2, msa, msb, mpa, mpb) = eval(mid);
                if md2 <= r_sum_sq {
                    hi = mid;
                    best = (mid, md2, msa, msb, mpa, mpb);
                } else {
                    lo = mid;
                }
            }
            return Some(build_hit(best.0, best.1, best.2, best.3, best.4, best.5));
        }
        if t_next >= 1.0 {
            return None;
        }
        t_prev = t_next;
        sep = d2.sqrt() - r_sum;
        if sep > l_bound * (1.0 - t_prev) {
            return None;
        }
    }

    let (d2_1, sa_1, sb_1, pa_1, pb_1) = eval(1.0);
    if d2_1 <= r_sum_sq {
        return Some(build_hit(1.0, d2_1, sa_1, sb_1, pa_1, pb_1));
    }
    None
}

/// Exact Lipschitz-bounded continuous collision detection between a swept capsule and a swept AABB.
#[inline]
#[allow(clippy::too_many_arguments)]
pub(super) fn swept_capsule_aabb_toi(
    a0_p: V,
    a1_p: V,
    a0_c: V,
    a1_c: V,
    r_a: f32,
    c_p: V,
    c_c: V,
    half_ext: V,
) -> Option<SweepHit> {
    let r_sq = r_a * r_a;
    let da0 = sub(a0_c, a0_p);
    let da1 = sub(a1_c, a1_p);
    let dc = sub(c_c, c_p);
    let l_bound = len_sq(sub(da0, dc)).max(len_sq(sub(da1, dc))).sqrt();

    let eval = |t: f32| {
        let a0 = lerp3(a0_p, a0_c, t);
        let a1 = lerp3(a1_p, a1_c, t);
        let c = lerp3(c_p, c_c, t);
        closest_segment_aabb(a0, a1, sub(c, half_ext), add(c, half_ext))
    };

    let build_hit = |t: f32, d2: f32, s: f32, _p_seg: V, p_box: V, n_box: V| -> SweepHit {
        let dist = d2.sqrt();
        let rel_sweep = sub(lerp3(da0, da1, s), dc);
        let normal = if dist > 1e-5 {
            n_box
        } else if len_sq(rel_sweep) > 1e-10 {
            // Prefer opposing entry motion if deeply penetrating.
            if dot(n_box, rel_sweep) <= 0.0 {
                n_box
            } else {
                scale(unit_or(rel_sweep, n_box), -1.0)
            }
        } else {
            n_box
        };
        SweepHit {
            t,
            s_a: s,
            s_b: 0.0,
            pos: p_box,
            normal,
            penetration: (r_a - dist).max(0.0),
        }
    };

    let (d2_0, s0, ps0, pb0, n0) = eval(0.0);
    if d2_0 <= r_sq {
        return Some(build_hit(0.0, d2_0, s0, ps0, pb0, n0));
    }
    if l_bound <= 1e-7 {
        return None;
    }
    let max_reach = r_a + l_bound;
    if d2_0 > max_reach * max_reach {
        return None;
    }

    // Half-thickness of the AABB + capsule radius bounds the crossing width.
    let min_half = half_ext[0].min(half_ext[1]).min(half_ext[2]);
    let width_ref = (r_a + min_half).max(0.1);
    let min_step = (0.25 * width_ref / l_bound).clamp(1e-4, 0.25);
    let mut t_prev = 0.0f32;
    let mut sep = d2_0.sqrt() - r_a;

    for _ in 0..64 {
        let step = (sep / l_bound).max(min_step);
        let t_next = (t_prev + step).min(1.0);
        let (d2, s, ps, pb, n) = eval(t_next);
        if d2 <= r_sq {
            let mut lo = t_prev;
            let mut hi = t_next;
            let mut best = (hi, d2, s, ps, pb, n);
            for _ in 0..6 {
                let mid = 0.5 * (lo + hi);
                let (md2, ms, mps, mpb, mn) = eval(mid);
                if md2 <= r_sq {
                    hi = mid;
                    best = (mid, md2, ms, mps, mpb, mn);
                } else {
                    lo = mid;
                }
            }
            return Some(build_hit(best.0, best.1, best.2, best.3, best.4, best.5));
        }
        if t_next >= 1.0 {
            return None;
        }
        t_prev = t_next;
        sep = d2.sqrt() - r_a;
        if sep > l_bound * (1.0 - t_prev) {
            return None;
        }
    }

    let (d2_1, s1, ps1, pb1, n1) = eval(1.0);
    if d2_1 <= r_sq {
        return Some(build_hit(1.0, d2_1, s1, ps1, pb1, n1));
    }
    None
}

// ── Material Helpers ─────────────────────────────────────────────────────────

#[inline]
pub(super) fn is_penetrable(mat: u8, target_kind: TargetKind) -> bool {
    target_kind == TargetKind::Ragdoll
        || matches!(mat, WOOD | PLASTER | EARTH | SAND | GRASS | LEAVES)
}

#[inline]
pub(super) fn stab_speed_threshold(mat: u8, target_kind: TargetKind) -> f32 {
    if target_kind == TargetKind::Ragdoll {
        return 14.0;
    }
    match mat {
        LEAVES => 12.0,
        EARTH | SAND | GRASS | PLASTER => 20.0,
        WOOD => 28.0,
        _ => f32::INFINITY,
    }
}

#[inline]
pub(super) fn stab_friction(mat: u8, target_kind: TargetKind) -> f32 {
    if target_kind == TargetKind::Ragdoll {
        return 340.0;
    }
    match mat {
        LEAVES => 180.0,
        EARTH | SAND | GRASS => 480.0,
        PLASTER => 520.0,
        WOOD => 950.0,
        _ => 1200.0,
    }
}

#[inline]
pub(super) fn slice_speed_threshold(mat: u8, target_kind: TargetKind) -> f32 {
    if target_kind == TargetKind::Ragdoll {
        return 32.0;
    }
    match mat {
        LEAVES | GRASS => 18.0,
        GLASS | PLASTER | EARTH | SAND => 38.0,
        WOOD | ROOFING => 62.0,
        _ => f32::INFINITY,
    }
}

#[inline]
pub(super) fn crush_metric(v_in: f32, weapon_mass: f32) -> f32 {
    v_in * (weapon_mass / 1.5).max(0.25).sqrt()
}

// ── Reusable Zero-Alloc Scratch Buffers ──────────────────────────────────────

pub(super) struct VisitedCells {
    keys: [[i32; 3]; VISITED_CAP],
    gen_slots: [u32; VISITED_CAP],
    overflow: Vec<[i32; 3]>,
    gen_id: u32,
}

impl VisitedCells {
    pub(super) fn new() -> Self {
        Self {
            keys: [[0; 3]; VISITED_CAP],
            gen_slots: [0; VISITED_CAP],
            overflow: Vec::new(),
            gen_id: 1,
        }
    }

    #[inline]
    pub(super) fn begin(&mut self) {
        self.gen_id = self.gen_id.wrapping_add(1);
        if self.gen_id == 0 {
            self.gen_slots.fill(0);
            self.gen_id = 1;
        }
        self.overflow.clear();
    }

    /// Inserts `cell` into the current substep visited set; returns `true` if newly seen.
    #[inline]
    pub(super) fn mark(&mut self, cell: [i32; 3]) -> bool {
        let mut h = (cell[0] as u32).wrapping_mul(73_856_093)
            ^ (cell[1] as u32).wrapping_mul(19_349_663)
            ^ (cell[2] as u32).wrapping_mul(83_492_791);
        h ^= h >> 13;
        let start = (h as usize) & VISITED_MASK;
        let g = self.gen_id;
        for probe in 0..16 {
            let idx = (start + probe) & VISITED_MASK;
            if self.gen_slots[idx] != g {
                self.gen_slots[idx] = g;
                self.keys[idx] = cell;
                return true;
            }
            if self.keys[idx] == cell {
                return false;
            }
        }
        if self.overflow.contains(&cell) {
            return false;
        }
        self.overflow.push(cell);
        true
    }
}

pub(super) struct MeleeScratch {
    pub(super) visited: VisitedCells,
    pub(super) swept_aabbs: Vec<(V, V)>,
    pub(super) swept_caps: Vec<(V, V, V, V, f32, f32)>,
    pub(super) target_prev: Vec<V>,
    pub(super) target_aabbs: Vec<(V, V)>,
    pub(super) carved_cells: Vec<([i32; 3], Kind)>,
    pub(super) heat_cells: Vec<([i32; 3], u8)>,
    pub(super) ignite_cells: Vec<[i32; 3]>,
}

impl MeleeScratch {
    pub(super) fn new() -> Self {
        Self {
            visited: VisitedCells::new(),
            swept_aabbs: Vec::new(),
            swept_caps: Vec::new(),
            target_prev: Vec::new(),
            target_aabbs: Vec::new(),
            carved_cells: Vec::new(),
            heat_cells: Vec::new(),
            ignite_cells: Vec::new(),
        }
    }
}

/// Visits unique SOLID integer voxel cells (`kind_at(cell) != 0`) intersected by the swept blade
/// quad `[a0_p, a1_p] -> [a0_c, a1_c]` expanded by `radius`, invoking `visit(cell, kind, t_slice)`.
///
/// Uses branchless uniform sub-cell stepping (`<= 0.78` cells along the blade, `<= 0.80` cells
/// across sweep slices) so open-air queries execute in ~1-2 ns per step with zero allocations.
/// When `full_kerf` is true (active plasma lightsaber), any solid hit also expands to adjacent
/// cells within `radius` to produce a continuous 1–2 cell kerf.
#[inline]
#[allow(clippy::too_many_arguments)]
pub(super) fn for_each_swept_solid_voxel<F>(
    visited: &mut VisitedCells,
    a0_p: V,
    a1_p: V,
    a0_c: V,
    a1_c: V,
    radius: f32,
    full_kerf: bool,
    kind_at: &mut F,
    mut visit: impl FnMut([i32; 3], Kind, f32),
) where
    F: FnMut([i32; 3]) -> Kind,
{
    let mut began = false;
    let d0 = sub(a0_c, a0_p);
    let d1 = sub(a1_c, a1_p);
    let d_sweep_sq = len_sq(d0).max(len_sq(d1));

    let mut emit_solid = |cell: [i32; 3], k: Kind, t: f32| {
        if !began {
            visited.begin();
            began = true;
        }
        if visited.mark(cell) {
            visit(cell, k, t);
        }
    };

    // Thin blades (Knife, Longsword, BattleAxe, Lightsaber): branchless leading-edge stepping.
    if radius <= 0.55 {
        let step_max = if full_kerf { 0.55 } else { 0.80 };
        let nt = if d_sweep_sq <= step_max * step_max {
            1usize
        } else {
            (d_sweep_sq.sqrt() / step_max).ceil().clamp(1.0, 20.0) as usize
        };
        let sweep_mid = add(d0, d1);
        let lead = if len_sq(sweep_mid) > 1e-10 {
            scale(unit_or(sweep_mid, [0.0, 0.0, 0.0]), radius * 0.85)
        } else {
            [0.0; 3]
        };
        let margin = radius.min(0.49);
        for slice in 1..=nt {
            let (t, p0, p1) = if nt == 1 {
                (1.0, add(a0_c, lead), add(a1_c, lead))
            } else {
                let t = slice as f32 / nt as f32;
                (t, add(lerp3(a0_p, a0_c, t), lead), add(lerp3(a1_p, a1_c, t), lead))
            };
            if full_kerf {
                sample_segment_branchless(p0, p1, 0.85, |pt, cell| {
                    let k = kind_at(cell);
                    if k != 0 {
                        emit_solid(cell, k, t);
                        let fx = pt[0] - cell[0] as f32;
                        let fy = pt[1] - cell[1] as f32;
                        let fz = pt[2] - cell[2] as f32;
                        if fx < margin {
                            let nb = [cell[0] - 1, cell[1], cell[2]];
                            let nk = kind_at(nb);
                            if nk != 0 {
                                emit_solid(nb, nk, t);
                            }
                        } else if fx > 1.0 - margin {
                            let nb = [cell[0] + 1, cell[1], cell[2]];
                            let nk = kind_at(nb);
                            if nk != 0 {
                                emit_solid(nb, nk, t);
                            }
                        }
                        if fy < margin {
                            let nb = [cell[0], cell[1] - 1, cell[2]];
                            let nk = kind_at(nb);
                            if nk != 0 {
                                emit_solid(nb, nk, t);
                            }
                        } else if fy > 1.0 - margin {
                            let nb = [cell[0], cell[1] + 1, cell[2]];
                            let nk = kind_at(nb);
                            if nk != 0 {
                                emit_solid(nb, nk, t);
                            }
                        }
                        if fz < margin {
                            let nb = [cell[0], cell[1], cell[2] - 1];
                            let nk = kind_at(nb);
                            if nk != 0 {
                                emit_solid(nb, nk, t);
                            }
                        } else if fz > 1.0 - margin {
                            let nb = [cell[0], cell[1], cell[2] + 1];
                            let nk = kind_at(nb);
                            if nk != 0 {
                                emit_solid(nb, nk, t);
                            }
                        }
                    }
                });
            } else {
                sample_segment_branchless(p0, p1, 0.96, |_, cell| {
                    let k = kind_at(cell);
                    if k != 0 {
                        emit_solid(cell, k, t);
                    }
                });
            }
        }
        return;
    }

    // Thick blunt / shield capsules (Fist, Sledgehammer, Shield): compact leading-hemisphere +
    // centerline rib bundle covering outer reach without scanning hundreds of interior cells.
    let step_max = radius.max(0.95);
    let nt = if d_sweep_sq <= step_max * step_max {
        1usize
    } else {
        (d_sweep_sq.sqrt() / step_max).ceil().clamp(1.0, 10.0) as usize
    };
    let sweep_mid = add(d0, d1);
    let has_sweep = len_sq(sweep_mid) > 1e-8;
    for slice in 1..=nt {
        let (t, p0, p1) = if nt == 1 {
            (1.0, a0_c, a1_c)
        } else {
            let t = slice as f32 / nt as f32;
            (t, lerp3(a0_p, a0_c, t), lerp3(a1_p, a1_c, t))
        };
        let seg = sub(p1, p0);
        let axis = unit_or(seg, [0.0, 1.0, 0.0]);
        let cap0 = sub(p0, scale(axis, radius));
        let cap1 = add(p1, scale(axis, radius));
        sample_segment_branchless(cap0, cap1, 0.98, |_, cell| {
            let k = kind_at(cell);
            if k != 0 {
                emit_solid(cell, k, t);
            }
        });

        let u = if has_sweep {
            let perp = sub(sweep_mid, scale(axis, dot(sweep_mid, axis)));
            if len_sq(perp) > 1e-8 {
                unit_or(perp, [1.0, 0.0, 0.0])
            } else {
                let ref_v = if axis[1].abs() < 0.9 { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
                unit_or(cross(axis, ref_v), [1.0, 0.0, 0.0])
            }
        } else {
            let ref_v = if axis[1].abs() < 0.9 { [0.0, 1.0, 0.0] } else { [1.0, 0.0, 0.0] };
            unit_or(cross(axis, ref_v), [1.0, 0.0, 0.0])
        };
        let ur = scale(u, radius);
        sample_segment_branchless(add(p0, ur), add(p1, ur), 0.98, |_, cell| {
            let k = kind_at(cell);
            if k != 0 {
                emit_solid(cell, k, t);
            }
        });
        if !has_sweep {
            let vr = scale(cross(axis, u), radius);
            for (r0, r1) in [
                (sub(p0, ur), sub(p1, ur)),
                (add(p0, vr), add(p1, vr)),
                (sub(p0, vr), sub(p1, vr)),
            ] {
                sample_segment_branchless(r0, r1, 0.98, |_, cell| {
                    let k = kind_at(cell);
                    if k != 0 {
                        emit_solid(cell, k, t);
                    }
                });
            }
        }
    }
}

/// Branchless uniform sub-cell stepper along `[p0, p1]` (`<= max_step` per sample).
#[inline]
pub(super) fn sample_segment_branchless(
    p0: V,
    p1: V,
    max_step: f32,
    mut emit: impl FnMut(V, [i32; 3]),
) {
    let d = sub(p1, p0);
    let max_comp = d[0].abs().max(d[1].abs()).max(d[2].abs());
    let steps = (max_comp / max_step).ceil() as usize;
    if steps == 0 {
        emit(
            p0,
            [p0[0].floor() as i32, p0[1].floor() as i32, p0[2].floor() as i32],
        );
        return;
    }
    let inv = (steps as f32).recip();
    let step = scale(d, inv);
    let mut pt = p0;
    for _ in 0..=steps {
        let cell = [
            pt[0].floor() as i32,
            pt[1].floor() as i32,
            pt[2].floor() as i32,
        ];
        emit(pt, cell);
        pt[0] += step[0];
        pt[1] += step[1];
        pt[2] += step[2];
    }
}

