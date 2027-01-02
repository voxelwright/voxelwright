//! Survival reflexes: stumble recovery, blast cover, and hand grab-cling controllers.

use super::math::*;
use super::skeleton::*;
use super::sim::{LETS_GO_AFTER, Ragdoll};

/// Active survival reflex driven by PD muscle controllers on top of `RagdollMode` (#601).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum SurvivalReflex {
    None = 0,
    /// Pratt capture-point catch-step & arm windmill balance recovery when pushed off-balance.
    StumbleRecovery = 1,
    /// Protective crouch + raised forearms shielding the head from nearby blasts.
    BlastCover = 2,
    /// Hands latched onto a solid ledge or world anchor to arrest a fall until stamina/force fails.
    GrabCling = 3,
    /// Autonomous dynamic stand-up transition after settling in `FullRagdoll`.
    StandingUp = 4,
}

/// How far the fall under someone must still go (cells, 2.5 m) for them to catch at an edge: further than from a road, a
/// kerb or the roof of a car.
const LEDGE_DROP: i32 = 25;

/// Active hand grab-and-cling constraint anchored to a world point (#601).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GrabAnchor {
    pub hand: BoneId,
    /// World/solver-space anchor point (shifted automatically by `Ragdoll::each_place`).
    pub world_pos: Vec3,
    /// Maximum tension force (`kg * cells / s^2`) before grip tears free.
    pub max_force: f32,
    /// Remaining grip stamina in seconds.
    pub stamina: f32,
    pub active: bool,
}

/// Feature toggles and tuning for active PD survival reflexes (#601).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReflexConfig {
    pub balance_stumble: bool,
    pub blast_cover: bool,
    pub grab_cling: bool,
    pub auto_stand_up: bool,
    /// Settled ground time (seconds) in `FullRagdoll` before `auto_stand_up` calls `begin_get_up`.
    pub stand_up_delay: f32,
    /// Maximum reach (cells) from forearm distal tip to a grab anchor.
    pub grab_reach: f32,
    /// Maximum grip force (`kg * cells / s^2`) per hand before overload release.
    pub grab_max_force: f32,
    /// Initial grip stamina (seconds) per hand latch.
    pub grab_stamina: f32,
}

impl Default for ReflexConfig {
    fn default() -> Self {
        Self {
            balance_stumble: true,
            blast_cover: true,
            grab_cling: false,
            auto_stand_up: false,
            stand_up_delay: 0.65,
            grab_reach: 4.5,
            grab_max_force: 18_000.0,
            grab_stamina: 6.0,
        }
    }
}

impl ReflexConfig {
    /// Enables all four autonomous PD survival reflexes (stumble, blast cover, ledge grab, auto stand-up).
    pub fn survival() -> Self {
        Self {
            balance_stumble: true,
            blast_cover: true,
            grab_cling: true,
            auto_stand_up: true,
            ..Self::default()
        }
    }
}

/// Live runtime state for active PD survival reflexes (#601).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ReflexState {
    pub active: SurvivalReflex,
    pub stumble_timer: f32,
    pub stumble_dir: Vec3,
    pub cover_timer: f32,
    pub cover_from: Vec3,
    pub cover_intensity: f32,
    pub grab_left: Option<GrabAnchor>,
    pub grab_right: Option<GrabAnchor>,
    pub settled_time: f32,
}

impl Default for ReflexState {
    fn default() -> Self {
        Self {
            active: SurvivalReflex::None,
            stumble_timer: 0.0,
            stumble_dir: [0.0, 0.0, -1.0],
            cover_timer: 0.0,
            cover_from: [0.0; 3],
            cover_intensity: 0.0,
            grab_left: None,
            grab_right: None,
            settled_time: 0.0,
        }
    }
}

impl Ragdoll {

    /// Spawns an upright standing active ragdoll with all four autonomous PD survival reflexes enabled (#601).
    pub fn standing_with_reflexes(feet_pos: Vec3, yaw: f32) -> Self {
        let mut r = Self::standing(feet_pos, yaw);
        r.reflexes = ReflexConfig::survival();
        r
    }

    /// Enables stumbling, covering from a blast and grabbing on this ragdoll (#601). Getting up is asked for
    /// (`begin_get_up`): it has no hand or foot to push with, and the page has the recorded motion for it (#1405).
    pub fn enable_survival_reflexes(&mut self) {
        self.reflexes = ReflexConfig {
            auto_stand_up: false,
            ..ReflexConfig::survival()
        };
    }

