// Layer 3 Game (`games/voxels-world/biomes`): Place-agnostic biome registry and hook resolution (#1508).
// Resolves `naturalBiome`, `builtBiome`, and `secondaryBiomes` declared by any `PlaceManifest`.
import type { PlaceManifest } from '../../../engine/runtime/place-manifest.ts'

export interface NaturalBiomeDescriptor {
  readonly id: string
  readonly fogBaseDensity: number
  readonly skyTintRgb: readonly [number, number, number]
  readonly foliagePalette: readonly string[]
}

export interface BuiltBiomeDescriptor {
  readonly id: string
  readonly streetLampWarmth: number
  readonly facadePalette: readonly string[]
  readonly defaultLaneWidthM: number
}

export interface ResolvedPlaceBiomes {
  readonly natural: NaturalBiomeDescriptor
  readonly built: BuiltBiomeDescriptor
  readonly secondaryNatural: readonly string[]
  readonly secondaryBuilt: readonly string[]
}

const DEFAULT_NATURAL_BIOME: NaturalBiomeDescriptor = Object.freeze({
  id: 'default-temperate',
  fogBaseDensity: 0.12,
  skyTintRgb: [0.62, 0.78, 0.96] as const,
  foliagePalette: ['temperate-oak', 'street-shrub'] as const,
})

const DEFAULT_BUILT_BIOME: BuiltBiomeDescriptor = Object.freeze({
  id: 'default-urban',
  streetLampWarmth: 0.65,
  facadePalette: ['plaster-warm', 'concrete-light', 'brick-muted'],
  defaultLaneWidthM: 3.4,
})

const NATURAL_BIOMES: Readonly<Record<string, NaturalBiomeDescriptor>> = Object.freeze({
  'coastal-california': {
    id: 'coastal-california',
    fogBaseDensity: 0.22,
    skyTintRgb: [0.58, 0.77, 0.97],
    foliagePalette: ['monterey-cypress', 'coastal-eucalyptus', 'hillside-chaparral'],
  },
  'temperate-island': {
    id: 'temperate-island',
    fogBaseDensity: 0.16,
    skyTintRgb: [0.66, 0.81, 0.94],
    foliagePalette: ['island-maple', 'cedar-hedge', 'bamboo-grove'],
  },
})

const BUILT_BIOMES: Readonly<Record<string, BuiltBiomeDescriptor>> = Object.freeze({
  'sf-victorian-urban': {
    id: 'sf-victorian-urban',
    streetLampWarmth: 0.72,
    facadePalette: ['bay-window-pastel', 'painted-clapboard', 'downtown-glass'],
    defaultLaneWidthM: 3.5,
  },
  'compact-left-grid': {
    id: 'compact-left-grid',
    streetLampWarmth: 0.58,
    facadePalette: ['tile-charcoal', 'cedar-slat', 'plaster-chalk'],
    defaultLaneWidthM: 3.1,
  },
})

/** Resolves a Place's declared biome identifiers into runtime rendering/street hooks. */
export function resolvePlaceBiomes(place: PlaceManifest): ResolvedPlaceBiomes {
  const natural = NATURAL_BIOMES[place.naturalBiome] ?? { ...DEFAULT_NATURAL_BIOME, id: place.naturalBiome }
  const built = BUILT_BIOMES[place.builtBiome] ?? { ...DEFAULT_BUILT_BIOME, id: place.builtBiome }
  return {
    natural,
    built,
    secondaryNatural: place.secondaryBiomes?.natural ?? [],
    secondaryBuilt: place.secondaryBiomes?.built ?? [],
  }
}
