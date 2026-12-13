// Preloaded LOD2/LOD3 polygon fleet for all vehicle archetypes (#1612):
// Ensures zero voxel cars ever render on phone or desktop — from frame 0, while HSK1/HMS1 packs
// stream in, and under phone memory pressure when high-LOD packs demote back to LOD2.
//
// Each archetype builds clean, smooth-shaded multi-part polygon geometry in canonical HSK1 fine-cell
// coordinates (`HUSK_UNIT = 0.25` world cells = 2.5 cm, +x forward, +y up with y = 0 at tyre bottom,
// +z right, centred in x/z) at two levels:
//   - LOD2 (~1,000-1,600 triangles): lofted automotive/transit body with tumblehome, wheel-arch
//     recesses, greenhouse glass, bumpers, headlights, taillights, and archetype silhouettes.
//   - LOD3 (~300-500 triangles): lightweight distant polygon silhouette.
//
// All 12 archetypes share one 64x64 RGBA8 procedural material atlas (64 KB total), keeping total GPU
// memory for the entire preloaded fleet around ~1.2-2.0 MB (well inside the 4 MB ceiling).

import type { HuskPaintOverride } from './husk-materials.ts'
import { HUSK_PAINT_FINISHES } from './husk-materials.ts'
import { palette } from './palette.ts'
import type { HuskDraw, HuskHeader, HuskLamps, HuskLevelGpu, HuskLevelRange, HuskLoaded, HuskTextureSet, createHuskGpu } from './husk-view.ts'
import { VERTEX_FLOATS } from './husk-view.ts'

/** Canonical vehicle archetypes covered by the preloaded LOD2/LOD3 polygon fleet. */
export const FLEET_ARCHETYPES = [
  'saloon',
  'suv',
  'hatch',
  'coupe',
  'supercar',
  'robotaxi',
  'van',
  'truck',
  'bus',
  'trolley',
  'streetcar',
  'cable-car',
] as const

export type FleetArchetypeId = (typeof FLEET_ARCHETYPES)[number]

/** Hard total GPU memory budget for the entire preloaded LOD2/LOD3 fleet (4 MB, #1612). */
export const FLEET_LOD2_MAX_BYTES = 4_000_000

/** Readiness snapshot reported when the LOD2/LOD3 polygon fleet finishes uploading to GPU memory. */
export interface FleetLod2ReadyInfo {
  readonly archetypes: number
  readonly gpuBytes: number
  readonly triangles: number
  readonly uploadMs: number
}

/** Pure CPU geometry for one archetype's LOD2 + LOD3 levels (testable without WebGPU). */
export interface FleetArchetypeGeometry {
  readonly id: FleetArchetypeId
  readonly sizeCells: readonly [number, number, number]
  readonly lengthMm: number
  readonly lamps: HuskLamps
  readonly vertices: Float32Array
  readonly frames: Float32Array
  readonly indices: Uint32Array
  readonly lod2: { readonly baseVertex: number; readonly vertexCount: number; readonly firstIndex: number; readonly indexCount: number; readonly triangles: number }
  readonly lod3: { readonly baseVertex: number; readonly vertexCount: number; readonly firstIndex: number; readonly indexCount: number; readonly triangles: number }
  readonly totalTriangles: number
}

const ARCHETYPE_SET = new Set<string>(FLEET_ARCHETYPES)

/** Maps any street vehicle model id and optional `kind` to its preloaded LOD2/LOD3 fleet archetype. */
export function archetypeForModel(id: string, kind?: string): FleetArchetypeId {
  const norm = id.toLowerCase().trim()
  if (ARCHETYPE_SET.has(norm)) return norm as FleetArchetypeId
  if (kind === 'robotaxi' || norm.includes('paymo') || norm.includes('zoox') || norm.includes('robotaxi')) return 'robotaxi'
  if (kind === 'tram' || norm.includes('streetcar') || norm.includes('tram')) return 'streetcar'
  if (kind === 'cable' || norm.includes('cable')) return 'cable-car'
  if (kind === 'trolley' || norm.includes('trolley')) return 'trolley'
  if (kind === 'bus' || norm.includes('bus')) return 'bus'
  if (kind === 'truck' || norm.includes('truck')) return 'truck'
  if (kind === 'van' || norm.includes('van')) return 'van'
  if (norm.includes('furia') || norm.includes('supercar')) return 'supercar'
  if (norm.includes('patrol') || norm.includes('hawk') || norm.includes('duelist') || norm.includes('coupe') || norm.includes('steiner') || norm.includes('adler')) return 'coupe'
  if (norm.includes('suv') || norm.includes('rove') || norm.includes('richter')) return 'suv'
  if (norm.includes('hatch') || norm.includes('pious') || norm.includes('taxi')) return 'hatch'
  return 'saloon'
}

// ── Per-instance paint override from voxel model palette ─────────────────────

const worldPalette = palette()

/**
 * Extracts a linear RGB `HuskPaintOverride` for a street car from its model record + paint variant index.
 * Falls back cleanly to a neutral automotive finish when a model has no tagged paint role.
 */
