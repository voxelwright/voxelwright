use super::super::*;
use crate::simd::{
    ContactBatch4, F32x4, SolverVel, WorldContactBatch4,
    solve_world_contact_batch_4,
};

/// Precomputes a touch's normal velocity target once per substep (hoisted out of `vel_iters`, #1496).
#[inline]
pub(super) fn touch_target_n(t: &Touch, st: &SubTouch, rebound: f32, h_sub: f32, last_substep: bool) -> f32 {
    let is_spec = st.sep > 0.0 && (st.speculative || st.sep > 0.01);
    if is_spec {
        let spec_target = -st.sep / h_sub;
        // Only fire restitution on a speculative contact once within `CONTACT_SLOP` (5 mm) of the surface;
        // at larger gaps strictly glide to the surface (`spec_target`) so bodies never bounce in mid-air.
        if rebound > 0.0 && last_substep && st.sep <= CONTACT_SLOP && t.closing < spec_target {
            rebound.max(spec_target)
        } else {
            spec_target
        }
    } else {
        rebound
    }
}

/// Fast L1-resident single-touch TGS-Soft solve operating on 32-byte `SolverVel` + precomputed `inv_w`
/// and `target` (zero inner-loop divisions, zero `Box<Live>` pointer chases, #1496).
#[inline]
pub(super) fn push_touch_vel_fast(
    vels: &mut [SolverVel],
    t: &Touch,
    st: &mut SubTouch,
    way: &Way,
    inv_w: &[f32; 3],
    rub: f32,
    target: f32,
) -> f32 {
    let (a, b) = (t.a, t.b);
    let (ds, weights, spins_a, spins_b) = way;
    let va_s = vels[a];
    let mut vrel = add(va_s.vel(), cross(va_s.spin(), t.ra));
    if b != NONE {
        let vb_s = vels[b];
        vrel = sub(vrel, add(vb_s.vel(), cross(vb_s.spin(), t.rb)));
    }
    let vn = dot(vrel, ds[0]);
    let was = st.sub_jn;
    let now = if inv_w[0] > 0.0 {
        let raw = was - (vn - target) * inv_w[0];
        if raw.is_finite() { raw.max(0.0) } else { was }
    } else {
        was
    };
    st.sub_jn = now;
    let djn = now - was;
    if djn != 0.0 {
        let va = &mut vels[a];
        let dma = djn * va.inv_mass;
        va.vx += ds[0][0] * dma;
        va.vy += ds[0][1] * dma;
        va.vz += ds[0][2] * dma;
        va.wx += spins_a[0][0] * djn;
        va.wy += spins_a[0][1] * djn;
        va.wz += spins_a[0][2] * djn;
        if b != NONE {
            let vb = &mut vels[b];
            let dmb = djn * vb.inv_mass;
            vb.vx -= ds[0][0] * dmb;
            vb.vy -= ds[0][1] * dmb;
            vb.vz -= ds[0][2] * dmb;
            vb.wx -= spins_b[0][0] * djn;
            vb.wy -= spins_b[0][1] * djn;
            vb.wz -= spins_b[0][2] * djn;
        }
    }
    // Coulomb circle friction bounded by `rub * now` (isotropic, rigid-bodies Rule 9).
    let va_s = vels[a];
    let mut sliding = add(va_s.vel(), cross(va_s.spin(), t.ra));
    if b != NONE {
        let vb_s = vels[b];
        sliding = sub(sliding, add(vb_s.vel(), cross(vb_s.spin(), t.rb)));
    }
    let most = rub * now;
    let rubbed = st.sub_jt;
    let mut next = [
        if inv_w[1] > 0.0 { rubbed[0] - dot(sliding, ds[1]) * inv_w[1] } else { rubbed[0] },
        if inv_w[2] > 0.0 { rubbed[1] - dot(sliding, ds[2]) * inv_w[2] } else { rubbed[1] },
    ];
    if !next[0].is_finite() || !next[1].is_finite() {
        next = rubbed;
    }
    let long = (next[0] * next[0] + next[1] * next[1]).sqrt();
    if long > most {
        let k = if long > 0.0 { most / long } else { 0.0 };
        next = [next[0] * k, next[1] * k];
    }
    st.sub_jt = next;
    let djt0 = next[0] - rubbed[0];
    let djt1 = next[1] - rubbed[1];
    if djt0 != 0.0 || djt1 != 0.0 {
        let va = &mut vels[a];
        let m0 = djt0 * va.inv_mass;
        let m1 = djt1 * va.inv_mass;
        va.vx = (va.vx + ds[1][0] * m0) + ds[2][0] * m1;
        va.vy = (va.vy + ds[1][1] * m0) + ds[2][1] * m1;
        va.vz = (va.vz + ds[1][2] * m0) + ds[2][2] * m1;
        va.wx = (va.wx + spins_a[1][0] * djt0) + spins_a[2][0] * djt1;
        va.wy = (va.wy + spins_a[1][1] * djt0) + spins_a[2][1] * djt1;
        va.wz = (va.wz + spins_a[1][2] * djt0) + spins_a[2][2] * djt1;
        if b != NONE {
            let vb = &mut vels[b];
            let m0 = djt0 * vb.inv_mass;
            let m1 = djt1 * vb.inv_mass;
            vb.vx = (vb.vx - ds[1][0] * m0) - ds[2][0] * m1;
            vb.vy = (vb.vy - ds[1][1] * m0) - ds[2][1] * m1;
            vb.vz = (vb.vz - ds[1][2] * m0) - ds[2][2] * m1;
            vb.wx = (vb.wx - spins_b[1][0] * djt0) - spins_b[2][0] * djt1;
            vb.wy = (vb.wy - spins_b[1][1] * djt0) - spins_b[2][1] * djt1;
            vb.wz = (vb.wz - spins_b[1][2] * djt0) - spins_b[2][2] * djt1;
        }
    }
    (djn.abs() * weights[0])
        .max(djt0.abs() * weights[1])
        .max(djt1.abs() * weights[2])
}

