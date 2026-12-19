//! Two-tier dismemberment (detached articulated limbs & mid-limb voxel slicing) and wire pose packing.

use std::f32::consts::FRAC_1_SQRT_2;
use super::math::*;
use super::skeleton::*;
use super::solver::*;

// ── Tier A Dismemberment: Detached Articulated Sub-Ragdoll ──────────────────

/// Joint inside a detached severed limb chain.
#[derive(Debug, Clone, Copy)]
pub struct DetachedJoint {
    pub parent_idx: usize,
    pub child_idx: usize,
    pub parent_anchor: Vec3,
    pub child_anchor: Vec3,
    pub limit: JointLimit,
}

/// Independent articulated capsule chain spawned when a joint is cleanly severed (Tier A).
///
/// Inherits exact world pose, linear velocity, and angular velocity from the severed subtree,
/// conserving momentum across the cut.
#[derive(Debug, Clone)]
pub struct DetachedLimb {
    pub root_bone: BoneId,
    pub bone_ids: Vec<BoneId>,
    pub bones: Vec<BoneState>,
    pub joints: Vec<DetachedJoint>,
    /// Subtle passive stiffness so detached chains settle naturally without wet-noodle collapse.
    pub tone_damping: f32,
    pub(super) owed: f32,
}

impl DetachedLimb {
    /// Calls `f` on every place it keeps: for whoever counts places from somewhere else (bodies.rs `Origin`).
    pub fn each_place(&mut self, mut f: impl FnMut(&mut Vec3)) {
        for b in &mut self.bones {
            f(&mut b.pos);
        }
    }

    /// Total mass (kg) of all bones in this detached chain.
    pub fn total_mass(&self) -> f32 {
        self.bones.iter().map(|b| b.mass).sum()
    }

    /// Total linear momentum (`sum(m_i * v_i)`) of this detached chain.
    pub fn linear_momentum(&self) -> Vec3 {
        let mut p = [0.0f32; 3];
        for b in &self.bones {
            p = v_add(p, v_scale(b.vel, b.mass));
        }
        p
    }

    /// True if all bone positions, rotations, and velocities are finite.
    pub fn is_finite(&self) -> bool {
        self.bones.iter().all(|b| {
            b.pos.iter().all(|v| v.is_finite())
                && b.rot.iter().all(|v| v.is_finite())
                && b.vel.iter().all(|v| v.is_finite())
                && b.ang_vel.iter().all(|v| v.is_finite())
        })
    }

    /// Advances the detached limb chain by `dt` seconds against a voxel world using a fixed 240 Hz accumulator.
    pub fn step<F: FnMut([i32; 3]) -> bool>(&mut self, dt: f32, mut solid: F) {
        if self.bones.is_empty() || !dt.is_finite() || dt <= 0.0 {
            return;
        }
        let step_dt = dt.min(1.0 / 30.0);
        self.owed = (self.owed + step_dt).min(1.0 / 30.0);
        let mut substeps = 0usize;
        while self.owed >= RAGDOLL_STEP && substeps < 8 {
            self.owed -= RAGDOLL_STEP;
            self.step_substep(RAGDOLL_STEP, &mut solid);
            substeps += 1;
        }
        if substeps == 8 && self.owed >= RAGDOLL_STEP {
            self.owed = 0.0;
        }
    }

    /// Runs one fixed XPBD substep of size `h` seconds on this detached limb chain.
    pub fn step_substep<F: FnMut([i32; 3]) -> bool>(&mut self, h: f32, solid: F) {
        self.step_substep_among(h, solid, |_| None);
    }

