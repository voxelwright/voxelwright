use super::*;
use crate::simd::{
    ContactBatch4, F32x4, SolverVel, WorldContactBatch4, solve_contact_batch_4,
    solve_world_contact_batch_4,
};

/// Precomputes a touch's normal velocity target once per substep (hoisted out of `vel_iters`, #1496).
#[inline]
fn touch_target_n(t: &Touch, st: &SubTouch, rebound: f32, h_sub: f32, last_substep: bool) -> f32 {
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
fn push_touch_vel_fast(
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
fn pack_world_batch4(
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
fn pack_contact_batch4(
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
fn build_colored_contact_batches(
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
fn island_solver_schedule(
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
fn integrate_rot(q: Q, w: V, h: f32) -> Q {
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
    /// Moves every body on by `dt` seconds, in whole steps; what is left over is owed to the next call.
    pub fn advance(&mut self, dt: f32) {
        if !dt.is_finite() || dt < 0.0 {
            self.last_dt = 0.0;
            return;
        }
        if dt == 0.0 {
            self.flush();
            return;
        }
        // Single owner for the simulation step cap (#334): compute one shared clamped `world_dt`
        // and feed it to coupled subsystems (queues, ballistics, fire, water, cooling), while capping rigid-body
        // substeps to `FEW_STEPS = 5` whenever vehicles or >= 3 bodies are awake (or `STEPS = 3` past `MANY`) so
        // frame hitches during multi-car crashes never cascade into 150–240 ms substep death spirals. A lone
        // non-vehicle actor (e.g. a walking pedestrian at 15 fps) retains up to 8 substeps (1/15 s).
        let awake_count = self.list.iter().filter(|b| !b.asleep).take(MANY + 1).count();
        let has_vehicles = self.list.iter().any(|b| !b.asleep && b.live.as_ref().is_some_and(|l| l.rides()));
        let most = if awake_count > MANY {
            STEPS
        } else if has_vehicles || awake_count > 2 {
            FEW_STEPS
        } else {
            8.0
        };
        let world_cap = if awake_count > MANY { STEP * STEPS } else { 0.1 };
        let step_cap = STEP * most;
        let world_dt = dt.min(world_cap);
        self.last_dt = world_dt;
        self.owed = (self.owed + dt.min(step_cap)).min(step_cap);
        // Queued work runs in 60 Hz slices of simulated time, at most `QUEUE_SLICES` a call so a slow frame never
        // multiplies sector and support cost on a phone; what a call owes beyond that is carried, so 30 frames a second
        // keep pace and a sped-up clock catches up over the next calls.
        self.queue_owed = (self.queue_owed + world_dt).min(QUEUE_BACKLOG);
        let mut slices = 0u32;
        while self.queue_owed >= QUEUE_TICK && slices < QUEUE_SLICES {
            self.queue_owed -= QUEUE_TICK;
            slices += 1;
        }
        self.steps = 0;
        self.tried = 0;
        self.paired = 0;
        if !self.display_locals.is_empty() { self.resume_display_locals(); }
        // Time-sliced structural support jobs (#259, #332): gather sectors lazily in column-major order,
        // advance the pruned support solver within a per-slice budget, revalidate against live ground edits,
        // and hand detached pieces to `take()` with the original blast shove and body cap.
        // Slices follow frame world time `dt` via a fractional 60 Hz accumulator (`support_owed`, clamped to
        // `STEP * FEW_STEPS = 0.1 s` per call and capped at `6` desktop/tablet, `4` phone, `3` Bay) so routine
        // 59.9 Hz jitter never doubles per-frame work while 20 Hz / 10 Hz still release within ~0.2 s.
        if self.support_jobs.is_empty() {
            self.support_owed = 0.0;
        } else {
            let bay_on = crate::bay::on();
            let support_ops = if self.tier == Tier::Phone { 250_000 } else if bay_on { 800_000 } else { 550_000 };
            let queued_pressure = self.support_jobs.len() >= 2;
            let gather_cold = if bay_on {
                if queued_pressure { 2 } else { 1 }
            } else if self.tier == Tier::Phone {
                4
            } else {
                6
            };
            let gather_fast = 24usize;
            let support_cap: u32 = if bay_on { 3 } else if self.tier == Tier::Phone { 4 } else { 6 };
            let frame_dt = dt.min(0.1);
            let support_backlog = QUEUE_TICK * (support_cap as f32 + 1.0);
            self.support_owed = (self.support_owed + frame_dt).min(support_backlog);
            let mut support_slices = 0u32;
            while self.support_owed + 1e-4 >= QUEUE_TICK && support_slices < support_cap {
                self.support_owed = (self.support_owed - QUEUE_TICK).max(0.0);
                support_slices += 1;
            }
            let cold_bay_cap: usize = if bay_on {
                if queued_pressure {
                    (support_slices as usize + 1).min(3)
                } else {
                    (support_slices as usize).clamp(1, 2)
                }
            } else {
                usize::MAX
            };
            let mut cold_bay_used = 0usize;
            let mut bay_solve_used = 0usize;
            for _ in 0..support_slices {
                if self.support_jobs.is_empty() {
                    break;
                }
                if self.support_jobs[0].needs_gather() {
                    if bay_on && cold_bay_used >= cold_bay_cap {
                        break;
                    }
                    let slice_cold = if bay_on {
                        gather_cold.min(cold_bay_cap - cold_bay_used)
                    } else {
                        gather_cold
                    };
                    let avoid_evict = self.support_jobs.len() >= 2;
                    #[cfg(test)]
                    let tg = std::time::Instant::now();
                    let (gather_done, did_cold, cold_n) = Self::gather_support_job_slice(
                        &mut self.support_jobs[0],
                        &mut self.ground,
                        slice_cold,
                        gather_fast,
                        false,
                        avoid_evict,
                    );
                    #[cfg(test)]
                    {
                        let gms = tg.elapsed().as_secs_f64() * 1e3;
                        tests::SF_PROF.with(|p| {
                            let mut p = p.borrow_mut();
                            p.gather_ms += gms;
                            p.gather_max_ms = p.gather_max_ms.max(gms);
                            p.gather_cold_sectors += cold_n;
                            p.gather_slices += 1;
                        });
                    }
                    if did_cold && bay_on {
                        cold_bay_used += cold_n.max(1);
                        if cold_bay_used >= cold_bay_cap {
                            break;
                        }
                        continue;
                    }
                    if !gather_done || did_cold {
                        continue;
                    }
                }
                // In Bay mode, never stack solve slices onto a call that already paid for cold `bay::make`
                // builds, and cap pure-solve Bay calls at 2 slices so low-FPS calls never stack 2.4M ops.
                if bay_on && (cold_bay_used > 0 || bay_solve_used >= 2) {
                    break;
                }
                if self.refresh_display_gather() { continue; }
                #[cfg(test)]
                let phase_before = self.support_jobs[0].phase_name();
                #[cfg(test)]
                let ts = std::time::Instant::now();
                let done = self.support_jobs[0].step(support_ops);
                bay_solve_used += 1;
                #[cfg(test)]
                {
                    let sms = ts.elapsed().as_secs_f64() * 1e3;
                    let phase_after = self.support_jobs[0].phase_name();
                    tests::SF_PROF.with(|p| {
                        let mut p = p.borrow_mut();
                        p.solve_ms += sms;
                        if sms > p.solve_max_ms {
                            p.solve_max_ms = sms;
                            p.solve_max_phase = (phase_before, phase_after);
                        }
                        p.solve_slices += 1;
                    });
                }
                if done {
                    let job = self.support_jobs.remove(0);
                    self.take_finished_support_job(job);
                }
            }
            if self.support_jobs.is_empty() {
                self.support_owed = 0.0;
            }
            self.prune_ground_mutations();
        }
        self.lay_spilt(HEAPS * slices as usize);
        self.recentre();
        // Pin sectors touching or immediately under live bodies before `far()` or `step()` so small phone caps never
        // evict collision sectors mid-use (#255).
        self.ground.pin_body_sectors(&self.list, self.origin);
        // Countdown delay timers by simulated time every call, and pump the queues once a slice (#334).
        // Cleave gathering (`lift_step`/`cleave_box`) lives on the wall clock in `hang_tick(real_dt)`.
        for waiting in &mut self.far {
            waiting.wait -= world_dt;
        }
        for waiting in &mut self.tall_far {
            waiting.wait -= world_dt;
        }
        for fuse in &mut self.fuses {
            fuse.2 -= world_dt;
        }
        for _ in 0..slices {
            self.far(if self.list.len() > 100 { 1 } else { 2 });
            // One coarse 64 m skyscraper collapse box (`TallFar`) advances per tick.
            if self.tall_far_step(1) > 0 {
                // Avoid stacking a world-crush `release_box` onto the same frame a skyscraper collapse wave fires.
                self.since_crush = 0.0;
            }
            // The first fuse that has run out goes off (at most one per tick).
            if let Some(due) = self.fuses.iter().position(|f| f.2 <= 0.0) {
                let (at, radius, _) = self.fuses.remove(due);
                self.went_off(at, radius);
            }
            self.let_out();
        }
        self.tend_the_fallen();
        // Wake sleeping bodies attached to an active winch, motorized joint, thruster, or cable before stepping.
        if self.joints.active_count() > 0
            || !self.joints.thrusters().is_empty()
            || !self.joints.cables().is_empty()
        {
            let mut wake_ids: Vec<u32> = Vec::new();
            for j in self.joints.joints() {
                if j.broken {
                    continue;
                }
                let motorized = match j.kind {
                    crate::joints::JointKind::Distance(d) => d.winch_speed != 0.0,
                    crate::joints::JointKind::Hinge(h) => h.motor.max_effort > 0.0,
                    crate::joints::JointKind::Slider(s) => s.motor.max_effort > 0.0,
                    crate::joints::JointKind::Ball(b) => b.drive.is_some(),
                    _ => false,
                };
                if motorized {
                    if j.body_a != 0 {
                        wake_ids.push(j.body_a);
                    }
                    if j.body_b != 0 {
                        wake_ids.push(j.body_b);
                    }
                }
            }
            for t in self.joints.thrusters() {
                if t.active && t.throttle > 0.0 && t.fuel_seconds > 0.0 && t.body_id != 0 {
                    wake_ids.push(t.body_id);
                }
            }
            for bid in wake_ids {
                self.wake_body_id(bid);
            }
        }
        let rest_per_tick: usize = if self.tier != Tier::Desktop {
            if self.list.len() > 160 { 2 } else { 3 }
        } else if self.list.len() > 160 {
            3
        } else {
            6
        };
        if slices > 0 {
            self.rest_budget = rest_per_tick * slices as usize;
        }
        // What is held (hung by the Cleave, in something's grip) is out of the solver while it steps.
        let held = self.take_held();
        if !held.is_empty() {
            self.sync_broadphase_incremental(STEP);
        }
        // A ghost put somewhere else wakes what slept on it and what it is now in (sleep.rs, #370).
        self.stir_about_moved();
        let max_steps = most as u32;
        let mut rest_budget = self.rest_budget;
        let has_cables_or_sensors = !self.joints.cables().is_empty() || self.has_enabled_sensor();
        while self.owed >= STEP && self.steps < max_steps && (has_cables_or_sensors || self.list.iter().any(|b| !b.asleep)) {
            self.owed -= STEP;
            self.step(STEP, &mut rest_budget);
            self.steps += 1;
        }
        self.rest_budget = rest_budget;
        if self.steps == max_steps && self.owed >= STEP {
            self.owed = 0.0;
        }
        if !has_cables_or_sensors && !self.list.iter().any(|b| !b.asleep) {
            self.owed = 0.0;
        }
        let any_held = !held.is_empty();
        self.put_held(held);
        if any_held {
            self.sync_broadphase_incremental(STEP);
        }
        self.step_ballistics(world_dt);
        self.step_ragdolls(world_dt);
        if self.beams.warm() > 0 {
            self.beams.cool(world_dt);
        }
        self.tell_struck();
        let was_burning = !self.fire.alight.is_empty() || !self.fire.dynamic_flames.is_empty();
        self.step_dynamic_fire(world_dt);
        if was_burning && self.fire.alight.is_empty() && self.fire.dynamic_flames.is_empty() {
            self.tell_fire();
        }
        self.burn(world_dt);
        // A fire beside something that goes up sets it off: asked five times a second, of some of what burns, and only
        // once a sector has been made that holds any such thing.
        self.since_lit += world_dt;
        if self.ground.charged && self.since_lit >= 0.2 && !self.fire.alight.is_empty() {
            self.since_lit = 0.0;
            let lit: Vec<[i32; 3]> = self.fire.alight.keys().take(600).copied().collect();
            let mut seeds = Vec::new();
            for c in lit {
                for d in [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] {
                    let n = [c[0] + d[0], c[1] + d[1], c[2] + d[2]];
                    if self.ground.solid(n[0], n[1], n[2]) && !self.ground.fuel(n[0], n[1], n[2]) && charged(self.ground.kind(n[0], n[1], n[2])) {
                        seeds.push(n);
                    }
                }
            }
            self.go_up(&seeds);
        }
        self.flow(world_dt);
        self.emit_poses();
        if self.tier == Tier::Phone
            && self.support_jobs.is_empty()
            && self.far.is_empty()
            && self.tall_far.is_empty()
        {
            crate::support::trim_phone_scratch();
        }
        let has_awake = self.list.iter().any(|b| !b.asleep);
        if !has_awake
            && self.support_jobs.is_empty()
            && self.far.is_empty()
            && self.tall_far.is_empty()
            && self.fuses.is_empty()
            && self.outgoing.is_empty()
            && self.spilt.is_empty()
        {
            self.queue_owed = 0.0;
            self.rest_budget = 0;
        }
    }

    pub(super) fn step_dynamic_fire(&mut self, dt: f32) {
        let steam_kind = crate::kinds::kind(WATER, crate::kinds::WHITE) as u32;
        // (Rain and water put out the standing world's fire once a turn of it, in `burn`: asked here, once a call, a
        // fire in the rain went out ten times faster at 120 frames a second than at 30, #334.)
        if self.list.is_empty() {
            self.fire.dynamic.clear();
            self.fire.dynamic_flames.clear();
            return;
        }
        if self.fire.dynamic.is_empty() && self.fire.alight.is_empty() {
            // (Its last burning cells gone, the flames go with them: `burn` told them every call after, #332.)
            self.fire.dynamic_flames.clear();
            return;
        }
        let report = {
            // (the fire is worked out in the world's own cells, where what burns in the standing world is: `Origin`)
            // A person, and whoever stands for one elsewhere, is no fuel: their box is of wood cells nobody draws, and
            // is never cut as cells are (`carve_body`), so a fire on it never ended. Left out here, any fire on them
            // goes out at once and none catches (#332).
            let o = self.origin;
            let views: Vec<crate::fire::DynamicFireBodyView<'_>> = self
                .list
                .iter()
                .filter(|b| !b.live.as_ref().is_some_and(|l| l.figure || l.ghost))
                .map(|b| crate::fire::DynamicFireBodyView { pos: o.told(b.pos), ..crate::fire::DynamicFireBodyView::from_body(b) })
                .collect();
            self.fire.step_dynamic_bodies(dt, &views, self.sea_level, &self.water, self.rain_intensity)
        };
        for p in &report.steam_puffs {
            let evap = self.water.evaporate_at(p[0], p[1], p[2], 0.35);
            self.fire.record_steam(*p, 0.85, evap);
            self.record(DUST, &[p[0].to_bits(), p[1].to_bits(), p[2].to_bits(), steam_kind, 4]);
        }
        if !report.burnt_out.is_empty() {
            // What burnt out of a body is carved out of it (#332, #335): it is weighed again, woken, split where it
            // burnt through, gone when nothing is left, and told to the page. Charred cells alone are told as born.
            let mut by_body: Vec<(u32, Vec<([usize; 3], Kind)>)> = Vec::new();
            for burnt in &report.burnt_out {
                match by_body.iter_mut().find(|(id, _)| *id == burnt.body_id) {
                    Some((_, cells)) => cells.push((burnt.cell, burnt.replacement)),
                    None => by_body.push((burnt.body_id, vec![(burnt.cell, burnt.replacement)])),
                }
            }
            for (id, cells) in by_body {
                let Some(before) = self.list.iter().find(|b| b.id == id).map(|b| b.cells.clone()) else { continue };
                if self.carve_body(id, |b, next| carve::burn_cells(b, &cells, next)) > 0 {
                    continue;
                }
                // Only charred: the same cells, of another kind. Weighed again, its middle moves: its joints are kept
                // on the cells they held, and the pairs asked again. Told as born again for its new look; where it is,
                // the step tells after this, so the page draws it on as it went (main.ts keeps its way across).
                let Some(idx) = self.list.iter().position(|b| b.id == id) else { continue };
                if self.list[idx].cells != before {
                    let (old_born, old_com) = (self.list[idx].born, self.list[idx].com);
                    carve::reweigh(&mut self.list[idx]);
                    self.keep_joints_on(idx, old_born, old_com);
                    self.broadphase_stale = true;
                    self.list[idx].rouse();
                    let b = &self.list[idx];
                    let faces = carve::rebuild_faces(b);
                    self.emit_born(b.id, b.count, b.size, b.com, b.born, faces);
                }
            }
        }
        if !report.ignite_ground.is_empty() {
            self.ignite_ground_cells(&report.ignite_ground);
        }
    }

    pub(super) fn step_ragdolls(&mut self, dt: f32) {
        if self.ragdolls.is_empty() {
            self.ragdoll_owed = 0.0;
            return;
        }
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        const H: f32 = crate::ragdoll::RAGDOLL_STEP;
        const MAX_SUBSTEPS: usize = 24;
        let step_dt = dt.min(STEP * FEW_STEPS);
        // Vehicles are solid to a ragdoll's bones (#704): someone a car strikes is thrown off it or lies on it, never
        // across its boot inside it. Each ragdoll reads only the cars near its box, as they stand after this step's
        // bodies moved, and one lying on a car that moves off wakes, as it would if the ground under it went.
        let mut sc = std::mem::take(&mut self.step_scratch);
        sc.ragdoll_cars.clear();
        sc.ragdoll_cars.extend((0..self.list.len()).filter(|&i| {
            let b = &self.list[i];
            b.count > 0 && b.live.as_ref().is_some_and(|l| l.rides() && !l.ghost)
        }));
        let cars = &sc.ragdoll_cars;
        let near_cars = |list: &[Body], r: &ActiveRagdoll, out: &mut Vec<usize>| {
            out.clear();
            let (lo, hi) = r.bounds();
            for &i in cars {
                let a = list[i].aabb();
                if (0..3).all(|k| a.min[k] <= hi[k] + RAGDOLL_CAR_REACH && a.max[k] >= lo[k] - RAGDOLL_CAR_REACH) { out.push(i) }
            }
        };
        let near = &mut sc.ragdoll_near;
        near.clear();
        for r in self.ragdolls.iter_mut().filter(|r| r.asleep) {
            near_cars(&self.list, r, near);
            let pelvis = r.ragdoll.bones[crate::ragdoll::BoneId::Pelvis.index()].pos;
            let now: Vec<(u32, V)> = near.iter().map(|&i| (self.list[i].id, sub(self.list[i].pos, pelvis))).collect();
            let moving = near.iter().any(|&i| { let b = &self.list[i]; dot(b.vel, b.vel) > RAGDOLL_CAR_STIRS * RAGDOLL_CAR_STIRS || dot(b.spin, b.spin) > 0.0025 });
            let changed = r.under.as_ref().is_some_and(|was| was.len() != now.len() || was.iter().zip(&now).any(|(a, b)| a.0 != b.0 || dot(sub(a.1, b.1), sub(a.1, b.1)) > 0.25));
            if moving || changed { r.stir() } else if r.under.is_none() { r.under = Some(now) }
        }
        // When every ragdoll is asleep, clear any leftover substep debt (no stale debt carried into a later strike)
        // while advancing retirement clocks so resting ragdolls still retire after `RAGDOLL_RETIRE`.
        if !self.ragdolls.iter().any(|r| !r.asleep) {
            self.ragdoll_owed = 0.0;
            for active in &mut self.ragdolls {
                active.quiet += step_dt;
                active.since_struck += step_dt;
            }
            let gone: Vec<(V, V)> = self.ragdolls.iter().filter(|r| r.since_struck >= RAGDOLL_RETIRE).map(|r| r.bounds()).collect();
            self.ragdolls.retain(|r| r.since_struck < RAGDOLL_RETIRE);
            for (lo, hi) in gone {
                self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
            }
            self.step_scratch = sc;
            return;
        }
        // Ceil-accumulator at fixed 240 Hz (`H`): keep `ragdoll_owed` in `(-H, 0.0]` so `emit_poses` interpolates
        // smoothly between `prev` and `curr` at `alpha = 1 + ragdoll_owed / H`. Eliminates 144 Hz 2:1 judder,
        // eliminates the 67 ms startup freeze in 0.05x slow-mo, collides on every substep, and caps at 24 substeps.
        self.ragdoll_owed = (self.ragdoll_owed + step_dt).min(STEP * FEW_STEPS);
        let mut substeps = 0usize;
        while self.ragdoll_owed > 1e-6 && substeps < MAX_SUBSTEPS {
            self.ragdoll_owed -= H;
            substeps += 1;
            let (ragdolls, ground, o, list) = (&mut self.ragdolls, &mut self.ground, self.origin, &self.list);
            for active in ragdolls.iter_mut() {
                active.quiet += H;
                active.since_struck += H;
                // What is at rest is left as it lies, as a body asleep is: counted from far off, its bones would
                // be stepped as coarsely as an `f32` holds them there, and stir.
                if active.asleep {
                    continue;
                }
                active.snapshot_prev();
                near_cars(list, active, near);
                let mut solid = |c: [i32; 3]| {
                    let [x, y, z] = o.out(c);
                    ground.stops(x, y, z) || near.iter().any(|&i| list[i].holds_place([c[0] as f32 + 0.5, c[1] as f32 + 0.5, c[2] as f32 + 0.5]))
                };
                active.ragdoll.step_substep(H, &mut solid);
                for limb in &mut active.detached {
                    limb.step_substep(H, &mut solid);
                }
                active.watch(H);
            }
            sc.ragdoll_touching.clear();
            for i in 0..self.ragdolls.len() {
                let (left, right) = self.ragdolls.split_at_mut(i + 1);
                for (k, other) in right.iter_mut().enumerate() {
                    let a = &mut left[i];
                    if a.asleep && other.asleep {
                        continue;
                    }
                    if crate::ragdoll::Ragdoll::collide_ragdolls(&mut a.ragdoll, &mut other.ragdoll) > 0 {
                        // One at rest that is pushed wakes (its bones were moved), and the two rest together.
                        if a.asleep { a.stir() }
                        if other.asleep { other.stir() }
                        sc.ragdoll_touching.push((i, i + 1 + k));
                    }
                }
            }
            // Ragdolls that touched rest when every one of them may: one by one, a heap would wake itself forever.
            let n = self.ragdolls.len();
            sc.ragdoll_group.clear();
            sc.ragdoll_group.extend(0..n);
            let top = |g: &[usize], mut i: usize| { while g[i] != i { i = g[i] } i };
            for &(a, b) in &sc.ragdoll_touching {
                let (ta, tb) = (top(&sc.ragdoll_group, a), top(&sc.ragdoll_group, b));
                sc.ragdoll_group[ta] = tb;
            }
            sc.ragdoll_tops.clear();
            sc.ragdoll_tops.extend((0..n).map(|i| top(&sc.ragdoll_group, i)));
            sc.ragdoll_unready.clear();
            sc.ragdoll_unready.resize(n, false);
            for (i, r) in self.ragdolls.iter().enumerate() {
                sc.ragdoll_unready[sc.ragdoll_tops[i]] |= !r.asleep && !r.ready();
            }
            for (i, r) in self.ragdolls.iter_mut().enumerate() {
                if !sc.ragdoll_unready[sc.ragdoll_tops[i]] && !r.asleep {
                    r.asleep = true;
                    for b in r.ragdoll.bones.iter_mut().chain(r.detached.iter_mut().flat_map(|l| l.bones.iter_mut())) {
                        (b.vel, b.ang_vel) = ([0.0; 3], [0.0; 3]);
                    }
                    r.snapshot_prev();
                }
            }
            // Nobody draws a ragdoll this long after it was struck, and nothing else is kept of it. What rests on it or
            // against it wakes, as it would if the ground under it were dug out: it may have held up someone it stood under.
            let gone: Vec<(V, V)> = self.ragdolls.iter().filter(|r| r.since_struck >= RAGDOLL_RETIRE).map(|r| r.bounds()).collect();
            self.ragdolls.retain(|r| r.since_struck < RAGDOLL_RETIRE);
            for (lo, hi) in gone {
                self.wake_in_aabb(sub(lo, [1.0; 3]), add(hi, [1.0; 3]));
            }
            if !self.ragdolls.iter().any(|r| !r.asleep) {
                self.ragdoll_owed = 0.0;
                break;
            }
        }
        if substeps == MAX_SUBSTEPS && self.ragdoll_owed > 0.0 {
            self.ragdoll_owed = 0.0;
        }
        self.step_scratch = sc;
    }

    pub(super) fn step_ballistics(&mut self, dt: f32) {
        if !dt.is_finite() || dt <= 0.0 {
            return;
        }
        let has_projectiles = !self.ballistics.projectiles.is_empty();
        let has_sim_waves = self.ballistics.shockwaves.active_waves() > 0
            || self.ballistics.shockwaves.active_shrapnel() > 0;
        let has_waves = self.shockwaves.active_waves() > 0 || self.shockwaves.active_shrapnel() > 0;
        if !has_projectiles && !has_sim_waves && !has_waves && self.ballistics.events.is_empty() {
            return;
        }

        let mut proj_targets = std::mem::take(&mut self.ballistic_targets_buf);
        let mut shock_targets = std::mem::take(&mut self.shock_targets_buf);
        let mut events = std::mem::take(&mut self.ballistic_events_buf);
        proj_targets.clear();
        shock_targets.clear();
        events.clear();
        events.append(&mut self.ballistics.events);

        // Shots and shockwaves fly in the world's own cells (`Origin`): what they may hit is told to them there.
        let o = self.origin;
        for b in &self.list {
            if b.live.as_ref().is_some_and(|l| l.ghost) || b.count == 0 {
                continue;
            }
            let aabb = b.aabb();
            let tgt = crate::ballistics::DynamicTarget {
                id: b.id,
                min: o.told(aabb.min),
                max: o.told(aabb.max),
                material: b.stuff,
                mass: if b.inv_mass > 0.0 { 1.0 / b.inv_mass } else { 1e9 },
            };
            proj_targets.push(tgt);
            shock_targets.push(tgt);
        }
        for r in &self.ragdolls {
            let (rlo, rhi) = r.ragdoll.aabb();
            shock_targets.push(crate::ballistics::DynamicTarget {
                id: encode_ragdoll_target(r.id, crate::ragdoll::BoneId::Chest),
                min: o.told(rlo),
                max: o.told(rhi),
                material: WOOD,
                mass: r.ragdoll.active_mass().max(1.0),
            });
            for bone in crate::ragdoll::BoneId::ALL {
                if r.ragdoll.is_missing(bone) {
                    continue;
                }
                let bs = &r.ragdoll.bones[bone.index()];
                let (min, max) = bs.aabb();
                proj_targets.push(crate::ballistics::DynamicTarget {
                    id: encode_ragdoll_target(r.id, bone),
                    min: o.told(min),
                    max: o.told(max),
                    material: WOOD,
                    mass: bs.mass,
                });
            }
        }

        let mut detonations: Vec<([f32; 3], crate::ballistics::ProjectileSpec)> = Vec::new();
        if has_projectiles {
            let (ballistics, ground) = (&mut self.ballistics, &mut self.ground);
            for proj in &mut ballistics.projectiles {
                if let Some(det) = crate::ballistics::step_projectile(
                    proj,
                    dt,
                    &proj_targets,
                    &mut |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
                    &mut events,
                ) {
                    detonations.push(det);
                }
            }
            ballistics.projectiles.retain(|p| p.alive);
        }
        for (pos, spec) in detonations {
            let (shockwaves, ground) = (&mut self.shockwaves, &mut self.ground);
            shockwaves.spawn_blast(
                pos,
                spec.blast_radius,
                spec.blast_pressure,
                spec.blast_shrapnel,
                |[x, y, z]| if ground.solid(x, y, z) { ground.kind(x, y, z) } else { 0 },
            );
        }
        if has_sim_waves {
            self.ballistics.shockwaves.step(dt, &shock_targets, &mut events);
        }
        if self.shockwaves.active_waves() > 0 || self.shockwaves.active_shrapnel() > 0 {
            self.shockwaves.step(dt, &shock_targets, &mut events);
        }

        let ballistic_dust_amount = |mat: u8| -> u32 {
            match mat {
                crate::kinds::GLASS => 5,
                crate::kinds::LAMP => 4,
                crate::kinds::WOOD | crate::kinds::PLASTER | crate::kinds::LEAVES => 4,
                crate::kinds::BRICK
                | crate::kinds::CONCRETE
                | crate::kinds::ROCK
                | crate::kinds::ASPHALT
                | crate::kinds::ROOFING => 3,
                crate::kinds::STEEL => 3,
                _ => 2,
            }
        };

        let mut chip_runs: Vec<Run> = Vec::new();
        for ev in events.drain(..) {
            match ev {
                crate::ballistics::BallisticEvent::VoxelChip { cell, kind, .. } => {
                    chip_runs.push(Run { x0: cell[0], x1: cell[0] + 1, y: cell[1], z: cell[2], kind: 0 });
                    self.record(
                        DUST,
                        &[
                            (cell[0] as f32 + 0.5).to_bits(),
                            (cell[1] as f32 + 0.5).to_bits(),
                            (cell[2] as f32 + 0.5).to_bits(),
                            kind as u32,
                            ballistic_dust_amount(material(kind)),
                        ],
                    );
                }
                crate::ballistics::BallisticEvent::Ricochet { pos, material, .. } => {
                    self.record(
                        DUST,
                        &[
                            pos[0].to_bits(),
                            pos[1].to_bits(),
                            pos[2].to_bits(),
                            material as u32,
                            ballistic_dust_amount(material),
                        ],
                    );
                }
                crate::ballistics::BallisticEvent::BodyHit { body_id, pos, dir, impulse, energy, is_pierce } => {
                    let pos = self.origin.heard(pos);
                    if let Some((rid, bone)) = decode_ragdoll_target(body_id) {
                        if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                            active.hit(bone, pos, impulse, 0.0, false);
                        }
                    } else if let Some(idx) = self.list.iter().position(|b| b.id == body_id) {
                        self.wake_body_and_island(idx);
                        // Refine AABB entry point to the exact struck local voxel via `Body::ray_cell` (#862).
                        let ray_dir = if dot(dir, dir) > 1e-8 {
                            unit(dir)
                        } else if dot(impulse, impulse) > 1e-8 {
                            unit(impulse)
                        } else {
                            [0.0, 0.0, 0.0]
                        };
                        let refined = if dot(ray_dir, ray_dir) > 0.5 {
                            let b = &self.list[idx];
                            let ray_origin = sub(pos, scale(ray_dir, 0.75));
                            let max_t = (b.radius * 2.0 + 3.0).max(6.0);
                            b.ray_cell(ray_origin, ray_dir, 0.0, max_t)
                                .map(|(t, cell, kind, _)| (add(ray_origin, scale(ray_dir, t)), cell, kind))
                        } else {
                            None
                        };
                        let hit_pos = refined.map(|(p, _, _)| p).unwrap_or(pos);
                        {
                            let b = &mut self.list[idx];
                            if b.inv_mass > 0.0 {
                                // Exact `dp = m * dv` for vehicles and heavy bodies; for light loose props
                                // (< 240 kg), couple at most 3% of deposited kinetic energy into a bounded
                                // spall/ejecta kick along `ray_dir` (strictly capped under 85 cells/s so
                                // bullets never tunnel a prop through a 1-cell wall at 120 Hz).
                                const MAX_PROP_DV: f32 = 85.0;
                                const MAX_PROP_DSPIN: f32 = 12.0;
                                let eff_impulse = if b.live.is_none() && energy.is_finite() && energy > 0.0 {
                                    let mass = 1.0 / b.inv_mass;
                                    let light_t = 1.0 - (mass / 240.0).clamp(0.0, 1.0);
                                    if light_t > 0.0 && dot(ray_dir, ray_dir) > 0.5 {
                                        let spall_mag = (2.0 * mass * 0.03 * light_t * energy).sqrt() * 10.0;
                                        let base_mag = dot(impulse, impulse).sqrt();
                                        if spall_mag > base_mag {
                                            scale(ray_dir, spall_mag)
                                        } else {
                                            impulse
                                        }
                                    } else {
                                        impulse
                                    }
                                } else {
                                    impulse
                                };
                                let mut dv = scale(eff_impulse, b.inv_mass);
                                let dv_len = dot(dv, dv).sqrt();
                                if b.live.is_none() && dv_len > MAX_PROP_DV {
                                    dv = scale(dv, MAX_PROP_DV / dv_len);
                                }
                                let r = sub(hit_pos, b.pos);
                                let mut dspin = b.turn_resist(cross(r, eff_impulse));
                                if b.live.is_none() {
                                    let ds_len = dot(dspin, dspin).sqrt();
                                    if ds_len > MAX_PROP_DSPIN {
                                        dspin = scale(dspin, MAX_PROP_DSPIN / ds_len);
                                    }
                                }
                                b.vel = add(b.vel, dv);
                                b.spin = add(b.spin, dspin);
                                b.still = 0.0;
                                // Only heavy anti-materiel / shaped-charge hits (>= 90 kg*cells/s & >= 5 kJ)
                                // or hits imparting a real velocity jolt (>= 0.5 cells/s) disarm vehicle assists.
                                let imp_mag = dot(eff_impulse, eff_impulse).sqrt();
                                let heavy_ballistic = (imp_mag >= 90.0 && energy >= 5_000.0) || dv_len >= 0.5;
                                if heavy_ballistic {
                                    if let Some(live) = &mut b.live {
                                        if live.rides() { live.impact_cool = live.impact_cool.max(0.45); }
                                    }
                                }
                            }
                        }
                        if let Some((hit_world, local_cell, hit_kind)) = refined {
                            let carved = self.carve_body(body_id, |b, next| {
                                carve::carve_bullet_cells(b, local_cell, hit_kind, energy, is_pierce, next)
                            });
                            if carved == 0 {
                                let wpos = self.origin.words(hit_world);
                                self.record(
                                    DUST,
                                    &[
                                        wpos[0],
                                        wpos[1],
                                        wpos[2],
                                        hit_kind as u32,
                                        ballistic_dust_amount(material(hit_kind)),
                                    ],
                                );
                            }
                        }
                    }
                }
                crate::ballistics::BallisticEvent::RocketDetonate { pos, radius, jet_cells, .. } => {
                    self.record(
                        BURST,
                        &[pos[0].to_bits(), pos[1].to_bits(), pos[2].to_bits(), radius.round() as u32],
                    );
                    for c in jet_cells {
                        chip_runs.push(Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 });
                    }
                    let pos = o.heard(pos);
                    self.wake_in_aabb(
                        [pos[0] - radius, pos[1] - radius, pos[2] - radius],
                        [pos[0] + radius, pos[1] + radius, pos[2] + radius],
                    );
                }
                crate::ballistics::BallisticEvent::ShockwaveHit { target_id, impulse, .. } => {
                    if let Some((rid, bone)) = decode_ragdoll_target(target_id) {
                        if let Some(active) = self.ragdolls.iter_mut().find(|r| r.id == rid) {
                            let at = active.ragdoll.bones[bone.index()].pos;
                            active.hit(bone, at, impulse, 0.0, false);
                        }
                    } else if let Some(idx) = self.list.iter().position(|b| b.id == target_id) {
                        self.wake_body_and_island(idx);
                        let b = &mut self.list[idx];
                        if b.inv_mass > 0.0 {
                            b.vel = add(b.vel, scale(impulse, b.inv_mass));
                            b.still = 0.0;
                            if let Some(live) = &mut b.live {
                                if live.rides() { live.impact_cool = live.impact_cool.max(0.5); }
                            }
                        }
                    }
                }
            }
        }

        if !chip_runs.is_empty() {
            chip_runs.sort_unstable_by_key(|r| (r.y, r.z, r.x0));
            chip_runs.dedup_by_key(|r| (r.x0, r.y, r.z));
            self.change(chip_runs);
        }

        self.ballistic_targets_buf = proj_targets;
        self.shock_targets_buf = shock_targets;
        self.ballistic_events_buf = events;
    }

    pub(super) fn step(&mut self, h: f32, rest_budget: &mut usize) {
        self.stepping = true;
        #[cfg(test)]
        let mut lap = std::time::Instant::now();
        #[cfg(test)]
        let mut mark = |k: usize| { SPENT.with(|s| s.borrow_mut()[k] += lap.elapsed().as_secs_f64()); lap = std::time::Instant::now(); };
        // Propagate any external wake (direct `asleep = false`, `kick`, `drive`, `stir`, `shove`) to its entire island.
        self.solver_step = self.solver_step.wrapping_add(1);
        self.propagate_wakes();
        self.recent_contacts.retain(|_, ttl| {
            *ttl = ttl.saturating_sub(1);
            *ttl > 0
        });
        // What lives is moved by its motor; then what pulls and what touches.
        self.motors(h);
        self.knock_down(h);
        self.touches.clear();
        self.parted.clear();
        let water_active = self.sea_level.is_some() || self.water.wet() > 0 || self.water.flowing();
        let elec_active = !self.water.live_wires().is_empty();
        let thermal_plumes = if self.fire.burning() > 0 {
            self.fire.thermal_plumes()
        } else {
            Vec::new()
        };
        let mut sc = std::mem::take(&mut self.step_scratch);
        sc.found.clear();
        let found = &mut sc.found;
        let mut ploughed: Vec<[i32; 3]> = Vec::new();
        // What may still be torn this step, across every time through for what woke (`TORN`).
        // Each body's are an edit of their own (`torn_ends`): one edit round two cars far apart woke all that slept between.
        let (mut torn, mut torn_ends, mut tear_left): (Vec<[i32; 3]>, Vec<usize>, usize) = (Vec::new(), Vec::new(), TORN);
        let origin = self.origin;
        // Evaluate contraption sensors & thrusters BEFORE broadphase/collision gathering so any body woken
        // by a sensor (`BreakJoint`) or accelerated by a thruster's first powered impulse participates in
        // BVH sweeps, discrete contacts, and swept TOI CCD on the very same step (#1496).
        let joint_cfg = crate::joints::SolverConfig::default();
        let mut joint_bodies = std::mem::take(&mut self.joint_bodies_buf);
        joint_bodies.clear();
        let has_thrusters = !self.joints.thrusters().is_empty();
        let has_sensors = self.has_enabled_sensor();
        let has_cables = !self.joints.cables().is_empty();
        if self.joints.active_count() > 0 || has_thrusters || has_sensors || has_cables {
            self.invalidate_joint_world_anchors();
        }
        self.index();
        if has_sensors || has_thrusters {
            sc.island_joint_slots.clear();
            sc.list_to_joint_slot.clear();
            sc.list_to_joint_slot.resize(self.list.len(), usize::MAX);
            if has_sensors {
                // Proximity sensors can detect any body in the world (including jointed bodies and cable endpoints),
                // so pack all bodies when enabled sensors are present; scenes without enabled sensors pay zero cost.
                for (idx, b) in self.list.iter().enumerate() {
                    sc.list_to_joint_slot[idx] = sc.island_joint_slots.len();
                    sc.island_joint_slots.push(idx);
                    joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                        b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                    ));
                }
            } else {
                for t in self.joints.thrusters() {
                    if t.body_id == 0 {
                        continue;
                    }
                    if let Some(&idx) = self.id_to_idx.get(&t.body_id) {
                        if sc.list_to_joint_slot[idx] == usize::MAX {
                            sc.list_to_joint_slot[idx] = sc.island_joint_slots.len();
                            sc.island_joint_slots.push(idx);
                            let b = &self.list[idx];
                            joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                                b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                            ));
                        }
                    }
                }
            }
            if has_sensors && !joint_bodies.is_empty() {
                let ground = &mut self.ground;
                let _ = self.joints.evaluate_sensors(&joint_bodies, |ray_o, ray_d, max_r| {
                    let steps = (max_r * 2.0).ceil().clamp(1.0, 256.0) as i32;
                    for k in 1..=steps {
                        let s = (k as f32 * 0.5).min(max_r);
                        let c = origin.cell(add(ray_o, scale(ray_d, s)));
                        if ground.solid(c[0], c[1], c[2]) {
                            return Some(s);
                        }
                    }
                    None
                });
                let sensor_broken = self.joints.take_sensor_broken_joints();
                if !sensor_broken.is_empty() {
                    self.wake_joint_bodies(&sensor_broken);
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        joint_bodies[slot].asleep = self.list[idx].asleep;
                    }
                }
            }
            if has_thrusters && !joint_bodies.is_empty() {
                self.joints.step_thrusters(&mut joint_bodies, h);
                let mut thruster_woken = Vec::new();
                for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                    let sb = &joint_bodies[slot];
                    if self.list[idx].asleep && !sb.asleep {
                        thruster_woken.push(sb.id);
                    }
                    self.list[idx].vel = sb.vel;
                    self.list[idx].spin = sb.spin;
                }
                for bid in thruster_woken {
                    self.wake_body_id(bid);
                }
            }
            joint_bodies.clear();
        }
        let has_joints = self.joints.active_count() > 0;
        // Body against body via incremental `DynamicBvh` broadphase (#166, #1496):
        // Sleeping bodies perform 0 AABB computations, 0 proxy moves, and 0 BVH queries.
        let is_big = |b: &Body| ((b.count >= SMALL || b.persist_sleep) && !b.lump) || b.live.is_some();
        self.sync_broadphase_incremental(h);
        let mut pairs = std::mem::take(&mut self.pairs);
        sc.active_queries.clear();
        for (i, b) in self.list.iter().enumerate() {
            if b.asleep || b.ghostly() {
                continue;
            }
            let disp = [b.vel[0] * h, (b.vel[1] - G * h) * h, b.vel[2] * h];
            let tight = self.broadphase.bvh.leaf_tight_aabb(b.bvh_proxy).unwrap_or_else(|| b.aabb());
            sc.active_queries.push((i, tight.fat(0.15, disp, 1.0, 24.0)));
        }
        self.broadphase.bvh.query_active_pairs(&sc.active_queries, &mut pairs);
        // A sleeper that something awake touches wakes, with all that sleeps with it (sleep.rs), and has its turn in
        // this same step: its own pull, its touches on the world, and its touches on the rest of its island. So
        // the two that follow are gone through again for whatever the last time through woke (`turn`), until
        // nothing more wakes. Woken with no turn, a crate struck from above had nothing under it for that step and
        // was driven into the road, and the one on its roof into it (#335, #370).
        sc.turn_of.clear();
        sc.turn_of.extend(self.list.iter().map(|b| !b.asleep));
        let turn_of = &mut sc.turn_of;
        sc.tried_pair.clear();
        sc.tried_pair.resize(pairs.len(), false);
        let tried_pair = &mut sc.tried_pair;
        let slept = &mut sc.slept;
        const MAX_WAKE_PASSES: usize = 3;
        for wake_pass in 0..MAX_WAKE_PASSES {
        // (who sleeps as this time through begins: whoever of them is awake at its end was woken in it)
        slept.clear();
        slept.extend(self.list.iter().map(|b| b.asleep && !b.ghostly()));
        for i in 0..self.list.len() {
            let b = &mut self.list[i];
            // What sleeps is not stepped; and a ghost (living.rs) is where it is put, and meets bodies only.
            if !turn_of[i] || b.asleep || b.ghostly() {
                continue;
            }
            // Note: gravity (`-G * h_sub`) and spin damping (`1 - 0.4 * h_sub`) are applied per substep
            // inside the unified island TGS-Soft/XPBD loop below so stacks and joints see sub-stepped gravity (#1496).
            if water_active && b.inv_mass > 0.0 {
                let wpos = origin.told(b.pos);
                let buoy = self.water.compute_buoyancy(
                    wpos,
                    b.rot,
                    b.com,
                    b.size,
                    &b.cells,
                    b.vel,
                    b.spin,
                    self.sea_level,
                    b.enclosed_air(),
                );
                if buoy.submerged_cells > 0 {
                    b.vel = add(b.vel, scale(buoy.force, b.inv_mass * h));
                    let other_torque = sub(buoy.torque, buoy.rot_drag_torque);
                    let d_rot = b.turn_resist(scale(buoy.rot_drag_torque, h));
                    // Implicit Rayleigh damping factor p / (p + q) guarantees strict energy dissipation against
                    // the body's real inertia tensor even for slender beams or strided hollow shells (#334).
                    let p = -dot(b.spin, buoy.rot_drag_torque);
                    let q = dot(d_rot, buoy.rot_drag_torque);
                    let spin_drag = if p > 1e-12 && q > 0.0 && p.is_finite() && q.is_finite() {
                        scale(d_rot, p / (p + q))
                    } else {
                        [0.0; 3]
                    };
                    b.spin = add(b.spin, add(b.turn_resist(scale(other_torque, h)), spin_drag));
                    // Two-way hydrodynamic splash displacement when a moving body plunges into shallow water (#601).
                    if self.water.wet() > 0 && (b.vel[1] < -10.0 || dot(b.vel, b.vel) > 256.0) {
                        let disp = (buoy.submerged_cells as f32 * 0.025).clamp(0.15, 2.0);
                        let _ = self.water.displace(wpos[0], wpos[1], wpos[2], disp);
                    }
                }
            }
            // Thermal updraft impulse columns rising above blazing static fires (#601).
            // Never self-levitate a burning body off its own flames, and keep heavy grounded solids able to settle.
            if !thermal_plumes.is_empty()
                && !self.fire.alight.is_empty()
                && b.inv_mass > 0.0
                && !b.live.as_ref().is_some_and(|l| l.figure || l.ghost)
                && !self.fire.dynamic.iter().any(|bf| bf.body_id == b.id)
                && !(b.apart < 0.1 && b.count >= 16)
            {
                let wpos = origin.told(b.pos);
                let updraft = crate::fire::Fire::updraft_at(&thermal_plumes, wpos);
                if updraft[1] > 0.0 {
                    let mat_rho = weighs(b.stuff).max(0.15);
                    let size_factor = (16.0 / crate::math::fast_cbrt_pos(b.count.max(4) as f32)).clamp(0.15, 2.5);
                    let lift_scale = (0.55 / mat_rho).clamp(0.05, 2.2) * size_factor;
                    let mut acc = scale(updraft, lift_scale);
                    // Only very light foliage/small embers can exceed gravity; heavier solid debris feels bounded lift.
                    let max_ay = if b.stuff == LEAVES && b.count <= 24 { G * 1.6 } else { G * 0.35 };
                    if acc[1] > max_ay {
                        let s = max_ay / acc[1];
                        acc = scale(acc, s);
                    }
                    b.vel = add(b.vel, scale(acc, h));
                }
            }
            // Conductive shallow water & live wire electrical hazard stalling rolling vehicles (#601).
            if elec_active && b.live.as_ref().is_some_and(|l| l.rides()) {
                let wpos = origin.told(b.pos);
                let wheel_y = wpos[1] - b.com[1] - 1.5;
                let s_com = self.water.electricity_sample(wpos[0], wpos[1], wpos[2], self.sea_level);
                let s_wheel = self.water.electricity_sample(wpos[0], wheel_y, wpos[2], self.sea_level);
                let (charge, via_water, wire_id) = if s_wheel.0 >= s_com.0 { s_wheel } else { s_com };
                if charge > 0.15 {
                    let already_stalled = b.live.as_ref().is_some_and(|l| l.is_stalled());
                    if let Some(live) = b.live.as_mut() {
                        live.apply_electrical_shock(charge, 2.5);
                    }
                    if !already_stalled {
                        self.water.record_electric_arc(crate::water::ElectricArcEvent {
                            source_id: wire_id,
                            pos: [wpos[0], wheel_y.max(wpos[1] - b.com[1]), wpos[2]],
                            intensity: charge,
                            water_conducted: via_water,
                            target_body_id: b.id,
                        });
                    }
                }
            }

            b.age += h;
            b.apart += h;
            b.knock = 0.0;
            b.footing = [f32::MAX, f32::MIN, f32::MAX, f32::MIN];
            let (pos, rot) = (b.pos, b.rot);
            // Batch-rotate all contact sample points 4-wide via `wasm32::simd128` (`quat_rotate_same4`, bit-exact with `turn`, #1496).
            {
                let b = &mut self.list[i];
                b.turned.clear();
                b.turned.reserve(b.points.len());
                let chunks = b.points.chunks_exact(4);
                let rem = chunks.remainder();
                for ch in chunks {
                    let arr = [ch[0], ch[1], ch[2], ch[3]];
                    let rot4 = crate::simd::quat_rotate_same4(rot, &arr);
                    b.turned.extend_from_slice(&rot4);
                }
                for &pt in rem {
                    b.turned.push(turn(rot, pt));
                }
            }
            // Its points in what gives way to it (kinds.rs `gives_way`, leaves): how much they take, where they are,
            // and one of the cells, for the rustle's colour. A car fast enough tears what it goes through (`TEARS`).
            let (mut give, mut brushed, mut brush_at, mut brush_kind) = (0.0f32, 0u32, [0.0f32; 3], 0);
            let tears = self.list[i].live.as_ref().is_some_and(|live| live.rides() && !live.figure) && dot(self.list[i].vel, self.list[i].vel) > TEARS * TEARS;
            let rides_body = self.list[i].live.as_ref().is_some_and(|live| live.rides());
            let felled_body = self.list[i].felled.is_some();
            let body_upright = turn(rot, [0.0, 1.0, 0.0])[1] > 0.5;
            let felled_upright = felled_body && body_upright;
            let ploughs_rubble = self.list[i].live.as_ref().is_some_and(|live| live.going() && !live.figure);
            let v_pred = [self.list[i].vel[0], self.list[i].vel[1] - G * h, self.list[i].vel[2]];
            let spin_cur = self.list[i].spin;
            let max_pt_speed = dot(v_pred, v_pred).sqrt() + dot(spin_cur, spin_cur).sqrt() * self.list[i].radius;
            let do_sweep = max_pt_speed * h >= 1.05;
            for k in 0..self.list[i].turned.len() {
                let r = self.list[i].turned[k];
                let p = add(pos, r);
                // The cell the point is in, counted as the point is (the way out of it is worked out so), and the
                // cell of the world that is.
                let cell = [p[0].floor() as i32, p[1].floor() as i32, p[2].floor() as i32];
                let at = origin.out(cell);
                self.tried += 1;
                if !self.ground.solid(at[0], at[1], at[2]) {
                    // Swept TOI speculative contact for fast bodies so cars/debris cannot tunnel 10 cm walls (#1496).
                    if do_sweep {
                        let v_pt = add(v_pred, cross(spin_cur, r));
                        let disp = scale(v_pt, h);
                        if dot(disp, disp) >= 1.05 * 1.05 {
                            if let Some((n, sep, _toi)) = sweep_world_point(
                                p,
                                cell,
                                disp,
                                r,
                                rides_body,
                                felled_body,
                                ploughs_rubble,
                                origin,
                                &mut self.ground,
                            ) {
                                let r_use = if felled_upright { self.list[i].on_its_line(r) } else { r };
                                found.push((r_use, [0.0; 3], n, -sep));
                            }
                        }
                    }
                    continue;
                }
                // Leaves are gone through, not touched (#1447): no push out of them, only the drag they make below.
                // Still run swept TOI CCD when fast so a point starting inside foliage cannot tunnel an adjacent wall.
                let gives = self.ground.yields(at[0], at[1], at[2]);
                if gives > 0.0 {
                    give += gives;
                    brushed += 1;
                    brush_at = add(brush_at, p);
                    if brush_kind == 0 {
                        brush_kind = self.ground.kind(at[0], at[1], at[2]);
                    }
                    // Torn round the point, not at it alone: a car's points are a few cells apart, and the hedge
                    // between them stood as a lattice of the car's shape.
                    if tears {
                        for d in 0..27 {
                            let c = [at[0] + d % 3 - 1, at[1] + d / 3 % 3 - 1, at[2] + d / 9 - 1];
                            if tear_left > 0 && self.ground.yields(c[0], c[1], c[2]) > 0.0 {
                                torn.push(c);
                                tear_left -= 1;
                            }
                        }
                    }
                    if do_sweep {
                        let v_pt = add(v_pred, cross(spin_cur, r));
                        let disp = scale(v_pt, h);
                        if dot(disp, disp) >= 1.05 * 1.05 {
                            if let Some((n, sep, _toi)) = sweep_world_point(
                                p,
                                cell,
                                disp,
                                r,
                                rides_body,
                                felled_body,
                                ploughs_rubble,
                                origin,
                                &mut self.ground,
                            ) {
                                let r_use = if felled_upright { self.list[i].on_its_line(r) } else { r };
                                found.push((r_use, [0.0; 3], n, -sep));
                            }
                        }
                    }
                    continue;
                }
                // A living thing that is told to go ploughs through loose rubble, from standing too: a car that broke a wall sat on the heap
                // with its belly caught on it, and could go neither on nor back.
                if self.list[i].live.as_ref().is_some_and(|live| live.going() && !live.figure) && ploughed.len() < 48 && rubble(self.ground.kind(at[0], at[1], at[2])) {
                    ploughed.push(at);
                    if do_sweep {
                        let v_pt = add(v_pred, cross(spin_cur, r));
                        let disp = scale(v_pt, h);
                        if dot(disp, disp) >= 1.05 * 1.05 {
                            if let Some((n, sep, _toi)) = sweep_world_point(
                                p,
                                cell,
                                disp,
                                r,
                                rides_body,
                                felled_body,
                                ploughs_rubble,
                                origin,
                                &mut self.ground,
                            ) {
                                let r_use = if felled_upright { self.list[i].on_its_line(r) } else { r };
                                found.push((r_use, [0.0; 3], n, -sep));
                            }
                        }
                    }
                    continue;
                }
                // What rides on feet goes up over the top of a step it meets low down, as a wheel would: pushed back
                // out of the riser's face, a car at 190 km/h that grazed one with a corner was stopped dead and broke.
                let rides = self.list[i].live.as_ref().is_some_and(|live| live.rides());
                if r[1] < 0.0 && rides && !self.ground.stops(at[0], at[1] + 1, at[2]) {
                    found.push((r, [0.0; 3], [0.0, 1.0, 0.0], (cell[1] + 1) as f32 - p[1]));
                    continue;
                }
                // Sloped voxel terrain (hills and ramps): use the continuous surface normal rather than a 90° riser
                // or a deeply-buried radial `unit(-r)` wedge pinch (#364).
                // A lamp or a sign that a car sweeps off its foot too (#1450): on a street of 10% its foot caught on the
                // next riser, spun it round as it stood and kept it on the bonnet for a second.
                if (rides || self.list[i].felled.is_some())
                    && let Some((n, deep)) = ride_slope_contact(p, cell, r, origin, &mut self.ground)
                {
                    // (Its foot, that is: what lies rolls on its sides.)
                    let r = if body_upright { self.list[i].on_its_line(r) } else { r };
                    found.push((r, [0.0; 3], n, deep));
                    continue;
                }
                if rides {
                    // A wall beside it (a kerb's face, a walkway, a building) drawn off the grid: its own face, not
                    // a riser of its staircase, so a graze scrapes and is not a head-on stop (#704).
                    if let Some((n, deep)) = ride_wall_contact(p, cell, r, origin, &mut self.ground) {
                        found.push((r, [0.0; 3], n, deep));
                        continue;
                    }
                }
                // Shut in deep: search up to 3 cells, then 4..=8 for fast vehicles; if still buried, push coherent
                // opposite velocity for moving vehicles so symmetric corners never pinch inward along Z (#364).
                let vel = self.list[i].vel;
                let ground = &mut self.ground;
                let out_of = if self.list[i].live.is_some() { r } else { [0.0; 3] };
                let (n, deep) = way_back(p, cell, out_of, |c| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) })
                    .or_else(|| rides.then(|| way_deep(p, cell, out_of, |c| { let c = origin.out(c); ground.stops(c[0], c[1], c[2]) })).flatten())
                    .unwrap_or_else(|| {
                        let fallback = if rides && dot(vel, vel) > 100.0 && dot(r, vel) > 0.0 {
                            unit(scale(vel, -1.0))
                        } else if rides {
                            let a = if r[0].abs() >= r[1].abs() && r[0].abs() >= r[2].abs() { 0 } else if r[1].abs() >= r[2].abs() { 1 } else { 2 };
                            let mut n = [0.0f32; 3];
                            n[a] = if r[a] > 0.0 { -1.0 } else { 1.0 };
                            n
                        } else {
                            unit(scale(r, -1.0))
                        };
                        (fallback, 1.0)
                    });
                found.push((r, [0.0; 3], n, deep));
            }
            self.held_off(i, found);
            if torn.len() > torn_ends.last().copied().unwrap_or(0) {
                torn_ends.push(torn.len());
            }
            let held = give / self.list[i].points.len().max(1) as f32;
            if let Some(live) = self.list[i].live.as_mut() {
                live.brush = held;
            }
            if brushed > 0 {
                // What gives way slows a body by the share of it that is in it: a brick in a crown falls at a third
                // of a metre a second for each unit of `gives_way`'s rate, a car with its nose in a hedge loses a little.
                let b = &mut self.list[i];
                let keep = (1.0 - held * h).max(0.0);
                b.vel = scale(b.vel, keep);
                b.spin = scale(b.spin, keep);
                // A rustle and a few leaves thrown, every `RUSTLE` seconds of its own while it moves through them.
                let fast = dot(b.vel, b.vel);
                if fast > 4.0 * 4.0 && (b.age / RUSTLE).floor() != ((b.age - h) / RUSTLE).floor() {
                    let c = origin.told(scale(brush_at, 1.0 / brushed as f32));
                    let amount = (brushed as f32 * fast.sqrt() / 60.0).clamp(1.0, 24.0) as u32;
                    self.record(DUST, &[c[0].to_bits(), c[1].to_bits(), c[2].to_bits(), brush_kind as u32, amount]);
                }
            }
            if found.iter().any(|f| f.3 >= 0.0) {
                self.list[i].apart = 0.0;
            }
            keep(found, i, NONE, rot, &mut self.touches);
        }
        if !torn.is_empty() {
            let mut from = 0;
            for &end in &torn_ends {
                let one = &mut torn[from..end];
                one.sort_unstable();
                let runs: Vec<Run> = one.iter().enumerate().filter(|&(k, c)| k == 0 || one[k - 1] != *c).map(|(_, c)| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect();
                self.change(runs);
                from = end;
            }
            torn.clear();
            torn_ends.clear();
        }
        if !ploughed.is_empty() {
            ploughed.sort_unstable();
            ploughed.dedup();
            for c in ploughed.iter().step_by(6) {
                let kind = self.ground.kind(c[0], c[1], c[2]);
                self.record(DUST, &[(c[0] as f32 + 0.5).to_bits(), (c[1] as f32 + 0.5).to_bits(), (c[2] as f32 + 0.5).to_bits(), kind as u32, 6]);
            }
            self.change(ploughed.iter().map(|c| Run { x0: c[0], x1: c[0] + 1, y: c[1], z: c[2], kind: 0 }).collect());
            ploughed.clear();
        }
        #[cfg(test)]
        mark(0);
        for (at, &(p, q)) in pairs.iter().enumerate() {
            if tried_pair[at] {
                continue;
            }
            let big_p = is_big(&self.list[p]);
            let big_q = is_big(&self.list[q]);
            // Small against small is not tried (`SMALL`): a lump lands on the world and on big things.
            if !big_p && !big_q {
                continue;
            }
            // Which of a pair is first: the big one if only one is big; of two big ones, the one with the lower id,
            // whatever their places in the list. Those change when another body is taken out of it, and with them
            // went which was first, the key its touches were kept under, and so the pushes kept for them.
            let (i, j) = if big_p && big_q { if self.list[p].id <= self.list[q].id { (p, q) } else { (q, p) } } else if big_p { (p, q) } else { (q, p) };
            // (a ghost waits where it is put: against a sleeper it is one more sleeper, struck or not)
            if (self.list[i].asleep || self.list[i].ghostly()) && (self.list[j].asleep || self.list[j].ghostly()) {
                continue;
            }
            tried_pair[at] = true;
            let (a, b) = (&self.list[i], &self.list[j]);
            // A detached panel/lump copied from a vehicle's own skin must not self-collide with its parent
            // or sibling hulk/chunks sharing the same root `skin_parent` (#584).
            if (b.lump && b.skin_parent != 0 && (b.skin_parent == a.id || b.skin_parent == a.skin_parent))
                || (a.lump && a.skin_parent != 0 && (a.skin_parent == b.id || a.skin_parent == b.skin_parent))
            {
                continue;
            }
            let apart = sub(b.pos, a.pos);
            let v_rel = sub(a.vel, b.vel);
            let sweep_ext = dot(v_rel, v_rel).sqrt() * h + 0.15;
            let reach = a.radius + b.radius + sweep_ext;
            if dot(apart, apart) > reach * reach {
                continue;
            }
            // Two rolling vehicles meet as whole hulls, parted one way (hull.rs): cell by cell a car in another's
            // hollow cabin touched nothing, and its shell was pushed the short way, into the cabin or up over the roof.
            // When a living vehicle (`hull`) meets a non-hulled living body (`figure` / `ghost`), collide against the
            // solid `Hull` OBB instead of hollow 1-cell walls so people cannot walk through doors/windows.
            let hull_a = a.live.as_ref().and_then(|live| live.hull.as_ref());
            let hull_b = b.live.as_ref().and_then(|live| live.hull.as_ref());
            let mut skip_cells = false;
            if let (Some(ha), Some(hb)) = (hull_a, hull_b) {
                self.paired += (a.points.len() + b.points.len()) as u32;
                if let Some((n, deep)) = hull::meet(a, ha, b, hb, found) {
                    self.parted.push((i, j, n, deep));
                } else {
                    let _ = hull::meet_speculative(a, ha, b, hb, h, found);
                }
                skip_cells = true;
            } else if let Some(ha) = hull_a {
                if b.live.is_some() {
                    self.paired += (a.points.len() + b.points.len()) as u32;
                    hull::meet_body(a, ha, b, true, found);
                    skip_cells = true;
                } else if b.felled.is_some() {
                    self.paired += b.points.len() as u32;
                    hull::meet_post(a, ha, b, true, found);
                    skip_cells = true;
                }
            } else if let Some(hb) = hull_b {
                if a.live.is_some() {
                    self.paired += (a.points.len() + b.points.len()) as u32;
                    hull::meet_body(b, hb, a, false, found);
                    skip_cells = true;
                } else if a.felled.is_some() {
                    self.paired += a.points.len() as u32;
                    hull::meet_post(b, hb, a, false, found);
                    skip_cells = true;
                }
            }
            for (one, other, flip) in [(i, j, false), (j, i, true)].into_iter().take(if skip_cells { 0 } else { 2 }) {
                let (a, b) = (&self.list[one], &self.list[other]);
                self.paired += a.points.len() as u32;
                // Precompute b's inverse rotation matrix ONCE per pair and filter points 4-wide in SIMD128 (#1496).
                let [r0, r1, r2] = crate::math::quat_to_inv_rot_mat(b.rot);
                let b_r2 = b.radius * b.radius;
                let b_size = [b.size[0] as f32, b.size[1] as f32, b.size[2] as f32];
                let dpos = sub(a.pos, b.pos);
                let chunks = a.turned.chunks_exact(4);
                let rem = chunks.remainder();
                for ch in chunks {
                    let arr = [ch[0], ch[1], ch[2], ch[3]];
                    let (mut mask, rbs, qs) = crate::simd::narrowphase_box_filter_4(
                        dpos, b_r2, r0, r1, r2, b.com, b_size, &arr,
                    );
                    while mask != 0 {
                        let lane = mask.trailing_zeros() as usize;
                        mask &= mask - 1;
                        let q = qs[lane];
                        let cell = [q[0] as i32, q[1] as i32, q[2] as i32];
                        if b.cells[b.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] == 0 {
                            continue;
                        }
                        let ra = arr[lane];
                        let rb = rbs[lane];
                        let (n, deep) = way_out(q, cell, |c| b.solid(c)).unwrap_or_else(|| {
                            (unit([dot(r0, rb), dot(r1, rb), dot(r2, rb)]), 1.0)
                        });
                        let n = turn(b.rot, n);
                        if flip { found.push((rb, ra, scale(n, -1.0), deep)) } else { found.push((ra, rb, n, deep)) }
                    }
                }
                for &ra in rem {
                    let rb = [dpos[0] + ra[0], dpos[1] + ra[1], dpos[2] + ra[2]];
                    if rb[0] * rb[0] + rb[1] * rb[1] + rb[2] * rb[2] > b_r2 {
                        continue;
                    }
                    let qx_l = r0[0] * rb[0] + r0[1] * rb[1] + r0[2] * rb[2] + b.com[0];
                    if qx_l < 0.0 || qx_l >= b_size[0] { continue; }
                    let qy_l = r1[0] * rb[0] + r1[1] * rb[1] + r1[2] * rb[2] + b.com[1];
                    if qy_l < 0.0 || qy_l >= b_size[1] { continue; }
                    let qz_l = r2[0] * rb[0] + r2[1] * rb[1] + r2[2] * rb[2] + b.com[2];
                    if qz_l < 0.0 || qz_l >= b_size[2] { continue; }
                    let cell = [qx_l as i32, qy_l as i32, qz_l as i32];
                    if b.cells[b.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] == 0 {
                        continue;
                    }
                    let q = [qx_l, qy_l, qz_l];
                    let (n, deep) = way_out(q, cell, |c| b.solid(c)).unwrap_or_else(|| {
                        (unit([dot(r0, rb), dot(r1, rb), dot(r2, rb)]), 1.0)
                    });
                    let n = turn(b.rot, n);
                    // Always told as: the first body of the pair is pushed along n.
                    if flip { found.push((rb, ra, scale(n, -1.0), deep)) } else { found.push((ra, rb, n, deep)) }
                }
            }
            // Swept body-body speculative CCD when fast bodies have not yet overlapped discretely (#1496).
            // Matches `sweep_world_point`'s high-speed threshold (`>= 2.5 cells/step` = 300 cells/s at 120 Hz)
            // so world and body-body impacts stay time-aligned while preventing high-speed tunneling.
            if !skip_cells && found.is_empty() && dot(v_rel, v_rel) * h * h >= 2.5 * 2.5 {
                for (one, other, flip) in [(i, j, false), (j, i, true)] {
                    let (a, b) = (&self.list[one], &self.list[other]);
                    let disp = scale(sub(a.vel, b.vel), h);
                    let dist = dot(disp, disp).sqrt();
                    if dist < 0.35 || !dist.is_finite() {
                        continue;
                    }
                    let dir = scale(disp, 1.0 / dist);
                    for &ra in &a.turned {
                        if dot(ra, dir) < -0.25 * a.radius {
                            continue;
                        }
                        let pt_o = add(a.pos, ra);
                        if let Some((t_hit, _, _, wn)) = b.ray_cell(pt_o, dir, 0.0, dist) {
                            let n_out = if dot(wn, dir) <= 0.0 { wn } else { scale(wn, -1.0) };
                            let sep = (t_hit * (-dot(dir, n_out))).max(0.0);
                            let rb = sub(add(pt_o, scale(dir, t_hit)), b.pos);
                            if flip {
                                found.push((rb, ra, scale(n_out, -1.0), -sep));
                            } else {
                                found.push((ra, rb, n_out, -sep));
                            }
                        }
                    }
                }
            }
            if !found.is_empty() {
                let any_real = found.iter().any(|f| f.3 >= 0.0);
                let (id_a, id_b) = (self.list[i].id, self.list[j].id);
                let edge = if id_a < id_b { (id_a, id_b) } else { (id_b, id_a) };
                self.recent_contacts.insert(edge, CONTACT_TTL);
                // A lump on a body that does not live holds neither of the two up: each has touched something, for
                // whether it is at rest (`apart`, and `footing` below), only by the world and by what is not such a
                // pair. Lumps met none of these before #335. With every lump about a storey counted as its footing, a
                // storey that hung out past the wall under it was at rest there, and was put down in the air. And
                // with the body counted as the lump's, a lump that landed on a raft afloat, or on a crate that sleeps
                // where it lies, was at rest on it and was made cells of the world there, in the air over the water
                // or on the crate's roof; the raft, against those, was then at rest too, and was frozen at the
                // waterline. A lump lies on such a body as a body, and is put down when what is under it is the world.
                let loose = self.list[j].lump && self.list[i].live.is_none();
                for k in [i, j] {
                    if any_real && !loose {
                        self.list[k].apart = 0.0;
                    }
                    if self.list[k].asleep || self.list[k].island_id != 0 {
                        self.wake_body_and_island(k);
                    }
                }
            }
            keep(found, i, j, self.list[i].rot, &mut self.touches);
        }
        // Whoever that woke has its turn: moved by its motor if it lives, then as everything awake was above.
        // Bounded to `MAX_WAKE_PASSES` so a cascaded crash never stalls a substep; on the final pass, sync `live.was`
        // for any newly woken body so next step's delta-V accounting is clean without running an un-collided motor step.
        if wake_pass + 1 == MAX_WAKE_PASSES {
            for i in 0..self.list.len() {
                if slept[i] && !self.list[i].asleep {
                    let vel = self.list[i].vel;
                    if let Some(live) = &mut self.list[i].live {
                        live.was = vel;
                    }
                }
            }
            break;
        }
        let mut woke = false;
        sc.active_queries.clear();
        for i in 0..self.list.len() {
            turn_of[i] = slept[i] && !self.list[i].asleep;
            if turn_of[i] {
                woke = true;
                self.motor_of(i, h);
                let b = &self.list[i];
                let disp = [b.vel[0] * h, (b.vel[1] - G * h) * h, b.vel[2] * h];
                sc.active_queries.push((i, b.aabb().fat(0.15, disp, 1.0, 24.0)));
            }
        }
        if !woke {
            break;
        }
        // Query incremental BVH ONLY for the newly woken bodies to cascade pairs in the same step (O(1) dedup).
        if !sc.active_queries.is_empty() {
            if wake_pass == 0 {
                sc.seen_pairs.clear();
                sc.seen_pairs.extend(pairs.iter().copied());
            }
            sc.extra_pairs.clear();
            self.broadphase.bvh.query_active_pairs(&sc.active_queries, &mut sc.extra_pairs);
            for &p in &sc.extra_pairs {
                if sc.seen_pairs.insert(p) {
                    pairs.push(p);
                    tried_pair.push(false);
                }
            }
        }
        }
        self.pairs = pairs;
        #[cfg(test)]
        mark(1);
        // Pre-solve contact metadata (approach speed, restitution, friction, effective mass).
        // Legs handle figures' traction (0.03 body friction); tyres handle rolling vehicles' traction.
        // Metal bodywork glances at 0.24, while masonry/debris keeps 0.7.
        for b in &mut self.list {
            if let Some(live) = &mut b.live {
                live.given = [0.0; 3];
            }
        }
        let person = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.figure);
        let rides = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.rides());
        sc.vehicles.clear();
        sc.vehicles.extend(self.touches.iter().map(|t| rides(t.a) || rides(t.b)));
        let hulled = |i: usize| i != NONE && self.list[i].live.as_ref().is_some_and(|live| live.hull.is_some());
        sc.hulls.clear();
        sc.hulls.extend(self.touches.iter().map(|t| hulled(t.a) && hulled(t.b)));
        sc.rubs.clear();
        sc.rubs.extend(self.touches.iter().enumerate().map(|(i, t)|
            if person(t.a) || person(t.b) { 0.03 } else if sc.vehicles[i] { 0.24 } else { 0.7 }));
        // Store approach speeds before any contact is solved (including one step of gravity & spin damping
        // so impact speed & restitution match full-step arrival identically).
        let g_step = [0.0, -G * h, 0.0];
        let spin_keep = 1.0 - 0.4 * h;
        for t in &mut self.touches {
            let ba = &self.list[t.a];
            let va = if !ba.asleep && !ba.ghostly() {
                add(add(ba.vel, g_step), cross(scale(ba.spin, spin_keep), t.ra))
            } else {
                ba.speed_at(t.ra)
            };
            let vb = if t.b == NONE {
                [0.0; 3]
            } else {
                let bb = &self.list[t.b];
                if !bb.asleep && !bb.ghostly() {
                    add(add(bb.vel, g_step), cross(scale(bb.spin, spin_keep), t.rb))
                } else {
                    bb.speed_at(t.rb)
                }
            };
            t.closing = dot(sub(va, vb), t.n);
        }
        // Restitution target computed once from pre-solve approach speed (rigid-bodies Rule 7).
        let lives = |i: usize| i != NONE && self.list[i].live.is_some();
        sc.rebounds.clear();
        sc.rebounds.extend(self.touches.iter().zip(&sc.vehicles).map(|(t, &vehicle)|
            if vehicle { if t.closing < -50.0 { -t.closing * 0.1 } else { 0.0 } } else if lives(t.a) || lives(t.b) { 0.0 } else if t.closing < -40.0 { -t.closing * 0.12 } else { 0.0 }));
        let n_bodies = self.list.len();
        sc.world_inv_i.resize(n_bodies, [[0.0; 3]; 3]);
        sc.world_inv_i_ready.clear();
        sc.world_inv_i_ready.resize(n_bodies, false);
        sc.ways.clear();
        sc.inv_weights.clear();
        for t in &self.touches {
            if !sc.world_inv_i_ready[t.a] {
                let ba = &self.list[t.a];
                sc.world_inv_i[t.a] = crate::math::world_inv_inertia_from_rot(ba.rot, &ba.inv_inertia);
                sc.world_inv_i_ready[t.a] = true;
            }
            let ia = sc.world_inv_i[t.a];
            let ib = if t.b == NONE {
                [[0.0; 3]; 3]
            } else {
                if !sc.world_inv_i_ready[t.b] {
                    let bb = &self.list[t.b];
                    sc.world_inv_i[t.b] = crate::math::world_inv_inertia_from_rot(bb.rot, &bb.inv_inertia);
                    sc.world_inv_i_ready[t.b] = true;
                }
                sc.world_inv_i[t.b]
            };
            let across = if t.n[1].abs() < 0.9 { unit(cross(t.n, [0.0, 1.0, 0.0])) } else { unit(cross(t.n, [1.0, 0.0, 0.0])) };
            let ds = [t.n, across, cross(t.n, across)];
            let spins_a = ds.map(|d| mul(&ia, cross(t.ra, d)));
            let spins_b = if t.b == NONE { [[0.0; 3]; 3] } else { ds.map(|d| mul(&ib, cross(t.rb, d))) };
            let inv_ma = self.list[t.a].inv_mass;
            let inv_mb = if t.b == NONE { 0.0 } else { self.list[t.b].inv_mass };
            let weights = [0, 1, 2].map(|k| {
                let mut w = inv_ma + dot(cross(spins_a[k], t.ra), ds[k]);
                if t.b != NONE {
                    w += inv_mb + dot(cross(spins_b[k], t.rb), ds[k]);
                }
                w
            });
            let inv_w = weights.map(|w| if w > 0.0 { 1.0 / w } else { 0.0 });
            sc.ways.push((ds, weights, spins_a, spins_b));
            sc.inv_weights.push(inv_w);
        }
        sc.manifold_keys.clear();
        for t in &self.touches {
            let live_a = self.list[t.a].live.as_ref();
            let live_b = if t.b != NONE { self.list[t.b].live.as_ref() } else { None };
            if live_a.is_some() || live_b.is_some() {
                sc.manifold_keys.push(None);
                continue;
            }
            let id_a = self.list[t.a].id;
            let id_b = if t.b == NONE { crate::solver::WORLD_BODY_ID } else { self.list[t.b].id };
            let local_ra = back(self.list[t.a].rot, t.ra);
            sc.manifold_keys.push(Some(crate::solver::ManifoldKey::new(id_a, id_b, contact_feature_key(local_ra, t.n))));
        }
        sc.sub_touches.clear();
        sc.sub_touches.extend(self.touches.iter().map(|t| SubTouch {
            sep: -t.depth,
            sub_jn: 0.0,
            sub_jt: [0.0, 0.0],
            max_pen: t.depth.max(0.0),
            speculative: t.depth < 0.0,
            bounced: false,
        }));
        sc.touch_targets.clear();
        sc.touch_targets.resize(self.touches.len(), 0.0);
        sc.solver_vels.clear();
        sc.solver_vels.extend(self.list.iter().map(|b| SolverVel::new(b.vel, b.spin, b.inv_mass)));
        sc.color_used.clear();
        sc.color_used.resize(n_bodies, 0);
        sc.simple_world_islands.clear();

        // Build per-island connected components via `IslandSolver` over body-body touches and active joints (#1496).
        // Contacts and `JointSet` constraints are solved together per island with substepped TGS-Soft / XPBD,
        // retiring the old 56-round `PILE_ROUNDS` hack and eliminating joint-vs-contact fighting.
        self.islands.reset(n_bodies);
        for t in &self.touches {
            if t.b != NONE {
                self.islands.union(t.a, t.b);
            }
        }
        if has_joints {
            for j in self.joints.joints() {
                if j.broken || j.body_a == 0 || j.body_b == 0 {
                    continue;
                }
                if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&j.body_a), self.id_to_idx.get(&j.body_b)) {
                    self.islands.union(ia, ib);
                }
            }
        }
        let built_islands = self.islands.build_islands(n_bodies);
        let n_islands = built_islands.len();
        sc.island_of.clear();
        sc.island_of.resize(n_bodies, usize::MAX);
        if sc.island_members.len() < n_islands {
            sc.island_members.resize_with(n_islands, Vec::new);
            sc.island_touches.resize_with(n_islands, Vec::new);
            sc.island_joints.resize_with(n_islands, Vec::new);
            sc.island_parted.resize_with(n_islands, Vec::new);
        }
        for isl_idx in 0..n_islands {
            sc.island_members[isl_idx].clear();
            sc.island_touches[isl_idx].clear();
            sc.island_joints[isl_idx].clear();
            sc.island_parted[isl_idx].clear();
            sc.island_members[isl_idx].extend_from_slice(&built_islands[isl_idx].members);
            for &m in &sc.island_members[isl_idx] {
                sc.island_of[m] = isl_idx;
            }
        }
        for (ti, t) in self.touches.iter().enumerate() {
            let isl = sc.island_of[t.a];
            if isl != usize::MAX {
                sc.island_touches[isl].push(ti);
            }
        }
        if has_joints {
            for (ji, j) in self.joints.joints().iter().enumerate() {
                if j.broken {
                    continue;
                }
                let isl = if j.body_a != 0 {
                    self.id_to_idx.get(&j.body_a).map_or(usize::MAX, |&idx| sc.island_of[idx])
                } else if j.body_b != 0 {
                    self.id_to_idx.get(&j.body_b).map_or(usize::MAX, |&idx| sc.island_of[idx])
                } else {
                    usize::MAX
                };
                if isl != usize::MAX {
                    sc.island_joints[isl].push(ji);
                }
            }
        }
        for (pi, &(a, _, _, _)) in self.parted.iter().enumerate() {
            let isl = sc.island_of[a];
            if isl != usize::MAX {
                sc.island_parted[isl].push(pi);
            }
        }

        sc.body_dp.clear();
        sc.body_dp.resize(n_bodies, [0.0; 3]);
        sc.body_dtheta.clear();
        sc.body_dtheta.resize(n_bodies, [0.0; 3]);
        sc.pos_start.clear();
        sc.pos_start.extend(self.list.iter().map(|b| b.pos));
        sc.accum_dp.clear();
        sc.accum_dp.resize(n_bodies, [0.0; 3]);
        sc.grounded.clear();
        sc.grounded.resize(n_bodies, false);
        sc.list_to_joint_slot.clear();
        sc.list_to_joint_slot.resize(n_bodies, usize::MAX);

        let has_cache = !self.manifold_cache.is_empty();
        let mut joint_events: Vec<crate::joints::JointEvent> = Vec::new();
        let mut joint_woken_ids: Vec<u32> = Vec::new();
        #[cfg(test)]
        let mut total_island_sweeps = 0.0f64;
        #[cfg(test)]
        let mut max_island_sweeps = 0.0f64;
        #[cfg(test)]
        let mut max_island_pushes = 0.0f64;

        for isl_idx in 0..n_islands {
            let members = &sc.island_members[isl_idx];
            // Sleeping islands pay zero solver and integration cost.
            if !members.iter().any(|&m| !self.list[m].asleep) {
                continue;
            }
            let isl_touches = &mut sc.island_touches[isl_idx];
            let isl_joints = &sc.island_joints[isl_idx];
            let isl_parted = &sc.island_parted[isl_idx];

            // Fast path: free-flying island with no contacts and no joints.
            if isl_touches.is_empty() && isl_joints.is_empty() && isl_parted.is_empty() {
                for &m in members {
                    let b = &mut self.list[m];
                    if b.asleep || b.ghostly() {
                        continue;
                    }
                    b.vel[1] -= G * h;
                    b.spin = scale(b.spin, 1.0 - 0.4 * h);
                    b.pos = add(b.pos, scale(b.vel, h));
                    b.rot = integrate_rot(b.rot, b.spin, h);
                }
                continue;
            }

            // Fast path: defer independent single-body static-world islands to one 4-wide SIMD128 batch pass (#1496).
            if members.len() == 1
                && isl_joints.is_empty()
                && isl_parted.is_empty()
                && !isl_touches.is_empty()
                && isl_touches.iter().all(|&ti| self.touches[ti].b == NONE && !sc.hulls[ti] && !sc.sub_touches[ti].speculative)
            {
                sc.simple_world_islands.push(isl_idx);
                continue;
            }

            // Bottom-up contact ordering: world ground touches first, then body-body touches ascending by Y.
            let list_ref = &self.list;
            let touches_ref = &self.touches;
            isl_touches.sort_unstable_by(|&ia, &ib| {
                let ta = &touches_ref[ia];
                let tb = &touches_ref[ib];
                let wa = ta.b != NONE;
                let wb = tb.b != NONE;
                wa.cmp(&wb).then_with(|| {
                    let ya = if ta.b == NONE {
                        list_ref[ta.a].pos[1]
                    } else {
                        list_ref[ta.a].pos[1].min(list_ref[ta.b].pos[1])
                    };
                    let yb = if tb.b == NONE {
                        list_ref[tb.a].pos[1]
                    } else {
                        list_ref[tb.a].pos[1].min(list_ref[tb.b].pos[1])
                    };
                    ya.total_cmp(&yb)
                        .then_with(|| ta.a.cmp(&tb.a))
                        .then_with(|| ta.b.cmp(&tb.b))
                        .then_with(|| ia.cmp(&ib))
                })
            });

            let isl_has_joints = !isl_joints.is_empty();
            let isl_has_big_bb = isl_touches.iter().any(|&ti| {
                let t = &self.touches[ti];
                if t.b == NONE {
                    return false;
                }
                let big = |b: &Body| (!b.lump && b.count >= SMALL) || b.persist_sleep || b.live.is_some();
                big(&self.list[t.a]) && big(&self.list[t.b])
            });
            let isl_has_hull = isl_touches.iter().any(|&ti| sc.hulls[ti]);
            let isl_has_spec = isl_touches.iter().any(|&ti| sc.sub_touches[ti].speculative);

            let mut max_speed = 0.0f32;
            for &m in members {
                let b = &self.list[m];
                if !b.asleep && !b.ghostly() {
                    let s = dot(b.vel, b.vel).sqrt() + dot(b.spin, b.spin).sqrt() * b.radius;
                    max_speed = max_speed.max(s);
                }
            }
            let mut max_mass_ratio = 1.0f32;
            for &ti in isl_touches.iter() {
                let t = &self.touches[ti];
                if t.b != NONE {
                    let (ma, mb) = (self.list[t.a].inv_mass, self.list[t.b].inv_mass);
                    if ma > 0.0 && mb > 0.0 {
                        max_mass_ratio = max_mass_ratio.max((ma / mb).max(mb / ma));
                    }
                }
            }
            if isl_has_joints {
                for &ji in isl_joints {
                    let j = &self.joints.joints()[ji];
                    if j.body_a != 0 && j.body_b != 0 {
                        if let (Some(&ia), Some(&ib)) = (self.id_to_idx.get(&j.body_a), self.id_to_idx.get(&j.body_b)) {
                            let (ma, mb) = (self.list[ia].inv_mass, self.list[ib].inv_mass);
                            if ma > 0.0 && mb > 0.0 {
                                max_mass_ratio = max_mass_ratio.max((ma / mb).max(mb / ma));
                            }
                        }
                    }
                }
            }

            let (substeps, vel_iters) = island_solver_schedule(
                isl_touches.len(),
                max_speed * h,
                max_mass_ratio,
                isl_has_joints,
                isl_has_big_bb,
                isl_has_hull,
                isl_has_spec,
            );
            let h_sub = h / substeps as f32;

            // Graph-color this island's touches ONCE into 4-wide disjoint SIMD batches (`WorldContactBatch4` + `ContactBatch4`).
            let world_tail_end = build_colored_contact_batches(
                isl_touches,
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

            // Pack SolverBodies ONLY for this island's joint-referenced bodies (O(island_size), no O(N) finds).
            joint_bodies.clear();
            sc.island_joint_slots.clear();
            if isl_has_joints {
                for &ji in isl_joints {
                    let j = &self.joints.joints()[ji];
                    for bid in [j.body_a, j.body_b] {
                        if bid == 0 {
                            continue;
                        }
                        if let Some(&idx) = self.id_to_idx.get(&bid) {
                            if sc.list_to_joint_slot[idx] == usize::MAX {
                                sc.list_to_joint_slot[idx] = sc.island_joint_slots.len();
                                sc.island_joint_slots.push(idx);
                                let b = &self.list[idx];
                                joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                                    b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                                ));
                            }
                        }
                    }
                }
            }

            // Warm-start eligible non-living contacts once from `ManifoldCache` for substep 0
            // (applied AFTER substep 0 external forces below so spin damping never damps warm-start impulses).
            let inv_sub = 1.0 / substeps as f32;

            #[cfg(test)]
            let mut island_sweeps = 0.0f64;

            for substep in 0..substeps {
                // 1. Substep external forces (gravity + spin damping) in compact L1 `solver_vels`.
                let spin_damp = 1.0 - 0.4 * h_sub;
                let g_sub = G * h_sub;
                for &m in members {
                    let b = &self.list[m];
                    if b.asleep || b.ghostly() {
                        continue;
                    }
                    let sv = &mut sc.solver_vels[m];
                    sv.vy -= g_sub;
                    sv.wx *= spin_damp;
                    sv.wy *= spin_damp;
                    sv.wz *= spin_damp;
                }

                // 2. Warm-start contacts directly onto `sc.solver_vels`.
                if substep == 0 && has_cache {
                    for &ti in isl_touches.iter() {
                        let Some(key) = sc.manifold_keys[ti] else { continue };
                        let t = &self.touches[ti];
                        let st = &mut sc.sub_touches[ti];
                        if st.speculative || t.closing <= -40.0 {
                            continue;
                        }
                        if let Some(cached) = self.manifold_cache.warm(key, self.solver_step) {
                            let s = if isl_has_big_bb && t.closing > -10.0 {
                                crate::solver::RESTING_WARM_START_SCALE
                            } else {
                                crate::solver::DEFAULT_WARM_START_SCALE
                            };
                            let jn = (cached.jn * s * inv_sub).max(0.0);
                            let (ds, _, spins_a, spins_b) = &sc.ways[ti];
                            let jt_world = add(scale(cached.t1, cached.jt1), scale(cached.t2, cached.jt2));
                            let max_f = sc.rubs[ti] * jn;
                            let (mut jt1, mut jt2) = (
                                dot(jt_world, ds[1]) * s * inv_sub,
                                dot(jt_world, ds[2]) * s * inv_sub,
                            );
                            let long = (jt1 * jt1 + jt2 * jt2).sqrt();
                            if long > max_f {
                                (jt1, jt2) = (jt1 * max_f / long, jt2 * max_f / long);
                            }
                            st.sub_jn = jn;
                            st.sub_jt = [jt1, jt2];
                            let (a, b) = (t.a, t.b);
                            for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                                if by == 0.0 {
                                    continue;
                                }
                                let va = &mut sc.solver_vels[a];
                                let ma = by * va.inv_mass;
                                va.vx += ds[k][0] * ma;
                                va.vy += ds[k][1] * ma;
                                va.vz += ds[k][2] * ma;
                                va.wx += spins_a[k][0] * by;
                                va.wy += spins_a[k][1] * by;
                                va.wz += spins_a[k][2] * by;
                                if b != NONE {
                                    let vb = &mut sc.solver_vels[b];
                                    let mb = by * vb.inv_mass;
                                    vb.vx -= ds[k][0] * mb;
                                    vb.vy -= ds[k][1] * mb;
                                    vb.vz -= ds[k][2] * mb;
                                    vb.wx -= spins_b[k][0] * by;
                                    vb.wy -= spins_b[k][1] * by;
                                    vb.wz -= spins_b[k][2] * by;
                                }
                            }
                        }
                    }
                } else if substep > 0 {
                    for &ti in isl_touches.iter() {
                        let t = &self.touches[ti];
                        let st = &mut sc.sub_touches[ti];
                        let eligible = sc.manifold_keys[ti].is_some()
                            && !st.speculative
                            && !st.bounced
                            && t.closing > -2.0
                            && st.sep <= 0.05;
                        if eligible && st.sub_jn > 0.0 {
                            let s = 0.95f32;
                            let jn = st.sub_jn * s;
                            let jt1 = st.sub_jt[0] * s;
                            let jt2 = st.sub_jt[1] * s;
                            st.sub_jn = jn;
                            st.sub_jt = [jt1, jt2];
                            let (ds, _, spins_a, spins_b) = &sc.ways[ti];
                            let (a, b) = (t.a, t.b);
                            for (k, by) in [(0usize, jn), (1usize, jt1), (2usize, jt2)] {
                                if by == 0.0 {
                                    continue;
                                }
                                let va = &mut sc.solver_vels[a];
                                let ma = by * va.inv_mass;
                                va.vx += ds[k][0] * ma;
                                va.vy += ds[k][1] * ma;
                                va.vz += ds[k][2] * ma;
                                va.wx += spins_a[k][0] * by;
                                va.wy += spins_a[k][1] * by;
                                va.wz += spins_a[k][2] * by;
                                if b != NONE {
                                    let vb = &mut sc.solver_vels[b];
                                    let mb = by * vb.inv_mass;
                                    vb.vx -= ds[k][0] * mb;
                                    vb.vy -= ds[k][1] * mb;
                                    vb.vz -= ds[k][2] * mb;
                                    vb.wx -= spins_b[k][0] * by;
                                    vb.wy -= spins_b[k][1] * by;
                                    vb.wz -= spins_b[k][2] * by;
                                }
                            }
                        } else {
                            st.sub_jn = 0.0;
                            st.sub_jt = [0.0, 0.0];
                        }
                    }
                }

                // 3. Prepare & warm-start island joints for this substep.
                if isl_has_joints && !joint_bodies.is_empty() {
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let b = &self.list[idx];
                        let sv = sc.solver_vels[idx];
                        let sb = &mut joint_bodies[slot];
                        sb.pos = b.pos;
                        sb.rot = b.rot;
                        sb.vel = sv.vel();
                        sb.spin = sv.spin();
                        sb.asleep = b.asleep;
                        sb.refresh_world_inertia(b.inv_inertia);
                    }
                    let ws = if substep == 0 { joint_cfg.warm_start_factor } else { 0.95 };
                    self.joints.prepare_island_substep(&mut joint_bodies, isl_joints, h_sub, ws, true);
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let sb = &joint_bodies[slot];
                        if self.list[idx].asleep && !sb.asleep {
                            joint_woken_ids.push(sb.id);
                        }
                        let sv = &mut sc.solver_vels[idx];
                        (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                        (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                    }
                }

                // 4. Unified interleaved 4-wide SIMD128 contact + joint TGS-Soft/XPBD velocity iterations.
                let last_substep = substep + 1 == substeps;
                for batch in &mut sc.world_batches {
                    let mut tg = [0.0f32; 4];
                    let mut jn = [0.0f32; 4];
                    let mut jt0 = [0.0f32; 4];
                    let mut jt1 = [0.0f32; 4];
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = sc.sub_touches[ti];
                        let rebound = if st.bounced { 0.0 } else { sc.rebounds[ti] };
                        tg[lane] = touch_target_n(&self.touches[ti], &st, rebound, h_sub, last_substep);
                        jn[lane] = st.sub_jn;
                        jt0[lane] = st.sub_jt[0];
                        jt1[lane] = st.sub_jt[1];
                    }
                    batch.target_n = F32x4::from_array(tg);
                    batch.sub_jn = F32x4::from_array(jn);
                    batch.sub_jt0 = F32x4::from_array(jt0);
                    batch.sub_jt1 = F32x4::from_array(jt1);
                }
                for batch in &mut sc.contact_batches {
                    let mut tg = [0.0f32; 4];
                    let mut jn = [0.0f32; 4];
                    let mut jt0 = [0.0f32; 4];
                    let mut jt1 = [0.0f32; 4];
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = sc.sub_touches[ti];
                        let rebound = if st.bounced { 0.0 } else { sc.rebounds[ti] };
                        tg[lane] = touch_target_n(&self.touches[ti], &st, rebound, h_sub, last_substep);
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
                    let st = sc.sub_touches[ti];
                    let rebound = if st.bounced { 0.0 } else { sc.rebounds[ti] };
                    sc.touch_targets[ti] = touch_target_n(&self.touches[ti], &st, rebound, h_sub, last_substep);
                }

                for iter in 0..vel_iters {
                    let reverse = iter % 2 == 1;
                    let mut most = 0.0f32;
                    // Static-world contacts first (`WorldContactBatch4`), then dynamic body-body contacts (`ContactBatch4`).
                    for batch in &mut sc.world_batches {
                        most = most.max(solve_world_contact_batch_4(batch, &mut sc.solver_vels));
                    }
                    for &ti in &sc.contact_tail[..world_tail_end] {
                        let dv = push_touch_vel_fast(
                            &mut sc.solver_vels,
                            &self.touches[ti],
                            &mut sc.sub_touches[ti],
                            &sc.ways[ti],
                            &sc.inv_weights[ti],
                            sc.rubs[ti],
                            sc.touch_targets[ti],
                        );
                        most = most.max(dv);
                    }
                    for batch in &mut sc.contact_batches {
                        most = most.max(solve_contact_batch_4(batch, &mut sc.solver_vels));
                    }
                    for &ti in &sc.contact_tail[world_tail_end..] {
                        let dv = push_touch_vel_fast(
                            &mut sc.solver_vels,
                            &self.touches[ti],
                            &mut sc.sub_touches[ti],
                            &sc.ways[ti],
                            &sc.inv_weights[ti],
                            sc.rubs[ti],
                            sc.touch_targets[ti],
                        );
                        most = most.max(dv);
                    }
                    #[cfg(test)]
                    {
                        island_sweeps += 1.0;
                    }
                    if isl_has_joints && !joint_bodies.is_empty() {
                        for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                            let sv = sc.solver_vels[idx];
                            joint_bodies[slot].vel = sv.vel();
                            joint_bodies[slot].spin = sv.spin();
                        }
                        self.joints.solve_island_velocity_iter(&mut joint_bodies, h_sub, reverse);
                        for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                            let sb = &joint_bodies[slot];
                            let sv = &mut sc.solver_vels[idx];
                            (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                            (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                        }
                    } else if substeps > 1 && iter >= 3 && most < SETTLED {
                        break;
                    }
                }

                // Write solved 4-wide batch impulses back to `sc.sub_touches`, and sync `solver_vels` -> `self.list`.
                for batch in &sc.world_batches {
                    let (jn, jt0, jt1) = (batch.sub_jn.to_array(), batch.sub_jt0.to_array(), batch.sub_jt1.to_array());
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = &mut sc.sub_touches[ti];
                        st.sub_jn = jn[lane];
                        st.sub_jt = [jt0[lane], jt1[lane]];
                    }
                }
                for batch in &sc.contact_batches {
                    let (jn, jt0, jt1) = (batch.sub_jn.to_array(), batch.sub_jt0.to_array(), batch.sub_jt1.to_array());
                    for lane in 0..4 {
                        let ti = batch.touch_idx[lane];
                        let st = &mut sc.sub_touches[ti];
                        st.sub_jn = jn[lane];
                        st.sub_jt = [jt0[lane], jt1[lane]];
                    }
                }
                for &m in members {
                    let b = &mut self.list[m];
                    let sv = sc.solver_vels[m];
                    b.vel = sv.vel();
                    b.spin = sv.spin();
                }

                // Accumulate substep contact impulses into full-step totals and mark restitution fired
                // ONLY when contact was actually eligible to fire restitution (`sep <= 0` or `last_substep`).
                for &ti in isl_touches.iter() {
                    let st = &mut sc.sub_touches[ti];
                    let t = &mut self.touches[ti];
                    t.pushed += st.sub_jn;
                    t.rubbed[0] += st.sub_jt[0];
                    t.rubbed[1] += st.sub_jt[1];
                    if sc.rebounds[ti] > 0.0 && st.sub_jn > 0.0 && (st.sep <= 0.0 || (last_substep && st.sep <= CONTACT_SLOP)) {
                        st.bounced = true;
                    }
                }

                // 5. Substep position & orientation integration (accumulated in local `accum_dp` so
                //    `Origin` shifts round against `pos_start` only once per step).
                //    For single-step islands (`substeps == 1 && !isl_has_joints`), face-grouped easing runs first
                //    followed by `pos += vel * h` so floating-point rounding matches single-step origin invariance.
                if substeps > 1 || isl_has_joints {
                    for &m in members {
                        let b = &mut self.list[m];
                        if b.asleep || b.ghostly() {
                            sc.body_dp[m] = [0.0; 3];
                            sc.body_dtheta[m] = [0.0; 3];
                            continue;
                        }
                        let dp = scale(b.vel, h_sub);
                        let dtheta = scale(b.spin, h_sub);
                        sc.accum_dp[m] = add(sc.accum_dp[m], dp);
                        b.pos = add(sc.pos_start[m], sc.accum_dp[m]);
                        b.rot = integrate_rot(b.rot, b.spin, h_sub);
                        sc.body_dp[m] = dp;
                        sc.body_dtheta[m] = dtheta;
                    }
                    if substeps > 1 {
                        let chunks = isl_touches.chunks_exact(4);
                        let rem = chunks.remainder();
                        for ch in chunks {
                            let t0 = &self.touches[ch[0]];
                            let t1 = &self.touches[ch[1]];
                            let t2 = &self.touches[ch[2]];
                            let t3 = &self.touches[ch[3]];
                            let dpa = [sc.body_dp[t0.a], sc.body_dp[t1.a], sc.body_dp[t2.a], sc.body_dp[t3.a]];
                            let dta = [sc.body_dtheta[t0.a], sc.body_dtheta[t1.a], sc.body_dtheta[t2.a], sc.body_dtheta[t3.a]];
                            let z = [0.0f32; 3];
                            let dpb = [
                                if t0.b == NONE { z } else { sc.body_dp[t0.b] },
                                if t1.b == NONE { z } else { sc.body_dp[t1.b] },
                                if t2.b == NONE { z } else { sc.body_dp[t2.b] },
                                if t3.b == NONE { z } else { sc.body_dp[t3.b] },
                            ];
                            let dtb = [
                                if t0.b == NONE { z } else { sc.body_dtheta[t0.b] },
                                if t1.b == NONE { z } else { sc.body_dtheta[t1.b] },
                                if t2.b == NONE { z } else { sc.body_dtheta[t2.b] },
                                if t3.b == NONE { z } else { sc.body_dtheta[t3.b] },
                            ];
                            let dsep = crate::simd::substep_sep_delta_4(
                                [dpa[0][0], dpa[1][0], dpa[2][0], dpa[3][0]],
                                [dpa[0][1], dpa[1][1], dpa[2][1], dpa[3][1]],
                                [dpa[0][2], dpa[1][2], dpa[2][2], dpa[3][2]],
                                [dta[0][0], dta[1][0], dta[2][0], dta[3][0]],
                                [dta[0][1], dta[1][1], dta[2][1], dta[3][1]],
                                [dta[0][2], dta[1][2], dta[2][2], dta[3][2]],
                                [t0.ra[0], t1.ra[0], t2.ra[0], t3.ra[0]],
                                [t0.ra[1], t1.ra[1], t2.ra[1], t3.ra[1]],
                                [t0.ra[2], t1.ra[2], t2.ra[2], t3.ra[2]],
                                [dpb[0][0], dpb[1][0], dpb[2][0], dpb[3][0]],
                                [dpb[0][1], dpb[1][1], dpb[2][1], dpb[3][1]],
                                [dpb[0][2], dpb[1][2], dpb[2][2], dpb[3][2]],
                                [dtb[0][0], dtb[1][0], dtb[2][0], dtb[3][0]],
                                [dtb[0][1], dtb[1][1], dtb[2][1], dtb[3][1]],
                                [dtb[0][2], dtb[1][2], dtb[2][2], dtb[3][2]],
                                [t0.rb[0], t1.rb[0], t2.rb[0], t3.rb[0]],
                                [t0.rb[1], t1.rb[1], t2.rb[1], t3.rb[1]],
                                [t0.rb[2], t1.rb[2], t2.rb[2], t3.rb[2]],
                                [t0.n[0], t1.n[0], t2.n[0], t3.n[0]],
                                [t0.n[1], t1.n[1], t2.n[1], t3.n[1]],
                                [t0.n[2], t1.n[2], t2.n[2], t3.n[2]],
                            );
                            for lane in 0..4 {
                                let st = &mut sc.sub_touches[ch[lane]];
                                st.sep += dsep[lane];
                                st.max_pen = st.max_pen.max(-st.sep);
                            }
                        }
                        for &ti in rem {
                            let t = &self.touches[ti];
                            let va = add(sc.body_dp[t.a], cross(sc.body_dtheta[t.a], t.ra));
                            let vb = if t.b == NONE {
                                [0.0; 3]
                            } else {
                                add(sc.body_dp[t.b], cross(sc.body_dtheta[t.b], t.rb))
                            };
                            let st = &mut sc.sub_touches[ti];
                            st.sep += dot(sub(va, vb), t.n);
                            st.max_pen = st.max_pen.max(-st.sep);
                        }
                    }
                }

                // 6. Unified XPBD position projection (joints + grounded contacts, zero phantom velocity).
                for &m in members {
                    sc.body_dp[m] = [0.0; 3];
                    sc.grounded[m] = false;
                }
                if isl_has_joints && !joint_bodies.is_empty() {
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let b = &self.list[idx];
                        let sb = &mut joint_bodies[slot];
                        sb.pos = b.pos;
                        sb.rot = b.rot;
                        sb.vel = b.vel;
                        sb.spin = b.spin;
                        sb.asleep = b.asleep;
                        sb.refresh_world_inertia(b.inv_inertia);
                    }
                    self.joints.evaluate_island_plastic_yield(&joint_bodies, isl_joints, h_sub, &mut joint_events);
                    if joint_cfg.position_iters > 0 {
                        self.joints.solve_island_positions_iter(
                            &mut joint_bodies,
                            isl_joints,
                            h_sub,
                            &joint_cfg,
                            substep % 2 == 1,
                        );
                    }
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let sb = &joint_bodies[slot];
                        let dp = sub(sb.pos, self.list[idx].pos);
                        sc.accum_dp[idx] = add(sc.accum_dp[idx], dp);
                        sc.body_dp[idx] = add(sc.body_dp[idx], dp);
                        self.list[idx].pos = add(sc.pos_start[idx], sc.accum_dp[idx]);
                        self.list[idx].rot = sb.rot;
                        self.list[idx].vel = sb.vel;
                        self.list[idx].spin = sb.spin;
                        let sv = &mut sc.solver_vels[idx];
                        (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                        (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                    }
                }

                // Mark grounded bodies for bottom-up shock conditioning in high mass-ratio stacks.
                for &ti in isl_touches.iter() {
                    let t = &self.touches[ti];
                    if t.b == NONE && t.n[1] > 0.5 && sc.sub_touches[ti].sep <= 0.1 {
                        sc.grounded[t.a] = true;
                    }
                }
                let still_body = |b: &Body| b.live.as_ref().is_some_and(|live| live.ghost);
                if substeps == 1 && !isl_has_joints {
                    // Single-step islands match exact face-grouped easing (`dot >= 0.8`, deepest touch per face)
                    // so rolling spheres/debris on sloped corners never double-ease across slightly tilted normals.
                    let mut k_start = 0usize;
                    while k_start < isl_touches.len() {
                        let first = &self.touches[isl_touches[k_start]];
                        let (a, b) = (first.a, first.b);
                        let mut faces = [([0.0f32; 3], 0.0f32); FACES];
                        let mut count = 0usize;
                        let mut k_end = k_start;
                        while k_end < isl_touches.len() {
                            let ti = isl_touches[k_end];
                            let t = &self.touches[ti];
                            if t.a != a || t.b != b {
                                break;
                            }
                            k_end += 1;
                            if sc.hulls[ti] {
                                continue;
                            }
                            let is_live = self.list[a].live.is_some()
                                || (b != NONE && self.list[b].live.is_some());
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
                        for &(n, ease) in &faces[..count] {
                            if ease <= 0.0 {
                                continue;
                            }
                            if b == NONE {
                                if !still_body(&self.list[a]) && self.list[a].inv_mass > 0.0 {
                                    self.list[a].pos = add(self.list[a].pos, scale(n, ease));
                                }
                            } else {
                                let ma = if still_body(&self.list[a]) { 0.0 } else { self.list[a].inv_mass };
                                let mb = if still_body(&self.list[b]) { 0.0 } else { self.list[b].inv_mass };
                                if ma + mb <= 0.0 {
                                    continue;
                                }
                                let sa = scale(n, ease * ma / (ma + mb));
                                let sb = scale(n, ease * mb / (ma + mb));
                                self.list[a].pos = add(self.list[a].pos, sa);
                                self.list[b].pos = sub(self.list[b].pos, sb);
                            }
                        }
                        k_start = k_end;
                    }
                    for &m in members {
                        let b = &mut self.list[m];
                        if b.asleep || b.ghostly() {
                            continue;
                        }
                        b.pos = add(b.pos, scale(b.vel, h));
                        b.rot = integrate_rot(b.rot, b.spin, h);
                    }
                    for &pi in isl_parted {
                        let (a, b, n, deep) = self.parted[pi];
                        let ma = if still_body(&self.list[a]) { 0.0 } else { self.list[a].inv_mass };
                        let mb = if still_body(&self.list[b]) { 0.0 } else { self.list[b].inv_mass };
                        if ma + mb <= 0.0 {
                            continue;
                        }
                        let ease = hull::ease(deep);
                        let sa = scale(n, ease * ma / (ma + mb));
                        let sb = scale(n, ease * mb / (ma + mb));
                        self.list[a].pos = add(self.list[a].pos, sa);
                        self.list[b].pos = sub(self.list[b].pos, sb);
                    }
                } else {
                for &ti in isl_touches.iter() {
                    if sc.hulls[ti] {
                        continue;
                    }
                    let t = &self.touches[ti];
                    let dp_a = sc.body_dp[t.a];
                    let dp_b = if t.b == NONE { [0.0; 3] } else { sc.body_dp[t.b] };
                    let already = dot(sub(dp_a, dp_b), t.n);
                    let cur_sep = sc.sub_touches[ti].sep + already;
                    if cur_sep >= -CONTACT_SLOP {
                        continue;
                    }
                    let is_live = self.list[t.a].live.is_some()
                        || (t.b != NONE && self.list[t.b].live.is_some());
                    let max_corr = if is_live && -cur_sep > 1.0 {
                        1.5 * inv_sub
                    } else {
                        0.3 * inv_sub
                    };
                    let heavy_over_light = t.b != NONE
                        && max_mass_ratio > 8.0
                        && ((t.n[1] > 0.5
                            && sc.grounded[t.b]
                            && self.list[t.b].inv_mass > self.list[t.a].inv_mass * 4.0)
                            || (t.n[1] < -0.5
                                && sc.grounded[t.a]
                                && self.list[t.a].inv_mass > self.list[t.b].inv_mass * 4.0));
                    let relax = if heavy_over_light { 0.5 * inv_sub } else { 0.2 * inv_sub };
                    let pen = if already > 0.0 {
                        let want = ((-sc.sub_touches[ti].sep - CONTACT_SLOP) * relax).min(max_corr);
                        (want - already).max(0.0)
                    } else {
                        ((-cur_sep - CONTACT_SLOP) * relax).min(max_corr)
                    };
                    if pen <= 0.0 {
                        continue;
                    }
                    if t.b == NONE {
                        if !still_body(&self.list[t.a]) && self.list[t.a].inv_mass > 0.0 {
                            let shift = scale(t.n, pen);
                            sc.accum_dp[t.a] = add(sc.accum_dp[t.a], shift);
                            self.list[t.a].pos = add(sc.pos_start[t.a], sc.accum_dp[t.a]);
                            sc.body_dp[t.a] = add(sc.body_dp[t.a], shift);
                        }
                    } else {
                        let mut ma = if still_body(&self.list[t.a]) { 0.0 } else { self.list[t.a].inv_mass };
                        let mut mb = if still_body(&self.list[t.b]) { 0.0 } else { self.list[t.b].inv_mass };
                        if max_mass_ratio > 8.0 && ma > 0.0 && mb > 0.0 {
                            if t.n[1] > 0.5 && sc.grounded[t.b] && mb > ma {
                                mb = ma;
                            } else if t.n[1] < -0.5 && sc.grounded[t.a] && ma > mb {
                                ma = mb;
                            }
                        }
                        if ma + mb <= 0.0 {
                            continue;
                        }
                        let inv_sum = 1.0 / (ma + mb);
                        let sa = scale(t.n, pen * ma * inv_sum);
                        let sb = scale(t.n, pen * mb * inv_sum);
                        sc.accum_dp[t.a] = add(sc.accum_dp[t.a], sa);
                        sc.accum_dp[t.b] = sub(sc.accum_dp[t.b], sb);
                        self.list[t.a].pos = add(sc.pos_start[t.a], sc.accum_dp[t.a]);
                        self.list[t.b].pos = add(sc.pos_start[t.b], sc.accum_dp[t.b]);
                        sc.body_dp[t.a] = add(sc.body_dp[t.a], sa);
                        sc.body_dp[t.b] = sub(sc.body_dp[t.b], sb);
                    }
                }
                for &pi in isl_parted {
                    let (a, b, n, deep) = self.parted[pi];
                    let ma = if still_body(&self.list[a]) { 0.0 } else { self.list[a].inv_mass };
                    let mb = if still_body(&self.list[b]) { 0.0 } else { self.list[b].inv_mass };
                    if ma + mb <= 0.0 {
                        continue;
                    }
                    let ease = hull::ease(deep) * inv_sub;
                    let sa = scale(n, ease * ma / (ma + mb));
                    let sb = scale(n, ease * mb / (ma + mb));
                    sc.accum_dp[a] = add(sc.accum_dp[a], sa);
                    sc.accum_dp[b] = sub(sc.accum_dp[b], sb);
                    self.list[a].pos = add(sc.pos_start[a], sc.accum_dp[a]);
                    self.list[b].pos = add(sc.pos_start[b], sc.accum_dp[b]);
                    sc.body_dp[a] = add(sc.body_dp[a], sa);
                    sc.body_dp[b] = sub(sc.body_dp[b], sb);
                }
                }
                if substeps > 1 {
                    for &ti in isl_touches.iter() {
                        let t = &self.touches[ti];
                        let dp_a = sc.body_dp[t.a];
                        let dp_b = if t.b == NONE { [0.0; 3] } else { sc.body_dp[t.b] };
                        sc.sub_touches[ti].sep += dot(sub(dp_a, dp_b), t.n);
                    }
                }

                // 7. Zero-bias velocity relaxation for TGS-Soft joints.
                if isl_has_joints && !joint_bodies.is_empty() && joint_cfg.relaxation_iters > 0 {
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let b = &self.list[idx];
                        let sb = &mut joint_bodies[slot];
                        sb.pos = b.pos;
                        sb.rot = b.rot;
                        sb.vel = b.vel;
                        sb.spin = b.spin;
                        sb.refresh_world_inertia(b.inv_inertia);
                    }
                    self.joints.prepare_island_relax(&joint_bodies, isl_joints, h_sub);
                    self.joints.relax_island_velocity_iter(&mut joint_bodies, substep % 2 == 1);
                    for (slot, &idx) in sc.island_joint_slots.iter().enumerate() {
                        let sb = &joint_bodies[slot];
                        self.list[idx].vel = sb.vel;
                        self.list[idx].spin = sb.spin;
                        let sv = &mut sc.solver_vels[idx];
                        (sv.vx, sv.vy, sv.vz) = (sb.vel[0], sb.vel[1], sb.vel[2]);
                        (sv.wx, sv.wy, sv.wz) = (sb.spin[0], sb.spin[1], sb.spin[2]);
                    }
                }

                // 8. Joint break & stress-creak checks at substep force scale.
                if isl_has_joints {
                    self.joints.evaluate_island_breaks(isl_joints, h_sub, &mut joint_events);
                }
            }
            if substeps > 1 {
                let sub_f = substeps as f32;
                for &ti in isl_touches.iter() {
                    let st = &mut sc.sub_touches[ti];
                    if self.touches[ti].closing <= -15.0 {
                        st.sub_jn *= sub_f;
                        st.sub_jt[0] *= sub_f;
                        st.sub_jt[1] *= sub_f;
                    } else {
                        st.sub_jn = self.touches[ti].pushed;
                        st.sub_jt = self.touches[ti].rubbed;
                    }
                }
            } else {
                for &ti in isl_touches.iter() {
                    let st = &mut sc.sub_touches[ti];
                    st.sub_jn = self.touches[ti].pushed;
                    st.sub_jt = self.touches[ti].rubbed;
                }
            }

            #[cfg(test)]
            {
                total_island_sweeps += island_sweeps;
                max_island_sweeps = max_island_sweeps.max(island_sweeps);
                max_island_pushes = max_island_pushes.max(island_sweeps * isl_touches.len() as f64);
            }

            // Reset sparse list_to_joint_slot entries touched by this island.
            for &idx in &sc.island_joint_slots {
                sc.list_to_joint_slot[idx] = usize::MAX;
            }
        }

        // Batched 4-wide SIMD128 pass across all independent single-body static-world islands (#1496).
        // Each body only touches static ground (`b == NONE`), so 4-wide batching solves the exact same
        // single-body equations across bodies (0..3 per-color tail touches run in `contact_tail`).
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
                    total_island_sweeps += 8.0;
                    max_island_sweeps = max_island_sweeps.max(8.0);
                    max_island_pushes = max_island_pushes.max(8.0 * sc.island_touches[isl_idx].len() as f64);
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

        // Accumulate vehicle hull-hull impulse transfer (`live.given`) once per hull touch after the solve
        // (mathematically identical to per-iteration `djn` sum since hull touches are never warm-started, #1496).
        for (ti, t) in self.touches.iter().enumerate() {
            if sc.hulls[ti] && t.pushed != 0.0 {
                let djn = t.pushed;
                for (who, by) in [(t.a, djn), (t.b, -djn)] {
                    let given = scale(t.n, by * self.list[who].inv_mass);
                    let live = self.list[who].live.as_mut().unwrap();
                    live.given = add(live.given, given);
                }
            }
        }

        #[cfg(test)]
        if total_island_sweeps > 0.0 {
            SPENT.with(|s| {
                let mut s = s.borrow_mut();
                s[7] += total_island_sweeps;
                s[8] = s[8].max(max_island_sweeps);
                s[9] += 1.0;
                s[10] = s[10].max(max_island_pushes);
            });
        }

        // Propagate any wakes or breaks produced by joints during the unified island solve.
        for bid in joint_woken_ids {
            self.wake_body_id(bid);
        }
        if !joint_events.is_empty() {
            let broken_ids: Vec<u32> = joint_events
                .iter()
                .map(|&crate::joints::JointEvent::Broken { id, .. }| id)
                .collect();
            self.wake_joint_bodies(&broken_ids);
        }

        // Drop un-triggered speculative candidates so they never pollute `touched`, `footing`, `holds`,
        // `STRUCK`, `knock`, or `ManifoldCache`; mark pushed speculative impacts as real contact (`apart = 0`).
        let mut write_t = 0usize;
        for read_t in 0..self.touches.len() {
            let st = sc.sub_touches[read_t];
            let pushed = self.touches[read_t].pushed;
            if st.speculative && pushed <= 0.0 {
                continue;
            }
            if st.speculative && pushed > 0.0 {
                let t = &self.touches[read_t];
                let loose = t.b != NONE && self.list[t.b].lump && self.list[t.a].live.is_none();
                if !loose {
                    self.list[t.a].apart = 0.0;
                    if t.b != NONE {
                        self.list[t.b].apart = 0.0;
                    }
                }
            }
            if write_t != read_t {
                self.touches.swap(write_t, read_t);
                sc.sub_touches.swap(write_t, read_t);
                sc.ways.swap(write_t, read_t);
                sc.manifold_keys.swap(write_t, read_t);
            }
            write_t += 1;
        }
        self.touches.truncate(write_t);
        sc.sub_touches.truncate(write_t);
        sc.ways.truncate(write_t);
        sc.manifold_keys.truncate(write_t);

        // Update footing, support holds, and touch counts from real / pushed touches.
        for t in &self.touches {
            let loose = t.b != NONE && self.list[t.b].lump && self.list[t.a].live.is_none();
            for (who, r) in [(t.a, t.ra), (t.b, t.rb)] {
                if who != NONE && !loose {
                    let f = &mut self.list[who].footing;
                    *f = [f[0].min(r[0]), f[1].max(r[0]), f[2].min(r[2]), f[3].max(r[2])];
                }
            }
        }
        self.holds();
        for b in &mut self.list {
            b.touched = 0;
        }
        for t in &self.touches {
            self.list[t.a].touched += 1;
            if t.b != NONE {
                self.list[t.b].touched += 1;
            }
        }
        // Persist solved contact impulses into `solver::ManifoldCache` and evict stale contacts.
        for (t_idx, &key_opt) in sc.manifold_keys.iter().enumerate() {
            if let Some(key) = key_opt {
                let st = sc.sub_touches[t_idx];
                if st.sub_jn > 0.0 {
                    let (ds, _, _, _) = &sc.ways[t_idx];
                    self.manifold_cache.store(
                        key,
                        crate::solver::CachedImpulse {
                            jn: st.sub_jn,
                            jt1: st.sub_jt[0],
                            jt2: st.sub_jt[1],
                            t1: ds[1],
                            t2: ds[2],
                            last_step: self.solver_step,
                        },
                    );
                }
            }
        }
        if !self.manifold_cache.is_empty() {
            self.manifold_cache.evict_stale(self.solver_step);
        }
        #[cfg(test)]
        mark(2);
        #[cfg(test)]
        SPENT.with(|s| s.borrow_mut()[6] += self.touches.len() as f64);
        // Pair by pair, face by face: compute the hardest knock each non-living body took (`Body::carried`).
        // Positional separation was already resolved smoothly inside the unified TGS-Soft/XPBD substeps above.
        let mut from = 0;
        let of = &mut sc.of;
        of.clear();
        while from < self.touches.len() {
            let (a, b) = (self.touches[from].a, self.touches[from].b);
            let mut faces = [([0.0f32; 3], 0.0f32, f32::MIN); FACES];
            let mut count = 0;
            let mut to = from;
            of.clear();
            while to < self.touches.len() && self.touches[to].a == a && self.touches[to].b == b {
                let t = &self.touches[to];
                let pen = if sc.sub_touches[to].speculative { sc.sub_touches[to].max_pen } else { t.depth };
                to += 1;
                let mut face = faces[..count].iter().position(|f| dot(f.0, t.n) >= 0.8);
                if face.is_none() && count == FACES {
                    face = (0..FACES).max_by(|&x, &y| dot(faces[x].0, t.n).total_cmp(&dot(faces[y].0, t.n)));
                }
                let k = face.unwrap_or_else(|| { faces[count].0 = t.n; count += 1; count - 1 });
                faces[k].1 += t.pushed;
                if t.pushed > 0.0 {
                    faces[k].2 = faces[k].2.max(pen);
                }
                of.push(k as u8);
            }
            for (k, &(n, pushed, deepest)) in faces[..count].iter().enumerate() {
                let depth_cut = deepest * 0.5;
                let struck = self.touches[from..to]
                    .iter()
                    .enumerate()
                    .filter(|&(off_i, t)| {
                        let pen = if sc.sub_touches[from + off_i].speculative {
                            sc.sub_touches[from + off_i].max_pen
                        } else {
                            t.depth
                        };
                        of[off_i] == k as u8
                            && t.pushed > 0.0
                            && (deepest <= 0.05 || pen >= depth_cut)
                    });
                for (who, second) in [(a, false), (b, true)] {
                    if who == NONE || self.list[who].live.is_some() || pushed * self.list[who].inv_mass < FAINT {
                        continue;
                    }
                    let body = &self.list[who];
                    let carried = body.carried(n, struck.clone().map(|(_, t)| if second { t.rb } else { t.ra }));
                    self.list[who].knock = self.list[who].knock.max(pushed * self.list[who].inv_mass / carried);
                }
            }
            from = to;
        }
        self.step_scratch = sc;
        // Check parked/sleeping vehicles standing in newly energized floodwater so they stall on contact (#601).
        if elec_active {
            for b in &mut self.list {
                if !b.asleep || !b.live.as_ref().is_some_and(|l| l.rides()) {
                    continue;
                }
                let wpos = origin.told(b.pos);
                let wheel_y = wpos[1] - b.com[1] - 1.5;
                let s_com = self.water.electricity_sample(wpos[0], wpos[1], wpos[2], self.sea_level);
                let s_wheel = self.water.electricity_sample(wpos[0], wheel_y, wpos[2], self.sea_level);
                let (charge, via_water, wire_id) = if s_wheel.0 >= s_com.0 { s_wheel } else { s_com };
                if charge > 0.15 {
                    let already_stalled = b.live.as_ref().is_some_and(|l| l.is_stalled());
                    if let Some(live) = b.live.as_mut() {
                        live.apply_electrical_shock(charge, 2.5);
                    }
                    if !already_stalled {
                        self.water.record_electric_arc(crate::water::ElectricArcEvent {
                            source_id: wire_id,
                            pos: [wpos[0], wheel_y.max(wpos[1] - b.com[1]), wpos[2]],
                            intensity: charge,
                            water_conducted: via_water,
                            target_body_id: b.id,
                        });
                    }
                }
            }
        }
        // Upper-floor impact pancaking / crush propagation on colliding heavy detached chunks (#601).
        for t in &self.touches {
            if t.b == NONE || t.closing > -20.0 || t.n[1].abs() < 0.55 {
                continue;
            }
            let (a, b) = (&self.list[t.a], &self.list[t.b]);
            if a.live.is_some() || b.live.is_some() {
                continue;
            }
            let (upper_idx, lower_idx) = if a.pos[1] >= b.pos[1] { (t.a, t.b) } else { (t.b, t.a) };
            let (upper, lower) = (&self.list[upper_idx], &self.list[lower_idx]);
            if upper.count < 32 || lower.count < 24 || upper.inv_mass <= 0.0 {
                continue;
            }
            let dec = crate::support::evaluate_chunk_pancake(
                1.0 / upper.inv_mass,
                -t.closing,
                if lower.inv_mass > 0.0 { 1.0 / lower.inv_mass } else { 1.0 },
                lower.stuff,
                lower.count,
            );
            if dec.should_crush {
                let target_id = self.list[lower_idx].id;
                let target_pos = origin.cell(self.list[lower_idx].pos);
                let target_cells = self.list[lower_idx].count;
                self.list[lower_idx].knock = self.list[lower_idx].knock.max(dec.knock_boost);
                if self.pancake_events.len() < 64
                    && !self.pancake_events.iter().any(|e| e.target_body_id == target_id)
                {
                    self.pancake_events.push(PancakeEvent {
                        pos: target_pos,
                        stages: 1,
                        crushed_cells: target_cells,
                        target_body_id: target_id,
                    });
                }
            }
        }
        // What met hard enough to be told of (living.rs), before anything of it is broken.
        let met = self.meetings();
        // Where a big body struck the standing world hardest, the world breaks too: one such place a step, a few a second.
        self.since_crush += h;
        let crush_gap = if self.list.len() > 120 { 0.25 } else { 0.12 };
        if self.since_crush > crush_gap && self.list.len() < self.body_limit() {
            let mut worst: Option<([i32; 3], f32, u32, Option<(V, V)>, bool, bool, f32)> = None;
            for t in &self.touches {
                let body = &self.list[t.a];
                // A living thing may stand on a pavement for an hour: its weight alone breaks nothing, only a blow.
                let vehicle = body.live.as_ref().is_some_and(|live| live.rides());
                if vehicle && (self.since_crush < 0.32 || t.closing >= -35.0) { continue; }
                // A vehicle that glances off a wall scrapes it (`GLANCE_SIN`, #704): masonry and steel are not broken so.
                let glances = vehicle && body.live.as_ref().is_some_and(|live| {
                    let met = add(live.was, cross(body.spin, t.ra));
                    -t.closing < GLANCE_SIN * dot(met, met).sqrt()
                });
                if t.b == NONE && body.count >= 60 && !(body.lump && body.broken > 0) && t.pushed > HARD && body.live.as_ref().is_none_or(|live| t.closing < -15.0 && !live.figure) && worst.as_ref().is_none_or(|w| t.pushed > w.1) {
                    let p = sub(add(body.pos, t.ra), scale(t.n, 0.5));
                    worst = Some((origin.cell(p), t.pushed, body.id, body.live.is_some().then_some((add(body.pos, t.ra), t.n)), vehicle || body.lump || body.broken > 0, glances, if vehicle { 0.0 } else { 0.5 * t.pushed * t.closing.abs() }));
                }
            }
            // The ground and loose rubble itself are not broken by what lands on it: only intact built structure.
            if let Some((at, push, id, live, fragments, glances, energy)) = worst {
                // A living thing goes fast and what it hits may be thin: the cell it met is looked for.
                let at = live.and_then(|(p, n)| self.met(p, n)).unwrap_or(at);
                let hit_k = self.ground.kind(at[0], at[1], at[2]);
                let hard = matches!(material(hit_k), CONCRETE | BRICK | crate::kinds::STEEL);
                // A fallen lamp's mast breaks a window, never the pavement it lands on.
                let glances = glances || self.list.iter().any(|b| b.id == id && b.felled.is_some());
                // What had not the energy to take a lamp or a pole down leaves it standing, and what is round its foot: a
                // blow there empties the cells about it, and the pole went with the garden wall, or fell to a car's own
                // broken bonnet. A car itself has had its turn (`knock_down`).
                let stands = self.by_a_thing(at, energy);
                if !stands && !rubble(hit_k) && !matches!(material(hit_k), 0 | EARTH | ROCK | GRASS | SAND | WATER | ASPHALT) && !(glances && hard) {
                    self.since_crush = 0.0;
                    self.crushes += 1;
                    self.broke(id, met);
                    self.crush(at, push, fragments);
                }
            }
        }
        #[cfg(test)]
        mark(3);
        // What was knocked harder than it can take breaks where it is.
        // Defer `shatter()` until after the pass so phone-cap retirement (`self.list.remove(idx)`) cannot shift
        // unvisited bodies at `i..` left past `i` and skip their `crumple()`, `live.jolt`, or breaking (#477).
        // The hardest each rolling vehicle closed on what it met in this step, along that thing's face (cells a
        // second): what its blow is judged by (`judge`), so a wall grazed at speed is the scrape it is (#704).
        let mut closed: Vec<(usize, f32)> = Vec::new();
        for t in &self.touches {
            for k in [t.a, t.b] {
                if k == NONE || !self.list[k].live.as_ref().is_some_and(|live| live.rides()) {
                    continue;
                }
                match closed.iter_mut().find(|c| c.0 == k) {
                    Some(c) => c.1 = c.1.max(-t.closing),
                    None => closed.push((k, -t.closing)),
                }
            }
        }
        let mut i = 0;
        let mut shattered: Vec<Body> = Vec::new();
        while i < self.list.len() {
            let b = &mut self.list[i];
            // Living damage uses total delta-V: a chassis shares its blow across many contact points.
            // Rolling bodies spend their crumple reserve; other motors retain their original threshold.
            let (knock, takes) = match &b.live {
                // A lamp or a pole that was knocked down bends at the worst, and stays whole.
                None if b.felled.is_some() => (0.0, 1.0),
                None => (b.knock, breaks_at(b.stuff) * (1.0 + b.broken as f32)),
                // Bodywork gives against bodywork: of what another vehicle's hull took from it, `hull::YIELDS` is not counted.
                Some(live) => {
                    let lost = sub(sub(b.vel, live.was), scale(live.given, hull::YIELDS));
                    let lost = dot(lost, lost).sqrt();
                    // A rolling vehicle's blow is the speed it closed on what it met along its face, never more than
                    // it lost: what was rubbed off along a wall it scraped is no blow (`BLOW_BOUNCE`).
                    let blow = match closed.iter().find(|c| c.0 == i) {
                        Some(&(_, c)) if live.rides() => lost.min(c.max(0.0) * BLOW_BOUNCE),
                        _ => lost,
                    };
                    (if live.hurt { f32::MAX } else { blow }, live.tough)
                }
            };
            #[cfg(test)]
            if b.live.as_ref().is_some_and(|l| l.rides()) && knock > 30.0 && std::env::var_os("CRASH_TRACE").is_some() {
                let closing = self.touches.iter().filter(|t| t.a == i || t.b == i).map(|t| -t.closing).fold(0.0, f32::max);
                eprintln!("impact id={} knock={knock:.6} closing={closing:.6}", b.id);
            }
            let fails = if b.live.as_ref().is_some_and(|live| live.rides() && !live.hurt) {
                b.crumple(knock, takes)
            } else { knock > takes };
            if let Some(live) = &mut b.live {
                live.jolt = live.jolt.max(knock);
            }
            // A kept vehicle (a racer's car, #704) is spared and marked wrecked: the page puts it back on the course.
            let fails = match &mut b.live {
                Some(live) if fails && live.keep => { live.wrecked = true; false }
                _ => fails,
            };
            let b = &self.list[i];
            if b.count >= WHOLE && !b.asleep && fails && !b.live.as_ref().is_some_and(|live| live.figure) {
                let whole = self.take_out(i, false);
                self.broke(whole.id, met);
                shattered.push(whole);
            } else {
                i += 1;
            }
        }
        for whole in shattered {
            self.shatter(whole);
        }
        #[cfg(test)]
        mark(4);
        // Step breakable XPBD cables and sync energized live wire tips (#601).
        if has_cables {
            joint_bodies.clear();
            let mut cable_slots: Vec<usize> = Vec::new();
            self.index();
            for c in self.joints.cables() {
                for n in &c.nodes {
                    if n.attached_body != 0 {
                        if let Some(&idx) = self.id_to_idx.get(&n.attached_body) {
                            if !cable_slots.contains(&idx) {
                                cable_slots.push(idx);
                                let b = &self.list[idx];
                                joint_bodies.push(crate::joints::SolverBody::from_local_inertia(
                                    b.id, b.pos, b.rot, b.vel, b.spin, b.inv_mass, b.inv_inertia, b.asleep,
                                ));
                            }
                        }
                    }
                }
            }
            // Allow speeding vehicles & falling debris to snag and tension overhead cables.
            for b in &self.list {
                if b.asleep || b.ghostly() || b.live.as_ref().is_some_and(|l| l.figure) {
                    continue;
                }
                if dot(b.vel, b.vel) < 4.0 {
                    continue;
                }
                for chain in self.joints.cables_mut() {
                    chain.collide_sphere(b.pos, b.radius, b.vel);
                }
            }
            let snapped_cables = self.joints.step_cables(&mut joint_bodies, [0.0, -G, 0.0], h, 4);
            let spark_kind = crate::kinds::kind(crate::kinds::LAMP, crate::kinds::WHITE) as u32;
            for ev in snapped_cables {
                let wpos = origin.told(ev.pos);
                if self.cable_snaps.len() < 64 {
                    self.cable_snaps.push(crate::joints::CableSnapEvent {
                        pos: wpos,
                        ..ev
                    });
                }
                if ev.energized {
                    self.record(DUST, &[wpos[0].to_bits(), wpos[1].to_bits(), wpos[2].to_bits(), spark_kind, 6]);
                    if let Some(chain) = self.joints.cables().iter().find(|c| c.id == ev.chain_id) {
                        let voltage = chain.voltage.max(600.0);
                        for seg in &chain.segments {
                            if !seg.snapped {
                                continue;
                            }
                            for tip_idx in [seg.a, seg.b] {
                                if let Some(node) = chain.nodes.get(tip_idx) {
                                    if node.inv_mass > 0.0
                                        && !self.cable_live_wires.iter().any(|&(cid, nidx, _)| cid == ev.chain_id && nidx == tip_idx)
                                    {
                                        let wid = self.water.add_live_wire(origin.told(node.pos), voltage, 4.5);
                                        if wid != 0 {
                                            self.cable_live_wires.push((ev.chain_id, tip_idx, wid));
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Keep snapped live wire tips synced with swinging XPBD cable endpoints.
            let mut keep_wires: Vec<(u32, usize, u32)> = Vec::with_capacity(self.cable_live_wires.len());
            for &(cid, nidx, wid) in &self.cable_live_wires {
                if let Some(chain) = self.joints.cables().iter().find(|c| c.id == cid) {
                    if let Some(node) = chain.nodes.get(nidx) {
                        self.water.update_live_wire(wid, origin.told(node.pos), true);
                        keep_wires.push((cid, nidx, wid));
                    } else {
                        self.water.remove_live_wire(wid);
                    }
                } else {
                    self.water.remove_live_wire(wid);
                }
            }
            self.cable_live_wires = keep_wires;
            let mut cable_woken = Vec::new();
            for (slot, &idx) in cable_slots.iter().enumerate() {
                let sb = &joint_bodies[slot];
                if self.list[idx].asleep && !sb.asleep {
                    cable_woken.push(sb.id);
                }
                self.list[idx].vel = sb.vel;
                self.list[idx].spin = sb.spin;
            }
            for bid in cable_woken {
                self.wake_body_id(bid);
            }
        }
        // Finalize struck ghosts and tally stillness timers for awake bodies (integration ran per substep above).
        let mut i = 0;
        while i < self.list.len() {
            let b = &mut self.list[i];
            if b.asleep {
                i += 1;
                continue;
            }
            if b.live.as_ref().is_some_and(|live| live.ghost) {
                let (id, took) = (b.id, b.vel);
                b.lie_as_a_ghost();
                if dot(took, took) > 0.01 {
                    self.record(TOOK, &[id, took[0].to_bits(), took[1].to_bits(), took[2].to_bits()]);
                }
                i += 1;
                continue;
            }
            b.tally(h);
            i += 1;
        }
        self.joint_bodies_buf = joint_bodies;
        // Refresh awake bodies' BVH proxies BEFORE `settle()` marks any of them asleep so newly sleeping
        // bodies keep exact final-pose bounds while already-sleeping bodies stay at zero broadphase cost (#1496).
        self.update_awake_broadphase(h);
        self.settle(rest_budget);
        self.stepping = false;
        #[cfg(test)]
        mark(5);
    }

    /// One touch's turn inside a substep of the unified TGS-Soft/XPBD solver (#1496):
    /// - Speculative (`sep > 0`): hard non-penetration bound `vn >= -sep / h_sub` (zero ghost push-back),
    ///   gliding smoothly to the surface before firing restitution on contact (or on the final substep if arriving).
    /// - Active (`sep <= 0`): exact zero-bias non-penetration velocity constraint (`vn >= rebound`) paired with
    ///   isotropic Coulomb circle friction clamped to `rub * next_jn`; penetration is resolved without phantom
    ///   bounce in the substep XPBD position projection pass.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(super) fn push_touch_tgs(
        list: &mut [Body],
        t: &Touch,
        st: &mut SubTouch,
        way: &Way,
        rub: f32,
        rebound: f32,
        hull: bool,
        h_sub: f32,
        last_substep: bool,
    ) -> f32 {
        let (a, b) = (t.a, t.b);
        let (ds, weights, spins_a, spins_b) = way;
        let push = |list: &mut [Body], k: usize, by: f32| {
            list[a].vel = add(list[a].vel, scale(ds[k], by * list[a].inv_mass));
            list[a].spin = add(list[a].spin, scale(spins_a[k], by));
            if b != NONE {
                list[b].vel = sub(list[b].vel, scale(ds[k], by * list[b].inv_mass));
                list[b].spin = sub(list[b].spin, scale(spins_b[k], by));
            }
        };
        let rel = |list: &[Body]| {
            let va = list[a].speed_at(t.ra);
            if b == NONE { va } else { sub(va, list[b].speed_at(t.rb)) }
        };
        let vn = dot(rel(list), t.n);
        let was = st.sub_jn;
        let now = if weights[0] > 0.0 {
            let is_spec = st.sep > 0.0 && (st.speculative || st.sep > 0.01);
            let target = if is_spec {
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
            };
            let raw = was - (vn - target) / weights[0];
            if raw.is_finite() { raw.max(0.0) } else { was }
        } else {
            was
        };
        st.sub_jn = now;
        let djn = now - was;
        if djn != 0.0 {
            push(list, 0, djn);
            if hull {
                for (who, by) in [(a, djn), (b, -djn)] {
                    let given = scale(t.n, by * list[who].inv_mass);
                    let live = list[who].live.as_mut().unwrap();
                    live.given = add(live.given, given);
                }
            }
        }
        // Coulomb circle friction bounded by `rub * now` (isotropic, rigid-bodies Rule 9).
        let sliding = rel(list);
        let most = rub * now;
        let rubbed = st.sub_jt;
        let mut next = [
            if weights[1] > 0.0 { rubbed[0] - dot(sliding, ds[1]) / weights[1] } else { rubbed[0] },
            if weights[2] > 0.0 { rubbed[1] - dot(sliding, ds[2]) / weights[2] } else { rubbed[1] },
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
        if djt0 != 0.0 {
            push(list, 1, djt0);
        }
        if djt1 != 0.0 {
            push(list, 2, djt1);
        }
        (djn.abs() * weights[0])
            .max(djt0.abs() * weights[1])
            .max(djt1.abs() * weights[2])
    }

    /// Legacy hard-impulse wrapper over [`Self::push_touch_tgs`] retained for zero-weight guard unit tests.
    #[cfg(test)]
    pub(super) fn push_touch(list: &mut [Body], t: &mut Touch, way: &Way, rub: f32, rebound: f32, hull: bool) -> f32 {
        let mut st = SubTouch {
            sep: 0.0,
            sub_jn: t.pushed,
            sub_jt: t.rubbed,
            max_pen: t.depth.max(0.0),
            speculative: false,
            bounced: false,
        };
        let dv = Self::push_touch_tgs(
            list,
            t,
            &mut st,
            way,
            rub,
            rebound,
            hull,
            STEP,
            true,
        );
        t.pushed = st.sub_jn;
        t.rubbed = st.sub_jt;
        dv
    }

    /// A body that has come to rest is cells of the world again, as it lies. One lying nearly square to the world is
    /// put down square, cell for cell, provided snapping does not push it into solid ground or cost a stiff body its
    /// support; one lying askew is cut along the world's cells, which changes how many it is.
    pub(super) fn rest(&mut self, mut body: Body) {
        // What passes leaves nothing where it stops but a little dust.
        if body.passing {
            self.detach_removed_body(body.id);
            let words = self.origin.placed(&body);
            let at = self.origin.words(body.pos);
            self.record(DUST, &[at[0], at[1], at[2], body.stuff as u32, (body.count as u32).min(6)]);
            self.record(GONE, &words);
            return;
        }
        let (snap_rot, mut square) = squared(body.rot);
        let big = body.broken == 0 && body.count >= BREAKS;
        let big_stiff = big && !mostly_masonry(&body);
        let mut stiff_whole = false;
        if square {
            // Its own low corner lands on a whole cell.
            let corner = sub(body.pos, turn(snap_rot, body.com));
            let snapped = [corner[0].round(), corner[1].round(), corner[2].round()];
            let snap_pos = add(body.pos, sub(snapped, corner));
            let max_rot_shift = (0..8).fold(0.0f32, |m, d| {
                let c = [
                    if d & 1 == 0 { 0.0 } else { body.size[0] as f32 },
                    if d & 2 == 0 { 0.0 } else { body.size[1] as f32 },
                    if d & 4 == 0 { 0.0 } else { body.size[2] as f32 },
                ];
                let r = sub(c, body.com);
                let diff = sub(turn(snap_rot, r), turn(body.rot, r));
                m.max(dot(diff, diff).sqrt())
            });
            if max_rot_shift >= 0.25 {
                let (orig_pos, orig_rot) = (body.pos, body.rot);
                let (snap_lo, snap_hi) = body_cell_bounds(self.origin, &body, snap_pos, snap_rot);
                let (orig_lo, orig_hi) = body_cell_bounds(self.origin, &body, orig_pos, orig_rot);
                (body.pos, body.rot) = (snap_pos, snap_rot);
                let snapped_buried = self.buried_cells(&body, snap_lo, snap_hi);
                if snapped_buried > 0 {
                    (body.pos, body.rot) = (orig_pos, orig_rot);
                    let orig_buried = self.buried_cells(&body, orig_lo, orig_hi);
                    if snapped_buried > orig_buried {
                        square = false;
                    } else {
                        (body.pos, body.rot) = (snap_pos, snap_rot);
                    }
                }
                if square && big_stiff {
                    if self.stiff_stays_whole(&body, snap_lo, snap_hi, false) {
                        stiff_whole = true;
                    } else {
                        (body.pos, body.rot) = (orig_pos, orig_rot);
                        if self.stiff_stays_whole(&body, orig_lo, orig_hi, false) {
                            square = false;
                            stiff_whole = true;
                        } else {
                            (body.pos, body.rot) = (snap_pos, snap_rot);
                        }
                    }
                }
            } else {
                (body.pos, body.rot) = (snap_pos, snap_rot);
            }
        }
        // Transfer any dynamic fire on `body` BEFORE `detach_removed_body` clears its fire state.
        self.keep_burning_at_rest(&body);
        self.detach_removed_body(body.id);
        // The box round it in the world (as cells of the world, from here on).
        let (lo, hi) = body_cell_bounds(self.origin, &body, body.pos, body.rot);
        // Every big piece that has stopped is asked what holds it up, whatever it is made of (`sitting`): a house comes
        // loose in pieces of four storeys, of masonry or of wood, and those were put back whole, upright or leaning,
        // with nothing under most of them (#420). What it is made of decides only whether it is one stiff thing.
        let stays = if big && !stiff_whole {
            let (stays, spill) = self.sitting(&body, lo, hi, big_stiff, !square);
            // What of it does not sit and could not be a body again is rubble, laid over the next calls (`lay_spilt`).
            self.spilt.extend(spill);
            stays
        } else {
            None
        };
        let across = (hi[0] - lo[0]) as usize;
        let deep = (hi[2] - lo[2]) as usize;
        if !square && pours(body.stuff) {
            self.pour(&body, lo, hi, stays.as_deref());
            self.fire_laid(None);
            let words = self.origin.placed(&body);
            self.record(GONE, &words);
            return;
        }
        let mut runs: Vec<Run> = Vec::new();
        for y in lo[1]..hi[1] {
            for z in lo[2]..hi[2] {
                let mut open: Option<Run> = None;
                for x in lo[0]..hi[0] {
                    let (cell, _) = body.cell_at(self.origin.middle([x, y, z]));
                    let here = match &stays {
                        Some(stays) => stays[(x - lo[0]) as usize + across * ((z - lo[2]) as usize + deep * (y - lo[1]) as usize)],
                        None => true,
                    };
                    let kind = if here && body.solid(cell) && !self.ground.stops(x, y, z) { body.cells[body.at(cell[0] as usize, cell[1] as usize, cell[2] as usize)] } else { 0 };
                    match &mut open {
                        Some(r) if r.kind == kind && kind != 0 => r.x1 = x + 1,
                        _ => {
                            if let Some(r) = open.take() {
                                runs.push(r);
                            }
                            if kind != 0 {
                                open = Some(Run { x0: x, x1: x + 1, y, z, kind });
                            }
                        }
                    }
                }
                if let Some(r) = open {
                    runs.push(r);
                }
            }
        }
        // What goes up when hit, thrown and come to rest, goes up where it lies: a drum blown across the street by the
        // one beside it was otherwise a drum lying in the street, and the row of them stopped there.
        // Only what a blast threw: a drum that rolls over when it is set down does not.
        let lit: Vec<[i32; 3]> = runs.iter().filter(|r| body.thrown && charged(r.kind)).take(1).map(|r| [r.x0, r.y, r.z]).collect();
        self.fire_laid(Some(&runs));
        self.change(runs);
        self.go_up(&lit);
        // Where it lies is told once more, so that it is drawn there until the cells are in the picture.
        let words = self.origin.placed(&body);
        self.record(GONE, &words);
    }
}

#[cfg(test)]
mod step_guard_tests {
    use super::*;
    use crate::kinds::{CONCRETE, OWN, kind};

    #[test]
    fn parted_guards_zero_mass_and_ghost_bodies() {
        let mut bodies = Bodies::new();
        let y = crate::city::ground(700, 4070) + 120;
        let cells = vec![kind(CONCRETE, OWN); 6 * 6 * 6];
        let id_a = bodies.spawn(cells.clone(), [6, 6, 6], [700, y, 4070], false);
        let id_b = bodies.spawn(cells, [6, 6, 6], [702, y, 4070], false);
        assert!(id_a > 0 && id_b > 0);
        for b in &mut bodies.list {
            let mut live = Live::new();
            live.hull = Some(Box::new(hull::Hull::of(b)));
            b.live = Some(Box::new(live));
            b.asleep = false;
        }

        // Case 1: both bodies have zero inv_mass -> parted separation must not divide by 0 -> NaN.
        bodies.list[0].inv_mass = 0.0;
        bodies.list[1].inv_mass = 0.0;
        let mut budget = 0usize;
        bodies.step(STEP, &mut budget);
        assert!(!bodies.parted.is_empty(), "overlapping hulls must produce a parted pair");
        for b in &bodies.list {
            assert!(b.pos.iter().all(|v| v.is_finite()), "zero-mass parted body poisoned pos: {:?}", b.pos);
        }

        // Case 2: one body is a ghost -> parted separation must not move the ghost and must ease the other body out.
        bodies.list[0].inv_mass = 0.01;
        bodies.list[1].inv_mass = 0.01;
        bodies.list[1].live.as_mut().unwrap().ghost = true;
        bodies.list[0].pos = [0.0, 20.0, 0.0];
        bodies.list[1].pos = [2.0, 20.0, 0.0];
        bodies.list[0].vel = [0.0; 3];
        bodies.list[1].vel = [0.0; 3];
        let ghost_before = bodies.list[1].pos;
        bodies.step(STEP, &mut budget);
        assert!(!bodies.parted.is_empty(), "overlapping body + ghost hull must produce a parted pair");
        let ghost = bodies.list.iter().find(|b| b.id == id_b).unwrap();
        let dyn_body = bodies.list.iter().find(|b| b.id == id_a).unwrap();
        assert_eq!(ghost.pos, ghost_before, "ghost body must stay put during hull separation");
        assert!(dyn_body.pos[0] < 0.0, "dynamic body must be eased away from ghost, got {:?}", dyn_body.pos);
        assert!(dyn_body.pos.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn push_touch_guards_zero_weights() {
        let mut bodies = Bodies::new();
        let cells = vec![kind(CONCRETE, OWN); 4 * 4 * 4];
        bodies.spawn(cells, [4, 4, 4], [700, 120, 4070], false);
        bodies.list[0].inv_mass = 0.0;
        bodies.list[0].vel = [5.0, -10.0, 3.0];
        let mut t = Touch {
            a: 0,
            b: NONE,
            ra: [0.0; 3],
            rb: [0.0; 3],
            n: [0.0, 1.0, 0.0],
            depth: 0.5,
            pushed: 0.0,
            rubbed: [0.0, 0.0],
            closing: -10.0,
        };
        let way: Way = (
            [[0.0, 1.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]],
            [0.0, 0.0, 0.0],
            [[0.0; 3]; 3],
            [[0.0; 3]; 3],
        );
        let delta = Bodies::push_touch(&mut bodies.list, &mut t, &way, 0.7, 0.0, false);
        assert!(delta.is_finite(), "push_touch delta must be finite on zero weights, got {delta}");
        assert!(t.pushed.is_finite(), "t.pushed must be finite, got {}", t.pushed);
        assert!(t.rubbed.iter().all(|v| v.is_finite()), "t.rubbed must be finite, got {:?}", t.rubbed);
        assert!(bodies.list[0].vel.iter().all(|v| v.is_finite()), "vel must be finite, got {:?}", bodies.list[0].vel);
    }

    #[test]
    fn island_solver_schedule_keeps_eight_vel_iters_for_speculative_only_islands() {
        // Speculative-only CCD island (no joints, no big body-body, no hull) keeps 8 velocity iterations.
        let (substeps, vel_iters) = island_solver_schedule(4, 3.0, 1.0, false, false, false, true);
        assert!(substeps >= 4, "fast speculative island must substep, got {substeps}");
        assert_eq!(vel_iters, 8, "speculative-only island must retain 8 velocity iterations");
        // Coupled large big-bb island (> 48 touches) drops to 4 velocity iterations.
        let (_, big_iters) = island_solver_schedule(64, 0.5, 1.0, false, true, false, false);
        assert_eq!(big_iters, 4);
    }
}
