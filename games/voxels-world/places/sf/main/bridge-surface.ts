// Bridge-deck-aware surface queries for 3D Map fast-travel and arrival (#2603).
// `core.feet_at` / `core.ground_at` only consult terrain and buildings; elevated
// surveyed viaducts (`bridges.bin`) and hero suspension bridges (Golden Gate Bridge,
// Bay Bridge) expose their roadway top cell (`top_g + 1`, matching `feet_at`) through
// `core.bay_bridge_y(x, z, layer)`.
import type { Ground } from '../../../../../engine/page/arrival.ts'

/** Sentinel below any real world elevation; `bay_bridge_y` returns `i32::MIN` when absent. */
export const NO_BRIDGE = -1_000_000
/** Maximum coordinate/height magnitude accepted by `arrival.ts` (`FAR = 1 << 27`). */
const FAR = 1 << 27
/** OSM/hero bridge layers to probe (single-deck bridges, Bay Bridge upper/lower, 4-level viaducts). */
const MAX_BRIDGE_LAYER = 4

export type BridgeYQuery = (x: number, z: number, layer: number) => number

export interface BridgeSurfaceCore {
  ground_at(x: number, z: number): number
  feet_at(x: number, z: number): number
  world_kind(x: number, y: number, z: number): number
  bay_bridge_y?: BridgeYQuery
}

const inRange = (v: number): boolean => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= FAR

/**
 * Highest elevated bridge deck top cell (`top_g + 1`, matching `feet_at`) at `(x, z)`,
 * or `null` when no surveyed or hero bridge deck covers the column.
 */
export function bridgeDeckAt(bridgeY: BridgeYQuery | undefined, x: number, z: number): number | null {
  if (!bridgeY || !inRange(x) || !inRange(z)) return null
  const ix = Math.round(x), iz = Math.round(z)
  let best = NO_BRIDGE
  for (let layer = 1; layer <= MAX_BRIDGE_LAYER; layer++) {
    const y = bridgeY(ix, iz, layer)
    if (inRange(y) && y > best) best = y
  }
  return best > NO_BRIDGE ? best : null
}

/**
 * Surface cell height at `(x, z)` preferring an elevated bridge deck over `baseY`
 * (bare terrain or ground/roof footing) when a bridge deck stands higher.
 */
export function surfaceHeightAt(baseY: number, bridgeY: BridgeYQuery | undefined, x: number, z: number): number {
  const deck = bridgeDeckAt(bridgeY, x, z)
  return deck !== null && (!inRange(baseY) || deck > baseY) ? deck : baseY
}

/**
 * Builds the `Ground`, `feet`, and `terrainAt` queries passed to `createEntry` so fast-traveling
 * from the 3D Map onto an elevated bridge (over land or over water) resolves footing on the bridge
 * roadway deck while keeping `arrival.ts`'s solid-deck, levelness, and headroom checks intact.
 */
export function createBridgeSurface(
  core: BridgeSurfaceCore,
  within: (x: number, z: number) => boolean,
): {
  readonly ground: Ground
  readonly feet: (x: number, z: number) => number
  readonly terrainAt: (x: number, z: number) => number
} {
  const rawBridgeY = core.bay_bridge_y
  const bridgeY: BridgeYQuery | undefined = rawBridgeY
    ? (x, z, layer) => rawBridgeY.call(core, x, z, layer)
    : undefined

  const kind = (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z))

  const feet = (x: number, z: number): number => {
    const ix = Math.round(x), iz = Math.round(z)
    const base = core.feet_at(ix, iz)
    const deck = bridgeDeckAt(bridgeY, ix, iz)
    if (deck === null || (inRange(base) && deck <= base)) return base
    // Snap 1 cell down if a knot-interpolation rounding tie puts the solid road voxel at `deck - 2`.
    if (!kind(ix, deck - 1, iz) && !kind(ix, deck, iz) && kind(ix, deck - 2, iz)) return deck - 1
    return deck
  }

  const terrainAt = (x: number, z: number): number => {
    const ix = Math.round(x), iz = Math.round(z)
    return surfaceHeightAt(core.ground_at(ix, iz), bridgeY, ix, iz)
  }

  const ground: Ground = {
    within: (x, z) => within(x, z) || bridgeDeckAt(bridgeY, x, z) !== null,
    feet,
    kind,
  }

  return { ground, feet, terrainAt }
}
