//! Ragdoll skeleton construction, scaling, lying placement, and get-up keyframes.

use std::f32::consts::FRAC_PI_2;
use super::math::*;
use super::skeleton::*;
use super::reflex::{ReflexConfig, ReflexState};
use super::sim::Ragdoll;
use super::sever::SELF_COLLIDE_PAIRS;
use super::solver::{solve_ball_socket, solve_capsule_pair_pos, solve_joint_limit, solve_knee_gives, solve_legs_open};

/// How far a hip lets the thigh go (#1405; radians): between 27 degrees behind the body and 117 ahead of it, 43 out to the
/// side and 26 across the other leg, and the two thighs no more than 100 apart.
const HIP_AHEAD: Vec3 = [0.0, -std::f32::consts::FRAC_1_SQRT_2, -std::f32::consts::FRAC_1_SQRT_2];
const HIP_SWING: f32 = 1.256;
const HIP_OUT: f32 = 0.75;
const HIP_IN: f32 = 0.45;
const LEGS_OPEN: f32 = 1.745;
/// With a straight knee the muscles behind the thigh let it come this far ahead of the body (radians), and each radian more
/// bends the knee by so much. Without it they kicked a straight leg up beside their own head.
const STRAIGHT_LEG: f32 = 1.4;
const KNEE_GIVES: f32 = 1.3;

/// How far into the dive someone bailing out is pitched as they leave (radians), and how fast they go on over (radians a second).
const BAIL_LEAN: f32 = 1.0;
const BAIL_SPIN: f32 = 2.0;
/// How much of the tuck they leave the seat in: they were sitting in it.
const BAIL_TUCKED: f32 = 0.6;
/// The share of their strength they hold the tuck with. (A body knocked out has 0.05.)
const BAIL_TONE: f32 = 0.22;
/// How long they lie still before they get up (seconds): they meant to do this.
const BAIL_STAND_UP_DELAY: f32 = 0.15;
/// A limb bent less than about this (the sine of it) is as good as straight: which way it bends says little of how it is rolled.
const STRAIGHT: f32 = 0.1;
/// How often a drawn pose is gone over, at most, before it is taken as one this body can hold, and how little a bone then
/// still turns in a pass (radians).
const FIT_PASSES: usize = 96;
const FIT_SETTLED: f32 = 4e-4;

/// Someone as they were last drawn (#1405): what a fall begins from.
#[derive(Clone, Copy, Debug)]
pub struct Drawn {
    /// Where the joint of their hips was (cells).
    pub hips: Vec3,
    /// How they went (cells a second).
    pub vel: Vec3,
    /// How each bone was turned in the world.
    pub turns: [Quat; BONE_COUNT],
}

/// The legs of one drawn body (#1405), all in cells: a ragdoll made without them has legs of 4.5 and 4 on a foot 0.5 high.
/// Every bone weighs what it did, so a longer one is harder to turn, by its length squared.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Legs {
    /// From the joint of the hip to the knee, and from there to the ankle.
    pub thigh: f32,
    pub shin: f32,
    /// How high the ankle is over the sole, foot flat. The foot hangs that far under it.
    pub ankle: f32,
    /// Where the right leg's joint is from the place `Drawn::hips` tells of, along the pelvis' own axes: to the right, up
    /// and back. The left one's is its mirror image.
    pub joint: Vec3,
    /// How far behind the ankle and ahead of it the sole bears, flat on the ground: the two ends of the line that the foot's
    /// capsule is drawn about. (It is round there, and goes on for its radius beyond each, off the ground.)
    pub heel: f32,
    pub toe: f32,
}

/// A foot's capsule (cells): half its thickness.
const FOOT_RADIUS: f32 = 0.5;

impl Legs {
    /// `None` for what is no leg: a number that is none, a foot thicker than its ankle is high, or one with no length.
    pub fn checked(self) -> Option<Self> {
        let long = |v: f32| (2.0..=8.0).contains(&v);
        let fits = long(self.thigh) && long(self.shin) && (FOOT_RADIUS..=2.5).contains(&self.ankle) && self.joint[1..].iter().all(|v| v.abs() <= 2.0);
        (fits && (0.2..=2.5).contains(&self.joint[0]) && (0.0..=2.0).contains(&self.heel) && (0.2..=4.0).contains(&self.toe)).then_some(self)
    }