/// Packs 4 mutually-disjoint static-world contacts (`b == NONE`) into a compact `WorldContactBatch4`.
#[inline]
pub(super) fn pack_world_batch4(
    lanes: [usize; 4],
    touches: &[Touch],
    ways: &[Way],
    inv_weights: &[[f32; 3]],
    rubs: &[f32],
) -> WorldContactBatch4 {
    let (t0, t1, t2, t3) = (&touches[lanes[0]], &touches[lanes[1]], &touches[lanes[2]], &touches[lanes[3]]);
    let (w0, w1, w2, w3) = (&ways[lanes[0]], &ways[lanes[1]], &ways[lanes[2]], &ways[lanes[3]]);
    let (iw0, iw1, iw2, iw3) = (inv_weights[lanes[0]], inv_weights[lanes[1]], inv_weights[lanes[2]], inv_weights[lanes[3]]);
    let f4 = F32x4::from_array;
    let zero = F32x4::splat(0.0);
    WorldContactBatch4 {
        touch_idx: lanes,
        a_slot: [t0.a as u32, t1.a as u32, t2.a as u32, t3.a as u32],
        nx: f4([w0.0[0][0], w1.0[0][0], w2.0[0][0], w3.0[0][0]]),
        ny: f4([w0.0[0][1], w1.0[0][1], w2.0[0][1], w3.0[0][1]]),
        nz: f4([w0.0[0][2], w1.0[0][2], w2.0[0][2], w3.0[0][2]]),
        t1x: f4([w0.0[1][0], w1.0[1][0], w2.0[1][0], w3.0[1][0]]),
        t1y: f4([w0.0[1][1], w1.0[1][1], w2.0[1][1], w3.0[1][1]]),
        t1z: f4([w0.0[1][2], w1.0[1][2], w2.0[1][2], w3.0[1][2]]),
        t2x: f4([w0.0[2][0], w1.0[2][0], w2.0[2][0], w3.0[2][0]]),
        t2y: f4([w0.0[2][1], w1.0[2][1], w2.0[2][1], w3.0[2][1]]),
        t2z: f4([w0.0[2][2], w1.0[2][2], w2.0[2][2], w3.0[2][2]]),
        rax: f4([t0.ra[0], t1.ra[0], t2.ra[0], t3.ra[0]]),
        ray: f4([t0.ra[1], t1.ra[1], t2.ra[1], t3.ra[1]]),
        raz: f4([t0.ra[2], t1.ra[2], t2.ra[2], t3.ra[2]]),
        sa0x: f4([w0.2[0][0], w1.2[0][0], w2.2[0][0], w3.2[0][0]]),
        sa0y: f4([w0.2[0][1], w1.2[0][1], w2.2[0][1], w3.2[0][1]]),
        sa0z: f4([w0.2[0][2], w1.2[0][2], w2.2[0][2], w3.2[0][2]]),
        sa1x: f4([w0.2[1][0], w1.2[1][0], w2.2[1][0], w3.2[1][0]]),
        sa1y: f4([w0.2[1][1], w1.2[1][1], w2.2[1][1], w3.2[1][1]]),
        sa1z: f4([w0.2[1][2], w1.2[1][2], w2.2[1][2], w3.2[1][2]]),
        sa2x: f4([w0.2[2][0], w1.2[2][0], w2.2[2][0], w3.2[2][0]]),
        sa2y: f4([w0.2[2][1], w1.2[2][1], w2.2[2][1], w3.2[2][1]]),
        sa2z: f4([w0.2[2][2], w1.2[2][2], w2.2[2][2], w3.2[2][2]]),
        inv_w0: f4([iw0[0], iw1[0], iw2[0], iw3[0]]),
        inv_w1: f4([iw0[1], iw1[1], iw2[1], iw3[1]]),
        inv_w2: f4([iw0[2], iw1[2], iw2[2], iw3[2]]),
        w0: f4([w0.1[0], w1.1[0], w2.1[0], w3.1[0]]),
        w1: f4([w0.1[1], w1.1[1], w2.1[1], w3.1[1]]),
        w2: f4([w0.1[2], w1.1[2], w2.1[2], w3.1[2]]),
        rub: f4([rubs[lanes[0]], rubs[lanes[1]], rubs[lanes[2]], rubs[lanes[3]]]),
        target_n: zero,
        sub_jn: zero,
        sub_jt0: zero,
        sub_jt1: zero,
    }
}

