import { maskClassName } from './asset-masks.mjs'
import { stageHeroGeometry } from './hero-mesh.mjs'

export const HERO_LAYER = Object.freeze({
  BODY_PAINT: 0, GLASS: 1, TRIM_MATTE: 2, CHROME_METAL: 3, LAMP: 4, CABIN_SHELL: 5, BADGE_PLATE: 6,
})
export const HERO_UNKNOWN = 255
const layerByMask = {
  PAINT: HERO_LAYER.BODY_PAINT,
  GLASS: HERO_LAYER.GLASS,
  TRIM: HERO_LAYER.TRIM_MATTE,
  RUBBER: HERO_LAYER.TRIM_MATTE,
  CHROME: HERO_LAYER.CHROME_METAL,
  LAMP: HERO_LAYER.LAMP,
  BADGE: HERO_LAYER.BADGE_PLATE,
  PLATE: HERO_LAYER.BADGE_PLATE,
}

export function heroMaskLayer(maskId) {
  return layerByMask[maskClassName(maskId)] ?? HERO_UNKNOWN
}

/** Explicit metadata only. Blended decals and alpha-tested surfaces need review. */
export function heroMaterialLayer(material, aliases = {}) {
  const alias = aliases[material?.name]
  if (Number.isInteger(HERO_LAYER[alias]) && alias !== 'CABIN_SHELL') return HERO_LAYER[alias]
  const transmission = material?.extensions?.KHR_materials_transmission
  if (transmission?.transmissionFactor > 0) return HERO_LAYER.GLASS
  if (material?.emissiveFactor?.some((value) => value > 0)) return HERO_LAYER.LAMP
  return HERO_UNKNOWN
}

const projections = [
  ['right', 0, 1], ['left', 0, 1], ['top', 0, 2], ['front', 2, 1], ['rear', 2, 1],
]

/** Nearest visible triangle IDs and visible-area votes, in the legacy detail coordinates. */
export function heroViewEvidence(positions, indices, size, scale, masks = {}, seeds = null) {
  const core = stageHeroGeometry(positions, indices)
  const pixels = core.hero_visibility(...size, scale)
  if (!pixels) throw new Error('hero visibility could not rasterize the supplied geometry')
  const ids = new Uint32Array(core.memory.buffer, core.hero_visibility_ptr(), pixels).slice()
  const input = new Uint8Array(core.memory.buffer, core.hero_masks_ptr(), pixels)
  const views = {}
  let offset = 0
  for (const [name, u, v] of projections) {
    const W = size[u] * scale
    const H = size[v] * scale
    const end = offset + W * H
    views[name] = { W, H, ids: ids.subarray(offset, end) }
    const view = masks[name]
    if (view) {
      if (view.W !== W || view.H !== H || view.mask.length !== W * H) {
        throw new Error(`hero ${name} mask does not match the bake projection`)
      }
      input.subarray(offset, end).set(Uint8Array.from(view.mask, heroMaskLayer))
    }
    offset = end
  }
  const count = core.hero_mask_votes()
  if (count !== indices.length / 3 * 7) throw new Error('hero core returned inconsistent vote counts')
  const votes = new Float32Array(core.memory.buffer, core.hero_mask_votes_ptr(), count).slice()
  if (seeds) {
    if (seeds.length !== indices.length / 3) throw new Error('hero seed count does not match triangle count')
    new Uint8Array(core.memory.buffer, core.hero_seeds_ptr(), seeds.length).set(seeds)
    const count = core.hero_label_cut()
    if (count !== seeds.length) throw new Error('hero semantic cut rejected the geometry or seeds')
    const labels = new Uint8Array(core.memory.buffer, core.hero_labels_ptr(), count).slice()
    return { views, votes, labels }
  }
  return { views, votes }
}

/** Classify visible body geometry with fixed explicit materials and reviewed face seeds. */
export function segmentHeroMesh({ positions, indices, size, scale, masks, metadata, aliases, overrides = [] }) {
  const seeds = new Uint8Array(indices.length / 3).fill(HERO_UNKNOWN)
  for (const { firstTriangle, triangleCount, material } of metadata?.primitives ?? []) {
    const layer = heroMaterialLayer(metadata.materials[material]?.material, aliases)
    if (layer !== HERO_UNKNOWN) seeds.fill(layer, firstTriangle, firstTriangle + triangleCount)
  }
  for (const { face, layer } of overrides) {
    if (!Number.isInteger(face) || face < 0 || face >= seeds.length
      || !Object.values(HERO_LAYER).includes(layer) || layer === HERO_LAYER.CABIN_SHELL) {
      throw new Error('invalid hero face seed')
    }
    if (seeds[face] !== HERO_UNKNOWN && seeds[face] !== layer) {
      throw new Error('reviewed face seed conflicts with explicit material')
    }
    seeds[face] = layer
  }
  return heroViewEvidence(positions, indices, size, scale, masks, seeds)
}