export function carPaintOverrideFor(
  model: {
    readonly id?: string
    readonly kind?: string
    readonly body?: { readonly palette: readonly number[]; readonly roles?: readonly string[] }
    readonly variants?: readonly { readonly name: string; readonly body: readonly number[] }[]
  },
  paint: number,
): HuskPaintOverride | null {
  const body = model.body
  if (!body) return null
  const variant = paint >= 0 && model.variants && paint < model.variants.length ? model.variants[paint] : null
  const pal = variant?.body ?? body.palette
  const roles = body.roles
  let kind = 0
  if (roles) {
    for (let i = 0; i < roles.length && i < pal.length; i++) {
      if (roles[i] === 'paint' && pal[i]) { kind = pal[i]; break }
    }
  }
  if (!kind) {
    for (let i = 0; i < pal.length; i++) {
      const k = pal[i]
      if (!k) continue
      const mat = k & 15
      if (mat === 12 || mat === 9 || mat === 10) { kind = k; break }
    }
  }
  const colorIdx = (kind >>> 8) & 0xff
  if (colorIdx === 0) {
    // Transit defaults when uncoloured
    if (model.kind === 'bus' || model.kind === 'trolley') return { color: [0.52, 0.06, 0.05], weight: 1, finish: HUSK_PAINT_FINISHES.solidGloss }
    if (model.kind === 'tram') return { color: [0.08, 0.24, 0.14], weight: 1, finish: HUSK_PAINT_FINISHES.solidGloss }
    if (model.kind === 'cable') return { color: [0.36, 0.07, 0.06], weight: 1, finish: HUSK_PAINT_FINISHES.solidGloss }
    if (model.kind === 'robotaxi') return { color: [0.74, 0.76, 0.78], weight: 1, finish: HUSK_PAINT_FINISHES.pearlFlake }
    return { color: [0.42, 0.44, 0.48], weight: 1, finish: HUSK_PAINT_FINISHES.metallicFlake }
  }
  const o = colorIdx * 4
  const r = Math.min(0.95, Math.max(0.015, worldPalette[o]))
  const g = Math.min(0.95, Math.max(0.015, worldPalette[o + 1]))
  const b = Math.min(0.95, Math.max(0.015, worldPalette[o + 2]))
  const isTransit = model.kind === 'bus' || model.kind === 'trolley' || model.kind === 'tram' || model.kind === 'cable' || model.kind === 'truck' || model.kind === 'van'
  return {
    color: [r, g, b],
    weight: 1,
    finish: isTransit ? HUSK_PAINT_FINISHES.solidGloss : HUSK_PAINT_FINISHES.metallicFlake,
  }
}

// ── Shared 4x2 UV tile atlas (64x64 RGBA8) ───────────────────────────────────
// Tile indices (tx in 0..3, ty in 0..1) map to the centre of each 16x32 block to avoid bilinear bleeding.
const UV_PAINT: readonly [number, number] = [0.125, 0.25]
const UV_GLASS: readonly [number, number] = [0.375, 0.25]
const UV_TRIM: readonly [number, number] = [0.625, 0.25]
const UV_CHROME: readonly [number, number] = [0.875, 0.25]
const UV_HEADLIGHT: readonly [number, number] = [0.125, 0.75]
const UV_TAILLIGHT: readonly [number, number] = [0.375, 0.75]
const UV_CREAM: readonly [number, number] = [0.625, 0.75]
const UV_TYRE: readonly [number, number] = [0.875, 0.75]

function fillAtlasTile(buf: Uint8Array, w: number, h: number, tx: number, ty: number, r: number, g: number, b: number, a: number) {
  const x0 = tx * (w >> 2), x1 = (tx + 1) * (w >> 2)
  const y0 = ty * (h >> 1), y1 = (ty + 1) * (h >> 1)
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const o = (y * w + x) * 4
      buf[o] = r; buf[o + 1] = g; buf[o + 2] = b; buf[o + 3] = a
    }
  }
}

function createSharedAtlasData(): { w: number; h: number; colour: Uint8Array<ArrayBuffer>; mask: Uint8Array<ArrayBuffer>; material: Uint8Array<ArrayBuffer> } {
  const w = 64, h = 64
  const colour = new Uint8Array(w * h * 4)
  const mask = new Uint8Array(w * h * 4)
  const material = new Uint8Array(w * h * 4)
  // Tile (0,0): Neutral light-grey body paint (paintMask=1, smooth clearcoat)
  fillAtlasTile(colour, w, h, 0, 0, 200, 200, 200, 255)
  fillAtlasTile(mask, w, h, 0, 0, 0, 0, 0, 255)
  fillAtlasTile(material, w, h, 0, 0, 255, 56, 48, 255)
  // Tile (1,0): Dark tinted automotive glass (mask.R=255 glass, paintMask=0, glossy)
  fillAtlasTile(colour, w, h, 1, 0, 20, 24, 30, 255)
  fillAtlasTile(mask, w, h, 1, 0, 255, 0, 0, 255)
  fillAtlasTile(material, w, h, 1, 0, 0, 18, 0, 255)
  // Tile (2,0): Matte dark trim / grille / underbody / bumpers
  fillAtlasTile(colour, w, h, 2, 0, 32, 34, 38, 255)
  fillAtlasTile(mask, w, h, 2, 0, 0, 0, 0, 255)
  fillAtlasTile(material, w, h, 2, 0, 0, 210, 18, 0)
  // Tile (3,0): Chrome / metallic trim / lidar housing
  fillAtlasTile(colour, w, h, 3, 0, 215, 220, 228, 255)
  fillAtlasTile(mask, w, h, 3, 0, 0, 0, 0, 255)
  fillAtlasTile(material, w, h, 3, 0, 0, 46, 235, 180)
  // Tile (0,1): Headlights (mask.G=255 emissive headlamp)
  fillAtlasTile(colour, w, h, 0, 1, 240, 244, 255, 255)
  fillAtlasTile(mask, w, h, 0, 1, 0, 255, 0, 255)
  fillAtlasTile(material, w, h, 0, 1, 0, 24, 0, 255)
  // Tile (1,1): Taillights / brake lights (mask.B=255 emissive tail, A=0 -> inverted 1.0 reflector)
  fillAtlasTile(colour, w, h, 1, 1, 185, 20, 20, 255)
  fillAtlasTile(mask, w, h, 1, 1, 0, 0, 255, 0)
  fillAtlasTile(material, w, h, 1, 1, 0, 28, 0, 255)
  // Tile (2,1): Transit upper cream / white band
  fillAtlasTile(colour, w, h, 2, 1, 236, 232, 220, 255)
  fillAtlasTile(mask, w, h, 2, 1, 0, 0, 0, 255)
  fillAtlasTile(material, w, h, 2, 1, 0, 74, 0, 160)
  // Tile (3,1): Rubber tyres (for non-motorized transit vehicles without separate wheels.ts)
  fillAtlasTile(colour, w, h, 3, 1, 28, 28, 30, 255)
  fillAtlasTile(mask, w, h, 3, 1, 0, 0, 0, 255)
  fillAtlasTile(material, w, h, 3, 1, 0, 232, 0, 0)
  return { w, h, colour, mask, material }
}

// ── Parametric mesh builder ──────────────────────────────────────────────────

class MeshBuilder {
  readonly pos: number[] = []
  readonly nrm: number[] = []
  readonly uv: number[] = []
  readonly idx: number[] = []

  vertexCount(): number { return this.pos.length / 3 }
  triangleCount(): number { return this.idx.length / 3 }