/// Packs 4 mutually-disjoint dynamic body-body contacts (`b != NONE`) into a `ContactBatch4`.
#[inline]
pub(super) fn pack_contact_batch4(
    lanes: [usize; 4],
    touches: &[Touch],
    ways: &[Way],
    inv_weights: &[[f32; 3]],
    rubs: &[f32],
) -> ContactBatch4 {
    let (t0, t1, t2, t3) = (&touches[lanes[0]], &touches[lanes[1]], &touches[lanes[2]], &touches[lanes[3]]);
    let (w0, w1, w2, w3) = (&ways[lanes[0]], &ways[lanes[1]], &ways[lanes[2]], &ways[lanes[3]]);
    let (iw0, iw1, iw2, iw3) = (inv_weights[lanes[0]], inv_weights[lanes[1]], inv_weights[lanes[2]], inv_weights[lanes[3]]);
    let f4 = F32x4::from_array;
    let zero = F32x4::splat(0.0);
    ContactBatch4 {
        touch_idx: lanes,
        a_slot: [t0.a as u32, t1.a as u32, t2.a as u32, t3.a as u32],
        b_slot: [t0.b as u32, t1.b as u32, t2.b as u32, t3.b as u32],
        nx: f4([w0.0[0][0], w1.0[0][0], w2.0[0][0], w3.0[0][0]]),
        ny: f4([w0.0[0][1], w1.0[0][1], w2.0[0][1], w3.0[0][1]]),
        nz: f4([w0.0[0][2], w1.0[0][2], w2.0[0][2], w3.0[0][2]]),
        t1x: f4([w0.0[1][0], w1.0[1][0], w2.0[1][0], w3.0[1][0]]),
        t1y: f4([w0.0[1][1], w1.0[1][1], w2.0[1][1], w3.0[1][1]]),
        t1z: f4([w0.0[1][2], w1.0[1][2], w2.0[1][2], w3.0[1][2]]),
        t2x: f4([w0.0[2][0], w1.0[2][0], w2.0[2][0], w3.0[2][0]]),
        t2y: f4([w0.0[2][1], w1.0[2][1], w2.0[2][1], w3.0[2][1]]),
        t2z: f4([w0.0[2][2], w1.0[2][2], w2.0[2][2], w3.0[2][2]]),
        rax: f4([t0.ra[0], t1.ra[0], t2.ra[0], t3.ra[0]]),
        ray: f4([t0.ra[1], t1.ra[1], t2.ra[1], t3.ra[1]]),
        raz: f4([t0.ra[2], t1.ra[2], t2.ra[2], t3.ra[2]]),
        rbx: f4([t0.rb[0], t1.rb[0], t2.rb[0], t3.rb[0]]),
        rby: f4([t0.rb[1], t1.rb[1], t2.rb[1], t3.rb[1]]),
        rbz: f4([t0.rb[2], t1.rb[2], t2.rb[2], t3.rb[2]]),
        sa0x: f4([w0.2[0][0], w1.2[0][0], w2.2[0][0], w3.2[0][0]]),
        sa0y: f4([w0.2[0][1], w1.2[0][1], w2.2[0][1], w3.2[0][1]]),
        sa0z: f4([w0.2[0][2], w1.2[0][2], w2.2[0][2], w3.2[0][2]]),
        sa1x: f4([w0.2[1][0], w1.2[1][0], w2.2[1][0], w3.2[1][0]]),
        sa1y: f4([w0.2[1][1], w1.2[1][1], w2.2[1][1], w3.2[1][1]]),
        sa1z: f4([w0.2[1][2], w1.2[1][2], w2.2[1][2], w3.2[1][2]]),
        sa2x: f4([w0.2[2][0], w1.2[2][0], w2.2[2][0], w3.2[2][0]]),
        sa2y: f4([w0.2[2][1], w1.2[2][1], w2.2[2][1], w3.2[2][1]]),
        sa2z: f4([w0.2[2][2], w1.2[2][2], w2.2[2][2], w3.2[2][2]]),
        sb0x: f4([w0.3[0][0], w1.3[0][0], w2.3[0][0], w3.3[0][0]]),
        sb0y: f4([w0.3[0][1], w1.3[0][1], w2.3[0][1], w3.3[0][1]]),
        sb0z: f4([w0.3[0][2], w1.3[0][2], w2.3[0][2], w3.3[0][2]]),
        sb1x: f4([w0.3[1][0], w1.3[1][0], w2.3[1][0], w3.3[1][0]]),
        sb1y: f4([w0.3[1][1], w1.3[1][1], w2.3[1][1], w3.3[1][1]]),
        sb1z: f4([w0.3[1][2], w1.3[1][2], w2.3[1][2], w3.3[1][2]]),
        sb2x: f4([w0.3[2][0], w1.3[2][0], w2.3[2][0], w3.3[2][0]]),
        sb2y: f4([w0.3[2][1], w1.3[2][1], w2.3[2][1], w3.3[2][1]]),
        sb2z: f4([w0.3[2][2], w1.3[2][2], w2.3[2][2], w3.3[2][2]]),
        inv_w0: f4([iw0[0], iw1[0], iw2[0], iw3[0]]),
        inv_w1: f4([iw0[1], iw1[1], iw2[1], iw3[1]]),
        inv_w2: f4([iw0[2], iw1[2], iw2[2], iw3[2]]),
        w0: f4([w0.1[0], w1.1[0], w2.1[0], w3.1[0]]),
        w1: f4([w0.1[1], w1.1[1], w2.1[1], w3.1[1]]),
        w2: f4([w0.1[2], w1.1[2], w2.1[2], w3.1[2]]),
        rub: f4([rubs[lanes[0]], rubs[lanes[1]], rubs[lanes[2]], rubs[lanes[3]]]),
        target_n: zero,
        sub_jn: zero,
        sub_jt0: zero,
        sub_jt1: zero,
    }
}

