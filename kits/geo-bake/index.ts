// Layer 2 Kit (`kits/geo-bake`): Place-agnostic geospatial-to-voxel pack format contracts
// and manifest validation helpers (#1508). Imports strictly from `engine/`; zero `games/` imports.
import { parsePlaceManifest, type PlaceManifest } from '../../engine/runtime/place-manifest.ts'

/** Canonical streamed binary pack formats produced by geo-bake pipelines and read by `engine/core`. */
export const GEO_BAKE_FORMATS = Object.freeze({
  worldTiles: 'voxel-tiles-v1',
  brickmap: 'brickmap-v1',
  brickmapDelta: 'bmd1-delta',
  farRings: 'far-rings-v1',
  roads: 'road-graph-v1',
  landmarks: 'lndb-v1',
  tunnels: 'tun1-v1',
  rules: 'wrl1-v1',
  kerbs: 'krb1-v1',
  bridges: 'brg1-v1',
})

/**
 * Validates that a raw `place.json` object satisfies the engine's `PlaceManifest` contract
 * and has a local `[0, 0, 0]` voxel origin ready for geo-bake consumption.
 */
export function validateGeoBakeManifest(rawManifest: unknown): PlaceManifest {
  const manifest = parsePlaceManifest(rawManifest)
  const [ox, oy, oz] = manifest.origin.local
  if (ox !== 0 || oy !== 0 || oz !== 0) {
    throw new Error(
      `geo-bake: place "${manifest.id}" must anchor origin.local at [0, 0, 0] (got [${ox}, ${oy}, ${oz}])`,
    )
  }
  return manifest
}
