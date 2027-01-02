//! Core active ragdoll simulation, mode blending, hits, severing, collisions, and wire packing.

use super::math::*;
use super::skeleton::*;
use super::solver::*;
use super::sever::*;
use super::reflex::*;

/// How long nothing may bear somebody before the hold on their hips no longer carries them, and before they are falling and
/// no longer on their way back to their feet (seconds). A foot of somebody who staggers over a kerb or a hole comes off the
/// ground for less.
pub(super) const LETS_GO_AFTER: f32 = 0.05;
const FALLS_AFTER: f32 = 0.15;
/// With ground this near under a foot (cells) they are not falling: struck in the middle of a stride, with both feet off it,
/// or shoved into a hole one can step out of, they come down on it upright.
const COMES_DOWN_ON: i32 = 3;

/// survival reflexes, and two-tier dismemberment.
#[derive(Debug, Clone)]
pub struct Ragdoll {
    pub bones: [BoneState; BONE_COUNT],
    /// Joints `0..12` correspond to child bones `1..13` (`joints[child as usize - 1]`).
    pub joints: [JointDef; JOINT_COUNT],
    /// Target pose: `[0]` = pelvis world orientation, `[1..13]` = child target local rotation relative to parent.
    pub target_pose: [Quat; BONE_COUNT],
    /// Desired pelvis COM position in `Locomotion` / `GetUp`.
    pub pelvis_anchor_pos: Vec3,
    /// Desired pelvis COM velocity in `Locomotion`.
    pub pelvis_anchor_vel: Vec3,
    pub mode: RagdollMode,
    /// Bitmask of severed bones (`1 << (bone as u8)`).
    pub missing_limbs: u16,
    /// Effective per-bone motor stiffness gain multiplier (`0.0..=1.0`).
    pub bone_gain: [f32; BONE_COUNT],
    /// Effective pelvis upright/anchor hold gain (`0.0..=1.0`).
    pub pelvis_hold_gain: f32,
    /// Linear impulse magnitude (`kg * cells/s`) above which a hit forces `FullRagdoll`.
    pub knockdown_impulse: f32,
    /// Subtle muscular tone gain in `FullRagdoll` (default `0.05`, within `0.03..0.08`).
    pub ragdoll_tone_gain: f32,
    /// Active PD survival reflex configuration (#601).
    pub reflexes: ReflexConfig,
    /// Active PD survival reflex state (#601).
    pub reflex_state: ReflexState,

    // Height & width scale factors matching people.ts `tall` and `broad`.
    pub(super) tall: f32,
    pub(super) broad: f32,
    /// Their own legs, if they were measured.
    pub(super) legs: Option<super::build::Legs>,
    /// How deep in the ground each of their bones was left a substep ago (cells), if those legs were measured: endless before
    /// the first, which takes each as deep as it finds it (`put_out`).
    pub(super) deep: Option<[f32; BONE_COUNT]>,
    /// How long nothing has borne them under either foot, or the shin where that is gone (seconds).
    pub(super) unborne: f32,

    // Localized HitReaction recovery timers per bone.
    pub(super) hit_timer: [f32; BONE_COUNT],
    pub(super) hit_duration: [f32; BONE_COUNT],
    pub(super) hit_min_gain: [f32; BONE_COUNT],

    // Procedural GetUp blending state.
    pub(super) getup_time: f32,
    pub(super) getup_duration: f32,
    pub(super) getup_orientation: GetUpOrientation,
    pub(super) getup_start_y: f32,
    pub(super) getup_target_y: f32,
    pub(super) getup_yaw: f32,
    pub(super) getup_ground_probed: bool,
    /// Whether they threw themselves out of something (`bailing`): whoever looks on looks closely.
    pub(super) thrown: bool,
    pub(super) owed: f32,
}

impl Ragdoll {
    /// Calls `f` on every place it keeps: for whoever counts places from somewhere else (bodies.rs `Origin`).
    pub fn each_place(&mut self, mut f: impl FnMut(&mut Vec3)) {
        for b in &mut self.bones {
            f(&mut b.pos);
        }
        f(&mut self.pelvis_anchor_pos);
        if self.reflex_state.cover_timer > 0.0 {
            f(&mut self.reflex_state.cover_from);
        }
        if let Some(g) = &mut self.reflex_state.grab_left {
            f(&mut g.world_pos);
        }
        if let Some(g) = &mut self.reflex_state.grab_right {
            f(&mut g.world_pos);
        }
    }

    #[inline]
    pub fn is_missing(&self, bone: BoneId) -> bool {
        (self.missing_limbs & bone.bit()) != 0
    }

    /// Sets the target pose (`[0]` = pelvis world rot, `[1..13]` = parent-relative joint rots).
    pub fn set_target_pose(&mut self, pose: [Quat; BONE_COUNT]) {
        for i in 0..BONE_COUNT {
            self.target_pose[i] = q_norm(pose[i]);
        }
    }

    /// Converts world-space target orientations for all 13 bones into `target_pose`.
    pub fn set_target_world_pose(&mut self, world_rots: &[Quat; BONE_COUNT]) {
        self.target_pose[0] = q_norm(world_rots[0]);
        for j in &self.joints {
            let p = j.parent.index();
            let c = j.child.index();
            self.target_pose[c] = q_norm(q_mul(q_conj(world_rots[p]), world_rots[c]));
        }
    }

    /// Updates the desired locomotion pelvis COM anchor position & velocity.
    pub fn set_pelvis_anchor(&mut self, pos: Vec3, vel: Vec3) {
        self.pelvis_anchor_pos = pos;
        self.pelvis_anchor_vel = vel;
    }

    /// Detects whether the ragdoll is currently lying prone (front down) or supine (front up)
    /// from the pelvis forward (`-Z`) / up (`+Y`) dot products with world `+Y`.
    pub fn detect_get_up_orientation(&self) -> GetUpOrientation {
        let pelvis_rot = self.bones[BoneId::Pelvis.index()].rot;
        let front_world = q_rotate(pelvis_rot, [0.0, 0.0, -1.0]);
        if front_world[1] < 0.0 {
            GetUpOrientation::Prone
        } else {
            GetUpOrientation::Supine
        }
    }