/// Graph-colors an island's touches into compact `WorldContactBatch4` (`b == NONE`) and `ContactBatch4`
/// (`b != NONE`) quads plus scalar tail indices. Returns `world_tail_end` (split point in `tail`).
#[allow(clippy::too_many_arguments)]
pub(super) fn build_colored_contact_batches(
    touch_indices: &[usize],
    touches: &[Touch],
    ways: &[Way],
    inv_weights: &[[f32; 3]],
    rubs: &[f32],
    color_used: &mut [u64],
    color_buckets: &mut Vec<Vec<usize>>,
    world_batches: &mut Vec<WorldContactBatch4>,
    pair_batches: &mut Vec<ContactBatch4>,
    tail: &mut Vec<usize>,
) -> usize {
    world_batches.clear();
    pair_batches.clear();
    tail.clear();
    if touch_indices.len() < 4 {
        let mut world_tail_end = 0usize;
        for &ti in touch_indices {
            if touches[ti].b == NONE {
                tail.push(ti);
                world_tail_end += 1;
            }
        }
        for &ti in touch_indices {
            if touches[ti].b != NONE {
                tail.push(ti);
            }
        }
        return world_tail_end;
    }

    // Pass 1: color static-world contacts (`b == NONE`) by `t.a` into compact `WorldContactBatch4` quads.
    let mut max_c = 0usize;
    let mut world_count = 0usize;
    for &ti in touch_indices {
        let t = &touches[ti];
        if t.b != NONE {
            continue;
        }
        world_count += 1;
        let free = !color_used[t.a];
        if free != 0 {
            let c = free.trailing_zeros() as usize;
            color_used[t.a] |= 1u64 << c;
            if c >= color_buckets.len() {
                color_buckets.resize_with(c + 1, Vec::new);
            }
            color_buckets[c].push(ti);
            max_c = max_c.max(c + 1);
        } else {
            tail.push(ti);
        }
    }
    if world_count > 0 {
        for bucket in color_buckets.iter_mut().take(max_c) {
            let chunks = bucket.chunks_exact(4);
            let rem = chunks.remainder();
            for ch in chunks {
                world_batches.push(pack_world_batch4(
                    [ch[0], ch[1], ch[2], ch[3]],
                    touches,
                    ways,
                    inv_weights,
                    rubs,
                ));
            }
            tail.extend_from_slice(rem);
            bucket.clear();
        }
        for &ti in touch_indices {
            let t = &touches[ti];
            if t.b == NONE {
                color_used[t.a] = 0;
            }
        }
    }
    let world_tail_end = tail.len();

    // Pass 2: color dynamic body-body contacts (`b != NONE`) by `(t.a, t.b)` within each color bucket
    // (0..3 per-color remainder touches run in `contact_tail` after the 4-wide batches).
    let mut max_bb_c = 0usize;
    let mut bb_count = 0usize;
    for &ti in touch_indices {
        let t = &touches[ti];
        if t.b == NONE {
            continue;
        }
        bb_count += 1;
        let free = !(color_used[t.a] | color_used[t.b]);
        if free != 0 {
            let c = free.trailing_zeros() as usize;
            let bit = 1u64 << c;
            color_used[t.a] |= bit;
            color_used[t.b] |= bit;
            if c >= color_buckets.len() {
                color_buckets.resize_with(c + 1, Vec::new);
            }
            color_buckets[c].push(ti);
            max_bb_c = max_bb_c.max(c + 1);
        } else {
            tail.push(ti);
        }
    }
    if bb_count > 0 {
        for bucket in color_buckets.iter_mut().take(max_bb_c) {
            let chunks = bucket.chunks_exact(4);
            let rem = chunks.remainder();
            for ch in chunks {
                pair_batches.push(pack_contact_batch4(
                    [ch[0], ch[1], ch[2], ch[3]],
                    touches,
                    ways,
                    inv_weights,
                    rubs,
                ));
            }
            tail.extend_from_slice(rem);
            bucket.clear();
        }
        for &ti in touch_indices {
            let t = &touches[ti];
            if t.b != NONE {
                color_used[t.a] = 0;
                color_used[t.b] = 0;
            }
        }
    }
    world_tail_end
}