    /// How high the hips are over the ground, straight up on flat feet.
    pub(super) fn high(&self) -> f32 {
        self.thigh + self.shin + self.ankle - self.joint[1]
    }
}

impl Ragdoll {
    /// with nominal `people.ts` proportions (`tall = 1.0, broad = 1.0`, standing height ~18.1 cells).
    pub fn standing(feet_pos: Vec3, yaw: f32) -> Self {
        Self::standing_scaled(feet_pos, yaw, 1.0, 1.0)
    }

    /// Spawns a standing active ragdoll scaled by `people.ts` `tall` and `broad` factors.
    pub fn standing_scaled(feet_pos: Vec3, yaw: f32, tall: f32, broad: f32) -> Self {
        Self::built(feet_pos, yaw, tall, broad, None)
    }

    fn built(feet_pos: Vec3, yaw: f32, tall: f32, broad: f32, legs: Option<Legs>) -> Self {
        let tall = tall.clamp(0.75, 1.35);
        let broad = broad.clamp(0.75, 1.35);

        let (thigh_len, calf_len, sole) = legs.map_or((4.5 * tall, 4.0 * tall, FOOT_RADIUS), |l| (l.thigh, l.shin, l.ankle));
        // The length of a foot, and how far its middle is ahead of the ankle.
        let (foot_len, foot_ahead) = legs.map_or((2.80, 0.55), |l| (l.heel + l.toe + 2.0 * FOOT_RADIUS, 0.5 * (l.toe - l.heel)));
        // The hips, which the trunk goes by, and the legs' own joints: one height but for somebody who was measured.
        let leg_y = thigh_len + calf_len + sole;
        let (hip_y, hip_half_x, leg_z) = legs.map_or((leg_y, 1.02 * broad, 0.0), |l| (l.high(), l.joint[0], l.joint[2]));
        let shoulder_half_x = 2.55 * broad;
        let upper_arm_len = 3.4 * tall;
        let forearm_len = 4.1 * tall;
        let chest_h = 5.0 * tall;
        let neck_y_from_chest = 4.9 * tall;
        let shoulder_y_from_chest = 4.4 * tall;

        let q_yaw = q_from_axis_angle([0.0, 1.0, 0.0], -yaw);
        let to_world = |local: Vec3| -> Vec3 { v_add(feet_pos, q_rotate(q_yaw, local)) };

        // Exact rest-pose COM coordinates in character-local space (feet at y = 0).
        let pelvis_com = [0.0, hip_y + 0.45, 0.0];
        let spine_piv = [0.0, hip_y + 1.2, 0.0];
        let chest_com = [0.0, spine_piv[1] + 2.4 * tall, 0.0];
        let neck_piv = [0.0, spine_piv[1] + neck_y_from_chest, 0.0];
        let head_com = [0.0, neck_piv[1] + 1.55 * tall, 0.0];

        let sh_l_piv = [-shoulder_half_x, spine_piv[1] + shoulder_y_from_chest, 0.0];
        let uarm_l_com = [-shoulder_half_x, sh_l_piv[1] - 0.5 * upper_arm_len, 0.0];
        let elb_l_piv = [-shoulder_half_x, sh_l_piv[1] - upper_arm_len, 0.0];
        let farm_l_com = [-shoulder_half_x, elb_l_piv[1] - 1.9 * tall, 0.0];

        let sh_r_piv = [shoulder_half_x, spine_piv[1] + shoulder_y_from_chest, 0.0];
        let uarm_r_com = [shoulder_half_x, sh_r_piv[1] - 0.5 * upper_arm_len, 0.0];
        let elb_r_piv = [shoulder_half_x, sh_r_piv[1] - upper_arm_len, 0.0];
        let farm_r_com = [shoulder_half_x, elb_r_piv[1] - 1.9 * tall, 0.0];

        let hip_l_piv = [-hip_half_x, leg_y, leg_z];
        let thigh_l_com = [-hip_half_x, leg_y - 0.5 * thigh_len, leg_z];
        let knee_l_piv = [-hip_half_x, leg_y - thigh_len, leg_z];
        let shin_l_com = [-hip_half_x, knee_l_piv[1] - 0.5 * calf_len, leg_z];
        let ankle_l_piv = [-hip_half_x, sole, leg_z];
        let foot_l_com = [-hip_half_x, FOOT_RADIUS, leg_z - foot_ahead];

        let hip_r_piv = [hip_half_x, leg_y, leg_z];
        let thigh_r_com = [hip_half_x, leg_y - 0.5 * thigh_len, leg_z];
        let knee_r_piv = [hip_half_x, leg_y - thigh_len, leg_z];
        let shin_r_com = [hip_half_x, knee_r_piv[1] - 0.5 * calf_len, leg_z];
        let ankle_r_piv = [hip_half_x, sole, leg_z];
        let foot_r_com = [hip_half_x, FOOT_RADIUS, leg_z - foot_ahead];

        let bones = [
            BoneState::new(to_world(pelvis_com), q_yaw, 3.55 * broad, 1.00, [1.0, 0.0, 0.0], 11.0),
            BoneState::new(to_world(chest_com), q_yaw, chest_h, 1.35 * broad.sqrt(), [0.0, 1.0, 0.0], 25.0),
            BoneState::new(to_world(head_com), q_yaw, 2.90 * tall, 1.05, [0.0, 1.0, 0.0], 6.0),
            BoneState::new(to_world(uarm_l_com), q_yaw, 3.80 * tall, 0.70, [0.0, 1.0, 0.0], 2.2),
            BoneState::new(to_world(farm_l_com), q_yaw, forearm_len, 0.62, [0.0, 1.0, 0.0], 1.7),
            BoneState::new(to_world(uarm_r_com), q_yaw, 3.80 * tall, 0.70, [0.0, 1.0, 0.0], 2.2),
            BoneState::new(to_world(farm_r_com), q_yaw, forearm_len, 0.62, [0.0, 1.0, 0.0], 1.7),
            BoneState::new(to_world(thigh_l_com), q_yaw, thigh_len, 0.85, [0.0, 1.0, 0.0], 7.8),
            BoneState::new(to_world(shin_l_com), q_yaw, calf_len, 0.72, [0.0, 1.0, 0.0], 3.6),
            BoneState::new(to_world(foot_l_com), q_yaw, foot_len, FOOT_RADIUS, [0.0, 0.0, -1.0], 1.1),
            BoneState::new(to_world(thigh_r_com), q_yaw, thigh_len, 0.85, [0.0, 1.0, 0.0], 7.8),
            BoneState::new(to_world(shin_r_com), q_yaw, calf_len, 0.72, [0.0, 1.0, 0.0], 3.6),
            BoneState::new(to_world(foot_r_com), q_yaw, foot_len, FOOT_RADIUS, [0.0, 0.0, -1.0], 1.1),
        ];

        // Exact local anchors satisfy parent_com + parent_anchor == child_com + child_anchor.
        let joints = [
            // 0 -> 1: Spine (Pelvis -> Chest)
            JointDef {
                parent: BoneId::Pelvis,
                child: BoneId::Chest,
                parent_anchor: v_sub(spine_piv, pelvis_com),
                child_anchor: v_sub(spine_piv, chest_com),
                limit: JointLimit::SwingTwist {
                    cone_axis_parent: [0.0, 1.0, 0.0],
                    twist_axis_child: [0.0, 1.0, 0.0],
                    max_swing: 0.75,
                    aside: None,
                    min_twist: -0.75,
                    max_twist: 0.75,
                },
                kp: 135_000.0,
                kd: 7_500.0,
                tau_max: 180_000.0,
                sever_threshold: 120.0,
            },
            // 1 -> 2: Neck (Chest -> Head)
            JointDef {
                parent: BoneId::Chest,
                child: BoneId::Head,
                parent_anchor: v_sub(neck_piv, chest_com),
                child_anchor: v_sub(neck_piv, head_com),
                limit: JointLimit::SwingTwist {
                    cone_axis_parent: [0.0, 1.0, 0.0],
                    twist_axis_child: [0.0, 1.0, 0.0],
                    max_swing: 0.80,
                    aside: None,
                    min_twist: -1.05,
                    max_twist: 1.05,
                },
                kp: 14_000.0,
                kd: 650.0,
                tau_max: 24_000.0,
                sever_threshold: 80.0,
            },
            // 1 -> 3: Left Shoulder
            JointDef {
                parent: BoneId::Chest,
                child: BoneId::UpperArmL,
                parent_anchor: v_sub(sh_l_piv, chest_com),
                child_anchor: v_sub(sh_l_piv, uarm_l_com),
                limit: JointLimit::SwingTwist {
                    cone_axis_parent: v_unit_or([-0.45, -0.25, -0.55], [0.0, -1.0, 0.0]),
                    twist_axis_child: [0.0, -1.0, 0.0],
                    max_swing: 1.95,
                    aside: None,
                    min_twist: -1.1,
                    max_twist: 1.1,
                },
                kp: 10_000.0,
                kd: 950.0,
                tau_max: 18_000.0,
                sever_threshold: 75.0,
            },
            // 3 -> 4: Left Elbow (hinge [0, 2.5 rad])
            JointDef {
                parent: BoneId::UpperArmL,
                child: BoneId::ForearmL,
                parent_anchor: v_sub(elb_l_piv, uarm_l_com),
                child_anchor: v_sub(elb_l_piv, farm_l_com),
                limit: JointLimit::Hinge {
                    axis: [1.0, 0.0, 0.0],
                    perp: [0.0, -1.0, 0.0],
                    min_angle: 0.0,
                    max_angle: 2.5,
                },
                kp: 4_000.0,
                kd: 360.0,
                tau_max: 7_500.0,
                sever_threshold: 55.0,
            },
            // 1 -> 5: Right Shoulder
            JointDef {
                parent: BoneId::Chest,
                child: BoneId::UpperArmR,
                parent_anchor: v_sub(sh_r_piv, chest_com),
                child_anchor: v_sub(sh_r_piv, uarm_r_com),
                limit: JointLimit::SwingTwist {
                    cone_axis_parent: v_unit_or([0.45, -0.25, -0.55], [0.0, -1.0, 0.0]),
                    twist_axis_child: [0.0, -1.0, 0.0],
                    max_swing: 1.95,
                    aside: None,
                    min_twist: -1.1,
                    max_twist: 1.1,
                },
                kp: 10_000.0,
                kd: 950.0,
                tau_max: 18_000.0,
                sever_threshold: 75.0,
            },
            // 5 -> 6: Right Elbow (hinge [0, 2.5 rad])
            JointDef {
                parent: BoneId::UpperArmR,
                child: BoneId::ForearmR,
                parent_anchor: v_sub(elb_r_piv, uarm_r_com),
                child_anchor: v_sub(elb_r_piv, farm_r_com),
                limit: JointLimit::Hinge {
                    axis: [1.0, 0.0, 0.0],
                    perp: [0.0, -1.0, 0.0],
                    min_angle: 0.0,
                    max_angle: 2.5,
                },
                kp: 4_000.0,
                kd: 360.0,
                tau_max: 7_500.0,
                sever_threshold: 55.0,
            },
            // 0 -> 7: Left Hip
            JointDef {
                parent: BoneId::Pelvis,
                child: BoneId::ThighL,
                parent_anchor: v_sub(hip_l_piv, pelvis_com),
                child_anchor: v_sub(hip_l_piv, thigh_l_com),
                limit: JointLimit::SwingTwist {
                    cone_axis_parent: HIP_AHEAD,
                    twist_axis_child: [0.0, -1.0, 0.0],
                    max_swing: HIP_SWING,
                    aside: Some([-HIP_OUT, HIP_IN]),
                    min_twist: -0.65,
                    max_twist: 0.65,
                },
                kp: 36_000.0,
                kd: 3_800.0,
                tau_max: 65_000.0,
                sever_threshold: 95.0,
            },
            // 7 -> 8: Left Knee (hinge [0, 2.4 rad])
            JointDef {
                parent: BoneId::ThighL,
                child: BoneId::ShinL,
                parent_anchor: v_sub(knee_l_piv, thigh_l_com),
                child_anchor: v_sub(knee_l_piv, shin_l_com),
                limit: JointLimit::Hinge {
                    axis: [-1.0, 0.0, 0.0],
                    perp: [0.0, -1.0, 0.0],
                    min_angle: 0.0,
                    max_angle: 2.4,
                },
                kp: 14_000.0,
                kd: 1_250.0,
                tau_max: 26_000.0,
                sever_threshold: 70.0,
            },
            // 8 -> 9: Left Ankle (hinge [-0.7, 0.9 rad])
            JointDef {
                parent: BoneId::ShinL,
                child: BoneId::FootL,
                parent_anchor: v_sub(ankle_l_piv, shin_l_com),
                child_anchor: v_sub(ankle_l_piv, foot_l_com),
                limit: JointLimit::Hinge {
                    axis: [-1.0, 0.0, 0.0],
                    perp: [0.0, 0.0, -1.0],
                    min_angle: -0.7,
                    max_angle: 0.9,
                },
                kp: 1_800.0,
                kd: 140.0,
                tau_max: 4_000.0,
                sever_threshold: 55.0,
            },
            // 0 -> 10: Right Hip
            JointDef {
                parent: BoneId::Pelvis,
                child: BoneId::ThighR,
                parent_anchor: v_sub(hip_r_piv, pelvis_com),
                child_anchor: v_sub(hip_r_piv, thigh_r_com),
                limit: JointLimit::SwingTwist {
                    cone_axis_parent: HIP_AHEAD,
                    twist_axis_child: [0.0, -1.0, 0.0],
                    max_swing: HIP_SWING,
                    aside: Some([-HIP_IN, HIP_OUT]),
                    min_twist: -0.65,
                    max_twist: 0.65,
                },
                kp: 36_000.0,
                kd: 3_800.0,
                tau_max: 65_000.0,
                sever_threshold: 95.0,
            },
            // 10 -> 11: Right Knee (hinge [0, 2.4 rad])
            JointDef {
                parent: BoneId::ThighR,
                child: BoneId::ShinR,
                parent_anchor: v_sub(knee_r_piv, thigh_r_com),
                child_anchor: v_sub(knee_r_piv, shin_r_com),
                limit: JointLimit::Hinge {
                    axis: [-1.0, 0.0, 0.0],
                    perp: [0.0, -1.0, 0.0],
                    min_angle: 0.0,
                    max_angle: 2.4,
                },
                kp: 14_000.0,
                kd: 1_250.0,
                tau_max: 26_000.0,
                sever_threshold: 70.0,
            },
            // 11 -> 12: Right Ankle (hinge [-0.7, 0.9 rad])
            JointDef {
                parent: BoneId::ShinR,
                child: BoneId::FootR,
                parent_anchor: v_sub(ankle_r_piv, shin_r_com),
                child_anchor: v_sub(ankle_r_piv, foot_r_com),
                limit: JointLimit::Hinge {
                    axis: [-1.0, 0.0, 0.0],
                    perp: [0.0, 0.0, -1.0],
                    min_angle: -0.7,
                    max_angle: 0.9,
                },
                kp: 1_800.0,
                kd: 140.0,
                tau_max: 4_000.0,
                sever_threshold: 55.0,
            },
        ];

        let mut target_pose = [QUAT_IDENTITY; BONE_COUNT];
        target_pose[0] = q_yaw;

        Self {
            bones,
            joints,
            target_pose,
            pelvis_anchor_pos: to_world(pelvis_com),
            pelvis_anchor_vel: [0.0; 3],
            mode: RagdollMode::Locomotion,
            missing_limbs: 0,
            bone_gain: [1.0; BONE_COUNT],
            pelvis_hold_gain: 1.0,
            knockdown_impulse: 450.0,
            ragdoll_tone_gain: 0.05,
            reflexes: ReflexConfig::default(),
            reflex_state: ReflexState::default(),
            tall,
            broad,
            legs,
            deep: legs.map(|_| [f32::INFINITY; BONE_COUNT]),
            unborne: 0.0,
            hit_timer: [0.0; BONE_COUNT],
            hit_duration: [0.0; BONE_COUNT],
            hit_min_gain: [1.0; BONE_COUNT],
            getup_time: 0.0,
            getup_duration: 0.8,
            getup_orientation: GetUpOrientation::Supine,
            getup_start_y: feet_pos[1] + 1.4,
            getup_target_y: feet_pos[1] + hip_y + 0.45,
            getup_yaw: yaw,
            getup_ground_probed: false,
            thrown: false,
            owed: 0.0,
        }
    }