    /// The same where some of what is solid moves (`Ragdoll::step_substep_among`).
    pub fn step_substep_among<F, G>(&mut self, h: f32, mut solid: F, mut going: G)
    where
        F: FnMut([i32; 3]) -> bool,
        G: FnMut([i32; 3]) -> Option<Vec3>,
    {
        if self.bones.is_empty() || !h.is_finite() || h <= 0.0 {
            return;
        }
        let mut contacts = Vec::with_capacity(self.bones.len() * 3);
        let mut prev_pos = [[0.0f32; 3]; BONE_COUNT];
        let mut prev_rot = [QUAT_IDENTITY; BONE_COUNT];
        let n = self.bones.len().min(BONE_COUNT);

        // 1. Gravity + mild passive joint damping.
        for b in &mut self.bones {
            b.vel[1] -= G * h;
        }
        for j in &self.joints {
            let (pa, ch) = split_two_mut(&mut self.bones, j.parent_idx, j.child_idx);
            apply_implicit_pd_motor(pa, ch, QUAT_IDENTITY, 0.0, self.tone_damping, 800.0, h);
        }

        // 2. Predict positions & orientations.
        for (idx, b) in self.bones.iter_mut().enumerate().take(n) {
            prev_pos[idx] = b.pos;
            prev_rot[idx] = b.rot;
            b.pos = v_add(b.pos, v_scale(b.vel, h));
            b.rot = q_integrate(b.rot, b.ang_vel, h);
        }

        // 3. Collect voxel contacts once per substep.
        contacts.clear();
        for (idx, b) in self.bones.iter().enumerate() {
            collect_bone_voxel_contacts(idx, b, &mut solid, &mut going, &mut contacts);
        }
        for c in &mut contacts {
            let vel = going(c.cell).unwrap_or([0.0; 3]);
            c.put_out(&self.bones[c.bone_idx], vel, prev_pos[c.bone_idx], prev_rot[c.bone_idx], h);
        }

        // 4. XPBD constraint projection.
        for iter in 0..3 {
            if iter % 2 == 0 {
                for j in &self.joints {
                    let (pa, ch) = split_two_mut(&mut self.bones, j.parent_idx, j.child_idx);
                    solve_ball_socket(pa, ch, j.parent_anchor, j.child_anchor);
                    solve_joint_limit(pa, ch, &j.limit);
                }
            } else {
                for j in self.joints.iter().rev() {
                    let (pa, ch) = split_two_mut(&mut self.bones, j.parent_idx, j.child_idx);
                    solve_ball_socket(pa, ch, j.parent_anchor, j.child_anchor);
                    solve_joint_limit(pa, ch, &j.limit);
                }
            }
            for c in &mut contacts {
                solve_world_contact_pos(&mut self.bones[c.bone_idx], c);
            }
        }

        // 5. Derive velocities & apply Coulomb friction.
        let inv_h = 1.0 / h;
        let lin_damp = crate::math::fast_exp_neg(0.5 * h);
        let ang_damp = crate::math::fast_exp_neg(1.5 * h);
        for (idx, b) in self.bones.iter_mut().enumerate().take(n) {
            b.vel = v_clamp_len(v_scale(v_sub(b.pos, prev_pos[idx]), inv_h), MAX_LIN_VEL);
            let dq = q_mul(b.rot, q_conj(prev_rot[idx]));
            b.ang_vel = v_clamp_len(v_scale(q_to_rotvec(dq), inv_h), MAX_ANG_VEL);
            b.vel = v_scale(b.vel, lin_damp);
            b.ang_vel = v_scale(b.ang_vel, ang_damp);
        }
        for c in &contacts {
            solve_world_contact_vel(&mut self.bones[c.bone_idx], c, h, 0.72);
        }
        // Re-clamp after contact velocity impulses so friction/restitution never breaches speed caps (#334).
        for b in &mut self.bones {
            b.vel = v_clamp_len(b.vel, MAX_LIN_VEL);
            b.ang_vel = v_clamp_len(b.ang_vel, MAX_ANG_VEL);
        }
    }
}

// ── Tier B Dismemberment: Mid-Limb 10x10x16 Voxel Slice Descriptor ──────────

/// One cleaved half (proximal stump or distal severed piece) of a `MidLimbSlice`.
#[derive(Debug, Clone)]
pub struct SliceHalf {
    /// Compact `10 x 10 x 16` voxel occupancy & tissue tag (`0` air, `1` outer skin/cloth, `2` flesh, `3` bone core).
    pub voxels: [u8; SLICE_VOXELS],
    pub voxel_count: usize,
    pub mass: f32,
    pub world_com: Vec3,
    pub vel: Vec3,
    pub ang_vel: Vec3,
    pub local_inertia_diag: Vec3,
    pub min_voxel: [u8; 3],
    pub max_voxel: [u8; 3],
}

