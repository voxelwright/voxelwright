// Layer 2 Kit (`kits/characters`): Reusable skeletal character animation graph, IK, and retargeting kit (#1508).
// Imports strictly from `engine/`; zero imports from `games/`.
import type { EnginePlugin } from '../../engine/runtime/create-engine.ts'

export {
  ALOFT_GRACE_SECONDS,
  CLIP_BLEND_SECONDS,
  COMBAT_BLEND_SECONDS,
  RAGDOLL_IN_SECONDS,
  RAGDOLL_OUT_SECONDS,
  RUN_REF_PACE,
  SPRINT_REF_PACE,
  WALK_REF_PACE,
  gaitFor,
  pickClipAlias,
  resolveWeaponLayerClip,
  type AnimGraphDeps,
  type AnimStateId,
  type CharacterClipOverride,
  type ClipChoice,
  type GraphEvaluation,
  type KnockdownPhase,
  type LayeredClipPlan,
  type LocoState,
  type TransitionMode,
} from '../../engine/page/character-graph.ts'

export {
  CADENCE_MIN,
  MAX_LOCO_WARP,
  createAnimInstance,
  crowdVariety,
  findClipIndex,
  isGaitClip,
  isStandingClip,
  sampleClipPose,
  writeCharacterModelMatrix,
  type CharacterAnimInstance,
  type CharacterPoseResult,
  type CrowdVariety,
} from '../../engine/page/character-anim.ts'

export {
  forwardKinematics,
  limbRigFor,
  type LimbRig,
} from '../../engine/page/character-ik.ts'

export interface CharacterKitServices extends Record<string, unknown> {
  charactersReady?: boolean
}

export function createCharacterKitPlugin<TServices extends CharacterKitServices = CharacterKitServices>(
  options: { readonly id?: string; readonly order?: number; readonly requires?: readonly string[] } = {},
): EnginePlugin<TServices> {
  return {
    id: options.id ?? 'kit:characters',
    order: options.order ?? 25,
    requires: options.requires,
    boot(ctx) {
      ctx.services.charactersReady = true
    },
    teardown(ctx) {
      ctx.services.charactersReady = false
    },
  }
}