    /// Someone who has thrown themselves out of something moving (#1405): over `feet_pos`, turned to `yaw` and pitched
    /// into the dive about the hips, going at `vel` as a whole and over forwards. They are limp to the world but hold a
    /// tuck, arms over the head, and get up by themselves soon after they stop.
    pub fn bailing(feet_pos: Vec3, yaw: f32, vel: Vec3) -> Self {
        let mut r = Self::standing(feet_pos, yaw);
        let vel = v_clamp_len(vel, MAX_LIN_VEL);
        let across = q_rotate(q_from_axis_angle([0.0, 1.0, 0.0], -yaw), [1.0, 0.0, 0.0]);
        let dive = q_from_axis_angle(across, -BAIL_LEAN);
        let tuck = |k: f32| pose_from_channels(yaw, &PoseChannels {
            lean: 0.6 * k, nod: 0.5 * k, crouch: 0.75 * k,
            lift_l: 1.5 * k, bend_l: 1.9 * k, lift_r: 1.5 * k, bend_r: 1.9 * k,
            ..Default::default()
        });
        let leaving = tuck(BAIL_TUCKED);
        let pelvis = &mut r.bones[BoneId::Pelvis.index()];
        pelvis.rot = q_norm(q_mul(dive, leaving[BoneId::Pelvis.index()]));
        // (A joint's child comes after its parent.)
        for j in &r.joints {
            let (parent, child) = (r.bones[j.parent.index()].rot, j.child.index());
            r.bones[child].rot = q_norm(q_mul(parent, leaving[child]));
        }
        r.join_up();
        let all = r.active_mass();
        let middle = r.bones.iter().fold([0.0; 3], |m, b| v_add(m, v_scale(b.pos, b.mass / all)));
        let over = v_scale(across, -BAIL_SPIN);
        for b in &mut r.bones {
            b.ang_vel = over;
            b.vel = v_add(vel, v_cross(over, v_sub(b.pos, middle)));
        }
        // Tucked, their lowest point is where the soles stood.
        let low = r.aabb().0[1] - (feet_pos[1] + 0.05);
        for b in &mut r.bones {
            b.pos[1] -= low;
        }
        r.target_pose = tuck(1.0);
        r.thrown = true;
        r.ragdoll_tone_gain = BAIL_TONE;
        r.reflexes.auto_stand_up = true;
        r.reflexes.stand_up_delay = BAIL_STAND_UP_DELAY;
        r.set_mode(RagdollMode::FullRagdoll);
        r
    }

