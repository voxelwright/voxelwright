// Keep the large street and combat modules behind their individual load points.
export { PlayerHealth } from '../../../../kits/combat/player-health.ts'
export { createAvatarController } from '../../../../kits/characters/avatar-ctrl.ts'
export { living } from '../../../../kits/vehicles/living/controller.ts'
export * as almanac from './almanac.ts'

export const loadStreet = () => import('../../../../kits/open-world/street/index.ts')
export const loadCombat = () => import('../../../../kits/combat/combat-tools.ts')
export const loadCharacters = () => import('../../../../kits/characters/characters.ts')
