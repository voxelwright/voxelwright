// Mount a reviewed surface on the same rest grid and pose as the fine voxel skin.
import { HERO_ALL_PARTS, HERO_PART_ID } from './hero-limits.mjs'
import type { HeroChart, HeroCrop, HeroDescriptor, HeroInstance, HeroPlane, HeroSkin } from './hero-mesh.ts'
import { CUT_PLANE } from './skin-clip.ts'
import type { SkinClip } from './told.ts'
import type { Piece } from './pieces.ts'
import type { FootProfile, WheelProfile } from './wheels.ts'

type V3 = readonly [number, number, number]
export interface VehicleHero {
  descriptor: HeroDescriptor
  charts?: readonly HeroChart[]
  mechanical: unknown
  wheels?: WheelProfile
  tint?: HeroInstance['paintTint']
  paintMaterialId?: number
}

export function vehicleHero(doc: { heroMesh?: HeroDescriptor; heroCharts?: readonly HeroChart[]; mechanical?: unknown; heroWheels?: unknown }, url: string): VehicleHero | undefined {
  if (doc.heroMesh === undefined) return undefined
  const descriptor = doc.heroMesh
  if (!descriptor || typeof descriptor.url !== 'string' || descriptor.url !== `${descriptor.sha256}.hms`) {
    throw new Error(`Invalid heroMesh sidecar for ${url}`)
  }
  const feet = doc.heroWheels
  let wheels: WheelProfile | undefined
  if (feet !== undefined) {
    if (!Array.isArray(feet) || feet.length !== 4 || feet.some(foot => !foot || typeof foot !== 'object'
        || ![foot.centerLat, foot.restHubY, foot.minY, foot.radius, foot.width, foot.maxBump].every(Number.isFinite)
        || foot.radius <= 0 || foot.width <= 0 || foot.maxBump < 0)) throw new Error(`Invalid hero wheel profile for ${url}`)
    wheels = { feet: feet as FootProfile[] }
  }
  return { descriptor: { ...descriptor, url: new URL(descriptor.url, new URL(url, location.href)).href },
    charts: doc.heroCharts, mechanical: doc.mechanical, wheels }
}