    /// Someone struck while they were drawn as `drawn` (#1405), standing on `feet_pos` and facing `yaw`: in that pose, as
    /// near as these joints can hold it, and going as they went. It is also the pose they try to keep, all but limp, so
    /// no two who are knocked down fall or lie alike. `standing` had everyone fall from attention.
    pub fn as_drawn(feet_pos: Vec3, yaw: f32, drawn: &Drawn) -> Self {
        Self::as_drawn_on(feet_pos, yaw, drawn, None)
    }

    /// The same on legs of their own, if they were measured.
    pub fn as_drawn_on(feet_pos: Vec3, yaw: f32, drawn: &Drawn, legs: Option<&Legs>) -> Self {
        let mut r = Self::built(feet_pos, yaw, 1.0, 1.0, legs.and_then(|l| l.checked()));
        for (b, turn) in r.bones.iter_mut().zip(drawn.turns) {
            b.rot = q_norm(turn);
        }
        r.roll_limbs();
        r.join_up();
        r.hold_pose();
        // (The joint of the hips is 0.45 cells under the middle of the pelvis: `hip_y` in `standing_scaled`.)
        let pelvis = &mut r.bones[BoneId::Pelvis.index()];
        pelvis.pos = v_add(drawn.hips, q_rotate(pelvis.rot, [0.0, 0.45, 0.0]));
        r.join_up();
        // These limbs are not quite as long as the drawn ones. Whatever is in the ground by that comes up out of it. On legs of
        // their own their feet are where they were drawn, one of them down in the gutter if it was: that is no reason to rise.
        let sunk = if r.legs.is_some() { 0.0 } else { (feet_pos[1] + 0.05 - r.aabb().0[1]).max(0.0) };
        let vel = v_clamp_len(drawn.vel, MAX_LIN_VEL);
        for b in &mut r.bones {
            b.pos[1] += sunk;
            b.vel = vel;
        }
        r.set_target_world_pose(&r.bones.map(|b| b.rot));
        r.pelvis_anchor_pos = r.bones[BoneId::Pelvis.index()].pos;
        r
    }

