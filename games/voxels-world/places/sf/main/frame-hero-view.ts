// Pure view and instance helpers for the hero-mesh part of `frame-overlays.ts`: the mutable scratch shapes its
// per-frame draw reuses, depth ordering, the reflection view-projection and the opaque-glass instance copy.
import type { View } from '../../../../../engine/page/march.ts'
import type {
  HeroFrame,
  HeroInstance,
  HeroSkin,
} from '../../../../../engine/page/hero-mesh.ts'
import type { SkyLut } from '../../../../../engine/page/sky-lut.ts'

export interface HeroEntry {
  instance: HeroInstance
  depth: number
  dist: number
  /** The exterior a sub-mesh rides (its instance as first acquired), or null for an exterior. */
  parent: HeroInstance | null
}

export interface HeroPrepResult {
  frame: HeroFrame
  glassSkins: readonly HeroSkin[]
}

export type MutableHeroInstance = { -readonly [K in keyof HeroInstance]: HeroInstance[K] }

export interface MutableHeroView {
  localLightOffset: [number, number, number]
  lampPhases: number
  vp: Float32Array
  origin: [number, number, number]
  eye: [number, number, number]
  sun: [number, number, number, number]
  sunColour: readonly [number, number, number, number]
  ambient: readonly [number, number, number, number]
  tubeAnchor: readonly [number, number, number]
  clipBelowY: number | undefined
  tubeLights: GPUBuffer
  knobs: GPUBuffer
  sky: {
    lut: Pick<SkyLut, 'skyView' | 'skyViewSampler' | 'shBuffer'>
    sun: readonly [number, number, number]
    exposure: number
    blend: number
  } | undefined
  envProbe: {
    texture: GPUTextureView
    sampler: GPUSampler
    weight: number
    maxMip: number
    exposureScale: number
    softboxGain: number
  } | undefined
  lighting: {
    globals: GPUBuffer
    sunMap: GPUTextureView
    localLights: GPUBuffer
    reflected: boolean
  }
  giActive: boolean
}

export interface MutableHeroTarget {
  width: number
  height: number
  format: GPUTextureFormat
}

export interface MutableHeroTemporal {
  textureScale: number
  ndcJitter: readonly [number, number]
  prevVP: Float32Array | undefined
  previousOrigin: [number, number, number]
  writeVelocity: boolean
  cameraCut: boolean
  main: boolean
}

const vpViewScratch = new Float32Array(16)
const vpProjScratch = new Float32Array(16)

export function writeViewProjection(out: Float32Array, c: View, aspect: number, near: number, _far: number): Float32Array {
  const f = 1 / c.tanHalf
  const bx = -c.forward[0], by = -c.forward[1], bz = -c.forward[2]
  const rx = c.right[0], ry = c.right[1], rz = c.right[2]
  const ux = c.up[0], uy = c.up[1], uz = c.up[2]
  const ex = c.eye[0], ey = c.eye[1], ez = c.eye[2]

  vpViewScratch[0] = rx; vpViewScratch[1] = ux; vpViewScratch[2] = bx; vpViewScratch[3] = 0
  vpViewScratch[4] = ry; vpViewScratch[5] = uy; vpViewScratch[6] = by; vpViewScratch[7] = 0
  vpViewScratch[8] = rz; vpViewScratch[9] = uz; vpViewScratch[10] = bz; vpViewScratch[11] = 0
  vpViewScratch[12] = -(rx * ex + ry * ey + rz * ez)
  vpViewScratch[13] = -(ux * ex + uy * ey + uz * ez)
  vpViewScratch[14] = -(bx * ex + by * ey + bz * ez)
  vpViewScratch[15] = 1

  vpProjScratch[0] = f / aspect; vpProjScratch[1] = 0; vpProjScratch[2] = 0; vpProjScratch[3] = 0
  vpProjScratch[4] = 0; vpProjScratch[5] = f; vpProjScratch[6] = 0; vpProjScratch[7] = 0
  vpProjScratch[8] = 0; vpProjScratch[9] = 0; vpProjScratch[10] = 0; vpProjScratch[11] = -1
  vpProjScratch[12] = 0; vpProjScratch[13] = 0; vpProjScratch[14] = near; vpProjScratch[15] = 0

  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0
      for (let k = 0; k < 4; k++) sum += vpProjScratch[k * 4 + row] * vpViewScratch[col * 4 + k]
      out[col * 4 + row] = sum
    }
  }
  return out
}

export const compareDepthDesc = (a: HeroEntry, b: HeroEntry): number => b.depth - a.depth
export const compareDistAsc = (a: HeroEntry, b: HeroEntry): number => a.dist - b.dist

export function copyHeroInstanceOpaque(dst: MutableHeroInstance, src: HeroInstance): HeroInstance {
  dst.skin = src.skin
  dst.worldMat = src.worldMat
  dst.deform = src.deform
  dst.deformScale = src.deformScale
  dst.deformOrigin = src.deformOrigin
  dst.live = src.live
  dst.planes = src.planes
  dst.sheetThickness = src.sheetThickness
  dst.ejected = src.ejected
  dst.hasEngineBay = src.hasEngineBay
  dst.frontZ = src.frontZ
  dst.frontNegative = src.frontNegative
  dst.paintTint = src.paintTint
  dst.paintMaterialId = src.paintMaterialId
  dst.lampMask = src.lampMask
  dst.glassCrack = src.glassCrack
  dst.crackCenter = src.crackCenter
  dst.heatGain = src.heatGain
  dst.surface = src.surface
  dst.rain = src.rain
  dst.partMask = src.partMask
  dst.opaqueGlass = true
  dst.coarse = src.coarse
  dst.cabin = src.cabin
  dst.wrecked = src.wrecked
  dst.strobes = src.strobes
  dst.livery = src.livery
  dst.liveryOn = src.liveryOn
  dst.lamps = src.lamps
  dst.doorFLOpen = src.doorFLOpen
  dst.doorFLHinge = src.doorFLHinge
  return dst
}