  addVert(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number): number {
    const id = this.pos.length / 3
    const len = Math.hypot(nx, ny, nz) || 1
    this.pos.push(x, y, z)
    this.nrm.push(nx / len, ny / len, nz / len)
    this.uv.push(u, v)
    return id
  }

  addTri(a: number, b: number, c: number) {
    this.idx.push(a, b, c)
  }

  /** Adds a flat-shaded quad (p0, p1, p2, p3 in CCW order looking from outside). */
  addQuad(
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    p3: readonly [number, number, number],
    uv: readonly [number, number],
  ) {
    const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2]
    const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2]
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    const i0 = this.addVert(p0[0], p0[1], p0[2], nx, ny, nz, uv[0], uv[1])
    const i1 = this.addVert(p1[0], p1[1], p1[2], nx, ny, nz, uv[0], uv[1])
    const i2 = this.addVert(p2[0], p2[1], p2[2], nx, ny, nz, uv[0], uv[1])
    const i3 = this.addVert(p3[0], p3[1], p3[2], nx, ny, nz, uv[0], uv[1])
    this.idx.push(i0, i1, i2, i0, i2, i3)
  }

  /** Adds an axis-aligned box `[x0, x1] x [y0, y1] x [z0, z1]` with per-face UV override. */
  addBox(
    x0: number, x1: number, y0: number, y1: number, z0: number, z1: number,
    uv: readonly [number, number],
    sides?: { front?: readonly [number, number]; back?: readonly [number, number]; top?: readonly [number, number]; bottom?: readonly [number, number]; side?: readonly [number, number] },
  ) {
    const uF = sides?.front ?? uv, uB = sides?.back ?? uv, uT = sides?.top ?? uv, uD = sides?.bottom ?? uv, uS = sides?.side ?? uv
    // +x front
    this.addQuad([x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], uF)
    // -x back
    this.addQuad([x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], uB)
    // +y top
    this.addQuad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], uT)
    // -y bottom
    this.addQuad([x0, y0, z1], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], uD)
    // +z right
    this.addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], uS)
    // -z left
    this.addQuad([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], uS)
  }

  /** Adds a cylinder along the Z axis (for transit wheels or roof lidar domes). */
  addWheelZ(cx: number, cy: number, z0: number, z1: number, r: number, segs: number, uv: readonly [number, number]) {
    const ring0: number[] = []
    const ring1: number[] = []
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2
      const ca = Math.cos(a), sa = Math.sin(a)
      const x = cx + ca * r, y = cy + sa * r
      ring0.push(this.addVert(x, y, z0, ca, sa, 0, uv[0], uv[1]))
      ring1.push(this.addVert(x, y, z1, ca, sa, 0, uv[0], uv[1]))
    }
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs
      this.idx.push(ring0[i], ring1[i], ring1[j], ring0[i], ring1[j], ring0[j])
    }
    // End caps
    const c0 = this.addVert(cx, cy, z0, 0, 0, -1, UV_CHROME[0], UV_CHROME[1])
    const c1 = this.addVert(cx, cy, z1, 0, 0, 1, UV_CHROME[0], UV_CHROME[1])
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs
      const a = (i / segs) * Math.PI * 2, b = (j / segs) * Math.PI * 2
      const p0a = this.addVert(cx + Math.cos(a) * r, cy + Math.sin(a) * r, z0, 0, 0, -1, uv[0], uv[1])
      const p0b = this.addVert(cx + Math.cos(b) * r, cy + Math.sin(b) * r, z0, 0, 0, -1, uv[0], uv[1])
      this.idx.push(c0, p0b, p0a)
      const p1a = this.addVert(cx + Math.cos(a) * r, cy + Math.sin(a) * r, z1, 0, 0, 1, uv[0], uv[1])
      const p1b = this.addVert(cx + Math.cos(b) * r, cy + Math.sin(b) * r, z1, 0, 0, 1, uv[0], uv[1])
      this.idx.push(c1, p1a, p1b)
    }
  }

  /** Adds a vertical cylinder along Y (for robotaxi roof lidar dome). */
  addCylinderY(cx: number, y0: number, y1: number, cz: number, rBot: number, rTop: number, segs: number, uvSide: readonly [number, number], uvTop: readonly [number, number]) {
    const r0: number[] = []
    const r1: number[] = []
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2
      const ca = Math.cos(a), sa = Math.sin(a)
      r0.push(this.addVert(cx + ca * rBot, y0, cz + sa * rBot, ca, 0.15, sa, uvSide[0], uvSide[1]))
      r1.push(this.addVert(cx + ca * rTop, y1, cz + sa * rTop, ca, 0.25, sa, uvSide[0], uvSide[1]))
    }
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs
      this.idx.push(r0[i], r1[i], r1[j], r0[i], r1[j], r0[j])
    }
    const cTop = this.addVert(cx, y1, cz, 0, 1, 0, uvTop[0], uvTop[1])
    for (let i = 0; i < segs; i++) {
      const j = (i + 1) % segs
      const a = (i / segs) * Math.PI * 2, b = (j / segs) * Math.PI * 2
      const pa = this.addVert(cx + Math.cos(a) * rTop, y1, cz + Math.sin(a) * rTop, 0, 1, 0, uvTop[0], uvTop[1])
      const pb = this.addVert(cx + Math.cos(b) * rTop, y1, cz + Math.sin(b) * rTop, 0, 1, 0, uvTop[0], uvTop[1])
      this.idx.push(cTop, pb, pa)
    }
  }

  /**
   * Lofts a smooth closed cross-section ring across `stations` along X (from rear `-x` to front `+x`).
   * Each station defines `[x, yBot, yBelt, yTop, halfWBot, halfWBelt, halfWTop, greenhouse]`.
   * Smoothly subdivides longitudinally & across the roof crown so LOD2 silhouettes look cleanly sculpted.
   */
  addLoftedBody(
    stations: readonly (readonly [x: number, yBot: number, yBelt: number, yTop: number, wBot: number, wBelt: number, wTop: number, glass: number])[],
    profileSteps: number,
    longSubdivs: number,
    upperUv: readonly [number, number] = UV_PAINT,
    lowerUv: readonly [number, number] = UV_PAINT,
  ) {
    // Subdivide stations longitudinally for smooth hood/roof/bumper curvature.
    type St = [number, number, number, number, number, number, number, number]
    const dense: St[] = []
    for (let i = 0; i < stations.length; i++) {
      const a = stations[i]
      dense.push([a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7]])
      if (i + 1 < stations.length && longSubdivs > 1) {
        const b = stations[i + 1]
        for (let s = 1; s < longSubdivs; s++) {
          const t = s / longSubdivs
          // Smoothstep blend on height/width, linear on x
          const sm = t * t * (3 - 2 * t)
          dense.push([
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * sm,
            a[2] + (b[2] - a[2]) * sm,
            a[3] + (b[3] - a[3]) * sm,
            a[4] + (b[4] - a[4]) * sm,
            a[5] + (b[5] - a[5]) * sm,
            a[6] + (b[6] - a[6]) * sm,
            a[7] > 0.5 && b[7] > 0.5 ? 1 : 0,
          ])
        }
      }
    }

    // Build symmetric cross-section points around each station (left bottom -> left belt -> left roof -> crown -> right roof -> right belt -> right bottom).
    const crownSteps = Math.max(2, profileSteps)
    const sideSteps = Math.max(1, Math.floor(profileSteps / 2))
    const ringOf = (st: St): { y: number; z: number; zone: 'lower' | 'glass' | 'roof' }[] => {
      const [, yBot, yBelt, yTop, wBot, wBelt, wTop, glass] = st
      const pts: { y: number; z: number; zone: 'lower' | 'glass' | 'roof' }[] = []
      // Left lower side (bottom -> belt)
      for (let i = 0; i <= sideSteps; i++) {
        const t = i / sideSteps
        const bulge = Math.sin(t * Math.PI) * 0.04 * wBelt
        pts.push({ y: yBot + (yBelt - yBot) * t, z: -(wBot + (wBelt - wBot) * t + bulge), zone: 'lower' })
      }
      // Left greenhouse / upper side (belt -> roof edge)
      for (let i = 1; i <= sideSteps; i++) {
        const t = i / sideSteps
        pts.push({ y: yBelt + (yTop - yBelt) * t, z: -(wBelt + (wTop - wBelt) * t), zone: glass > 0.5 ? 'glass' : 'roof' })
      }
      // Roof crown (left roof edge -> right roof edge)
      const crownRise = (yTop - yBelt) * 0.12
      for (let i = 1; i < crownSteps; i++) {
        const t = i / crownSteps
        const ang = (t - 0.5) * Math.PI
        pts.push({ y: yTop + Math.cos(ang) * crownRise, z: Math.sin(ang) * wTop, zone: 'roof' })
      }
      // Right greenhouse / upper side (roof edge -> belt)
      for (let i = 0; i < sideSteps; i++) {
        const t = i / sideSteps
        pts.push({ y: yTop + (yBelt - yTop) * t, z: wTop + (wBelt - wTop) * t, zone: glass > 0.5 ? 'glass' : 'roof' })
      }
      // Right lower side (belt -> bottom)
      for (let i = 0; i <= sideSteps; i++) {
        const t = i / sideSteps
        const bulge = Math.sin(t * Math.PI) * 0.04 * wBelt
        pts.push({ y: yBelt + (yBot - yBelt) * t, z: wBelt + (wBot - wBelt) * t + bulge, zone: 'lower' })
      }
      return pts
    }

    const rings = dense.map(ringOf)
    const nRing = rings[0].length
    const nSt = rings.length

    // Emit smooth-shaded quads between adjacent stations, respecting UV zone changes.
    for (let i = 0; i < nSt - 1; i++) {
      const x0 = dense[i][0], x1 = dense[i + 1][0]
      const r0 = rings[i], r1 = rings[i + 1]
      const isWindshield = dense[i][7] > 0.5 !== dense[i + 1][7] > 0.5
      for (let j = 0; j < nRing - 1; j++) {
        const a0 = r0[j], a1 = r0[j + 1]
        const b0 = r1[j], b1 = r1[j + 1]
        const isGlass = (a0.zone === 'glass' && b0.zone === 'glass') || (isWindshield && (a0.zone === 'roof' || b0.zone === 'roof') && (a1.zone === 'roof' || b1.zone === 'roof'))
        const isLower = a0.zone === 'lower' && a1.zone === 'lower'
        const uv = isGlass ? UV_GLASS : isLower ? lowerUv : upperUv
        this.addQuad(
          [x0, a0.y, a0.z],
          [x0, a1.y, a1.z],
          [x1, b1.y, b1.z],
          [x1, b0.y, b0.z],
          uv,
        )
      }
      // Bottom underbody floor
      const bl0 = r0[0], br0 = r0[nRing - 1]
      const bl1 = r1[0], br1 = r1[nRing - 1]
      this.addQuad(
        [x0, br0.y, br0.z],
        [x0, bl0.y, bl0.z],
        [x1, bl1.y, bl1.z],
        [x1, br1.y, br1.z],
        UV_TRIM,
      )
    }

    // End caps: rear (-x) and front (+x)
    const capEnd = (stIdx: number, front: boolean) => {
      const x = dense[stIdx][0]
      const r = rings[stIdx]
      let cy = 0
      for (let j = 0; j < r.length; j++) cy += r[j].y
      cy /= r.length
      const nx = front ? 1 : -1
      const cIdx = this.addVert(x, cy, 0, nx, 0, 0, lowerUv[0], lowerUv[1])
      for (let j = 0; j < r.length - 1; j++) {
        const p0 = r[j], p1 = r[j + 1]
        const i0 = this.addVert(x, p0.y, p0.z, nx, 0, 0, lowerUv[0], lowerUv[1])
        const i1 = this.addVert(x, p1.y, p1.z, nx, 0, 0, lowerUv[0], lowerUv[1])
        if (front) this.addTri(cIdx, i0, i1)
        else this.addTri(cIdx, i1, i0)
      }
      // Close bottom edge of cap
      const pb0 = r[0], pb1 = r[r.length - 1]
      const ib0 = this.addVert(x, pb0.y, pb0.z, nx, 0, 0, UV_TRIM[0], UV_TRIM[1])
      const ib1 = this.addVert(x, pb1.y, pb1.z, nx, 0, 0, UV_TRIM[0], UV_TRIM[1])
      if (front) this.addTri(cIdx, ib1, ib0)
      else this.addTri(cIdx, ib0, ib1)
    }
    capEnd(0, false)
    capEnd(nSt - 1, true)
  }

  /** Computes smooth area-weighted vertex normals for vertices sharing identical positions & UV tiles. */
  smoothNormals() {
    const n = this.pos.length / 3
    const buckets = new Map<string, number[]>()
    for (let i = 0; i < n; i++) {
      const key = `${Math.round(this.pos[i * 3] * 10)},${Math.round(this.pos[i * 3 + 1] * 10)},${Math.round(this.pos[i * 3 + 2] * 10)},${Math.round(this.uv[i * 2] * 8)},${Math.round(this.uv[i * 2 + 1] * 4)}`
      let list = buckets.get(key)
      if (!list) { list = []; buckets.set(key, list) }
      list.push(i)
    }
    for (const list of buckets.values()) {
      if (list.length <= 1) continue
      let sx = 0, sy = 0, sz = 0
      for (let k = 0; k < list.length; k++) {
        const i = list[k] * 3
        sx += this.nrm[i]; sy += this.nrm[i + 1]; sz += this.nrm[i + 2]
      }
      const len = Math.hypot(sx, sy, sz)
      if (len < 1e-4) continue
      const nx = sx / len, ny = sy / len, nz = sz / len
      for (let k = 0; k < list.length; k++) {
        const i = list[k] * 3
        // Preserve hard creases (> 55 deg apart) while smoothing gentle panel curves.
        const dot = this.nrm[i] * nx + this.nrm[i + 1] * ny + this.nrm[i + 2] * nz
        if (dot > 0.57) {
          this.nrm[i] = nx; this.nrm[i + 1] = ny; this.nrm[i + 2] = nz
        }
      }
    }
  }
}