impl SliceHalf {
    #[inline]
    pub const fn voxel_index(ix: usize, iy: usize, iz: usize) -> usize {
        (iz * SLICE_NY + iy) * SLICE_NX + ix
    }

    #[inline]
    pub fn get(&self, ix: usize, iy: usize, iz: usize) -> u8 {
        self.voxels[Self::voxel_index(ix, iy, iz)]
    }

    pub fn is_finite(&self) -> bool {
        self.mass.is_finite()
            && self.world_com.iter().all(|v| v.is_finite())
            && self.vel.iter().all(|v| v.is_finite())
            && self.ang_vel.iter().all(|v| v.is_finite())
            && self.local_inertia_diag.iter().all(|v| v.is_finite())
    }
}

/// Tier-B mid-limb voxel slice: voxelizes a struck capsule bone into a compact `10 x 10 x 16`
/// grid at 2.5 cm (`0.25` cell) pitch and cleaves it cleanly along an arbitrary world plane
/// `(point, normal)` into proximal stump + distal detached body.
#[derive(Debug, Clone)]
pub struct MidLimbSlice {
    pub bone: BoneId,
    /// World orientation of the voxel grid (matches the struck bone at cut time).
    pub rot: Quat,
    /// World position of the grid center (matches the struck bone COM at cut time).
    pub origin_pos: Vec3,
    /// Local orthonormal basis `(u, v, w)` where `w` runs proximal -> distal along the capsule.
    pub basis: [Vec3; 3],
    /// Voxel pitch in world cells (`0.25` cells = 2.5 cm).
    pub voxel_size: f32,
    pub proximal: SliceHalf,
    pub distal: SliceHalf,
    /// True iff both proximal and distal halves contain at least one solid voxel.
    pub did_split: bool,
}