    /// Transitions the ragdoll explicitly to `mode`.
    pub fn set_mode(&mut self, mode: RagdollMode) {
        match mode {
            RagdollMode::Locomotion => {
                if self.cannot_stand() {
                    self.mode = RagdollMode::FullRagdoll;
                    self.bone_gain = [self.ragdoll_tone_gain; BONE_COUNT];
                    self.pelvis_hold_gain = 0.0;
                    return;
                }
                self.mode = RagdollMode::Locomotion;
                self.bone_gain = [1.0; BONE_COUNT];
                self.hit_timer = [0.0; BONE_COUNT];
                self.pelvis_hold_gain = 1.0;
            }
            RagdollMode::HitReaction => {
                self.mode = RagdollMode::HitReaction;
            }
            RagdollMode::FullRagdoll => {
                self.mode = RagdollMode::FullRagdoll;
                self.bone_gain = [self.ragdoll_tone_gain; BONE_COUNT];
                self.pelvis_hold_gain = 0.0;
                self.hit_timer = [0.0; BONE_COUNT];
            }
            RagdollMode::GetUp => {
                self.begin_get_up();
            }
        }
    }

    /// Transitions into `RagdollMode::GetUp`, detecting prone vs supine posture and
    /// preparing the 0.8 s procedural get-up blend (`gain: 0.05 -> 1.0`).
    pub fn begin_get_up(&mut self) {
        if self.cannot_stand() {
            self.set_mode(RagdollMode::FullRagdoll);
            return;
        }
        let orientation = self.detect_get_up_orientation();
        let pelvis = self.bones[BoneId::Pelvis.index()];
        let pelvis_up = q_rotate(pelvis.rot, [0.0, 1.0, 0.0]);
        let pelvis_front = q_rotate(pelvis.rot, [0.0, 0.0, -1.0]);

        // Choose natural standing facing direction from the body's lying axis on XZ:
        // - Supine (on back): sitting up faces toward the feet (-pelvis_up on XZ).
        // - Prone (face down): pushing up faces toward the head (+pelvis_up on XZ).
        let horiz = match orientation {
            GetUpOrientation::Supine => [-pelvis_up[0], -pelvis_up[2]],
            GetUpOrientation::Prone => [pelvis_up[0], pelvis_up[2]],
        };
        let yaw = if horiz[0] * horiz[0] + horiz[1] * horiz[1] > 0.04 {
            horiz[0].atan2(-horiz[1])
        } else {
            pelvis_front[0].atan2(-pelvis_front[2])
        };

        self.mode = RagdollMode::GetUp;
        self.getup_time = 0.0;
        self.getup_duration = 0.8;
        self.getup_orientation = orientation;
        self.getup_start_y = pelvis.pos[1];
        self.getup_target_y = (pelvis.pos[1] - 1.5).floor() + self.standing_pelvis_height();
        self.getup_yaw = yaw;
        self.getup_ground_probed = false;
        self.pelvis_anchor_pos = [pelvis.pos[0], pelvis.pos[1], pelvis.pos[2]];
        self.pelvis_anchor_vel = [0.0; 3];
        self.bone_gain = [0.05; BONE_COUNT];
        self.pelvis_hold_gain = 0.05;
        self.hit_timer = [0.0; BONE_COUNT];
    }

    /// True if fatal/structural dismemberment prevents standing upright.
    pub(super) fn cannot_stand(&self) -> bool {
        self.is_missing(BoneId::Pelvis)
            || self.is_missing(BoneId::Chest)
            || self.is_missing(BoneId::Head)
            || self.is_missing(BoneId::ThighL)
            || self.is_missing(BoneId::ThighR)
            || self.is_missing(BoneId::ShinL)
            || self.is_missing(BoneId::ShinR)
    }

    /// Returns the detected get-up orientation (valid once `begin_get_up()` has been called).
    pub fn getup_orientation(&self) -> GetUpOrientation {
        self.getup_orientation
    }

    /// Applies a physical impact to `bone` at `world_pos` with linear `impulse` (`kg * cells/s`).
    ///
    /// - Triggers localized `HitReaction` (dropping gains on `bone` and its parent chain to `0.15..0.35`
    ///   for `0.25..0.6 s`) or `FullRagdoll` when `|impulse| >= knockdown_impulse`.
    /// - When `is_edged_or_plasma` is true and `cut_energy >= joint.sever_threshold` (Tier A), cleanly
    ///   severs the joint above `bone`, marks the full subtree in `missing_limbs`, and returns an
    ///   independent momentum-conserving `DetachedLimb`.
    pub fn apply_hit(
        &mut self,
        bone: BoneId,
        world_pos: Vec3,
        impulse: Vec3,
        cut_energy: f32,
        is_edged_or_plasma: bool,
    ) -> HitResult {
        if self.is_missing(bone) {
            return HitResult {
                applied: false,
                severed: false,
                mode: self.mode,
                detached: None,
            };
        }

        // Apply the real physical impulse at the world contact point (conserves momentum).
        self.bones[bone.index()].apply_impulse_at(world_pos, impulse);

        // Tier A: check joint-boundary severing on non-root bones.
        if bone != BoneId::Pelvis && is_edged_or_plasma {
            let joint = self.joints[bone.index() - 1];
            if cut_energy >= joint.sever_threshold {
                let detached = self.sever_subtree(bone);
                if self.cannot_stand() || v_len(impulse) >= self.knockdown_impulse {
                    self.set_mode(RagdollMode::FullRagdoll);
                } else if self.mode != RagdollMode::FullRagdoll {
                    self.trigger_localized_reaction(bone.parent().unwrap_or(BoneId::Pelvis), 0.85);
                }
                return HitResult {
                    applied: true,
                    severed: true,
                    mode: self.mode,
                    detached: Some(detached),
                };
            }
        }

        // Non-severing hit: either full knockdown or localized HitReaction.
        let imp_mag = v_len(impulse);
        if imp_mag >= self.knockdown_impulse {
            // Distribute a small sympathetic share to the pelvis/chest on heavy knockdowns so the
            // body tips crisply while preserving exact total linear momentum.
            self.set_mode(RagdollMode::FullRagdoll);
        } else if self.mode != RagdollMode::FullRagdoll {
            let severity = (imp_mag / self.knockdown_impulse).clamp(0.15, 1.0);
            self.trigger_localized_reaction(bone, severity);
        }

        HitResult {
            applied: true,
            severed: false,
            mode: self.mode,
            detached: None,
        }
    }