export async function mechanicalOwnership(data: unknown, extent: V3): Promise<(x: number, y: number, z: number) => boolean> {
  if (!data || typeof data !== 'object') throw new Error('Missing hero mechanical ownership')
  const { encoding, low, size, bits } = data as { encoding: unknown; low: unknown; size: unknown; bits: unknown }
  if (encoding !== 'deflate-z-bitset' || typeof bits !== 'string'
      || !Array.isArray(low) || low.length !== 3 || !Array.isArray(size) || size.length !== 3
      || low.some((n, i) => !Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(size[i]) || size[i] < 1 || n + size[i] > extent[i])) {
    throw new Error('Invalid hero mechanical ownership')
  }
  const stride = Math.ceil(size[2] / 8)
  const encoded = Uint8Array.from(atob(bits), c => c.charCodeAt(0))
  const decoded = new Uint8Array(await new Response(new Blob([encoded]).stream()
    .pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer())
  if (decoded.length !== size[0] * size[1] * stride) throw new Error('Invalid hero mechanical bitset length')
  return (x, y, z) => {
    x -= low[0]; y -= low[1]; z -= low[2]
    return x >= 0 && y >= 0 && z >= 0 && x < size[0] && y < size[1] && z < size[2]
      && (decoded[(x * size[1] + y) * stride + (z >>> 3)] & (1 << (z & 7))) !== 0
  }
}

export interface HeroOwnership {
  readonly size: V3
  readonly kinds: Uint16Array
  readonly exteriorAir?: Uint8Array
  readonly cabinSill?: number
  readonly mechanical: (x: number, y: number, z: number) => boolean
}

/** Map breakaway `panelIdx` (0..5 in `skin-clip.ts`) to `HERO_PART_ID` bitmasks. */
export const PANEL_PART_MASKS = [
  1 << HERO_PART_ID.FRONT_BUMPER,                                // 0: frontBumper
  1 << HERO_PART_ID.REAR_BUMPER,                                 // 1: rearBumper
  1 << HERO_PART_ID.HOOD,                                        // 2: hood
  1 << HERO_PART_ID.TAILGATE,                                    // 3: trunk / tailgate
  (1 << HERO_PART_ID.DOOR_FL) | (1 << HERO_PART_ID.DOOR_RL),     // 4: doorL
  (1 << HERO_PART_ID.DOOR_FR) | (1 << HERO_PART_ID.DOOR_RR),     // 5: doorR
] as const

export function panelPartMask(panelIdx: number): number {
  return PANEL_PART_MASKS[panelIdx] ?? 0
}

export function detachedPanelsPartMask(detachedBits: number): number {
  let mask = 0
  for (let p = 0; p < PANEL_PART_MASKS.length; p++) {
    if ((detachedBits & (1 << p)) !== 0) mask |= PANEL_PART_MASKS[p]
  }
  return mask >>> 0
}

export interface WornHero {
  readonly skin: HeroSkin
  readonly original: HeroOwnership
  readonly front: number
  readonly tint?: HeroInstance['paintTint']
  readonly paintMaterialId?: number
  readonly ejected?: boolean
  readonly hulk?: boolean
  partMask?: number
  planes: HeroPlane[]
  live?: HeroCrop
}

/** Convert an island's coarse slit to an inward plane in the original fine rest grid. */
export function clipHeroPlane(clip: SkinClip, shift: V3, per: number): HeroPlane | undefined {
  if (clip.cutKind !== CUT_PLANE) return undefined
  const [x, y, z, nx, ny, nz] = clip.params
  const length = Math.hypot(nx, ny, nz)
  if (!Number.isFinite(x + y + z + length) || length <= 1e-8) return undefined
  const ux = nx / length, uy = ny / length, uz = nz / length
  const half = Math.max(0, clip.params[6] ?? 0)
  let side = 1
  if (half > 0) {
    // An oblique cut can leave an island whose bounding box straddles
    // the slit. Use occupied coarse cell centers to find its side.
    const [w, , d] = clip.size
    const [ox, oy, oz] = clip.off
    const offset = (ox + .5 - x)*ux + (oy + .5 - y)*uy + (oz + .5 - z)*uz
    let signedSum = 0
    for (let word = 0; word < clip.mask.length; word++) {
      let bits = clip.mask[word]
      while (bits !== 0) {
        const i = word * 32 + 31 - Math.clz32(bits & -bits)
        signedSum += offset + (i % w)*ux + Math.floor(i / (w*d))*uy + (Math.floor(i/w) % d)*uz
        bits &= bits - 1
      }
    }
    if (signedSum < 0) side = -1
  }
  return [side*ux, side*uy, side*uz,
    -per * (side * ((x-shift[0])*ux + (y-shift[1])*uy + (z-shift[2])*uz) + half)]
}

export function heroFaceCovered(piece: Piece, x: number, y: number, z: number, axis: number, side: number, kind: number): boolean {
  const hero = piece.hero
  if (!hero) return false
  // Hero-owned breakaway panels (cutKind === 5) render solely via HMS1 partMask:
  // suppress all voxel faces so zero hollow melted voxel troughs render on the asphalt.
  if (hero.ejected && hero.partMask !== undefined && hero.partMask !== HERO_ALL_PARTS) return true
  const [ox, oy, oz] = piece.texOffset ?? [0, 0, 0]
  x += ox; y += oy; z += oz
  const { size: [w, h, d], kinds, exteriorAir, cabinSill, mechanical } = hero.original
  // Hero-owned burned wreck hulks (cutKind === 4) render cleanly via HMS1 body + COCKPIT + ENGINE_BAY:
  // suppress coarse/fine voxel exterior shell faces so zero hollow blocky grey voxel shells poke through.
  if (hero.hulk) return Boolean(hero.skin?.hasEngineBay) || !mechanical(x, y, z)
  if (mechanical(x, y, z)) return Boolean(hero.skin?.hasEngineBay)
  // Stock panes remain in collision and occupancy. The mesh owns the optical surface.
  if ((kind & 15) === 11) return true
  if (!kinds[(y * d + z) * w + x]) return false
  const step = side ? 1 : -1
  if (axis === 0) x += step
  else if (axis === 1) y += step
  else z += step
  // The exposed neighbor is one cell beyond the face. Let the sheared
  // ribbon own the cut wall and its adjacent stair steps.
  if (hero.planes.some(p => p[0]*(x+.5) + p[1]*(y+.5) + p[2]*(z+.5) + p[3] < 1.25)) return true
  // The intact rest grid owns this classification. A face newly exposed by wear stays voxel.
  if (x < 0 || y < 0 || z < 0 || x >= w || y >= h || z >= d) return true
  const neighbor = (y * d + z) * w + x
  // Treat intact glass neighbors as open exterior space so shattering a side window
  // never exposes chunky coarse voxel blocks at the mirror/door/A-pillar junction.
  if (kinds[neighbor] && (kinds[neighbor] & 15) !== 11) return false
  // The modeled dash occupies the view of the hood's inner firewall.
  // Retain the door and floor lining and any fresh faces uncovered by damage.
  if (axis === 0 && side === 0 && x >= w*.62 && y >= (cabinSill ?? 0)-4 && z > d*.30 && z < d*.55) return true
  // Keep the original opaque door and floor lining below the mesh's pane sockets.
  return !exteriorAir || exteriorAir[neighbor] !== 0 || y >= (cabinSill ?? 0)
}

export function updateHeroOccupancy(piece: Piece, kinds: Uint16Array, size: V3) {
  const hero = piece.hero
  if (!hero || (!hero.live && kinds === hero.original.kinds)) return
  const origin = piece.texOffset ?? [0, 0, 0]
  const prev = hero.live
  if (prev?.kinds === kinds && prev.origin === origin) return
  let dirty: HeroCrop['dirty']
  const before = prev?.kinds
  if (before && prev.size.every((n, i) => n === size[i]) && prev.origin.every((n, i) => n === origin[i])) {
    const [w, h, d] = size
    const low: [number, number, number] = [w, h, d], high: [number, number, number] = [-1, -1, -1]
    for (let y = 0; y < h; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
      const i = (y * d + z) * w + x
      if (Boolean(kinds[i]) === Boolean(before[i])) continue
      low[0] = Math.min(low[0], x); low[1] = Math.min(low[1], y); low[2] = Math.min(low[2], z)
      high[0] = Math.max(high[0], x); high[1] = Math.max(high[1], y); high[2] = Math.max(high[2], z)
    }
    if (high[0] < 0) return
    dirty = { low, size: [high[0] - low[0] + 1, high[1] - low[1] + 1, high[2] - low[2] + 1] }
  }
  hero.live = { kinds, size, origin, revision: (prev?.revision ?? 0) + 1, dirty }
}

export function heroInstance(piece: Piece, origin: V3): HeroInstance | undefined {
  const hero = piece.hero
  if (!hero || !(piece.cell > 0)) return undefined
  const [x, y, z, w] = piece.rot
  const s = piece.cell
  const a = [(1 - 2*(y*y + z*z))*s, 2*(x*y + w*z)*s, 2*(x*z - w*y)*s]
  const b = [2*(x*y - w*z)*s, (1 - 2*(x*x + z*z))*s, 2*(y*z + w*x)*s]
  const c = [2*(x*z + w*y)*s, 2*(y*z - w*x)*s, (1 - 2*(x*x + y*y))*s]
  const crop: V3 = piece.texOffset ?? [0, 0, 0]
  const [tx, ty, tz] = piece.born.com.map((n, i) => n + crop[i])
  const translate = piece.pos.map((n, i) => n - origin[i] - (a[i]*tx + b[i]*ty + c[i]*tz))
  const lamps = piece.lamps
  const mask = piece.lampMask ?? [1, 1, 1, 1]
  const head = lamps?.[2] ?? 0, tail = lamps?.[0] ?? 0, reverse = lamps?.[1] ?? 0
  const running = piece.charred ? 0 : 0.23
  const damaged = !piece.charred && (piece.deform?.dentCount ?? 0) > 0
  const lampOut = (idx: number, base: number) => (damaged && mask[idx] < 0.05 ? -1.0 : base * mask[idx])
  let zone = 0
  const crack = piece.deform?.glassCrack
  if (crack) for (let i = 1; i < crack.length; i++) if (crack[i] > crack[zone]) zone = i
  const center = piece.cracks?.[zone]
  return {
    skin: hero.skin, worldMat: [...a, 0, ...b, 0, ...c, 0, ...translate, 1], deform: piece.deform,
    deformOrigin: crop, live: hero.live, planes: hero.planes, ejected: hero.ejected, partMask: hero.partMask, frontZ: hero.front >= 2, frontNegative: (hero.front & 1) !== 0,
    paintTint: hero.tint, paintMaterialId: hero.paintMaterialId, lampMask: [lampOut(0, head + 1.65 * running), lampOut(1, head + 1.65 * running), lampOut(2, Math.max(tail, reverse, running) + 0.18 * head), lampOut(3, Math.max(tail, reverse, running) + 0.18 * head)],
    glassCrack: crack?.[zone],
    crackCenter: center ? [center[0] + crop[0], center[1] + crop[1], center[2] + crop[2], 1] : undefined,
  }
}