impl MidLimbSlice {
    /// Voxelizes `bone` into a `10 x 10 x 16` 2.5 cm grid and cleaves it by world plane `(plane_point, plane_normal)`.
    ///
    /// `proximal_anchor_local` is the parent joint anchor in `bone`'s COM-local coordinates so the
    /// proximal half is always identified on the parent side of the cut plane regardless of `plane_normal` sign.
    pub fn slice_bone(
        bone_id: BoneId,
        bone: &BoneState,
        proximal_anchor_local: Vec3,
        plane_point: Vec3,
        plane_normal: Vec3,
    ) -> Self {
        // Local orthonormal frame (u, v, w) where +w points proximal -> distal along bone.axis.
        let mut w = v_unit_or(bone.axis, [0.0, 1.0, 0.0]);
        if v_dot(proximal_anchor_local, w) > 0.0 {
            w = v_neg(w);
        }
        let u = v_perp(w);
        let v = v_unit_or(v_cross(w, u), [0.0, 0.0, 1.0]);

        // Transform world cut plane into bone COM-local space.
        let p_local = q_inv_rotate(bone.rot, v_sub(plane_point, bone.pos));
        let mut n_local = v_unit_or(q_inv_rotate(bone.rot, v_unit_or(plane_normal, [0.0, 1.0, 0.0])), w);
        // Orient normal so proximal anchor lies on negative side (<= 0) and distal on positive (> 0).
        if v_dot(v_sub(proximal_anchor_local, p_local), n_local) > 0.0 {
            n_local = v_neg(n_local);
        }

        let pitch = SLICE_PITCH_CELLS;
        let half_seg = bone.half_segment();
        let r = bone.radius;
        let r2 = r * r;
        let inner_r2 = (r * 0.72) * (r * 0.72);
        let core_r2 = (r * 0.30) * (r * 0.30);

        let mut prox_vox = [0u8; SLICE_VOXELS];
        let mut dist_vox = [0u8; SLICE_VOXELS];
        let mut prox_count = 0usize;
        let mut dist_count = 0usize;
        let mut prox_sum = [0.0f32; 3];
        let mut dist_sum = [0.0f32; 3];
        let mut prox_min = [SLICE_NX as u8, SLICE_NY as u8, SLICE_NZ as u8];
        let mut prox_max = [0u8; 3];
        let mut dist_min = [SLICE_NX as u8, SLICE_NY as u8, SLICE_NZ as u8];
        let mut dist_max = [0u8; 3];

        // First pass: voxelize capsule and split by plane.
        let mut coords: Vec<(bool, Vec3)> = Vec::with_capacity(512);
        for iz in 0..SLICE_NZ {
            let lz = (iz as f32 + 0.5 - SLICE_NZ as f32 * 0.5) * pitch;
            let dz = lz - lz.clamp(-half_seg, half_seg);
            let dz2 = dz * dz;
            if dz2 > r2 {
                continue;
            }
            for iy in 0..SLICE_NY {
                let ly = (iy as f32 + 0.5 - SLICE_NY as f32 * 0.5) * pitch;
                let dy2 = ly * ly;
                if dy2 + dz2 > r2 {
                    continue;
                }
                for ix in 0..SLICE_NX {
                    let lx = (ix as f32 + 0.5 - SLICE_NX as f32 * 0.5) * pitch;
                    let d2 = lx * lx + dy2 + dz2;
                    if d2 > r2 {
                        continue;
                    }
                    let tissue = if d2 <= core_r2 {
                        3u8 // bone marrow/core
                    } else if d2 <= inner_r2 {
                        2u8 // inner flesh
                    } else {
                        1u8 // outer skin/cloth
                    };
                    let local_p = v_add(
                        v_add(v_scale(u, lx), v_scale(v, ly)),
                        v_scale(w, lz),
                    );
                    let signed = v_dot(v_sub(local_p, p_local), n_local);
                    let idx = SliceHalf::voxel_index(ix, iy, iz);
                    if signed <= 0.0 {
                        prox_vox[idx] = tissue;
                        prox_count += 1;
                        prox_sum = v_add(prox_sum, local_p);
                        prox_min[0] = prox_min[0].min(ix as u8);
                        prox_min[1] = prox_min[1].min(iy as u8);
                        prox_min[2] = prox_min[2].min(iz as u8);
                        prox_max[0] = prox_max[0].max(ix as u8);
                        prox_max[1] = prox_max[1].max(iy as u8);
                        prox_max[2] = prox_max[2].max(iz as u8);
                        coords.push((true, local_p));
                    } else {
                        dist_vox[idx] = tissue;
                        dist_count += 1;
                        dist_sum = v_add(dist_sum, local_p);
                        dist_min[0] = dist_min[0].min(ix as u8);
                        dist_min[1] = dist_min[1].min(iy as u8);
                        dist_min[2] = dist_min[2].min(iz as u8);
                        dist_max[0] = dist_max[0].max(ix as u8);
                        dist_max[1] = dist_max[1].max(iy as u8);
                        dist_max[2] = dist_max[2].max(iz as u8);
                        coords.push((false, local_p));
                    }
                }
            }
        }

        let total_voxels = (prox_count + dist_count).max(1) as f32;
        let voxel_mass = bone.mass / total_voxels;

        let build_half = |is_prox: bool,
                          voxels: [u8; SLICE_VOXELS],
                          count: usize,
                          sum_local: Vec3,
                          min_v: [u8; 3],
                          max_v: [u8; 3]|
         -> SliceHalf {
            if count == 0 {
                return SliceHalf {
                    voxels,
                    voxel_count: 0,
                    mass: 0.0,
                    world_com: bone.pos,
                    vel: bone.vel,
                    ang_vel: bone.ang_vel,
                    local_inertia_diag: [0.0; 3],
                    min_voxel: [0; 3],
                    max_voxel: [0; 3],
                };
            }
            let com_local = v_scale(sum_local, 1.0 / count as f32);
            let mass = voxel_mass * count as f32;
            let cell_i = voxel_mass * (pitch * pitch / 6.0);
            let mut ix_sum = 0.0f32;
            let mut iy_sum = 0.0f32;
            let mut iz_sum = 0.0f32;
            for &(p_flag, lp) in &coords {
                if p_flag == is_prox {
                    let d = v_sub(lp, com_local);
                    ix_sum += voxel_mass * (d[1] * d[1] + d[2] * d[2]) + cell_i;
                    iy_sum += voxel_mass * (d[0] * d[0] + d[2] * d[2]) + cell_i;
                    iz_sum += voxel_mass * (d[0] * d[0] + d[1] * d[1]) + cell_i;
                }
            }
            let world_com = bone.world_point(com_local);
            let vel = bone.point_velocity(world_com);
            SliceHalf {
                voxels,
                voxel_count: count,
                mass,
                world_com,
                vel,
                ang_vel: bone.ang_vel,
                local_inertia_diag: [ix_sum.max(0.05), iy_sum.max(0.05), iz_sum.max(0.05)],
                min_voxel: min_v,
                max_voxel: max_v,
            }
        };

        let proximal = build_half(true, prox_vox, prox_count, prox_sum, prox_min, prox_max);
        let distal = build_half(false, dist_vox, dist_count, dist_sum, dist_min, dist_max);
        let did_split = prox_count > 0 && dist_count > 0;

        Self {
            bone: bone_id,
            rot: bone.rot,
            origin_pos: bone.pos,
            basis: [u, v, w],
            voxel_size: pitch,
            proximal,
            distal,
            did_split,
        }
    }