    /// Puts each bone where the one before it has it, from the pelvis outward. (A joint's child comes after its parent.)
    fn join_up(&mut self) {
        for j in &self.joints {
            let at = self.bones[j.parent.index()].world_point(j.parent_anchor);
            let b = &mut self.bones[j.child.index()];
            b.pos = v_sub(at, q_rotate(b.rot, j.child_anchor));
        }
    }

    /// Rolls each upper limb about its length until its hinge lies across the bend that was drawn, so that both its halves
    /// go on pointing as they did. A recorded elbow folds up to 48 degrees off the one axis it has here.
    fn roll_limbs(&mut self) {
        for j in self.joints {
            let JointLimit::Hinge { axis, perp, min_angle, max_angle } = j.limit else { continue };
            let (p, c) = (j.parent.index(), j.child.index());
            // (An ankle's own forward is square to the shin: there is no roll of the shin to find it by.)
            if v_dot(perp, self.bones[p].axis).abs() < 0.9 {
                continue;
            }
            let (upper, lower) = (q_rotate(self.bones[p].rot, perp), q_rotate(self.bones[c].rot, perp));
            let across = q_rotate(self.bones[p].rot, axis);
            let bend = v_cross(upper, lower);
            let bend = v_add(bend, v_scale(across, STRAIGHT - v_dot(bend, across).min(0.0)));
            let hinge = v_unit_or(bend, across);
            let roll = crate::math::fast_atan2(v_dot(v_cross(across, hinge), upper), v_dot(across, hinge));
            let rot = q_norm(q_mul(q_from_axis_angle(upper, roll), self.bones[p].rot));
            let angle = crate::math::fast_atan2(v_dot(v_cross(upper, lower), hinge), v_dot(upper, lower)).clamp(min_angle, max_angle);
            self.bones[p].rot = rot;
            self.bones[c].rot = q_norm(q_mul(q_from_axis_angle(hinge, angle), rot));
        }
    }