    /// Currently active survival reflex (#601).
    #[inline]
    pub fn active_reflex(&self) -> SurvivalReflex {
        self.reflex_state.active
    }

    /// World position of a forearm's distal hand tip.
    #[inline]
    pub fn hand_tip_world(&self, hand: BoneId) -> Vec3 {
        let bone = &self.bones[hand.index()];
        bone.world_point([0.0, -0.5 * bone.length, 0.0])
    }

    /// Triggers a PD blast-cover survival reflex (crouch + torso lean + raised forearms shielding the head).
    pub fn trigger_blast_cover(&mut self, blast_pos: Vec3, intensity: f32) {
        if !self.reflexes.blast_cover
            || !blast_pos.iter().all(|v| v.is_finite())
            || !intensity.is_finite()
            || intensity <= 0.0
            || self.is_missing(BoneId::Pelvis)
            || self.is_missing(BoneId::Chest)
        {
            return;
        }
        let mag = intensity.clamp(0.15, 1.0);
        self.reflex_state.cover_from = blast_pos;
        self.reflex_state.cover_intensity = self.reflex_state.cover_intensity.max(mag);
        self.reflex_state.cover_timer = self.reflex_state.cover_timer.max((0.45 + 0.75 * mag).clamp(0.45, 1.2));
        if self.mode != RagdollMode::GetUp && !self.is_grabbing() {
            self.reflex_state.active = SurvivalReflex::BlastCover;
        }
    }

    /// Attempts to latch `hand` (`ForearmL` or `ForearmR`) onto `anchor_pos` if intact and within `grab_reach`.
    pub fn try_grab_anchor(&mut self, hand: BoneId, anchor_pos: Vec3) -> bool {
        if !anchor_pos.iter().all(|v| v.is_finite()) {
            return false;
        }
        let parent = match hand {
            BoneId::ForearmL => BoneId::UpperArmL,
            BoneId::ForearmR => BoneId::UpperArmR,
            _ => return false,
        };
        if self.is_missing(hand) || self.is_missing(parent) || self.is_missing(BoneId::Chest) {
            return false;
        }
        let tip = self.hand_tip_world(hand);
        if v_len(v_sub(anchor_pos, tip)) > self.reflexes.grab_reach.max(0.5) {
            return false;
        }
        let anchor = GrabAnchor {
            hand,
            world_pos: anchor_pos,
            max_force: self.reflexes.grab_max_force.max(500.0),
            stamina: self.reflexes.grab_stamina.max(0.2),
            active: true,
        };
        if hand == BoneId::ForearmL {
            self.reflex_state.grab_left = Some(anchor);
        } else {
            self.reflex_state.grab_right = Some(anchor);
        }
        self.reflex_state.settled_time = 0.0;
        if self.mode != RagdollMode::GetUp {
            self.reflex_state.active = SurvivalReflex::GrabCling;
        }
        true
    }

    /// Releases a latched hand anchor (`ForearmL` or `ForearmR`).
    pub fn release_grab(&mut self, hand: BoneId) {
        match hand {
            BoneId::ForearmL => self.reflex_state.grab_left = None,
            BoneId::ForearmR => self.reflex_state.grab_right = None,
            _ => {}
        }
        if !self.is_grabbing() && self.reflex_state.active == SurvivalReflex::GrabCling {
            self.reflex_state.active = SurvivalReflex::None;
        }
    }

    /// Releases both hand anchors.
    pub fn release_all_grabs(&mut self) {
        self.reflex_state.grab_left = None;
        self.reflex_state.grab_right = None;
        if self.reflex_state.active == SurvivalReflex::GrabCling {
            self.reflex_state.active = SurvivalReflex::None;
        }
    }

    /// Whether either hand is currently clinging to a world anchor.
    #[inline]
    pub fn is_grabbing(&self) -> bool {
        self.reflex_state.grab_left.is_some_and(|g| g.active)
            || self.reflex_state.grab_right.is_some_and(|g| g.active)
    }