    /// Triggers a localized `HitReaction` weakening `bone` and its parent chain to `0.15..0.35`
    /// for `0.25..0.55 s` before smoothly recovering to `Locomotion`.
    fn trigger_localized_reaction(&mut self, bone: BoneId, severity: f32) {
        self.mode = RagdollMode::HitReaction;
        let base_dur = 0.25 + 0.25 * severity.clamp(0.0, 1.0); // 0.25..0.50 s (recovers within 0.6 s)

        let mut cur = Some(bone);
        let mut hop = 0usize;
        while let Some(b) = cur {
            let idx = b.index();
            let min_g = match hop {
                0 => 0.15 + 0.08 * (1.0 - severity), // 0.15..0.23 on directly struck bone
                1 => 0.22 + 0.08 * (1.0 - severity), // 0.22..0.30 on immediate parent
                _ => 0.30 + 0.05 * (1.0 - severity), // 0.30..0.35 further up chain
            }
            .clamp(0.15, 0.35);
            let dur = (base_dur * (1.0 - 0.12 * hop as f32).max(0.65)).clamp(0.25, 0.55);
            self.hit_min_gain[idx] = self.hit_min_gain[idx].min(min_g);
            self.hit_duration[idx] = self.hit_duration[idx].max(dur);
            self.hit_timer[idx] = self.hit_timer[idx].max(dur);
            self.bone_gain[idx] = self.bone_gain[idx].min(min_g);
            cur = b.parent();
            hop += 1;
        }

        // Keep feet planted while allowing torso/pelvis to reel naturally.
        self.pelvis_hold_gain = self.pelvis_hold_gain.min(0.65 - 0.20 * severity);
    }

    /// Severs `root_bone` and all intact descendants, setting their bits in `missing_limbs`
    /// and returning an independent momentum-conserving `DetachedLimb`.
    pub(super) fn sever_subtree(&mut self, root_bone: BoneId) -> DetachedLimb {
        let mask = root_bone.subtree_mask() & !self.missing_limbs;
        self.missing_limbs |= mask;

        let mut bone_ids = Vec::new();
        let mut bones = Vec::new();
        let mut local_map = [usize::MAX; BONE_COUNT];

        for b in BoneId::ALL {
            if (mask & b.bit()) != 0 {
                let idx = bone_ids.len();
                local_map[b.index()] = idx;
                bone_ids.push(b);
                bones.push(self.bones[b.index()]);
            }
        }

        let mut joints = Vec::new();
        for j in &self.joints {
            let p_loc = local_map[j.parent.index()];
            let c_loc = local_map[j.child.index()];
            if p_loc != usize::MAX && c_loc != usize::MAX {
                joints.push(DetachedJoint {
                    parent_idx: p_loc,
                    child_idx: c_loc,
                    parent_anchor: j.parent_anchor,
                    child_anchor: j.child_anchor,
                    limit: j.limit,
                });
            }
        }

        DetachedLimb {
            root_bone,
            bone_ids,
            bones,
            joints,
            tone_damping: 35.0,
            owed: 0.0,
        }
    }

    /// Tier-B helper: voxelizes an intact limb into a `10 x 10 x 16` 2.5 cm voxel grid and
    /// cleaves it along an arbitrary world plane `(plane_point, plane_normal)` into
    /// proximal stump + distal body.
    pub fn slice_limb(
        &self,
        bone: BoneId,
        plane_point: Vec3,
        plane_normal: Vec3,
    ) -> MidLimbSlice {
        let prox_anchor = if bone == BoneId::Pelvis {
            [0.0, 0.0, 0.0]
        } else {
            self.joints[bone.index() - 1].child_anchor
        };
        MidLimbSlice::slice_bone(
            bone,
            &self.bones[bone.index()],
            prox_anchor,
            plane_point,
            plane_normal,
        )
    }

    /// Resolves collision between an external moving capsule (weapon, projectile, vehicle strut)
    /// and this ragdoll's intact bone capsules. Returns the deepest contact if any bone was hit.
    pub fn collide_capsule(
        &mut self,
        cap_a: Vec3,
        cap_b: Vec3,
        cap_radius: f32,
        cap_vel: Vec3,
        cap_inv_mass: f32,
    ) -> Option<CapsuleContact> {
        let mut deepest: Option<CapsuleContact> = None;
        for b_id in BoneId::ALL {
            if self.is_missing(b_id) {
                continue;
            }
            let bone = &mut self.bones[b_id.index()];
            let (ba, bb) = bone.capsule_endpoints();
            let (c_ext, c_bone, _, _) = closest_points_segments(cap_a, cap_b, ba, bb);
            let diff = v_sub(c_bone, c_ext);
            let dist_sq = v_len_sq(diff);
            let r_sum = cap_radius + bone.radius;
            if dist_sq >= r_sum * r_sum {
                continue;
            }
            let dist = dist_sq.sqrt();
            let n = if dist > 1e-6 { v_scale(diff, 1.0 / dist) } else { [0.0, 1.0, 0.0] };
            let depth = r_sum - dist;
            let contact_pt = v_sub(c_bone, v_scale(n, bone.radius));

            // Positional push-out weighted by inverse mass.
            let r_w = v_sub(contact_pt, bone.pos);
            let rxn = v_cross(r_w, n);
            let w_bone = bone.inv_mass + inv_inertia_scalar(bone.rot, bone.inv_local_inertia_diag, rxn);
            let w_tot = w_bone + cap_inv_mass;
            if w_tot > 1e-12 {
                let p = v_scale(n, depth / w_tot);
                bone.pos = v_add(bone.pos, v_scale(p, bone.inv_mass));
                let dq = inv_inertia_mul(bone.rot, bone.inv_local_inertia_diag, v_cross(r_w, p));
                bone.rot = q_integrate(bone.rot, dq, 1.0);

                // Velocity impulse response.
                let v_bone = bone.point_velocity(contact_pt);
                let v_rel_n = v_dot(v_sub(v_bone, cap_vel), n);
                if v_rel_n < 0.0 {
                    let j_mag = -1.2 * v_rel_n / w_tot;
                    bone.apply_impulse_at(contact_pt, v_scale(n, j_mag));
                }
            }

            if deepest.is_none_or(|d| depth > d.depth) {
                deepest = Some(CapsuleContact {
                    bone: b_id,
                    world_point: contact_pt,
                    normal: n,
                    depth,
                });
            }
        }
        deepest
    }