    /// Keeps the two legs from opening further than they can, and a leg that comes far up from staying straight.
    pub(super) fn hold_legs(&mut self) {
        if !self.is_missing(BoneId::ThighL) && !self.is_missing(BoneId::ThighR) {
            let (l, r) = split_two_mut(&mut self.bones, BoneId::ThighL.index(), BoneId::ThighR.index());
            solve_legs_open(l, r, LEGS_OPEN);
        }
        let hips = q_conj(self.bones[BoneId::Pelvis.index()].rot);
        for (thigh, shin) in [(BoneId::ThighL, BoneId::ShinL), (BoneId::ThighR, BoneId::ShinR)] {
            if self.is_missing(thigh) || self.is_missing(shin) {
                continue;
            }
            let way = q_rotate(hips, q_rotate(self.bones[thigh.index()].rot, [0.0, -1.0, 0.0]));
            let bend = (crate::math::fast_atan2(-way[2], -way[1]) - STRAIGHT_LEG) * KNEE_GIVES;
            if bend > 0.0 {
                let (t, s) = split_two_mut(&mut self.bones, thigh.index(), shin.index());
                solve_knee_gives(t, s, bend);
            }
        }
    }

    /// Moves the bones until every joint is within what it allows and no limb is inside another (a phone held to the chest
    /// has the forearms in it: these limbs are thicker than the drawn ones). Left to the solver, both were put right in
    /// the first step, and there the change of place became speed: it threw an arm about at 33 cells a second.
    fn hold_pose(&mut self) {
        for _ in 0..FIT_PASSES {
            let was = self.bones.each_ref().map(|b| b.rot);
            for &(a, b) in &SELF_COLLIDE_PAIRS {
                let (a, b) = split_two_mut(&mut self.bones, a, b);
                solve_capsule_pair_pos(a, b);
            }
            self.hold_legs();
            for j in &self.joints {
                let (a, b) = split_two_mut(&mut self.bones, j.parent.index(), j.child.index());
                solve_joint_limit(a, b, &j.limit);
                solve_ball_socket(a, b, j.parent_anchor, j.child_anchor);
            }
            if self.bones.iter().zip(was).all(|(b, q)| q_angle_between(b.rot, q) < FIT_SETTLED) {
                break;
            }
        }
    }