    /// Evaluates active PD survival reflexes (balance stumble recovery, blast cover pose,
    /// ledge grab-and-cling auto-latch, and autonomous dynamic stand-up transition) (#601).
    /// Returns `(eff_target_pose, eff_pelvis_anchor_pos, eff_pelvis_hold_gain, eff_bone_gain)`.
    pub(super) fn evaluate_survival_reflexes<F: FnMut([i32; 3]) -> bool, G: FnMut([i32; 3]) -> Option<Vec3>>(
        &mut self,
        h: f32,
        solid: &mut F,
        going: &mut G,
    ) -> ([Quat; BONE_COUNT], Vec3, f32, [f32; BONE_COUNT]) {
        let mut eff_target = self.target_pose;
        let mut eff_pelvis_pos = self.pelvis_anchor_pos;
        let mut eff_pelvis_gain = self.pelvis_hold_gain;
        let mut eff_bone_gain = self.bone_gain;

        // Clear grabs on any severed arm.
        if self.reflex_state.grab_left.is_some()
            && (self.is_missing(BoneId::ForearmL) || self.is_missing(BoneId::UpperArmL) || self.is_missing(BoneId::Chest))
        {
            self.reflex_state.grab_left = None;
        }
        if self.reflex_state.grab_right.is_some()
            && (self.is_missing(BoneId::ForearmR) || self.is_missing(BoneId::UpperArmR) || self.is_missing(BoneId::Chest))
        {
            self.reflex_state.grab_right = None;
        }

        // 1. Auto-ledge grab when falling and `grab_cling` is enabled. A ledge is an edge of the world's with a drop under
        // them (#1405). Whoever was thrown down on a road held on to the road, and to the bonnet of a car that then drove
        // off from under the place in the air their hand was fixed to.
        if self.reflexes.grab_cling
            && !self.is_missing(BoneId::Pelvis)
            && !self.is_missing(BoneId::Chest)
            && self.bones[BoneId::Pelvis.index()].vel[1] < -18.0
            && {
                let [x, y, z] = self.bones[BoneId::Pelvis.index()].pos.map(|v| v.floor() as i32);
                !(1..=LEDGE_DROP).any(|down| solid([x, y - down, z]))
            }
        {
            let reach = self.reflexes.grab_reach.max(1.0);
            for hand in [BoneId::ForearmL, BoneId::ForearmR] {
                let already = if hand == BoneId::ForearmL {
                    self.reflex_state.grab_left.is_some()
                } else {
                    self.reflex_state.grab_right.is_some()
                };
                let parent = if hand == BoneId::ForearmL { BoneId::UpperArmL } else { BoneId::UpperArmR };
                if already || self.is_missing(hand) || self.is_missing(parent) {
                    continue;
                }
                let tip = self.hand_tip_world(hand);
                let cx = tip[0].floor() as i32;
                let cy = tip[1].floor() as i32;
                let cz = tip[2].floor() as i32;
                let mut best: Option<(f32, Vec3)> = None;
                for dy in -1..=2 {
                    for dz in -2..=2 {
                        for dx in -2..=2 {
                            let c = [cx + dx, cy + dy, cz + dz];
                            if solid(c) && !solid([c[0], c[1] + 1, c[2]]) && going(c).is_none() {
                                let p = [c[0] as f32 + 0.5, (c[1] + 1) as f32, c[2] as f32 + 0.5];
                                let dist = v_len(v_sub(p, tip));
                                if dist <= reach && best.is_none_or(|(bd, _)| dist < bd) {
                                    best = Some((dist, p));
                                }
                            }
                        }
                    }
                }
                if let Some((_, anchor_pos)) = best {
                    self.try_grab_anchor(hand, anchor_pos);
                }
            }
        }

        // 2. Balance stumble recovery (Pratt capture-point catch-step & arm windmill).
        if self.reflexes.balance_stumble
            && matches!(self.mode, RagdollMode::Locomotion | RagdollMode::HitReaction)
            && !self.cannot_stand()
            && !self.is_grabbing()
            && self.unborne <= LETS_GO_AFTER
        {
            let pel = self.bones[BoneId::Pelvis.index()];
            let up_dot = self.pelvis_up_dot();
            let v_xz = [pel.vel[0], 0.0, pel.vel[2]];
            let speed_xz = v_len(v_xz);

            if up_dot < 0.25 && speed_xz > 10.0 && self.reflex_state.stumble_timer > 0.0 {
                // Past point of no return: yield smoothly to FullRagdoll instead of fighting hopelessly.
                self.reflex_state.stumble_timer = 0.0;
                self.set_mode(RagdollMode::FullRagdoll);
                eff_pelvis_gain = 0.0;
                eff_bone_gain = self.bone_gain;
            } else {
                // Pratt linear inverted pendulum capture point: cp = x_com + v_xz * sqrt(h / g).
                let foot_mid = if !self.is_missing(BoneId::FootL) && !self.is_missing(BoneId::FootR) {
                    v_scale(
                        v_add(
                            self.bones[BoneId::FootL.index()].pos,
                            self.bones[BoneId::FootR.index()].pos,
                        ),
                        0.5,
                    )
                } else {
                    pel.pos
                };
                let cp_err = [
                    pel.pos[0] + v_xz[0] * 0.31 - foot_mid[0],
                    0.0,
                    pel.pos[2] + v_xz[2] * 0.31 - foot_mid[2],
                ];
                let imbalance = v_len(cp_err);
                if speed_xz > 12.0 || (up_dot < 0.85 && speed_xz > 4.0) || (imbalance > 2.4 && speed_xz > 4.0) {
                    self.reflex_state.stumble_timer = self.reflex_state.stumble_timer.max(0.45);
                    let dir_src = if speed_xz > 2.0 { v_xz } else { cp_err };
                    self.reflex_state.stumble_dir = v_unit_or(dir_src, [0.0, 0.0, -1.0]);
                }
                if self.reflex_state.stumble_timer > 0.0 {
                    self.reflex_state.stumble_timer = (self.reflex_state.stumble_timer - h).max(0.0);
                    let w = (self.reflex_state.stumble_timer / 0.25).clamp(0.0, 1.0);
                    // Let pelvis anchor follow the catch-step horizontally so the character physically steps into the push.
                    let step_follow = (10.0 * h).min(1.0);
                    let target_x = pel.pos[0] + v_xz[0] * 0.22;
                    let target_z = pel.pos[2] + v_xz[2] * 0.22;
                    self.pelvis_anchor_pos[0] += (target_x - self.pelvis_anchor_pos[0]) * step_follow;
                    self.pelvis_anchor_pos[2] += (target_z - self.pelvis_anchor_pos[2]) * step_follow;
                    eff_pelvis_pos[0] = self.pelvis_anchor_pos[0];
                    eff_pelvis_pos[2] = self.pelvis_anchor_pos[2];

                    let pel_fwd = q_rotate(pel.rot, [0.0, 0.0, -1.0]);
                    let pel_right = q_rotate(pel.rot, [1.0, 0.0, 0.0]);
                    let fwd_s = v_dot(self.reflex_state.stumble_dir, pel_fwd);
                    let side_s = v_dot(self.reflex_state.stumble_dir, pel_right);
                    let phase = crate::math::fast_sin_cos(self.reflex_state.stumble_timer * 14.0).0;

                    let ch = PoseChannels {
                        lean: (-0.22 * fwd_s * w).clamp(-0.4, 0.4),
                        tilt: (-0.22 * side_s * w).clamp(-0.4, 0.4),
                        out_l: 0.65 * w,
                        out_r: 0.65 * w,
                        lift_l: (0.55 + 0.35 * phase) * w,
                        lift_r: (0.55 - 0.35 * phase) * w,
                        bend_l: 0.35 * w,
                        bend_r: 0.35 * w,
                        swing_l: (0.55 * phase * fwd_s.signum()).clamp(-0.5, 0.75) * w,
                        knee_l: (0.65 * phase.max(0.0)) * w,
                        swing_r: (-0.55 * phase * fwd_s.signum()).clamp(-0.5, 0.75) * w,
                        knee_r: (0.65 * (-phase).max(0.0)) * w,
                        crouch: 0.14 * w,
                        ..Default::default()
                    };
                    let stumble_pose = pose_from_channels(0.0, &ch);
                    for i in 1..BONE_COUNT {
                        eff_target[i] = q_slerp(eff_target[i], stumble_pose[i], 0.75 * w);
                    }
                    // Ensure legs & core keep responsive gain during stumble recovery.
                    for b in [BoneId::ThighL, BoneId::ShinL, BoneId::ThighR, BoneId::ShinR, BoneId::UpperArmL, BoneId::UpperArmR] {
                        eff_bone_gain[b.index()] = eff_bone_gain[b.index()].max(0.75 * w);
                    }
                }
            }
        } else {
            self.reflex_state.stumble_timer = 0.0;
        }

        // 3. Blast cover pose (protective crouch + arms shielding head, works upright and mid-air).
        if self.reflex_state.cover_timer > 0.0 {
            self.reflex_state.cover_timer = (self.reflex_state.cover_timer - h).max(0.0);
            let w = (self.reflex_state.cover_timer / 0.25).clamp(0.0, 1.0) * self.reflex_state.cover_intensity;
            if self.reflex_state.cover_timer <= 0.0 {
                self.reflex_state.cover_intensity = 0.0;
            }
            let ch = PoseChannels {
                lean: 0.55 * w,
                nod: 0.45 * w,
                lift_l: 2.05 * w,
                lift_r: 2.05 * w,
                out_l: 0.20 * w,
                out_r: 0.20 * w,
                bend_l: 2.05 * w,
                bend_r: 2.05 * w,
                crouch: 0.55 * w,
                ..Default::default()
            };
            let cover_pose = pose_from_channels(0.0, &ch);
            let blend = (0.90 * w).clamp(0.0, 0.92);
            for i in 1..BONE_COUNT {
                eff_target[i] = q_slerp(eff_target[i], cover_pose[i], blend);
            }
            if eff_pelvis_gain > 0.1 {
                eff_pelvis_pos[1] -= 2.4 * w;
            }
            // Even during FullRagdoll, curl and guard the head with elevated upper-body tone.
            for b in [BoneId::Chest, BoneId::Head, BoneId::UpperArmL, BoneId::ForearmL, BoneId::UpperArmR, BoneId::ForearmR] {
                eff_bone_gain[b.index()] = eff_bone_gain[b.index()].max(0.38 * w);
            }
        }

        // 4. Active grab-and-cling arm tone & reaching pose.
        if self.is_grabbing() {
            let mut ch = PoseChannels::default();
            if self.reflex_state.grab_left.is_some_and(|g| g.active) {
                ch.lift_l = 2.45;
                ch.out_l = 0.15;
                ch.bend_l = 0.35;
                for b in [BoneId::Chest, BoneId::UpperArmL, BoneId::ForearmL] {
                    eff_bone_gain[b.index()] = eff_bone_gain[b.index()].max(0.55);
                }
            }
            if self.reflex_state.grab_right.is_some_and(|g| g.active) {
                ch.lift_r = 2.45;
                ch.out_r = 0.15;
                ch.bend_r = 0.35;
                for b in [BoneId::Chest, BoneId::UpperArmR, BoneId::ForearmR] {
                    eff_bone_gain[b.index()] = eff_bone_gain[b.index()].max(0.55);
                }
            }
            let grab_pose = pose_from_channels(0.0, &ch);
            for b in [BoneId::UpperArmL, BoneId::ForearmL, BoneId::UpperArmR, BoneId::ForearmR] {
                let side_active = match b {
                    BoneId::UpperArmL | BoneId::ForearmL => self.reflex_state.grab_left.is_some_and(|g| g.active),
                    _ => self.reflex_state.grab_right.is_some_and(|g| g.active),
                };
                if side_active {
                    eff_target[b.index()] = q_slerp(eff_target[b.index()], grab_pose[b.index()], 0.75);
                }
            }
            if self.mode == RagdollMode::FullRagdoll {
                eff_pelvis_gain = 0.0;
            }
        }

        // 5. Autonomous dynamic stand-up transition once settled on solid ground in FullRagdoll.
        if self.reflexes.auto_stand_up
            && self.mode == RagdollMode::FullRagdoll
            && !self.cannot_stand()
            && !self.is_grabbing()
        {
            let pel = self.bones[BoneId::Pelvis.index()];
            let calm = v_len(pel.vel) < 4.5 && v_len(pel.ang_vel) < 1.2;
            let px = pel.pos[0].floor() as i32;
            let py = pel.pos[1].floor() as i32;
            let pz = pel.pos[2].floor() as i32;
            let grounded = calm && (0..=4).any(|dy| solid([px, py - dy, pz]));
            if grounded {
                self.reflex_state.settled_time += h;
                if self.reflex_state.settled_time >= self.reflexes.stand_up_delay.max(0.1) {
                    self.reflex_state.settled_time = 0.0;
                    self.begin_get_up();
                    eff_target = self.target_pose;
                    eff_pelvis_pos = self.pelvis_anchor_pos;
                    eff_pelvis_gain = self.pelvis_hold_gain;
                    eff_bone_gain = self.bone_gain;
                }
            } else {
                self.reflex_state.settled_time = (self.reflex_state.settled_time - 2.0 * h).max(0.0);
            }
        } else {
            self.reflex_state.settled_time = 0.0;
        }

        self.reflex_state.active = if self.mode == RagdollMode::GetUp {
            SurvivalReflex::StandingUp
        } else if self.is_grabbing() {
            SurvivalReflex::GrabCling
        } else if self.reflex_state.cover_timer > 0.0 {
            SurvivalReflex::BlastCover
        } else if self.reflex_state.stumble_timer > 0.0 {
            SurvivalReflex::StumbleRecovery
        } else {
            SurvivalReflex::None
        };

        (eff_target, eff_pelvis_pos, eff_pelvis_gain, eff_bone_gain)
    }