    /// Resolves inter-ragdoll capsule-vs-capsule contacts with an AABB broadphase early-out.
    pub fn collide_ragdolls(a: &mut Ragdoll, b: &mut Ragdoll) -> usize {
        let (a_min, a_max) = a.aabb();
        let (b_min, b_max) = b.aabb();
        if a_max[0] < b_min[0]
            || b_max[0] < a_min[0]
            || a_max[1] < b_min[1]
            || b_max[1] < a_min[1]
            || a_max[2] < b_min[2]
            || b_max[2] < a_min[2]
        {
            return 0;
        }

        let mut hits = 0usize;
        for bi in BoneId::ALL {
            if a.is_missing(bi) {
                continue;
            }
            for bj in BoneId::ALL {
                if b.is_missing(bj) {
                    continue;
                }
                let ba = &mut a.bones[bi.index()];
                let bb = &mut b.bones[bj.index()];
                let (pa0, pa1) = ba.capsule_endpoints();
                let (pb0, pb1) = bb.capsule_endpoints();
                let (ca, cb, _, _) = closest_points_segments(pa0, pa1, pb0, pb1);
                let diff = v_sub(cb, ca);
                let dist_sq = v_len_sq(diff);
                let r_sum = ba.radius + bb.radius;
                if dist_sq >= r_sum * r_sum {
                    continue;
                }
                let dist = dist_sq.sqrt();
                let n = if dist > 1e-6 { v_scale(diff, 1.0 / dist) } else { [0.0, 1.0, 0.0] };
                let pen = r_sum - dist;
                let pt_a = v_add(ca, v_scale(n, ba.radius));
                let pt_b = v_sub(cb, v_scale(n, bb.radius));
                let ra = v_sub(pt_a, ba.pos);
                let rb = v_sub(pt_b, bb.pos);
                let wa = ba.inv_mass + inv_inertia_scalar(ba.rot, ba.inv_local_inertia_diag, v_cross(ra, n));
                let wb = bb.inv_mass + inv_inertia_scalar(bb.rot, bb.inv_local_inertia_diag, v_cross(rb, n));
                let w_sum = wa + wb;
                if w_sum > 1e-12 {
                    // Gentle 240 Hz positional relaxation (0.25 per substep) so inter-ragdoll depenetration does not
                    // rip ball-socket joints apart and inject phantom `Δpos / h` recoil on the next XPBD substep (#334).
                    let p = v_scale(n, 0.25 * pen / w_sum);
                    ba.pos = v_sub(ba.pos, v_scale(p, ba.inv_mass));
                    bb.pos = v_add(bb.pos, v_scale(p, bb.inv_mass));
                    ba.rot = q_integrate(ba.rot, inv_inertia_mul(ba.rot, ba.inv_local_inertia_diag, v_cross(ra, v_neg(p))), 1.0);
                    bb.rot = q_integrate(bb.rot, inv_inertia_mul(bb.rot, bb.inv_local_inertia_diag, v_cross(rb, p)), 1.0);

                    let va = ba.point_velocity(pt_a);
                    let vb = bb.point_velocity(pt_b);
                    let v_rel = v_sub(vb, va);
                    let vn = v_dot(v_rel, n);
                    if vn < 0.0 {
                        // Inelastic flesh-on-flesh contact + Coulomb friction: avoids elastic micro-bouncing across
                        // 240 Hz substeps while preventing tunneling.
                        let jn = -vn / w_sum;
                        let j = v_scale(n, jn);
                        ba.apply_impulse_at(pt_a, v_neg(j));
                        bb.apply_impulse_at(pt_b, j);

                        let vt = v_sub(v_rel, v_scale(n, vn));
                        let st = v_len(vt);
                        if st > 1e-5 {
                            let t_dir = v_scale(vt, 1.0 / st);
                            let wt = ba.inv_mass
                                + inv_inertia_scalar(ba.rot, ba.inv_local_inertia_diag, v_cross(ra, t_dir))
                                + bb.inv_mass
                                + inv_inertia_scalar(bb.rot, bb.inv_local_inertia_diag, v_cross(rb, t_dir));
                            if wt > 1e-12 {
                                let jt = (st / wt).min(0.5 * jn);
                                let ft = v_scale(t_dir, -jt);
                                ba.apply_impulse_at(pt_a, v_neg(ft));
                                bb.apply_impulse_at(pt_b, ft);
                            }
                        }
                    }
                    hits += 1;
                }
            }
        }
        hits
    }

    /// What they stand on: each foot, or the shin where the foot is gone.
    fn soles(&self) -> [BoneId; 2] {
        [(BoneId::FootL, BoneId::ShinL), (BoneId::FootR, BoneId::ShinR)].map(|(foot, shin)| if self.is_missing(foot) { shin } else { foot })
    }

    /// How high their hips are over what they stand on with `sole`, in the pose they hold.
    fn hips_over(&self, sole: BoneId) -> f32 {
        let leg = match sole {
            BoneId::FootL | BoneId::ShinL => [BoneId::ThighL, BoneId::ShinL, BoneId::FootL],
            _ => [BoneId::ThighR, BoneId::ShinR, BoneId::FootR],
        };
        let mut b = BoneState { pos: [0.0; 3], rot: self.target_pose[0], ..self.bones[sole.index()] };
        for bone in leg {
            let (j, turn) = (&self.joints[bone.index() - 1], self.target_pose[bone.index()]);
            b.pos = v_add(b.pos, q_rotate(b.rot, j.parent_anchor));
            b.rot = q_norm(q_mul(b.rot, turn));
            b.pos = v_sub(b.pos, q_rotate(b.rot, j.child_anchor));
            if bone == sole {
                break;
            }
        }
        -b.aabb().0[1]
    }

