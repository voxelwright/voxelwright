// Layer 2 Kit (`kits/combat`): Reusable weapons, melee, blast, and player health kit (#1508).
// Imports strictly from `engine/`; zero imports from `games/`.
import type { EnginePlugin } from '../../engine/runtime/create-engine.ts'

export {
  ACCURATE_SPEED_RATIO,
  FIREARM_IDS,
  MELEE_GROUND,
  MELEE_KIND,
  TOOLS,
  WEAPONS,
  applyAngularOffset,
  computeWeaponInaccuracy,
  firearmIdOf,
  getWeaponDef,
  registerWeapon,
  sampleRecoilPattern,
  type FirearmId,
  type MeleeGround,
  type MeleeKindName,
  type MovementSample,
  type ToolName,
  type WeaponDef,
  type WeaponTelemetry,
} from '../../engine/page/combat-tools.ts'

export {
  PlayerHealth,
  blastReach,
  playerImpactSpeed,
  type ImpactKind,
  type PlayerDamage,
  type PlayerDeath,
} from '../../engine/page/player-health.ts'

export interface CombatKitServices extends Record<string, unknown> {
  combatReady?: boolean
}

export function createCombatKitPlugin<TServices extends CombatKitServices = CombatKitServices>(
  options: { readonly id?: string; readonly order?: number; readonly requires?: readonly string[] } = {},
): EnginePlugin<TServices> {
  return {
    id: options.id ?? 'kit:combat',
    order: options.order ?? 30,
    requires: options.requires,
    boot(ctx) {
      ctx.services.combatReady = true
    },
    teardown(ctx) {
      ctx.services.combatReady = false
    },
  }
}