/// Smooth adaptive substep & velocity-iteration schedule for a physics island (#1496), bounded by a
/// hard 4,096 per-island contact-push budget so dense vehicle pileups stay O(1)-bounded while high
/// mass-ratio stacks (200:1), pinned crates, jointed contraptions, and 150 km/h CCD converge cleanly.
#[inline]
pub(super) fn island_solver_schedule(
    n_touches: usize,
    max_step_disp: f32,
    max_mass_ratio: f32,
    has_joints: bool,
    has_big_bb: bool,
    has_hull: bool,
    has_spec: bool,
) -> (usize, usize) {
    let n_t = n_touches.max(1);
    let coupled = has_joints || has_big_bb || has_hull || has_spec;
    let raw_substeps = if !coupled {
        1
    } else if has_spec && max_step_disp > 2.4 && n_touches <= 96 {
        ((max_step_disp / 1.2).ceil() as usize).clamp(4, 6)
    } else if n_touches > 140 && !has_joints && max_mass_ratio < 8.0 {
        2
    } else {
        4
    };
    let substeps = raw_substeps.min((4096 / (n_t * 2)).max(1));

    // Continuous mass-ratio & contact-count target iterations, clamped by the 4,096 push ceiling.
    let base_iters = if !coupled {
        8
    } else if has_joints {
        if max_mass_ratio >= 10.0 && n_touches <= 64 { 16 } else { 4 }
    } else if has_big_bb && n_touches <= 24 && max_mass_ratio >= 1.5 {
        // High mass-ratio stacks & pinned car-crate-wall chains (takes precedence over `has_hull`).
        64
    } else if has_big_bb && max_mass_ratio >= 3.0 && n_touches <= 96 {
        // Heavy-slab-on-vehicle & multi-slab high-mass-ratio islands (clamped by 4,096 push budget, #1777).
        48
    } else if has_big_bb && n_touches <= 48 {
        if has_hull { 10 } else { 24 }
    } else if has_hull {
        if n_touches <= 64 { 10 } else { 3 }
    } else if has_big_bb {
        4
    } else {
        8
    };
    let max_iters_for_budget = (4096 / (substeps * n_t)).max(1);
    (substeps, base_iters.min(max_iters_for_budget))
}