    /// The highest their hips may be for them to stand on the ground near under them, in the pose they hold: none if there is no
    /// ground there (`COMES_DOWN_ON`). A wall beside them is none. Ground is a cell with nothing on it, and it may be a cell
    /// higher than a foot pressed into it.
    pub(super) fn comes_down_to<F: FnMut([i32; 3]) -> bool>(&self, solid: &mut F) -> Option<f32> {
        self.soles().into_iter().filter(|b| !self.is_missing(*b)).filter_map(|b| {
            let (lo, hi) = self.bones[b.index()].aabb();
            let (lo, hi) = (lo.map(|v| v.floor() as i32), hi.map(|v| v.floor() as i32));
            let mut top = |y| (lo[2]..=hi[2]).any(|z| (lo[0]..=hi[0]).any(|x| solid([x, y, z]) && !solid([x, y + 1, z])));
            (-1..=COMES_DOWN_ON).map(|down| lo[1] - down).find(|&y| top(y)).map(|y| (y + 1) as f32 + self.hips_over(b))
        }).reduce(f32::max)
    }

    /// Updates state machine timers, per-bone gain blending, and procedural `GetUp` keyframes.
    fn update_mode_blending<F: FnMut([i32; 3]) -> bool>(&mut self, dt: f32, solid: &mut F) {
        match self.mode {
            RagdollMode::Locomotion => {
                self.bone_gain = [1.0; BONE_COUNT];
                self.pelvis_hold_gain = 1.0;
            }
            RagdollMode::HitReaction => {
                let mut any_active = false;
                for i in 0..BONE_COUNT {
                    if self.hit_timer[i] > 0.0 {
                        self.hit_timer[i] = (self.hit_timer[i] - dt).max(0.0);
                        let dur = self.hit_duration[i].max(1e-4);
                        let prog = 1.0 - (self.hit_timer[i] / dur);
                        let s = smoothstep(prog);
                        self.bone_gain[i] = self.hit_min_gain[i] + (1.0 - self.hit_min_gain[i]) * s;
                        if self.hit_timer[i] > 0.0 {
                            any_active = true;
                        } else {
                            self.hit_min_gain[i] = 1.0;
                            self.hit_duration[i] = 0.0;
                            self.bone_gain[i] = 1.0;
                        }
                    } else {
                        self.bone_gain[i] = 1.0;
                    }
                }
                // Smoothly restore pelvis upright hold along with the longest active reaction.
                let min_upper = self.bone_gain[BoneId::Pelvis.index()]
                    .min(self.bone_gain[BoneId::Chest.index()])
                    .min(self.bone_gain[BoneId::Head.index()]);
                self.pelvis_hold_gain = (0.55 + 0.45 * min_upper).clamp(0.45, 1.0);
                if !any_active {
                    self.mode = RagdollMode::Locomotion;
                    self.pelvis_hold_gain = 1.0;
                }
            }
            RagdollMode::FullRagdoll => {
                self.bone_gain = [self.ragdoll_tone_gain; BONE_COUNT];
                self.pelvis_hold_gain = 0.0;
            }
            RagdollMode::GetUp => {
                // On the first GetUp step, probe down from pelvis to find exact floor height.
                if !self.getup_ground_probed {
                    let px = self.bones[0].pos[0].floor() as i32;
                    let pz = self.bones[0].pos[2].floor() as i32;
                    let py = self.bones[0].pos[1].floor() as i32;
                    // (With none there is nothing to get up from: they fall on.)
                    let Some(dy) = (0..=16).find(|dy| solid([px, py - dy, pz])) else {
                        self.set_mode(RagdollMode::FullRagdoll);
                        return;
                    };
                    let floor_y = (py - dy + 1) as f32;
                    self.getup_start_y = self.bones[0].pos[1];
                    self.getup_target_y = floor_y + self.standing_pelvis_height();
                    self.pelvis_anchor_pos[0] = self.bones[0].pos[0];
                    self.pelvis_anchor_pos[2] = self.bones[0].pos[2];
                    self.getup_ground_probed = true;
                }

                self.getup_time += dt;
                let u = (self.getup_time / self.getup_duration.max(0.05)).clamp(0.0, 1.0);
                let gain = 0.05 + 0.95 * smoothstep(u);
                self.bone_gain = [gain; BONE_COUNT];
                self.pelvis_hold_gain = (0.15 + 0.85 * smoothstep(u)).clamp(0.05, 1.0);

                // Procedural prone/supine get-up keyframes matching moves.ts 'get-up'.
                let (ch, pel_pitch, height_frac) = self.eval_getup_keyframe(u);
                let mut pose = pose_from_channels(self.getup_yaw, &ch);
                let q_yaw = q_from_axis_angle([0.0, 1.0, 0.0], -self.getup_yaw);
                let q_pitch = q_from_axis_angle([1.0, 0.0, 0.0], pel_pitch);
                pose[0] = q_norm(q_mul(q_yaw, q_pitch));
                self.target_pose = pose;

                let y_now = self.getup_start_y + (self.getup_target_y - self.getup_start_y) * height_frac;
                self.pelvis_anchor_pos[1] = y_now;
                self.pelvis_anchor_vel = [0.0; 3];

                if u >= 1.0 {
                    self.mode = RagdollMode::Locomotion;
                    self.bone_gain = [1.0; BONE_COUNT];
                    self.pelvis_hold_gain = 1.0;
                    self.pelvis_anchor_pos[1] = self.getup_target_y;
                    self.target_pose = [QUAT_IDENTITY; BONE_COUNT];
                    self.target_pose[0] = q_from_axis_angle([0.0, 1.0, 0.0], -self.getup_yaw);
                }
            }
        }
    }