    pub fn is_finite(&self) -> bool {
        self.origin_pos.iter().all(|v| v.is_finite())
            && self.rot.iter().all(|v| v.is_finite())
            && self.proximal.is_finite()
            && self.distal.is_finite()
    }
}

/// Outcome returned by `Ragdoll::apply_hit`.
#[derive(Debug, Clone)]
pub struct HitResult {
    /// True if the struck bone was intact and received the hit.
    pub applied: bool,
    /// True if the hit cleanly severed the joint (Tier A).
    pub severed: bool,
    /// Mode the ragdoll transitioned into as a result of the hit.
    pub mode: RagdollMode,
    /// Newly spawned independent sub-ragdoll chain when `severed == true`.
    pub detached: Option<DetachedLimb>,
}

// ── Smallest-Three Quaternion Wire Compression ──────────────────────────────

/// Packs a unit quaternion into a single `u32` using smallest-three encoding:
/// - bits `0..2`: index of largest-magnitude component (`0..4`)
/// - bits `2..12`, `12..22`, `22..32`: 3 x 10-bit quantized components in `[-1/sqrt(2), +1/sqrt(2)]`.
///
/// Uses an 8-corner nearest-geodesic search so worst-case angular round-trip error
/// across all of `SO(3)` (including `[0.5, 0.5, 0.5, 0.5]`) is guaranteed `< 0.0028 rad`.
pub fn pack_quat_smallest_three(q: Quat) -> u32 {
    let mut q = q_norm(q);
    let mut largest = 0usize;
    let mut best_abs = q[0].abs();
    for i in 1..4 {
        let a = q[i].abs();
        if a > best_abs {
            best_abs = a;
            largest = i;
        }
    }
    // Enforce positive dropped component so the sign is implicit.
    if q[largest] < 0.0 {
        q = [-q[0], -q[1], -q[2], -q[3]];
    }

    let mut rem = [0.0f32; 3];
    let mut k = 0;
    for i in 0..4 {
        if i != largest {
            rem[k] = q[i];
            k += 1;
        }
    }

    // Quantization scale: signed -511..=+511 shifted by +511 -> 0..=1022 (exact zero at 511).
    const HALF_RANGE: f32 = 511.0;
    const INV_HALF_RANGE: f32 = 1.0 / HALF_RANGE;
    let scale = HALF_RANGE / FRAC_1_SQRT_2;

    let base: [i32; 3] = [
        (rem[0] * scale).floor().clamp(-HALF_RANGE, HALF_RANGE - 1.0) as i32,
        (rem[1] * scale).floor().clamp(-HALF_RANGE, HALF_RANGE - 1.0) as i32,
        (rem[2] * scale).floor().clamp(-HALF_RANGE, HALF_RANGE - 1.0) as i32,
    ];

    // Check the 8 surrounding quantization cube corners to pick the highest |dot(q, q_hat)|.
    let mut best_dot = -1.0f32;
    let mut best_u = [511u32; 3];
    for mask in 0u32..8 {
        let i0 = (base[0] + (mask & 1) as i32).clamp(-511, 511);
        let i1 = (base[1] + ((mask >> 1) & 1) as i32).clamp(-511, 511);
        let i2 = (base[2] + ((mask >> 2) & 1) as i32).clamp(-511, 511);
        let c0 = i0 as f32 * INV_HALF_RANGE * FRAC_1_SQRT_2;
        let c1 = i1 as f32 * INV_HALF_RANGE * FRAC_1_SQRT_2;
        let c2 = i2 as f32 * INV_HALF_RANGE * FRAC_1_SQRT_2;
        let sum_sq = c0 * c0 + c1 * c1 + c2 * c2;
        if sum_sq > 1.0001 {
            continue;
        }
        let w = (1.0 - sum_sq).max(0.0).sqrt();
        let dot = (c0 * rem[0] + c1 * rem[1] + c2 * rem[2] + w * q[largest]).abs();
        if dot > best_dot {
            best_dot = dot;
            best_u = [(i0 + 511) as u32, (i1 + 511) as u32, (i2 + 511) as u32];
        }
    }

    (largest as u32) | (best_u[0] << 2) | (best_u[1] << 12) | (best_u[2] << 22)
}

