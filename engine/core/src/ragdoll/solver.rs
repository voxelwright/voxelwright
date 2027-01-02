//! Capsule collision primitives, XPBD constraints, and implicit PD muscle motors.

use std::f32::consts::FRAC_PI_2;
use super::math::*;
use super::skeleton::*;

// ── Collision Primitives ────────────────────────────────────────────────────

/// Closest points `(c1, c2)` and parameters `(s, t)` between segments `a1..b1` and `a2..b2`
/// (Ericson, Real-Time Collision Detection §5.1.9).
pub fn closest_points_segments(a1: Vec3, b1: Vec3, a2: Vec3, b2: Vec3) -> (Vec3, Vec3, f32, f32) {
    let d1 = v_sub(b1, a1);
    let d2 = v_sub(b2, a2);
    let r = v_sub(a1, a2);
    let a = v_dot(d1, d1);
    let e = v_dot(d2, d2);
    let f = v_dot(d2, r);
    const EPS: f32 = 1e-8;

    let (s, t) = if a <= EPS && e <= EPS {
        (0.0, 0.0)
    } else if a <= EPS {
        (0.0, (f / e).clamp(0.0, 1.0))
    } else {
        let c = v_dot(d1, r);
        if e <= EPS {
            ((-c / a).clamp(0.0, 1.0), 0.0)
        } else {
            let b = v_dot(d1, d2);
            let denom = a * e - b * b;
            let mut s = if denom > EPS {
                ((b * f - c * e) / denom).clamp(0.0, 1.0)
            } else {
                0.0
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

    (v_add(a1, v_scale(d1, s)), v_add(a2, v_scale(d2, t)), s, t)
}

/// Exact analytical parameter `t in [0, 1]` minimizing squared distance from segment `a..b`
/// to axis-aligned box `[lo, hi]`.
pub(super) fn closest_t_segment_aabb(a: Vec3, b: Vec3, lo: Vec3, hi: Vec3) -> f32 {
    let ab = v_sub(b, a);
    if v_len_sq(ab) < 1e-10 {
        return 0.5;
    }

    // Derivative of F(t) = |P(t) - clamp(P(t), lo, hi)|^2 divided by 2.
    let grad = |t: f32| -> f32 {
        let px = a[0] + ab[0] * t;
        let py = a[1] + ab[1] * t;
        let pz = a[2] + ab[2] * t;
        let dx = px - px.clamp(lo[0], hi[0]);
        let dy = py - py.clamp(lo[1], hi[1]);
        let dz = pz - pz.clamp(lo[2], hi[2]);
        dx * ab[0] + dy * ab[1] + dz * ab[2]
    };

    let g0 = grad(0.0);
    let g1 = grad(1.0);
    if g0 > 0.0 {
        return 0.0;
    }
    if g1 < 0.0 {
        return 1.0;
    }

    let mut t_neg = 0.0f32;
    let mut g_neg = g0;
    let mut t_pos = 1.0f32;
    let mut g_pos = g1;
    let mut zero_min = 2.0f32;
    let mut zero_max = -1.0f32;

    if g0.abs() <= 1e-10 {
        zero_min = zero_min.min(0.0);
        zero_max = zero_max.max(0.0);
    }
    if g1.abs() <= 1e-10 {
        zero_min = zero_min.min(1.0);
        zero_max = zero_max.max(1.0);
    }

    for k in 0..3 {
        if ab[k].abs() > 1e-8 {
            for plane in [lo[k], hi[k]] {
                let t = (plane - a[k]) / ab[k];
                if t > 0.0 && t < 1.0 {
                    let g = grad(t);
                    if g.abs() <= 1e-10 {
                        zero_min = zero_min.min(t);
                        zero_max = zero_max.max(t);
                    } else if g < 0.0 && t > t_neg {
                        t_neg = t;
                        g_neg = g;
                    } else if g > 0.0 && t < t_pos {
                        t_pos = t;
                        g_pos = g;
                    }
                }
            }
        }
    }

    if zero_max >= zero_min {
        return 0.5 * (zero_min + zero_max);
    }
    let dg = g_pos - g_neg;
    if dg.abs() > 1e-12 {
        (t_neg + (t_pos - t_neg) * (-g_neg / dg)).clamp(0.0, 1.0)
    } else {
        0.5 * (t_neg + t_pos)
    }
}

/// One resolved world-voxel contact on a bone capsule.
#[derive(Debug, Clone, Copy)]
pub(super) struct WorldContact {
    pub(super) bone_idx: usize,
    /// Anchor point in bone COM-local space.
    local_r: Vec3,
    /// World contact normal pointing out of the solid voxel toward the capsule.
    pub(super) normal: Vec3,
    /// Target contact surface point on the voxel in world space.
    world_surface: Vec3,
    /// Penetration depth at detection time (for ranking).
    pub(super) depth: f32,
    /// Accumulated XPBD normal impulse (position units) for Coulomb friction.
    pub(super) lambda_n: f32,
    /// The voxel it is with.
    pub(super) cell: [i32; 3],
    /// How fast that surface goes: zero for the world, which stands.
    surface_vel: Vec3,
    /// How fast the bone was leaving that surface there before the contact was solved (cells a second): it came, below 0.
    left: f32,
    /// It is with a car and not with the world.
    car: bool,
}

/// How much faster than its own surface somebody is put out of a car, or of the ground (cells a second).
pub(super) const PUT_OUT: f32 = 30.0;
/// And how fast somebody on legs of their own is let out of the ground they began in, drawn with their soles 3 cm in the road
/// as an old man with a phone is, or 7 as a cook who crouches. At `PUT_OUT` their shins whipped up by 15 degrees in a
/// thirtieth of a second (#1405).
pub(super) const LET_OUT: f32 = 8.0;
/// Deeper in it than they were a substep ago by this much (cells), nothing pressed them in: the ground came to them, as where
/// somebody builds on them, and they are let out of that too.
const BURIED_BY: f32 = 0.5;

/// How much of what presses a standing foot down its friction holds, and so how steep a place one can stand on: 40 degrees.
pub(super) const STANDING_GRIP: f32 = 0.85;

impl WorldContact {
    /// It pushed back, and one can stand on it: it is no steeper than a standing foot's friction holds on.
    pub(super) fn bears(&self) -> bool {
        let [x, y, z] = self.normal;
        self.lambda_n > 0.0 && y > 0.0 && x * x + z * z <= (STANDING_GRIP * y).powi(2)
    }

    /// The contact is with a surface that goes at `going` there: a car's, or (`None`) the world's, which stands. It takes
    /// the bone along, and puts it out no faster than it goes itself and `PUT_OUT` more. A car is moved by whole steps,
    /// so its cells land up to a cell deep in whoever it runs down: put out of that in one substep, they left at twice
    /// its speed (#1405). A bone that was outside as the substep began is stopped at the surface, however fast it came.
    /// `pos` and `rot` are the bone's then, `h` the substep's length, and `bone` where it would be at its end.
    ///
    /// `deep` is told of somebody on legs of their own (`Ragdoll::deep`): how deep in the world the bone was left a substep ago.
    /// It comes up from there at `LET_OUT`, and out of what it was pressed into since at once. At `PUT_OUT`, a foot with the
    /// whole body coming down on it went in faster than it was put out, and out at the underside of a floor one cell thick.
    /// Returns how deep it is left now.
    fn put_out(&mut self, bone: &BoneState, going: Option<Vec3>, pos: Vec3, rot: Quat, h: f32, deep: Option<f32>) -> f32 {
        // (A body put somewhere by hand may have been given no speed at all that can be reckoned with.)
        let vel = going.filter(|v| v_len_sq(*v).is_finite()).unwrap_or([0.0; 3]);
        let place = |pos: Vec3, rot: Quat| v_dot(v_add(pos, q_rotate(rot, self.local_r)), self.normal);
        let was = place(pos, rot);
        self.left = (place(bone.pos, bone.rot) - was) / h - v_dot(vel, self.normal);
        let depth = v_dot(self.world_surface, self.normal) - was;
        let over = match deep.filter(|_| going.is_none()) {
            Some(deep) => (if depth > deep + BURIED_BY { depth } else { depth.min(deep) }) - LET_OUT * h,
            None => depth - (v_dot(vel, self.normal).max(0.0) + PUT_OUT) * h,
        };
        if over > 0.0 {
            self.world_surface = v_sub(self.world_surface, v_scale(self.normal, over));
        }
        self.surface_vel = vel;
        self.car = going.is_some();
        if self.car { 0.0 } else { over.max(0.0) }
    }
}

/// Every contact told how fast what it is with goes (`WorldContact::put_out`), and those of a bone squeezed between a
/// car and the world: the world does not give, so the bone gives way into the car. Pressed into the road as a car drove
/// over it, it was kicked up at 154 cells a second as it came out from under, and into a thin wall it came out behind.
pub(super) fn settle_contacts<G: FnMut([i32; 3]) -> Option<Vec3>>(
    contacts: &mut Vec<WorldContact>, bones: &[BoneState], prev_pos: &[Vec3; BONE_COUNT], prev_rot: &[Quat; BONE_COUNT], going: &mut G, h: f32, deep: Option<&mut [f32; BONE_COUNT]>,
) {
    let mut left = [0.0f32; BONE_COUNT];
    for c in contacts.iter_mut() {
        let (b, vel) = (c.bone_idx, going(c.cell));
        left[b] = left[b].max(c.put_out(&bones[b], vel, prev_pos[b], prev_rot[b], h, deep.as_ref().map(|deep| deep[b])));
    }
    if let Some(deep) = deep {
        *deep = left;
    }
    if !contacts.iter().any(|c| c.car) {
        return;
    }
    let world: Vec<(usize, Vec3)> = contacts.iter().filter(|c| !c.car).map(|c| (c.bone_idx, c.normal)).collect();
    contacts.retain(|c| !c.car || !world.iter().any(|&(bone, n)| bone == c.bone_idx && v_dot(n, c.normal) < -0.5));
}

/// How far into a car its step may have carried whoever it ran into, and how far a limb left deeper than that is
/// looked out for (cells).
const RUN_INTO_CELLS: i32 = 3;
const BURIED_CELLS: i32 = 8;

/// The way out of a car for a place `p` in its voxel `cell`, where its surface goes `rel` faster than the bone does,
/// and how far that is. What it has just run into goes on ahead of it, through the face it came by: the nearest one
/// is as often the top or the underside, and a car went on through whoever was put out there. Else by the nearest,
/// but underneath, where the road is, only if there is no other. Only a car's own cells are passed through: with the
/// world behind them that is no way out, or one between a car and a wall was put out on its far side.
fn out_of_car<F, G>(cell: [i32; 3], p: Vec3, rel: Vec3, solid: &mut F, going: &mut G) -> Option<(Vec3, f32)>
where
    F: FnMut([i32; 3]) -> bool,
    G: FnMut([i32; 3]) -> Option<Vec3>,
{
    let mut by = |k: usize, way: i32, most: i32| {
        let mut next = cell;
        for _ in 0..most {
            let face = next[k] as f32 + if way > 0 { 1.0 } else { 0.0 };
            next[k] += way;
            if !solid(next) {
                let mut n = [0.0f32; 3];
                n[k] = way as f32;
                return Some((n, (face - p[k]) * way as f32));
            }
            going(next)?;
        }
        None
    };
    let k = (0..3).fold(0, |k, n| if rel[n].abs() > rel[k].abs() { n } else { k });
    if rel[k].abs() >= PUT_OUT {
        if let Some(ahead) = by(k, if rel[k] > 0.0 { 1 } else { -1 }, RUN_INTO_CELLS) {
            return Some(ahead);
        }
    }
    let nearest = [(1, 1), (0, 1), (0, -1), (2, 1), (2, -1)]
        .into_iter()
        .filter_map(|(k, way)| by(k, way, BURIED_CELLS))
        .min_by(|a, b| a.1.total_cmp(&b.1));
    nearest.or_else(|| by(1, -1, BURIED_CELLS))
}

/// Detects up to 3 well-spread contacts between a bone capsule and the voxel world.
///
/// Filters interior shared faces between adjacent solid voxels so capsules glide
/// smoothly over tiled floors and stairs without snagging on cell seams.
///
/// `going` says how fast the surface of a solid voxel goes, `None` for the world itself.
pub(super) fn collect_bone_voxel_contacts<F, G>(
    bone_idx: usize,
    bone: &BoneState,
    solid: &mut F,
    going: &mut G,
    out: &mut Vec<WorldContact>,
) where
    F: FnMut([i32; 3]) -> bool,
    G: FnMut([i32; 3]) -> Option<Vec3>,
{
    let (a, b) = bone.capsule_endpoints();
    let r = bone.radius;
    let ab = v_sub(b, a);
    let ab_len_sq = v_len_sq(ab);
    let quick_r2 = (r + 0.866_025_4) * (r + 0.866_025_4);

    let min_x = (a[0].min(b[0]) - r).floor() as i32;
    let max_x = (a[0].max(b[0]) + r).floor() as i32;
    let min_y = (a[1].min(b[1]) - r).floor() as i32;
    let max_y = (a[1].max(b[1]) + r).floor() as i32;
    let min_z = (a[2].min(b[2]) - r).floor() as i32;
    let max_z = (a[2].max(b[2]) + r).floor() as i32;

    // Keep deepest contact in each of 3 longitudinal buckets along the capsule:
    // [0] near endpoint A (t < 1/3), [1] middle (1/3..2/3), [2] near endpoint B (t >= 2/3).
    let mut best: [Option<WorldContact>; 3] = [None; 3];

    for iy in min_y..=max_y {
        let cy = iy as f32 + 0.5;
        for iz in min_z..=max_z {
            let cz = iz as f32 + 0.5;
            for ix in min_x..=max_x {
                if !solid([ix, iy, iz]) {
                    continue;
                }
                // Fast sphere-vs-segment rejection before exact segment-vs-AABB solve.
                let c = [ix as f32 + 0.5, cy, cz];
                let t_approx = if ab_len_sq > 1e-8 {
                    (v_dot(v_sub(c, a), ab) / ab_len_sq).clamp(0.0, 1.0)
                } else {
                    0.5
                };
                let p_approx = v_add(a, v_scale(ab, t_approx));
                if v_len_sq(v_sub(c, p_approx)) > quick_r2 {
                    continue;
                }

                let lo = [ix as f32, iy as f32, iz as f32];
                let hi = [lo[0] + 1.0, lo[1] + 1.0, lo[2] + 1.0];
                let t = closest_t_segment_aabb(a, b, lo, hi);
                let p = v_add(a, v_scale(ab, t));
                let q = [
                    p[0].clamp(lo[0], hi[0]),
                    p[1].clamp(lo[1], hi[1]),
                    p[2].clamp(lo[2], hi[2]),
                ];
                let mut d = v_sub(p, q);
                let dist_sq = v_len_sq(d);

                let (normal, depth, surface) = if dist_sq > 1e-10 {
                    if dist_sq >= r * r {
                        continue;
                    }
                    // Suppress normal components that point into an adjacent solid neighbor
                    // (eliminates internal seam catches on flat floors & walls).
                    let mut blocked_any = false;
                    let mut d_clean = d;
                    if (d[0] > 1e-5 && solid([ix + 1, iy, iz])) || (d[0] < -1e-5 && solid([ix - 1, iy, iz])) {
                        d_clean[0] = 0.0;
                        blocked_any = true;
                    }
                    if (d[1] > 1e-5 && solid([ix, iy + 1, iz])) || (d[1] < -1e-5 && solid([ix, iy - 1, iz])) {
                        d_clean[1] = 0.0;
                        blocked_any = true;
                    }
                    if (d[2] > 1e-5 && solid([ix, iy, iz + 1])) || (d[2] < -1e-5 && solid([ix, iy, iz - 1])) {
                        d_clean[2] = 0.0;
                        blocked_any = true;
                    }

                    if blocked_any {
                        let clean_l2 = v_len_sq(d_clean);
                        if clean_l2 < 1e-10 {
                            continue;
                        }
                        d = d_clean;
                    }
                    let dist = v_len(d);
                    if dist >= r {
                        continue;
                    }
                    let n = v_scale(d, 1.0 / dist);
                    let surf = v_sub(p, d);
                    (n, r - dist, surf)
                } else {
                    // Segment point is strictly inside the solid voxel: out of a car by its own rule, or push
                    // out along the shallowest open face (falling back to shallowest face overall).
                    let from_car = going([ix, iy, iz]).and_then(|vel| {
                        let at = v_add(bone.vel, v_cross(bone.ang_vel, v_sub(p, bone.pos)));
                        out_of_car([ix, iy, iz], p, v_sub(vel, at), solid, going)
                    });
                    let (n, dist_face) = from_car.unwrap_or_else(|| {
                        let faces: [(Vec3, f32, [i32; 3]); 6] = [
                            ([0.0, 1.0, 0.0], hi[1] - p[1], [ix, iy + 1, iz]),
                            ([0.0, -1.0, 0.0], p[1] - lo[1], [ix, iy - 1, iz]),
                            ([1.0, 0.0, 0.0], hi[0] - p[0], [ix + 1, iy, iz]),
                            ([-1.0, 0.0, 0.0], p[0] - lo[0], [ix - 1, iy, iz]),
                            ([0.0, 0.0, 1.0], hi[2] - p[2], [ix, iy, iz + 1]),
                            ([0.0, 0.0, -1.0], p[2] - lo[2], [ix, iy, iz - 1]),
                        ];
                        let mut best_open: Option<(Vec3, f32)> = None;
                        let mut best_any = (faces[0].0, faces[0].1);
                        for &(n, dist_face, nb) in &faces {
                            if dist_face < best_any.1 {
                                best_any = (n, dist_face);
                            }
                            // (What a car is in is open to it: the car gives, and the far side of a wall is no way out.)
                            if (!solid(nb) || going(nb).is_some()) && best_open.is_none_or(|(_, bd)| dist_face < bd) {
                                best_open = Some((n, dist_face));
                            }
                        }
                        best_open.unwrap_or(best_any)
                    });
                    let surf = v_add(p, v_scale(n, dist_face));
                    (n, r + dist_face, surf)
                };

                let contact_on_cap = v_sub(p, v_scale(normal, r));
                let local_r = q_inv_rotate(bone.rot, v_sub(contact_on_cap, bone.pos));
                let cand = WorldContact {
                    bone_idx,
                    local_r,
                    normal,
                    world_surface: surface,
                    depth,
                    lambda_n: 0.0,
                    cell: [ix, iy, iz],
                    surface_vel: [0.0; 3],
                    left: 0.0,
                    car: false,
                };

                let bucket = if t < 0.3333 {
                    0
                } else if t > 0.6667 {
                    2
                } else {
                    1
                };
                if best[bucket].is_none_or(|prev| cand.depth > prev.depth) {
                    best[bucket] = Some(cand);
                }
            }
        }
    }

    for slot in best.into_iter().flatten() {
        out.push(slot);
    }
}

/// Result of an external capsule-vs-ragdoll contact resolution.
#[derive(Debug, Clone, Copy)]
pub struct CapsuleContact {
    pub bone: BoneId,
    pub world_point: Vec3,
    pub normal: Vec3,
    pub depth: f32,
}

// ── XPBD Constraint Helpers ─────────────────────────────────────────────────

/// Projects a positional attachment constraint `world_anchor_a == world_anchor_b` (zero compliance).
#[inline]
pub(super) fn solve_ball_socket(
    a: &mut BoneState,
    b: &mut BoneState,
    anchor_a_local: Vec3,
    anchor_b_local: Vec3,
) {
    let ra = q_rotate(a.rot, anchor_a_local);
    let rb = q_rotate(b.rot, anchor_b_local);
    let pa = v_add(a.pos, ra);
    let pb = v_add(b.pos, rb);
    let dx = v_sub(pb, pa);
    let c2 = v_len_sq(dx);
    if c2 < 1e-12 {
        return;
    }
    let c = c2.sqrt();
    let n = v_scale(dx, 1.0 / c);

    let rxa = v_cross(ra, n);
    let rxb = v_cross(rb, n);
    let wa = a.inv_mass + inv_inertia_scalar(a.rot, a.inv_local_inertia_diag, rxa);
    let wb = b.inv_mass + inv_inertia_scalar(b.rot, b.inv_local_inertia_diag, rxb);
    let w_sum = wa + wb;
    if w_sum < 1e-12 {
        return;
    }

    let lambda = c / w_sum;
    let p = v_scale(n, lambda);

    a.pos = v_add(a.pos, v_scale(p, a.inv_mass));
    b.pos = v_sub(b.pos, v_scale(p, b.inv_mass));

    let dqa = inv_inertia_mul(a.rot, a.inv_local_inertia_diag, v_cross(ra, p));
    let dqb = inv_inertia_mul(b.rot, b.inv_local_inertia_diag, v_cross(rb, v_neg(p)));
    a.rot = q_integrate(a.rot, dqa, 1.0);
    b.rot = q_integrate(b.rot, dqb, 1.0);
}

/// Projects an angular constraint rotating `b` by `+delta_theta` relative to `a` (zero compliance).
#[inline]
pub(super) fn solve_angular_correction(a: &mut BoneState, b: &mut BoneState, delta_theta: Vec3) {
    let phi2 = v_len_sq(delta_theta);
    if phi2 < 1e-12 {
        return;
    }
    let phi = phi2.sqrt();
    let n = v_scale(delta_theta, 1.0 / phi);

    let wa = inv_inertia_scalar(a.rot, a.inv_local_inertia_diag, n);
    let wb = inv_inertia_scalar(b.rot, b.inv_local_inertia_diag, n);
    let w_sum = wa + wb;
    if w_sum < 1e-12 {
        return;
    }

    let p_ang = v_scale(n, phi / w_sum);
    let dqa = inv_inertia_mul(a.rot, a.inv_local_inertia_diag, v_neg(p_ang));
    let dqb = inv_inertia_mul(b.rot, b.inv_local_inertia_diag, p_ang);
    a.rot = q_integrate(a.rot, dqa, 1.0);
    b.rot = q_integrate(b.rot, dqb, 1.0);
}

/// Both knees bend about this axis of the thigh.
const KNEE_AXIS: Vec3 = [-1.0, 0.0, 0.0];

/// Exact signed hinge angle in `(-pi, pi]` for a hinge joint.
pub(super) fn compute_hinge_angle(qa: Quat, qb: Quat, axis_local: Vec3, perp_local: Vec3) -> f32 {
    let a_w = q_rotate(qa, axis_local);
    let u_p = q_rotate(qa, perp_local);
    let u_c = q_rotate(qb, perp_local);
    let u_c_proj = v_sub(u_c, v_scale(a_w, v_dot(u_c, a_w)));
    let sin_a = v_dot(v_cross(u_p, u_c_proj), a_w);
    let cos_a = v_dot(u_p, u_c_proj);
    crate::math::fast_atan2(sin_a, cos_a)
}

/// Holds two thighs no further open than `most` (radians): past it the muscles down the back of one leg and the front of the
/// other are at their length, whichever way they open (#1405).
pub(super) fn solve_legs_open(left: &mut BoneState, right: &mut BoneState, most: f32) {
    let (l, r) = (q_rotate(left.rot, [0.0, -1.0, 0.0]), q_rotate(right.rot, [0.0, -1.0, 0.0]));
    let open = crate::math::fast_acos(v_dot(l, r).clamp(-1.0, 1.0));
    if open > most {
        solve_angular_correction(left, right, v_scale(v_unit_or(v_cross(r, l), v_perp(l)), open - most));
    }
}

/// Bends a knee to at least `least` (radians), between the thigh and the shin alike.
pub(super) fn solve_knee_gives(thigh: &mut BoneState, shin: &mut BoneState, least: f32) {
    let angle = compute_hinge_angle(thigh.rot, shin.rot, KNEE_AXIS, [0.0, -1.0, 0.0]);
    if angle < least {
        let across = q_rotate(thigh.rot, KNEE_AXIS);
        solve_angular_correction(thigh, shin, v_scale(across, least - angle));
    }
}

/// Enforces either a 1-DOF hinge limit or a 3-DOF swing-cone + twist limit.
pub(super) fn solve_joint_limit(a: &mut BoneState, b: &mut BoneState, limit: &JointLimit) {
    match *limit {
        JointLimit::Hinge { axis, perp, min_angle, max_angle } => {
            // 1. Align hinge axes (remove the 2 non-hinge DOFs).
            let a_p = q_rotate(a.rot, axis);
            let a_c = q_rotate(b.rot, axis);
            let dot_a = v_dot(a_c, a_p).clamp(-1.0, 1.0);
            if dot_a < 0.999_999 {
                let angle = crate::math::fast_acos(dot_a);
                let cross = v_cross(a_c, a_p);
                let align_axis = if v_len_sq(cross) > 1e-10 {
                    v_unit_or(cross, v_perp(a_p))
                } else {
                    v_perp(a_p)
                };
                solve_angular_correction(a, b, v_scale(align_axis, angle));
            }

            // 2. Clamp hinge flexion/extension angle into [min_angle, max_angle].
            let angle = compute_hinge_angle(a.rot, b.rot, axis, perp);
            if angle < min_angle {
                let a_w = q_rotate(a.rot, axis);
                solve_angular_correction(a, b, v_scale(a_w, min_angle - angle));
            } else if angle > max_angle {
                let a_w = q_rotate(a.rot, axis);
                solve_angular_correction(a, b, v_scale(a_w, max_angle - angle));
            }
        }
        JointLimit::SwingTwist {
            cone_axis_parent,
            twist_axis_child,
            max_swing,
            aside,
            min_twist,
            max_twist,
        } => {
            // 1. Swing-cone limit.
            let d_p = q_rotate(a.rot, cone_axis_parent);
            let d_c = q_rotate(b.rot, twist_axis_child);
            let cos_s = v_dot(d_p, d_c).clamp(-1.0, 1.0);
            let swing = crate::math::fast_acos(cos_s);
            if swing > max_swing {
                let excess = swing - max_swing;
                let cross = v_cross(d_c, d_p);
                let swing_axis = if v_len_sq(cross) > 1e-10 {
                    v_unit_or(cross, v_perp(d_p))
                } else {
                    v_perp(d_p)
                };
                solve_angular_correction(a, b, v_scale(swing_axis, excess));
            }

            // 2. How far it goes to either side of the parent.
            if let Some([least, most]) = aside {
                let d_c = q_rotate(b.rot, twist_axis_child);
                let right = q_rotate(a.rot, [1.0, 0.0, 0.0]);
                let off = FRAC_PI_2 - crate::math::fast_acos(v_dot(d_c, right).clamp(-1.0, 1.0));
                let past = off.clamp(least, most) - off;
                if past.abs() > 1e-5 {
                    solve_angular_correction(a, b, v_scale(v_unit_or(v_cross(d_c, right), v_perp(right)), past));
                }
            }

            // 3. Axial twist limit via swing-twist decomposition of q_rel = conj(q_a) * q_b.
            let mut q_rel = q_mul(q_conj(a.rot), b.rot);
            if q_rel[3] < 0.0 {
                q_rel = [-q_rel[0], -q_rel[1], -q_rel[2], -q_rel[3]];
            }
            let proj = v_dot([q_rel[0], q_rel[1], q_rel[2]], twist_axis_child);
            let twist_angle = 2.0 * crate::math::fast_atan2(proj, q_rel[3]);
            if twist_angle < min_twist {
                let t_w = q_rotate(b.rot, twist_axis_child);
                solve_angular_correction(a, b, v_scale(t_w, min_twist - twist_angle));
            } else if twist_angle > max_twist {
                let t_w = q_rotate(b.rot, twist_axis_child);
                solve_angular_correction(a, b, v_scale(t_w, max_twist - twist_angle));
            }
        }
    }
}

/// Projects a unilateral world-voxel contact on a single bone capsule.
#[inline]
pub(super) fn solve_world_contact_pos(bone: &mut BoneState, contact: &mut WorldContact) {
    let r_w = q_rotate(bone.rot, contact.local_r);
    let p_w = v_add(bone.pos, r_w);
    let signed_dist = v_dot(v_sub(p_w, contact.world_surface), contact.normal);
    if signed_dist >= 0.0 {
        return;
    }
    let pen = -signed_dist;
    let rxn = v_cross(r_w, contact.normal);
    let w = bone.inv_mass + inv_inertia_scalar(bone.rot, bone.inv_local_inertia_diag, rxn);
    if w < 1e-12 {
        return;
    }
    let dl = pen / w;
    contact.lambda_n += dl;
    let p = v_scale(contact.normal, dl);
    bone.pos = v_add(bone.pos, v_scale(p, bone.inv_mass));
    let dq = inv_inertia_mul(bone.rot, bone.inv_local_inertia_diag, v_cross(r_w, p));
    bone.rot = q_integrate(bone.rot, dq, 1.0);
}

/// Applies Coulomb sliding friction & normal restitution at a resolved world contact. Being put out of an overlap gives
/// no speed: a bone leaves as fast as it was leaving already, or bounces.
#[inline]
pub(super) fn solve_world_contact_vel(bone: &mut BoneState, contact: &WorldContact, h: f32, mu: f32) {
    if contact.lambda_n <= 0.0 {
        return;
    }
    let r_w = q_rotate(bone.rot, contact.local_r);
    let vc = v_sub(v_add(bone.vel, v_cross(bone.ang_vel, r_w)), contact.surface_vel);
    let vn = v_dot(vc, contact.normal);
    let mut j_n_extra = 0.0f32;
    // What it bounces by is what it came with, not what another contact or a joint has pressed it in by since.
    let bounce = if contact.left < -22.0 { -0.12 * contact.left } else { 0.0 };
    let leaves = bounce.max(contact.left);
    if vn < 0.0 || vn > leaves {
        let rxn = v_cross(r_w, contact.normal);
        let wn = bone.inv_mass + inv_inertia_scalar(bone.rot, bone.inv_local_inertia_diag, rxn);
        if wn > 1e-12 {
            j_n_extra = if vn < 0.0 { (bounce - vn) / wn } else { ((leaves - vn) / wn).max(-contact.lambda_n / h.max(1e-6)) };
            let imp_n = v_scale(contact.normal, j_n_extra);
            bone.vel = v_add(bone.vel, v_scale(imp_n, bone.inv_mass));
            let dw = inv_inertia_mul(bone.rot, bone.inv_local_inertia_diag, v_cross(r_w, imp_n));
            bone.ang_vel = v_add(bone.ang_vel, dw);
        }
    }

    // Re-evaluate tangential slip after normal impulse.
    let vc = v_sub(v_add(bone.vel, v_cross(bone.ang_vel, r_w)), contact.surface_vel);
    let vn = v_dot(vc, contact.normal);
    let vt = v_sub(vc, v_scale(contact.normal, vn));
    let st = v_len(vt);
    if st > 1e-5 {
        let t_dir = v_scale(vt, 1.0 / st);
        let rxt = v_cross(r_w, t_dir);
        let wt = bone.inv_mass + inv_inertia_scalar(bone.rot, bone.inv_local_inertia_diag, rxt);
        if wt > 1e-12 {
            let j_normal = contact.lambda_n / h.max(1e-6) + j_n_extra;
            let j_fric = (st / wt).min(mu * j_normal);
            let imp_t = v_scale(t_dir, -j_fric);
            bone.vel = v_add(bone.vel, v_scale(imp_t, bone.inv_mass));
            let dw = inv_inertia_mul(bone.rot, bone.inv_local_inertia_diag, v_cross(r_w, imp_t));
            bone.ang_vel = v_add(bone.ang_vel, dw);
        }
    }
}

/// Resolves positional overlap between two dynamic capsules `(a, b)`.
pub(super) fn solve_capsule_pair_pos(a: &mut BoneState, b: &mut BoneState) -> bool {
    let (a0, a1) = a.capsule_endpoints();
    let (b0, b1) = b.capsule_endpoints();
    let (ca, cb, _, _) = closest_points_segments(a0, a1, b0, b1);
    let diff = v_sub(cb, ca);
    let dist_sq = v_len_sq(diff);
    let r_sum = a.radius + b.radius;
    if dist_sq >= r_sum * r_sum {
        return false;
    }
    let dist = dist_sq.sqrt();
    let n = if dist > 1e-6 { v_scale(diff, 1.0 / dist) } else { [0.0, 1.0, 0.0] };
    let pen = r_sum - dist;

    let ra = v_sub(v_add(ca, v_scale(n, a.radius)), a.pos);
    let rb = v_sub(v_sub(cb, v_scale(n, b.radius)), b.pos);
    let rxa = v_cross(ra, n);
    let rxb = v_cross(rb, n);
    let wa = a.inv_mass + inv_inertia_scalar(a.rot, a.inv_local_inertia_diag, rxa);
    let wb = b.inv_mass + inv_inertia_scalar(b.rot, b.inv_local_inertia_diag, rxb);
    let w_sum = wa + wb;
    if w_sum < 1e-12 {
        return false;
    }
    let p = v_scale(n, pen / w_sum);
    a.pos = v_sub(a.pos, v_scale(p, a.inv_mass));
    b.pos = v_add(b.pos, v_scale(p, b.inv_mass));
    let dqa = inv_inertia_mul(a.rot, a.inv_local_inertia_diag, v_cross(ra, v_neg(p)));
    let dqb = inv_inertia_mul(b.rot, b.inv_local_inertia_diag, v_cross(rb, p));
    a.rot = q_integrate(a.rot, dqa, 1.0);
    b.rot = q_integrate(b.rot, dqb, 1.0);
    true
}

/// Applies an unconditionally stable 3x3 Backward-Euler implicit PD angular motor
/// between parent `a` and child `b` tracking local target orientation `q_target`.
pub(super) fn apply_implicit_pd_motor(
    a: &mut BoneState,
    b: &mut BoneState,
    q_target_local: Quat,
    kp: f32,
    kd: f32,
    tau_max: f32,
    h: f32,
) {
    if (kp <= 0.0 && kd <= 0.0) || tau_max <= 0.0 {
        return;
    }
    let q_des = q_norm(q_mul(a.rot, q_target_local));
    let q_err = q_mul(q_des, q_conj(b.rot));
    let e = q_to_rotvec(q_err);
    let w_rel = v_sub(b.ang_vel, a.ang_vel);

    let ia = inv_inertia_world_mat(a.rot, a.inv_local_inertia_diag);
    let ib = inv_inertia_world_mat(b.rot, b.inv_local_inertia_diag);
    let beta = h * (h * kp + kd);

    let mut m = [[0.0f32; 3]; 3];
    for r in 0..3 {
        for c in 0..3 {
            m[r][c] = (if r == c { 1.0 } else { 0.0 }) + beta * (ia[r][c] + ib[r][c]);
        }
    }
    let damp_coeff = h * kp + kd;
    let rhs = [
        h * (kp * e[0] - damp_coeff * w_rel[0]),
        h * (kp * e[1] - damp_coeff * w_rel[1]),
        h * (kp * e[2] - damp_coeff * w_rel[2]),
    ];

    let j = v_clamp_len(solve_spd_3x3(m, rhs), h * tau_max);
    let dw_b = inv_inertia_mul(b.rot, b.inv_local_inertia_diag, j);
    let dw_a = inv_inertia_mul(a.rot, a.inv_local_inertia_diag, v_neg(j));
    b.ang_vel = v_add(b.ang_vel, dw_b);
    a.ang_vel = v_add(a.ang_vel, dw_a);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A car's cells end at x = 1 with a wall a cell thick behind them and air behind that. It is no way out, however
    /// fast the car goes that way: whoever is between them is put out behind, above or beside it.
    #[test]
    fn nobody_is_put_out_of_a_car_through_a_wall() {
        let car = |c: [i32; 3]| (-12..1).contains(&c[0]) && (0..4).contains(&c[1]) && (-9..9).contains(&c[2]);
        let vel = [139.0, 0.0, 0.0];
        for walled in [false, true] {
            let mut solid = |c: [i32; 3]| car(c) || (walled && c[0] == 1);
            let mut going = |c: [i32; 3]| car(c).then_some(vel);
            let (n, far) = out_of_car([0, 1, 0], [0.4, 1.5, 0.5], vel, &mut solid, &mut going).unwrap();
            assert!(far > 0.0);
            if walled {
                assert!(n[0] <= 0.0, "through the wall: {n:?}, {far} cells");
            } else {
                assert_eq!(n, [1.0, 0.0, 0.0], "on ahead of it");
            }
        }
    }

    /// A bone that lay still on the ground, pressed in by something else while the contacts were solved, is stopped and
    /// does not bounce. One that fell on it bounces by what it fell with.
    #[test]
    fn a_bone_bounces_by_what_it_came_with() {
        let h = 1.0 / 240.0;
        for (left, pressed, leaves) in [(-0.4f32, -80.0f32, 0.0f32), (-100.0, -30.0, 12.0), (-0.4, 60.0, 0.0), (15.0, 60.0, 15.0)] {
            let mut bone = crate::ragdoll::Ragdoll::standing([0.0; 3], 0.0).bones[0];
            (bone.vel, bone.ang_vel) = ([0.0, pressed, 0.0], [0.0; 3]);
            let c = WorldContact {
                bone_idx: 0, local_r: [0.0; 3], normal: [0.0, 1.0, 0.0], world_surface: bone.pos, depth: 0.1,
                lambda_n: 100.0, cell: [0; 3], surface_vel: [0.0; 3], left, car: false,
            };
            solve_world_contact_vel(&mut bone, &c, h, 0.7);
            assert!((bone.vel[1] - leaves).abs() < 0.01, "came at {left}, pressed to {pressed}: leaves at {}", bone.vel[1]);
        }
    }
}