    /// Applies force-capped velocity grip impulses & drains stamina for latched hand anchors (#601).
    pub(super) fn apply_grab_velocity_pulls(&mut self, h: f32) {
        let reach_break = (self.reflexes.grab_reach * 1.45).max(3.5);
        for slot in 0..2 {
            let mut opt = if slot == 0 {
                self.reflex_state.grab_left
            } else {
                self.reflex_state.grab_right
            };
            let Some(mut anchor) = opt else { continue };
            if !anchor.active || self.is_missing(anchor.hand) {
                opt = None;
            } else {
                let bone = &mut self.bones[anchor.hand.index()];
                let tip_local = [0.0, -0.5 * bone.length, 0.0];
                let tip_w = bone.world_point(tip_local);
                let err = v_sub(anchor.world_pos, tip_w);
                let dist = v_len(err);
                if dist > reach_break || anchor.stamina <= 0.0 {
                    opt = None;
                } else {
                    let v_tip = bone.point_velocity(tip_w);
                    let kp = 2_400.0f32;
                    let kd = 220.0f32;
                    let raw_force = v_sub(v_scale(err, kp), v_scale(v_tip, kd));
                    let f_mag = v_len(raw_force);
                    // Tear grip free only on violent external yank/blast speed or extreme stretch beyond reach.
                    if v_len(v_tip) > 130.0 {
                        opt = None;
                    } else {
                        let clamped = v_clamp_len(raw_force, anchor.max_force);
                        bone.apply_impulse_at(tip_w, v_scale(clamped, h));
                        let load_ratio = (f_mag / anchor.max_force.max(1.0)).clamp(0.0, 1.5);
                        anchor.stamina -= h * (0.45 + 0.55 * load_ratio);
                        if anchor.stamina <= 0.0 {
                            opt = None;
                        } else {
                            opt = Some(anchor);
                        }
                    }
                }
            }
            if slot == 0 {
                self.reflex_state.grab_left = opt;
            } else {
                self.reflex_state.grab_right = opt;
            }
        }
    }