/// Integrates a unit quaternion orientation by world angular velocity `w` over `h` seconds.
/// Uses branch-free first-order integration + single renormalization for all normal spin rates
/// (`|w| * h <= 1.0` rad) to avoid software `libm` trig in wasm32 hot loops, and exact exponential-map
/// integration for extreme spin (`|w| * h > 1.0` rad), while always guarding zero/non-finite quaternions.
#[inline]
pub(super) fn integrate_rot(q: Q, w: V, h: f32) -> Q {
    let w2 = dot(w, w);
    if w2.is_finite() && h.is_finite() && w2 * h * h > 1.0 {
        let qn2 = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
        let q_unit = if qn2 > 1e-16 && qn2.is_finite() {
            let inv = 1.0 / qn2.sqrt();
            [q[0] * inv, q[1] * inv, q[2] * inv, q[3] * inv]
        } else {
            [0.0, 0.0, 0.0, 1.0]
        };
        return crate::joints::quat_integrate(q_unit, w, h);
    }
    let dq = if w2.is_finite() && h.is_finite() {
        let half = 0.5 * h;
        [
            half * (w[0] * q[3] + w[1] * q[2] - w[2] * q[1]),
            half * (w[1] * q[3] + w[2] * q[0] - w[0] * q[2]),
            half * (w[2] * q[3] + w[0] * q[1] - w[1] * q[0]),
            half * (-w[0] * q[0] - w[1] * q[1] - w[2] * q[2]),
        ]
    } else {
        [0.0; 4]
    };
    let out = [q[0] + dq[0], q[1] + dq[1], q[2] + dq[2], q[3] + dq[3]];
    let l = (out[0] * out[0] + out[1] * out[1] + out[2] * out[2] + out[3] * out[3]).sqrt();
    if l > 1e-8 && l.is_finite() {
        let inv = 1.0 / l;
        [out[0] * inv, out[1] * inv, out[2] * inv, out[3] * inv]
    } else {
        [0.0, 0.0, 0.0, 1.0]
    }
}