    /// Advances the active ragdoll by `dt` seconds against a voxel world predicate `solid([ix, iy, iz])`,
    /// accumulating into a fixed `240 Hz` (`RAGDOLL_STEP`) clock so microsecond remainders and slow motion
    /// never distort XPBD velocity derivation (#334).
    pub fn step<F: FnMut([i32; 3]) -> bool>(&mut self, dt: f32, mut solid: F) {
        if !dt.is_finite() || dt <= 0.0 {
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

    /// Runs one fixed XPBD + implicit PD substep of size `h` seconds against a voxel world predicate: in two halves for
    /// a body going or whipping round very fast, whose joints a whole one pulled two cells apart where it hit something.
    pub fn step_substep<F: FnMut([i32; 3]) -> bool>(&mut self, h: f32, solid: F) {
        self.step_substep_among(h, solid, |_| None);
    }

    /// The same where some of what is solid moves: `going` says how fast the surface of a solid voxel goes, `None` for
    /// the world itself, and for a voxel the world and something moving are both in.
    pub fn step_substep_among<F, G>(&mut self, h: f32, mut solid: F, mut going: G)
    where
        F: FnMut([i32; 3]) -> bool,
        G: FnMut([i32; 3]) -> Option<Vec3>,
    {
        if !h.is_finite() || h <= 0.0 {
            return;
        }
        let quick = |b: &BoneState| v_len(b.vel) > HALVED_FROM || (self.thrown && v_len(b.ang_vel) > HALVED_FROM_SPIN);
        if BoneId::ALL.iter().any(|&b| !self.is_missing(b) && quick(&self.bones[b.index()])) {
            self.substep(h * 0.5, &mut solid, &mut going);
            self.substep(h * 0.5, &mut solid, &mut going);
        } else {
            self.substep(h, &mut solid, &mut going);
        }
    }

    fn substep<F, G>(&mut self, h: f32, mut solid: F, going: &mut G)
    where
        F: FnMut([i32; 3]) -> bool,
        G: FnMut([i32; 3]) -> Option<Vec3>,
    {
        let carried = self.unborne <= LETS_GO_AFTER;
        let down_to = if carried { None } else { self.comes_down_to(&mut solid) };
        let falls = !carried && down_to.is_none();
        if falls && self.unborne > FALLS_AFTER && self.mode != RagdollMode::FullRagdoll {
            self.set_mode(RagdollMode::FullRagdoll);
        }
        self.update_mode_blending(h, &mut solid);
        let (eff_target, mut eff_pelvis_pos, mut eff_pelvis_gain, eff_bone_gain) =
            self.evaluate_survival_reflexes(h, &mut solid, going);
        // The hold on the hips stands for legs that push off something. With nothing under them it carries nobody, and it takes
        // hold again no higher than they can stand there, with their knees bent as they are and on what is left of their legs: any
        // higher and it would lift them off again. Over nothing it does not keep them upright either.
        if !carried {
            if falls {
                eff_pelvis_gain = 0.0;
            }
            let reaches = down_to.unwrap_or(self.bones[BoneId::Pelvis.index()].pos[1]);
            self.pelvis_anchor_pos[1] = self.pelvis_anchor_pos[1].min(reaches);
            eff_pelvis_pos[1] = eff_pelvis_pos[1].min(reaches);
        }

        let active_mass: f32 = BoneId::ALL
            .iter()
            .filter(|&&b| !self.is_missing(b))
            .map(|&b| self.bones[b.index()].mass)
            .sum();

        let mut contacts = Vec::with_capacity(BONE_COUNT * 3);
        let mut prev_pos = [[0.0f32; 3]; BONE_COUNT];
        let mut prev_rot = [QUAT_IDENTITY; BONE_COUNT];

        // 1. Gravity on intact bones.
        for b in BoneId::ALL {
            if !self.is_missing(b) {
                self.bones[b.index()].vel[1] -= G * h;
            }
        }

        // 2. Soft pelvis spring-leg linear & upright angular anchor (Locomotion / HitReaction / GetUp).
        if eff_pelvis_gain > 0.001 && !self.is_missing(BoneId::Pelvis) {
            let g = eff_pelvis_gain;
            let pel = &mut self.bones[BoneId::Pelvis.index()];

            // Implicit Backward-Euler linear spring + gravity feed-forward.
            let kp_lin = 14_000.0 * g;
            let kd_lin = 1_800.0 * g.sqrt();
            let f_max = 30_000.0 * g;
            let denom = 1.0 + pel.inv_mass * h * (h * kp_lin + kd_lin);
            let err_pos = v_sub(eff_pelvis_pos, v_add(pel.pos, v_scale(pel.vel, h)));
            let err_vel = v_sub(self.pelvis_anchor_vel, pel.vel);
            let mut f_rhs = v_add(v_scale(err_pos, kp_lin), v_scale(err_vel, kd_lin));
            f_rhs[1] = if carried { f_rhs[1] + active_mass * G * g } else { 0.0 };
            let j_lin = v_clamp_len(v_scale(f_rhs, h / denom), h * f_max);
            pel.vel = v_add(pel.vel, v_scale(j_lin, pel.inv_mass));

            // Implicit 3x3 angular upright PD motor against world target_pose[0].
            let kp_rot = 50_000.0 * g;
            let kd_rot = 4_200.0 * g.sqrt();
            let tau_max = 85_000.0 * g;
            let q_err = q_mul(eff_target[0], q_conj(pel.rot));
            let e = q_to_rotvec(q_err);
            let ib = inv_inertia_world_mat(pel.rot, pel.inv_local_inertia_diag);
            let beta = h * (h * kp_rot + kd_rot);
            let mut m = [[0.0f32; 3]; 3];
            for r in 0..3 {
                for c in 0..3 {
                    m[r][c] = (if r == c { 1.0 } else { 0.0 }) + beta * ib[r][c];
                }
            }
            let damp_c = h * kp_rot + kd_rot;
            let rhs = [
                h * (kp_rot * e[0] - damp_c * pel.ang_vel[0]),
                h * (kp_rot * e[1] - damp_c * pel.ang_vel[1]),
                h * (kp_rot * e[2] - damp_c * pel.ang_vel[2]),
            ];
            let j_ang = v_clamp_len(solve_spd_3x3(m, rhs), h * tau_max);
            let dw = inv_inertia_mul(pel.rot, pel.inv_local_inertia_diag, j_ang);
            pel.ang_vel = v_add(pel.ang_vel, dw);
        }

        // 3. Implicit 3x3 PD muscle motors across all 12 intact joints + active grab pulls.
        for j in &self.joints {
            if self.is_missing(j.parent) || self.is_missing(j.child) {
                continue;
            }
            let c_idx = j.child.index();
            let gain = eff_bone_gain[c_idx];
            let kp_eff = j.kp * gain;
            let kd_eff = j.kd * gain.max(self.ragdoll_tone_gain);
            let tau_eff = j.tau_max * gain.max(self.ragdoll_tone_gain);
            let target_q = eff_target[c_idx];
            let (pa, ch) = split_two_mut(&mut self.bones, j.parent.index(), c_idx);
            apply_implicit_pd_motor(pa, ch, target_q, kp_eff, kd_eff, tau_eff, h);
        }
        if self.is_grabbing() {
            self.apply_grab_velocity_pulls(h);
        }

        // 4. Integrate predicted poses.
        for b in BoneId::ALL {
            let idx = b.index();
            if self.is_missing(b) {
                continue;
            }
            prev_pos[idx] = self.bones[idx].pos;
            prev_rot[idx] = self.bones[idx].rot;
            self.bones[idx].pos = v_add(self.bones[idx].pos, v_scale(self.bones[idx].vel, h));
            self.bones[idx].rot = q_integrate(self.bones[idx].rot, self.bones[idx].ang_vel, h);
        }

        // 5. Collect analytical capsule-vs-voxel-world contacts.
        contacts.clear();
        for b in BoneId::ALL {
            if !self.is_missing(b) {
                collect_bone_voxel_contacts(b.index(), &self.bones[b.index()], &mut solid, going, &mut contacts);
            }
        }
        settle_contacts(&mut contacts, &self.bones, &prev_pos, &prev_rot, going, h, self.deep.as_mut());

        // 6. XPBD constraint iterations (alternating top-down / bottom-up sweeps for fast convergence).
        let self_collide = self.mode == RagdollMode::FullRagdoll;
        for iter in 0..3 {
            self.hold_legs();
            if iter % 2 == 0 {
                for j in &self.joints {
                    if self.is_missing(j.parent) || self.is_missing(j.child) {
                        continue;
                    }
                    let (pa, ch) = split_two_mut(&mut self.bones, j.parent.index(), j.child.index());
                    solve_ball_socket(pa, ch, j.parent_anchor, j.child_anchor);
                    solve_joint_limit(pa, ch, &j.limit);
                }
            } else {
                for j in self.joints.iter().rev() {
                    if self.is_missing(j.parent) || self.is_missing(j.child) {
                        continue;
                    }
                    let (pa, ch) = split_two_mut(&mut self.bones, j.parent.index(), j.child.index());
                    solve_ball_socket(pa, ch, j.parent_anchor, j.child_anchor);
                    solve_joint_limit(pa, ch, &j.limit);
                }
            }

            for c in &mut contacts {
                solve_world_contact_pos(&mut self.bones[c.bone_idx], c);
            }

            if self.is_grabbing() {
                self.solve_grab_positions(h);
            }

            if self_collide {
                for &(ia, ib) in &SELF_COLLIDE_PAIRS {
                    let mask = (1u16 << ia) | (1u16 << ib);
                    if (self.missing_limbs & mask) == 0 {
                        let (ba, bb) = split_two_mut(&mut self.bones, ia, ib);
                        let _ = solve_capsule_pair_pos(ba, bb);
                    }
                }
            }
        }

        // Final polish pass on joint limits & ball-sockets so anatomical bounds are strictly respected.
        self.hold_legs();
        for j in &self.joints {
            if self.is_missing(j.parent) || self.is_missing(j.child) {
                continue;
            }
            let (pa, ch) = split_two_mut(&mut self.bones, j.parent.index(), j.child.index());
            solve_joint_limit(pa, ch, &j.limit);
            solve_ball_socket(pa, ch, j.parent_anchor, j.child_anchor);
        }

        // 7. Derive velocities from constrained displacements + subtle air damping.
        let inv_h = 1.0 / h;
        let lin_damp = crate::math::fast_exp_neg(0.4 * h);
        let ang_damp = crate::math::fast_exp_neg(1.2 * h);
        for b in BoneId::ALL {
            let idx = b.index();
            if self.is_missing(b) {
                continue;
            }
            let bone = &mut self.bones[idx];
            bone.vel = v_clamp_len(v_scale(v_sub(bone.pos, prev_pos[idx]), inv_h), MAX_LIN_VEL);
            let dq = q_mul(bone.rot, q_conj(prev_rot[idx]));
            bone.ang_vel = v_clamp_len(v_scale(q_to_rotvec(dq), inv_h), MAX_ANG_VEL);
            bone.vel = v_scale(bone.vel, lin_damp);
            bone.ang_vel = v_scale(bone.ang_vel, ang_damp);
        }

        // 8. Coulomb contact friction & restitution, followed by velocity re-clamp (#334).
        let mu = match self.mode {
            RagdollMode::FullRagdoll => 0.72,
            RagdollMode::GetUp => 0.35,
            _ => 0.85,
        };
        for c in &contacts {
            solve_world_contact_vel(&mut self.bones[c.bone_idx], c, h, mu);
        }
        // (Getting up by the clock lifts them off everything for a while. In the game it is only the sign that somebody who jumped
        // out of a car lies still, and the page has them get up from there.)
        let soles = self.soles().map(BoneId::index);
        let borne = self.mode == RagdollMode::GetUp || contacts.iter().any(|c| c.bears() && soles.contains(&c.bone_idx));
        self.unborne = if borne { 0.0 } else { self.unborne + h };
        for b in BoneId::ALL {
            let idx = b.index();
            if self.is_missing(b) {
                continue;
            }
            let bone = &mut self.bones[idx];
            bone.vel = v_clamp_len(bone.vel, MAX_LIN_VEL);
            bone.ang_vel = v_clamp_len(bone.ang_vel, MAX_ANG_VEL);
        }
    }

    /// Maximum positional separation (in cells) between parent and child anchors across all intact joints.
    pub fn max_joint_drift(&self) -> f32 {
        let mut max_d = 0.0f32;
        for j in &self.joints {
            if self.is_missing(j.parent) || self.is_missing(j.child) {
                continue;
            }
            let pa = self.bones[j.parent.index()].world_point(j.parent_anchor);
            let pb = self.bones[j.child.index()].world_point(j.child_anchor);
            max_d = max_d.max(v_len(v_sub(pb, pa)));
        }
        max_d
    }

    /// Returns the current signed hinge angle in radians for a hinge-joint child bone
    /// (`ForearmL/R`, `ShinL/R`, `FootL/R`), or `None` for non-hinge / missing bones.
    pub fn hinge_angle(&self, child: BoneId) -> Option<f32> {
        if child == BoneId::Pelvis || self.is_missing(child) {
            return None;
        }
        let j = self.joints[child.index() - 1];
        if self.is_missing(j.parent) {
            return None;
        }
        match j.limit {
            JointLimit::Hinge { axis, perp, .. } => Some(compute_hinge_angle(
                self.bones[j.parent.index()].rot,
                self.bones[child.index()].rot,
                axis,
                perp,
            )),
            JointLimit::SwingTwist { .. } => None,
        }
    }

    /// Dot product of pelvis local `+Y` with world `+Y` (`+1.0` = perfectly upright).
    #[inline]
    pub fn pelvis_up_dot(&self) -> f32 {
        q_rotate(self.bones[BoneId::Pelvis.index()].rot, [0.0, 1.0, 0.0])[1]
    }

    /// Dot product of chest local `+Y` with world `+Y` (`+1.0` = upright torso).
    #[inline]
    pub fn chest_up_dot(&self) -> f32 {
        q_rotate(self.bones[BoneId::Chest.index()].rot, [0.0, 1.0, 0.0])[1]
    }

    /// Total linear momentum (`sum(m_i * v_i)`) across all intact bones.
    pub fn linear_momentum(&self) -> Vec3 {
        let mut p = [0.0f32; 3];
        for b in BoneId::ALL {
            if !self.is_missing(b) {
                let bone = &self.bones[b.index()];
                p = v_add(p, v_scale(bone.vel, bone.mass));
            }
        }
        p
    }

    /// Total mass (kg) of intact bones.
    pub fn active_mass(&self) -> f32 {
        BoneId::ALL
            .iter()
            .filter(|&&b| !self.is_missing(b))
            .map(|&b| self.bones[b.index()].mass)
            .sum()
    }

    /// Tight world-space AABB enclosing all intact bone capsules.
    pub fn aabb(&self) -> (Vec3, Vec3) {
        let mut lo = [f32::INFINITY; 3];
        let mut hi = [f32::NEG_INFINITY; 3];
        for b in BoneId::ALL {
            if self.is_missing(b) {
                continue;
            }
            let (blo, bhi) = self.bones[b.index()].aabb();
            for k in 0..3 {
                lo[k] = lo[k].min(blo[k]);
                hi[k] = hi[k].max(bhi[k]);
            }
        }
        (lo, hi)
    }

    /// True iff all intact bone positions, orientations, and velocities are finite.
    pub fn is_finite(&self) -> bool {
        BoneId::ALL.iter().all(|&b| {
            if self.is_missing(b) {
                return true;
            }
            let s = &self.bones[b.index()];
            s.pos.iter().all(|v| v.is_finite())
                && s.rot.iter().all(|v| v.is_finite())
                && s.vel.iter().all(|v| v.is_finite())
                && s.ang_vel.iter().all(|v| v.is_finite())
        })
    }

    /// Packs the ragdoll's pelvis position (12 B), 13 bone quaternions (52 B smallest-three `u32`),
    /// `missing_limbs` (2 B), and `mode` (1 B) into a compact 67-byte wire packet.
    pub fn pack_pose(&self) -> [u8; POSE_WIRE_BYTES] {
        let mut out = [0u8; POSE_WIRE_BYTES];
        let pel = self.bones[BoneId::Pelvis.index()].pos;
        out[0..4].copy_from_slice(&pel[0].to_le_bytes());
        out[4..8].copy_from_slice(&pel[1].to_le_bytes());
        out[8..12].copy_from_slice(&pel[2].to_le_bytes());

        for i in 0..BONE_COUNT {
            let bits = pack_quat_smallest_three(self.bones[i].rot);
            let o = 12 + i * 4;
            out[o..o + 4].copy_from_slice(&bits.to_le_bytes());
        }

        out[64..66].copy_from_slice(&self.missing_limbs.to_le_bytes());
        out[66] = self.mode as u8;
        out
    }

    /// Packs a pose interpolated between `(prev_pelvis, prev_rots)` and the current substep by `alpha` (`0..=1`),
    /// using shortest-arc normalized nlerp on the 13 bone quaternions (#334).
    pub fn pack_pose_interp(&self, prev_pelvis: Vec3, prev_rots: &[Quat; BONE_COUNT], alpha: f32) -> [u8; POSE_WIRE_BYTES] {
        let a = alpha.clamp(0.0, 1.0);
        if a >= 1.0 - 1e-5 {
            return self.pack_pose();
        }
        let b = 1.0 - a;
        let mut out = [0u8; POSE_WIRE_BYTES];
        let curr_pel = self.bones[BoneId::Pelvis.index()].pos;
        let pel = [
            prev_pelvis[0] * b + curr_pel[0] * a,
            prev_pelvis[1] * b + curr_pel[1] * a,
            prev_pelvis[2] * b + curr_pel[2] * a,
        ];
        out[0..4].copy_from_slice(&pel[0].to_le_bytes());
        out[4..8].copy_from_slice(&pel[1].to_le_bytes());
        out[8..12].copy_from_slice(&pel[2].to_le_bytes());

        for i in 0..BONE_COUNT {
            let p = prev_rots[i];
            let q = self.bones[i].rot;
            let dot = p[0] * q[0] + p[1] * q[1] + p[2] * q[2] + p[3] * q[3];
            let s = if dot < 0.0 { -a } else { a };
            let blended = q_norm([
                p[0] * b + q[0] * s,
                p[1] * b + q[1] * s,
                p[2] * b + q[2] * s,
                p[3] * b + q[3] * s,
            ]);
            let bits = pack_quat_smallest_three(blended);
            let o = 12 + i * 4;
            out[o..o + 4].copy_from_slice(&bits.to_le_bytes());
        }

        out[64..66].copy_from_slice(&self.missing_limbs.to_le_bytes());
        out[66] = self.mode as u8;
        out
    }
}