interface ArchetypeSpec {
  readonly sizeCells: readonly [number, number, number]
  readonly build: (mb: MeshBuilder, detailed: boolean) => void
  readonly lamps: HuskLamps
}

function addCarLampsAndBumpers(
  mb: MeshBuilder,
  hl: number,
  hw: number,
  yBot: number,
  yBelt: number,
  detailed: boolean,
) {
  const lampY0 = yBot + (yBelt - yBot) * 0.42
  const lampY1 = yBot + (yBelt - yBot) * 0.78
  const lampZ0 = hw * 0.48
  const lampZ1 = hw * 0.88
  // Front headlights (+x)
  mb.addBox(hl - 1.5, hl + 0.6, lampY0, lampY1, -lampZ1, -lampZ0, UV_HEADLIGHT)
  mb.addBox(hl - 1.5, hl + 0.6, lampY0, lampY1, lampZ0, lampZ1, UV_HEADLIGHT)
  // Front grille
  mb.addBox(hl - 1.2, hl + 0.5, yBot + 2, lampY1 - 0.5, -lampZ0 * 0.92, lampZ0 * 0.92, UV_TRIM)
  // Rear taillights (-x)
  mb.addBox(-hl - 0.6, -hl + 1.5, lampY0, lampY1, -lampZ1, -lampZ0, UV_TAILLIGHT)
  mb.addBox(-hl - 0.6, -hl + 1.5, lampY0, lampY1, lampZ0, lampZ1, UV_TAILLIGHT)
  if (detailed) {
    // Lower front splitter & rear diffuser
    mb.addBox(hl - 5, hl + 1.0, yBot - 1.0, yBot + 2.5, -hw * 0.96, hw * 0.96, UV_TRIM)
    mb.addBox(-hl - 1.0, -hl + 5, yBot - 1.0, yBot + 2.8, -hw * 0.96, hw * 0.96, UV_TRIM)
    // Side skirts
    mb.addBox(-hl * 0.55, hl * 0.55, yBot - 0.6, yBot + 2.2, -hw * 1.01, -hw * 0.92, UV_TRIM)
    mb.addBox(-hl * 0.55, hl * 0.55, yBot - 0.6, yBot + 2.2, hw * 0.92, hw * 1.01, UV_TRIM)
    // Side mirrors
    mb.addBox(hl * 0.16, hl * 0.28, yBelt + 1.0, yBelt + 4.5, -hw * 1.12, -hw * 0.92, UV_PAINT)
    mb.addBox(hl * 0.16, hl * 0.28, yBelt + 1.0, yBelt + 4.5, hw * 0.92, hw * 1.12, UV_PAINT)
  }
}