impl Bodies {
    /// Batched 4-wide SIMD128 pass across all independent single-body static-world islands (#1496).
    pub(super) fn solve_simple_world_islands(
        &mut self,
        sc: &mut StepScratch,
        h: f32,
        has_cache: bool,
        #[cfg(test)] island_stats: (&mut f64, &mut f64, &mut f64),
    ) {
        if !sc.simple_world_islands.is_empty() {
            let spin_damp = 1.0 - 0.4 * h;
            let g_step_y = G * h;
            sc.simple_world_touches.clear();
            for &isl_idx in &sc.simple_world_islands {
                let m = sc.island_members[isl_idx][0];
                let b = &self.list[m];
                if !b.asleep && !b.ghostly() {
                    let sv = &mut sc.solver_vels[m];
                    sv.vy -= g_step_y;
                    sv.wx *= spin_damp;
                    sv.wy *= spin_damp;
                    sv.wz *= spin_damp;
                }
                sc.simple_world_touches.extend_from_slice(&sc.island_touches[isl_idx]);
                #[cfg(test)]
                {
                    *island_stats.0 += 8.0;
                    *island_stats.1 = island_stats.1.max(8.0);
                    *island_stats.2 = island_stats.2.max(8.0 * sc.island_touches[isl_idx].len() as f64);
                }
            }
            if has_cache {
                for &ti in &sc.simple_world_touches {
                    let Some(key) = sc.manifold_keys[ti] else { continue };
                    let t = &self.touches[ti];
                    let st = &mut sc.sub_touches[ti];
                    if t.closing <= -40.0 {
                        continue;
                    }
                    if let Some(cached) = self.manifold_cache.warm(key, self.solver_step) {
                        let s = crate::solver::DEFAULT_WARM_START_SCALE;
                        let jn = (cached.jn * s).max(0.0);
                        let (ds, _, spins_a, _) = &sc.ways[ti];
                        let jt_world = add(scale(cached.t1, cached.jt1), scale(cached.t2, cached.jt2));
                        let max_f = sc.rubs[ti] * jn;
                        let (mut jt1, mut jt2) = (dot(jt_world, ds[1]) * s, dot(jt_world, ds[2]) * s);
                        let long = (jt1 * jt1 + jt2 * jt2).sqrt();
                        if long > max_f {
                            (jt1, jt2) = (jt1 * max_f / long, jt2 * max_f / long);
                        }
                        st.sub_jn = jn;
                        st.sub_jt = [jt1, jt2];
                        let va = &mut sc.solver_vels[t.a];
                        for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                            if by == 0.0 {
                                continue;
                            }
                            let ma = by * va.inv_mass;
                            va.vx += ds[k][0] * ma;
                            va.vy += ds[k][1] * ma;
                            va.vz += ds[k][2] * ma;
                            va.wx += spins_a[k][0] * by;
                            va.wy += spins_a[k][1] * by;
                            va.wz += spins_a[k][2] * by;
                        }
                    }
                }
            }
            let _ = build_colored_contact_batches(
                &sc.simple_world_touches,
                &self.touches,
                &sc.ways,
                &sc.inv_weights,
                &sc.rubs,
                &mut sc.color_used,
                &mut sc.color_buckets,
                &mut sc.world_batches,
                &mut sc.contact_batches,
                &mut sc.contact_tail,
            );
            for batch in &mut sc.world_batches {
                let mut tg = [0.0f32; 4];
                let mut jn = [0.0f32; 4];
                let mut jt0 = [0.0f32; 4];
                let mut jt1 = [0.0f32; 4];
                for lane in 0..4 {
                    let ti = batch.touch_idx[lane];
                    let st = sc.sub_touches[ti];
                    tg[lane] = sc.rebounds[ti];
                    jn[lane] = st.sub_jn;
                    jt0[lane] = st.sub_jt[0];
                    jt1[lane] = st.sub_jt[1];
                }
                batch.target_n = F32x4::from_array(tg);
                batch.sub_jn = F32x4::from_array(jn);
                batch.sub_jt0 = F32x4::from_array(jt0);
                batch.sub_jt1 = F32x4::from_array(jt1);
            }
            for &ti in &sc.contact_tail {
                sc.touch_targets[ti] = sc.rebounds[ti];
            }
            for _iter in 0..8 {
                for batch in &mut sc.world_batches {
                    let _ = solve_world_contact_batch_4(batch, &mut sc.solver_vels);
                }
                for &ti in &sc.contact_tail {
                    let _ = push_touch_vel_fast(
                        &mut sc.solver_vels,
                        &self.touches[ti],
                        &mut sc.sub_touches[ti],
                        &sc.ways[ti],
                        &sc.inv_weights[ti],
                        sc.rubs[ti],
                        sc.touch_targets[ti],
                    );
                }
            }
            for batch in &sc.world_batches {
                let (jn, jt0, jt1) = (batch.sub_jn.to_array(), batch.sub_jt0.to_array(), batch.sub_jt1.to_array());
                for lane in 0..4 {
                    let ti = batch.touch_idx[lane];
                    let st = &mut sc.sub_touches[ti];
                    st.sub_jn = jn[lane];
                    st.sub_jt = [jt0[lane], jt1[lane]];
                }
            }
            for &ti in &sc.simple_world_touches {
                let st = sc.sub_touches[ti];
                let t = &mut self.touches[ti];
                t.pushed = st.sub_jn;
                t.rubbed = st.sub_jt;
            }
            let still_body = |b: &Body| b.live.as_ref().is_some_and(|live| live.ghost);
            for &isl_idx in &sc.simple_world_islands {
                let m = sc.island_members[isl_idx][0];
                let sv = sc.solver_vels[m];
                self.list[m].vel = sv.vel();
                self.list[m].spin = sv.spin();
                let isl_touches = &sc.island_touches[isl_idx];
                let is_live = self.list[m].live.is_some();
                let mut faces = [([0.0f32; 3], 0.0f32); FACES];
                let mut count = 0usize;
                for &ti in isl_touches {
                    let t = &self.touches[ti];
                    let max_ease = if is_live && t.depth > 1.0 { 1.5 } else { 0.3 };
                    let ease = ((t.depth - CONTACT_SLOP) * 0.2).clamp(0.0, max_ease);
                    let mut face = faces[..count].iter().position(|f| dot(f.0, t.n) >= 0.8);
                    if face.is_none() && count == FACES {
                        face = (0..FACES).max_by(|&x, &y| dot(faces[x].0, t.n).total_cmp(&dot(faces[y].0, t.n)));
                    }
                    let fi = face.unwrap_or_else(|| { faces[count].0 = t.n; count += 1; count - 1 });
                    if ease > faces[fi].1 {
                        faces[fi] = (t.n, ease);
                    }
                }
                if !still_body(&self.list[m]) && self.list[m].inv_mass > 0.0 {
                    for &(n, ease) in &faces[..count] {
                        if ease > 0.0 {
                            self.list[m].pos = add(self.list[m].pos, scale(n, ease));
                        }
                    }
                }
                let b = &mut self.list[m];
                if !b.asleep && !b.ghostly() {
                    b.pos = add(b.pos, scale(b.vel, h));
                    b.rot = integrate_rot(b.rot, b.spin, h);
                }
            }
        }
    }
}