    /// Standing pelvis COM height above feet for this ragdoll's `tall` scale.
    #[inline]
    pub fn standing_pelvis_height(&self) -> f32 {
        self.legs.map_or((4.5 + 4.0) * self.tall + 0.5, |l| l.high()) + 0.45
    }

    /// Character height and breadth scale factors `(tall, broad)` matching `people.ts`.
    #[inline]
    pub fn proportions(&self) -> (f32, f32) {
        (self.tall, self.broad)
    }

    /// Places the ragdoll cleanly into a flat lying posture (prone or supine) on floor height `floor_y`,
    /// shifted vertically so the lowest capsule sits cleanly on the floor without initial overlap.
    pub fn place_lying(&mut self, floor_y: f32, orientation: GetUpOrientation) {
        let pitch_angle = match orientation {
            GetUpOrientation::Supine => FRAC_PI_2,  // +Y tilts to +Z, front (-Z) faces +Y (sky)
            GetUpOrientation::Prone => -FRAC_PI_2,  // +Y tilts to -Z, front (-Z) faces -Y (ground)
        };
        let q_lie = q_from_axis_angle([1.0, 0.0, 0.0], pitch_angle);
        let pelvis_old = self.bones[0].pos;
        for b in &mut self.bones {
            let rel = v_sub(b.pos, pelvis_old);
            b.pos = v_add(pelvis_old, q_rotate(q_lie, rel));
            b.rot = q_norm(q_mul(q_lie, b.rot));
            b.vel = [0.0; 3];
            b.ang_vel = [0.0; 3];
        }
        let (lo, _) = self.aabb();
        let dy = (floor_y + 0.05) - lo[1];
        for b in &mut self.bones {
            b.pos[1] += dy;
        }
        self.set_mode(RagdollMode::FullRagdoll);
    }