    /// Compliant XPBD positional pull for latched hand anchors inside constraint iterations (#601).
    pub(super) fn solve_grab_positions(&mut self, h: f32) {
        let compliance = 1.5e-6 / (h * h).max(1e-8);
        for anchor in [self.reflex_state.grab_left, self.reflex_state.grab_right].into_iter().flatten() {
            if !anchor.active || self.is_missing(anchor.hand) {
                continue;
            }
            let bone = &mut self.bones[anchor.hand.index()];
            let tip_local = [0.0, -0.5 * bone.length, 0.0];
            let r_w = q_rotate(bone.rot, tip_local);
            let tip_w = v_add(bone.pos, r_w);
            let dx = v_sub(anchor.world_pos, tip_w);
            let c2 = v_len_sq(dx);
            if c2 < 1e-10 {
                continue;
            }
            let c = c2.sqrt();
            let n = v_scale(dx, 1.0 / c);
            let rxn = v_cross(r_w, n);
            let w = bone.inv_mass + inv_inertia_scalar(bone.rot, bone.inv_local_inertia_diag, rxn);
            if w < 1e-12 {
                continue;
            }
            let max_dl = (anchor.max_force * h * h).max(0.06);
            let dl = (c / (w + compliance)).min(max_dl);
            let p = v_scale(n, dl);
            bone.pos = v_add(bone.pos, v_scale(p, bone.inv_mass));
            let dq = inv_inertia_mul(bone.rot, bone.inv_local_inertia_diag, v_cross(r_w, p));
            bone.rot = q_integrate(bone.rot, dq, 1.0);
        }
    }

}