/// Unpacks a smallest-three `u32` back into a normalized unit quaternion `[x, y, z, w]`.
pub fn unpack_quat_smallest_three(bits: u32) -> Quat {
    const HALF_RANGE: f32 = 511.0;
    const SCALE: f32 = FRAC_1_SQRT_2 / HALF_RANGE;

    let largest = (bits & 0x3) as usize;
    let u0 = ((bits >> 2) & 0x3FF).min(1022) as i32 - 511;
    let u1 = ((bits >> 12) & 0x3FF).min(1022) as i32 - 511;
    let u2 = ((bits >> 22) & 0x3FF).min(1022) as i32 - 511;
    let c = [u0 as f32 * SCALE, u1 as f32 * SCALE, u2 as f32 * SCALE];
    let w = (1.0 - (c[0] * c[0] + c[1] * c[1] + c[2] * c[2])).max(0.0).sqrt();

    let mut q = [0.0f32; 4];
    let mut k = 0;
    for i in 0..4 {
        if i == largest {
            q[i] = w;
        } else {
            q[i] = c[k];
            k += 1;
        }
    }
    q_norm(q)
}

/// Unpacked compact wire pose for network replication & rendering.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct UnpackedPose {
    pub pelvis_pos: Vec3,
    pub bone_rots: [Quat; BONE_COUNT],
    pub missing_limbs: u16,
    pub mode: RagdollMode,
}

/// Decodes a 67-byte ragdoll pose packet produced by `Ragdoll::pack_pose`.
pub fn unpack_pose(bytes: &[u8; POSE_WIRE_BYTES]) -> UnpackedPose {
    let px = f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let py = f32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let pz = f32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);

    let mut bone_rots = [QUAT_IDENTITY; BONE_COUNT];
    for i in 0..BONE_COUNT {
        let o = 12 + i * 4;
        let bits = u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
        bone_rots[i] = unpack_quat_smallest_three(bits);
    }

    let missing_limbs = u16::from_le_bytes([bytes[64], bytes[65]]);
    let mode = RagdollMode::from_u8(bytes[66]);
    UnpackedPose { pelvis_pos: [px, py, pz], bone_rots, missing_limbs, mode }
}

// ── Active Ragdoll Struct ───────────────────────────────────────────────────

/// Non-adjacent limb pairs tested for self-collision during `FullRagdoll` tumbling.
pub(super) const SELF_COLLIDE_PAIRS: [(usize, usize); 8] = [
    (BoneId::ThighL as usize, BoneId::ThighR as usize),
    (BoneId::ShinL as usize, BoneId::ShinR as usize),
    (BoneId::ForearmL as usize, BoneId::Chest as usize),
    (BoneId::ForearmR as usize, BoneId::Chest as usize),
    (BoneId::ForearmL as usize, BoneId::Pelvis as usize),
    (BoneId::ForearmR as usize, BoneId::Pelvis as usize),
    (BoneId::Head as usize, BoneId::ThighL as usize),
    (BoneId::Head as usize, BoneId::ThighR as usize),
];