function makePassengerSpec(
  sizeCells: readonly [number, number, number],
  cfg: {
    yBot: number
    yBelt: number
    yRoof: number
    hoodX: number
    windX: number
    roofBackX: number
    trunkX: number
    roofWFrac: number
    noseDrop: number
    spoiler?: boolean
    lidarDome?: boolean
  },
): ArchetypeSpec {
  // Convert 10 cm world cells -> 2.5 cm fine cells (* 4)
  const L = sizeCells[0] * 4, H = sizeCells[1] * 4, W = sizeCells[2] * 4
  const hl = L * 0.5, hw = W * 0.5
  const yBot = H * cfg.yBot
  const yBelt = H * cfg.yBelt
  const yRoof = H * cfg.yRoof
  const lampY = yBot + (yBelt - yBot) * 0.6
  const lampZ = hw * 0.68
  return {
    sizeCells,
    lamps: {
      head: [[hl, lampY, -lampZ], [hl, lampY, lampZ]],
      tail: [[-hl, lampY, -lampZ], [-hl, lampY, lampZ]],
    },
    build(mb, detailed) {
      const wRoof = hw * cfg.roofWFrac
      const stations: [number, number, number, number, number, number, number, number][] = [
        [-hl, yBot + 2, yBelt * 0.88, yBelt * 0.92, hw * 0.86, hw * 0.92, hw * 0.84, 0],
        [hl * cfg.trunkX, yBot, yBelt, yBelt + 2, hw * 0.94, hw, hw * 0.92, 0],
        [hl * cfg.roofBackX, yBot, yBelt, yRoof, hw * 0.96, hw, wRoof, 1],
        [hl * cfg.windX, yBot, yBelt, yRoof, hw * 0.96, hw, wRoof, 1],
        [hl * cfg.hoodX, yBot, yBelt * 0.94, yBelt * 0.98, hw * 0.94, hw, hw * 0.90, 0],
        [hl, yBot + 1.5, yBelt * cfg.noseDrop, yBelt * (cfg.noseDrop + 0.04), hw * 0.82, hw * 0.88, hw * 0.78, 0],
      ]
      mb.addLoftedBody(stations, detailed ? 6 : 3, detailed ? 3 : 1)
      addCarLampsAndBumpers(mb, hl, hw, yBot, yBelt, detailed)
      if (cfg.spoiler) {
        mb.addBox(-hl + 2, -hl + 10, yBelt + 5, yBelt + 7.5, -hw * 0.92, hw * 0.92, UV_TRIM)
        mb.addBox(-hl + 4, -hl + 8, yBelt, yBelt + 5.5, -hw * 0.62, -hw * 0.54, UV_TRIM)
        mb.addBox(-hl + 4, -hl + 8, yBelt, yBelt + 5.5, hw * 0.54, hw * 0.62, UV_TRIM)
      }
      if (cfg.lidarDome) {
        // Sculpted autonomous sensor pod + roof lidar crown
        mb.addCylinderY(hl * 0.04, yRoof + 1, yRoof + 11, 0, 12, 9.5, detailed ? 12 : 6, UV_CHROME, UV_TRIM)
        mb.addBox(-hl * 0.14, hl * 0.22, yRoof, yRoof + 3.5, -hw * 0.42, hw * 0.42, UV_TRIM)
      }
    },
  }
}