    /// Evaluates smooth procedural get-up pose channels, pelvis pitch, and height fraction for `u in [0, 1]`.
    pub(super) fn eval_getup_keyframe(&self, u: f32) -> (PoseChannels, f32, f32) {
        let mut ch = PoseChannels::default();
        match self.getup_orientation {
            GetUpOrientation::Supine => {
                // Phase 1 (0..0.45): sit up from back, tuck knees under.
                // Phase 2 (0.45..0.78): rise through crouch.
                // Phase 3 (0.78..1.0): extend cleanly to standing.
                if u < 0.45 {
                    let t = smoothstep(u / 0.45);
                    let pel_pitch = FRAC_PI_2 * (1.0 - t) + 0.25 * t;
                    ch.lean = 0.65 * t;
                    ch.crouch = 0.85 * t;
                    ch.lift_l = 0.65 * t;
                    ch.lift_r = 0.65 * t;
                    ch.bend_l = 0.7 * t;
                    ch.bend_r = 0.7 * t;
                    (ch, pel_pitch, 0.45 * t)
                } else {
                    let t = smoothstep((u - 0.45) / 0.55);
                    let pel_pitch = 0.25 * (1.0 - t);
                    ch.lean = 0.65 * (1.0 - t);
                    ch.crouch = 0.85 * (1.0 - t);
                    ch.lift_l = 0.65 * (1.0 - t);
                    ch.lift_r = 0.65 * (1.0 - t);
                    ch.bend_l = 0.7 * (1.0 - t);
                    ch.bend_r = 0.7 * (1.0 - t);
                    (ch, pel_pitch, 0.45 + 0.55 * t)
                }
            }
            GetUpOrientation::Prone => {
                // Phase 1 (0..0.45): push chest up off the floor with hands while flexing knees so feet clear floor.
                // Phase 2 (0.45..0.85): rise smoothly into upright stance; final 0.15 settles vertically.
                if u < 0.45 {
                    let t = smoothstep(u / 0.45);
                    let pel_pitch = -FRAC_PI_2 * (1.0 - t) - 0.20 * t;
                    ch.lean = -0.15 * t;
                    ch.crouch = 0.65 * t;
                    ch.lift_l = 1.1 * t;
                    ch.lift_r = 1.1 * t;
                    ch.bend_l = 0.7 * t;
                    ch.bend_r = 0.7 * t;
                    (ch, pel_pitch, 0.50 * t)
                } else {
                    let t = smoothstep((u - 0.45) / 0.45);
                    let pel_pitch = -0.20 * (1.0 - t);
                    ch.lean = -0.15 * (1.0 - t);
                    ch.crouch = 0.65 * (1.0 - t);
                    ch.lift_l = 1.1 * (1.0 - t);
                    ch.lift_r = 1.1 * (1.0 - t);
                    ch.bend_l = 0.7 * (1.0 - t);
                    ch.bend_r = 0.7 * (1.0 - t);
                    (ch, pel_pitch, 0.50 + 0.50 * t)
                }
            }
        }
    }

}