const ARCHETYPE_SPECS: Readonly<Record<FleetArchetypeId, ArchetypeSpec>> = {
  saloon: makePassengerSpec([47, 14, 21], {
    yBot: 0.18, yBelt: 0.58, yRoof: 0.98,
    trunkX: -0.78, roofBackX: -0.42, windX: 0.22, hoodX: 0.46,
    roofWFrac: 0.74, noseDrop: 0.76,
  }),
  suv: makePassengerSpec([47, 16, 22], {
    yBot: 0.20, yBelt: 0.56, yRoof: 0.98,
    trunkX: -0.92, roofBackX: -0.78, windX: 0.26, hoodX: 0.48,
    roofWFrac: 0.80, noseDrop: 0.82,
  }),
  hatch: makePassengerSpec([43, 15, 20], {
    yBot: 0.18, yBelt: 0.56, yRoof: 0.98,
    trunkX: -0.92, roofBackX: -0.70, windX: 0.24, hoodX: 0.50,
    roofWFrac: 0.76, noseDrop: 0.78,
  }),
  coupe: makePassengerSpec([45, 13, 20], {
    yBot: 0.16, yBelt: 0.58, yRoof: 0.98,
    trunkX: -0.82, roofBackX: -0.46, windX: 0.16, hoodX: 0.44,
    roofWFrac: 0.70, noseDrop: 0.72, spoiler: true,
  }),
  supercar: makePassengerSpec([45, 12, 21], {
    yBot: 0.14, yBelt: 0.56, yRoof: 0.98,
    trunkX: -0.86, roofBackX: -0.36, windX: 0.22, hoodX: 0.54,
    roofWFrac: 0.66, noseDrop: 0.58, spoiler: true,
  }),
  robotaxi: makePassengerSpec([47, 19, 22], {
    yBot: 0.16, yBelt: 0.48, yRoof: 0.82,
    trunkX: -0.90, roofBackX: -0.72, windX: 0.26, hoodX: 0.48,
    roofWFrac: 0.78, noseDrop: 0.80, lidarDome: true,
  }),
  van: {
    sizeCells: [60, 26, 21],
    lamps: { head: [[120, 34, -30], [120, 34, 30]], tail: [[-120, 36, -32], [-120, 36, 32]] },
    build(mb, detailed) {
      const hl = 120, hw = 42, yBot = 16, yBelt = 52, yRoof = 102
      mb.addLoftedBody([
        [-hl, yBot, yBelt, yRoof, hw * 0.94, hw, hw * 0.88, 0],
        [hl * 0.56, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.88, 1],
        [hl * 0.76, yBot, yBelt, yBelt + 8, hw * 0.95, hw, hw * 0.90, 0],
        [hl, yBot + 2, yBelt * 0.82, yBelt * 0.86, hw * 0.88, hw * 0.92, hw * 0.84, 0],
      ], detailed ? 6 : 3, detailed ? 3 : 1)
      addCarLampsAndBumpers(mb, hl, hw, yBot, yBelt, detailed)
    },
  },
  truck: {
    sizeCells: [80, 35, 25],
    lamps: { head: [[160, 36, -36], [160, 36, 36]], tail: [[-160, 36, -38], [-160, 36, 38]] },
    build(mb, detailed) {
      const hl = 160, hw = 50
      // Cargo box
      mb.addBox(-hl, hl * 0.44, 34, 138, -hw, hw, UV_CREAM, { bottom: UV_TRIM })
      // Chassis rails
      mb.addBox(-hl + 6, hl - 6, 16, 34, -hw * 0.65, hw * 0.65, UV_TRIM)
      // Cab
      mb.addLoftedBody([
        [hl * 0.46, 20, 62, 114, hw * 0.88, hw * 0.92, hw * 0.84, 1],
        [hl * 0.78, 20, 62, 110, hw * 0.88, hw * 0.92, hw * 0.84, 1],
        [hl * 0.86, 20, 56, 62, hw * 0.86, hw * 0.90, hw * 0.84, 0],
        [hl, 22, 50, 54, hw * 0.82, hw * 0.86, hw * 0.80, 0],
      ], detailed ? 5 : 3, detailed ? 2 : 1)
      addCarLampsAndBumpers(mb, hl, hw * 0.9, 20, 54, detailed)
    },
  },
  bus: {
    sizeCells: [122, 33, 26],
    lamps: { head: [[244, 24, -36], [244, 24, 36]], tail: [[-244, 28, -36], [-244, 28, 36]] },
    build(mb, detailed) {
      const hl = 244, hw = 52, yBot = 14, yBelt = 46, yRoof = 120
      mb.addLoftedBody([
        [-hl, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.94, 1],
        [-hl * 0.92, yBot, yBelt, yRoof, hw * 0.98, hw, hw * 0.95, 1],
        [hl * 0.92, yBot, yBelt, yRoof, hw * 0.98, hw, hw * 0.95, 1],
        [hl, yBot, yBelt, yRoof - 4, hw * 0.94, hw * 0.98, hw * 0.92, 1],
      ], detailed ? 6 : 3, detailed ? 3 : 1, UV_CREAM, UV_PAINT)
      // Roof HVAC unit
      mb.addBox(-hl * 0.4, hl * 0.4, yRoof, yRoof + 11, -hw * 0.6, hw * 0.6, UV_CREAM)
      addCarLampsAndBumpers(mb, hl, hw, yBot, yBelt, detailed)
      // Integrated transit wheels (bus has no motor/wheels.ts)
      const segs = detailed ? 12 : 6
      for (const wx of [-hl + 104, hl - 144]) {
        mb.addWheelZ(wx, 20, -hw, -hw + 12, 20, segs, UV_TYRE)
        mb.addWheelZ(wx, 20, hw - 12, hw, 20, segs, UV_TYRE)
      }
    },
  },
  trolley: {
    sizeCells: [122, 46, 26],
    lamps: { head: [[244, 24, -36], [244, 24, 36]], tail: [[-244, 28, -36], [-244, 28, 36]] },
    build(mb, detailed) {
      ARCHETYPE_SPECS.bus.build(mb, detailed)
      // Trolley roof frame & dual overhead poles
      mb.addBox(-30, 50, 128, 136, -28, 28, UV_TRIM)
      mb.addBox(-190, 30, 136, 182, -18, -15, UV_TRIM)
      mb.addBox(-190, 30, 136, 182, 15, 18, UV_TRIM)
    },
  },
  streetcar: {
    sizeCells: [142, 39, 27],
    lamps: { head: [[284, 44, 0]], tail: [[-284, 44, 0]] },
    build(mb, detailed) {
      const hl = 284, hw = 54, yBot = 28, yBelt = 64, yRoof = 124
      mb.addLoftedBody([
        [-hl, yBot + 4, yBelt, yRoof - 6, hw * 0.72, hw * 0.80, hw * 0.74, 1],
        [-hl * 0.86, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.92, 1],
        [hl * 0.86, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.92, 1],
        [hl, yBot + 4, yBelt, yRoof - 6, hw * 0.72, hw * 0.80, hw * 0.74, 1],
      ], detailed ? 6 : 3, detailed ? 3 : 1, UV_CREAM, UV_PAINT)
      // Central headlamp & pole
      mb.addBox(hl - 2, hl + 2, 38, 52, -7, 7, UV_HEADLIGHT)
      mb.addBox(-110, 110, yRoof + 2, yRoof + 30, -2, 2, UV_TRIM)
      const segs = detailed ? 10 : 6
      for (const wx of [-hl + 120, hl - 120]) {
        mb.addWheelZ(wx - 28, 14, -hw * 0.82, -hw * 0.68, 14, segs, UV_TYRE)
        mb.addWheelZ(wx + 28, 14, -hw * 0.82, -hw * 0.68, 14, segs, UV_TYRE)
        mb.addWheelZ(wx - 28, 14, hw * 0.68, hw * 0.82, 14, segs, UV_TYRE)
        mb.addWheelZ(wx + 28, 14, hw * 0.68, hw * 0.82, 14, segs, UV_TYRE)
      }
    },
  },
  'cable-car': {
    sizeCells: [83, 33, 24],
    lamps: { head: [[166, 40, 0]], tail: [[-166, 40, 0]] },
    build(mb, detailed) {
      const hl = 166, hw = 48, yBot = 22, yBelt = 56, yRoof = 114
      mb.addLoftedBody([
        [-hl, yBot, yBelt, yRoof, hw * 0.90, hw * 0.96, hw * 0.92, 1],
        [-hl * 0.68, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.94, 1],
        [hl * 0.68, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.94, 1],
        [hl, yBot, yBelt, yRoof, hw * 0.90, hw * 0.96, hw * 0.92, 1],
      ], detailed ? 6 : 3, detailed ? 2 : 1, UV_CREAM, UV_PAINT)
      // Clerestory roof
      mb.addBox(-hl * 0.72, hl * 0.72, yRoof, yRoof + 16, -hw * 0.56, hw * 0.56, UV_CREAM)
      mb.addBox(hl - 2, hl + 2, 34, 46, -6, 6, UV_HEADLIGHT)
      const segs = detailed ? 10 : 6
      for (const wx of [-68, 68]) {
        mb.addWheelZ(wx, 12, -hw * 0.80, -hw * 0.66, 12, segs, UV_TYRE)
        mb.addWheelZ(wx, 12, hw * 0.66, hw * 0.80, 12, segs, UV_TYRE)
      }
    },
  },
}

const geometryCache = new Map<FleetArchetypeId, FleetArchetypeGeometry>()

/** Builds (and caches) the CPU LOD2 + LOD3 polygon geometry for one archetype. */
export function buildFleetArchetypeGeometry(id: FleetArchetypeId): FleetArchetypeGeometry {
  const hit = geometryCache.get(id)
  if (hit) return hit
  const spec = ARCHETYPE_SPECS[id]

  const mb2 = new MeshBuilder()
  spec.build(mb2, true)
  mb2.smoothNormals()

  const mb3 = new MeshBuilder()
  spec.build(mb3, false)
  mb3.smoothNormals()

  const v2 = mb2.vertexCount(), i2 = mb2.idx.length
  const v3 = mb3.vertexCount(), i3 = mb3.idx.length
  const totalV = v2 + v3
  const totalI = i2 + i3
  const vertices = new Float32Array(totalV * VERTEX_FLOATS)
  const frames = new Float32Array(totalV * 9) // Zero tangent frames => shader uses smooth vertex normals
  const indices = new Uint32Array(totalI)

  const writeMesh = (mb: MeshBuilder, vBase: number, iBase: number) => {
    const vc = mb.vertexCount()
    for (let k = 0; k < vc; k++) {
      const o = (vBase + k) * VERTEX_FLOATS
      vertices[o] = mb.pos[k * 3]
      vertices[o + 1] = mb.pos[k * 3 + 1]
      vertices[o + 2] = mb.pos[k * 3 + 2]
      vertices[o + 3] = mb.nrm[k * 3]
      vertices[o + 4] = mb.nrm[k * 3 + 1]
      vertices[o + 5] = mb.nrm[k * 3 + 2]
      vertices[o + 6] = mb.uv[k * 2]
      vertices[o + 7] = mb.uv[k * 2 + 1]
      vertices[o + 8] = 0 // part kind = paint (0)
    }
    for (let k = 0; k < mb.idx.length; k++) {
      indices[iBase + k] = mb.idx[k] + vBase
    }
  }
  writeMesh(mb2, 0, 0)
  writeMesh(mb3, v2, i2)

  const built: FleetArchetypeGeometry = {
    id,
    sizeCells: spec.sizeCells,
    lengthMm: spec.sizeCells[0] * 100,
    lamps: spec.lamps,
    vertices,
    frames,
    indices,
    lod2: { baseVertex: 0, vertexCount: v2, firstIndex: 0, indexCount: i2, triangles: i2 / 3 },
    lod3: { baseVertex: v2, vertexCount: v3, firstIndex: i2, indexCount: i3, triangles: i3 / 3 },
    totalTriangles: (i2 + i3) / 3,
  }
  geometryCache.set(id, built)
  return built
}

export interface FleetLod2GpuPack {
  readonly slots: Map<FleetArchetypeId, { readonly loaded: HuskLoaded; readonly gpuBytes: number; readonly triangles: number }>
  readonly sharedTextures: GPUTexture[]
  readonly totalGpuBytes: number
  readonly totalTriangles: number
  readonly uploadMs: number
  /** Destroys all shared textures and per-archetype vertex/frame/index GPU buffers (#1613). */
  destroy(): void
}

/**
 * Uploads the entire preloaded LOD2/LOD3 polygon fleet onto `device` as lightweight `HuskLoaded` slots
 * sharing a single 64x64 RGBA8 material atlas (~1.2-2.0 MB total GPU memory, < 5 ms upload).
 */
export function uploadFleetLod2(
  device: GPUDevice,
  gpu: ReturnType<typeof createHuskGpu>,
  archetypes: readonly FleetArchetypeId[] = FLEET_ARCHETYPES,
): FleetLod2GpuPack {
  const t0 = performance.now()
  const atlas = createSharedAtlasData()
  const mkTex = (label: string, format: GPUTextureFormat, data: Uint8Array<ArrayBuffer>) => {
    const tex = device.createTexture({
      label,
      size: [atlas.w, atlas.h],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: atlas.w * 4 }, [atlas.w, atlas.h])
    return tex
  }
  const colourTex = mkTex('fleet-lod2-colour', 'rgba8unorm-srgb', atlas.colour)
  const maskTex = mkTex('fleet-lod2-mask', 'rgba8unorm', atlas.mask)
  const matTex = mkTex('fleet-lod2-material', 'rgba8unorm', atlas.material)
  const sharedTextures = [colourTex, maskTex, matTex]
  const sharedTexBytes = sharedTextures.length * atlas.w * atlas.h * 4

  const sharedSet: HuskTextureSet = {
    colour: colourTex.createView(),
    normal: gpu.flatView,
    mask: maskTex.createView(),
    material: matTex.createView(),
    version: 1,
  }

  const slots = new Map<FleetArchetypeId, { readonly loaded: HuskLoaded; readonly gpuBytes: number; readonly triangles: number }>()
  let totalGpuBytes = sharedTexBytes
  let totalTriangles = 0

  for (let i = 0; i < archetypes.length; i++) {
    const id = archetypes[i]
    const geom = buildFleetArchetypeGeometry(id)
    const vBytes = geom.vertices.byteLength
    const fBytes = geom.frames.byteLength
    const iBytes = geom.indices.byteLength
    const vertex = device.createBuffer({ label: `fleet-lod2-v-${id}`, size: vBytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    const frame = device.createBuffer({ label: `fleet-lod2-f-${id}`, size: fBytes, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    const index = device.createBuffer({ label: `fleet-lod2-i-${id}`, size: iBytes, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
    device.queue.writeBuffer(vertex, 0, geom.vertices.buffer, geom.vertices.byteOffset, vBytes)
    device.queue.writeBuffer(frame, 0, geom.frames.buffer, geom.frames.byteOffset, fBytes)
    device.queue.writeBuffer(index, 0, geom.indices.buffer, geom.indices.byteOffset, iBytes)

    const draw2: HuskDraw = {
      glass: false,
      firstIndex: geom.lod2.firstIndex,
      indexCount: geom.lod2.indexCount,
      set: sharedSet,
      tint: null,
      groups: [null, null],
      groupVersion: [-1, -1],
    }
    const draw3: HuskDraw = {
      glass: false,
      firstIndex: geom.lod3.firstIndex,
      indexCount: geom.lod3.indexCount,
      set: sharedSet,
      tint: null,
      groups: [null, null],
      groupVersion: [-1, -1],
    }
    const levels: HuskLevelGpu[] = [
      { level: 2, triangles: geom.lod2.triangles, draws: [draw2] },
      { level: 3, triangles: geom.lod3.triangles, draws: [draw3] },
    ]
    const levelRanges: HuskLevelRange[] = [
      { level: 2, baseVertex: geom.lod2.baseVertex, vertexCount: geom.lod2.vertexCount, firstIndex: geom.lod2.firstIndex, indexCount: geom.lod2.indexCount },
      { level: 3, baseVertex: geom.lod3.baseVertex, vertexCount: geom.lod3.vertexCount, firstIndex: geom.lod3.firstIndex, indexCount: geom.lod3.indexCount },
    ]
    const header: HuskHeader = {
      parts: [{
        name: 'outside',
        kind: 'paint',
        vertexCount: geom.lod2.vertexCount,
        indexCount: geom.lod2.indexCount,
        triangles: geom.lod2.triangles,
        colour: null,
        normal: null,
        frame: false,
        tint: null,
      }],
      wheels: [],
      lengthMm: geom.lengthMm,
      lamps: geom.lamps,
    }
    // Mean linear luminance of the neutral grey paint tile (200/255 sRGB -> ~0.58 linear).
    const loaded: HuskLoaded = {
      vertex,
      frame,
      index,
      textures: [],
      draws: [draw2],
      levels,
      levelRanges,
      header,
      paintRefLum: 0.58,
    }
    const gpuBytes = vBytes + fBytes + iBytes
    totalGpuBytes += gpuBytes
    totalTriangles += geom.totalTriangles
    slots.set(id, { loaded, gpuBytes, triangles: geom.totalTriangles })
  }

  return {
    slots,
    sharedTextures,
    totalGpuBytes,
    totalTriangles,
    uploadMs: Math.max(0, performance.now() - t0),
    destroy() {
      for (const s of slots.values()) {
        s.loaded.vertex.destroy()
        s.loaded.frame.destroy()
        s.loaded.index.destroy()
      }
      slots.clear()
      for (const t of sharedTextures) t.destroy()
      sharedTextures.length = 0
    },
  }
}
