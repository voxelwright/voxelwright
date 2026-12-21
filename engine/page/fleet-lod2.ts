// Preloaded LOD2/LOD3 polygon fleet for all vehicle archetypes (#1612):
// Ensures zero voxel cars ever render on phone or desktop — from frame 0, while HSK1/HMS1 packs
// stream in, and under phone memory pressure when high-LOD packs demote back to LOD2.
//
// Each archetype builds clean, smooth-shaded multi-part polygon geometry in canonical HSK1 fine-cell
// coordinates (`HUSK_UNIT = 0.25` world cells = 2.5 cm, +x forward, +y up with y = 0 at tyre bottom,
// +z right, centred in x/z) at two levels:
//   - LOD2 (308–1,624 triangles): lofted body with tumblehome, glass split by painted A/C pillars and
//     gloss-black B-pillars, transit windscreens, wheel-arch liners, mirrors, handles, and shaped lamps.
//   - LOD3 (144–452 triangles): lightweight distant silhouette with the same lamps and glass layout.
//
// What a person reads at passing distance (#1679, #1645): lamps are small lit emitters (a running strip, a
// projector, a tail bar with a return) inside unlit housings, every lit face looks straight out of an end, and
// each street model maps to an archetype with its silhouette (the angular pickup is its own wedge).
//
// All 13 archetypes share one 64x64 RGBA8 atlas of 4x4 flat material tiles (48 KB for its three maps), keeping
// the whole preloaded fleet around ~3.6 MB of GPU memory (inside the 4 MB ceiling).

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
  'pickup',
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
  if (norm.includes('polygon') || norm.includes('pickup')) return 'pickup'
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

/** Dielectric clearcoat finish matching the baked `outside.material` texels of shipped HSK1 packs (`rough=0.35, metal=0, coat=0.99`, #1645). */
const FACTORY_CLEARCOAT: NonNullable<HuskPaintOverride['finish']> = Object.freeze({
  roughness: 0.35,
  metallic: 0.0,
  clearcoat: 0.99,
  flake: 0.0,
})

/**
 * Mean linear baked body-paint RGB for each shipped HSK1 factory car (measured over `paintMask >= 0.63` texels).
 * Factory car JSONs share a placeholder coarse palette (`2444`), so `paint < 0` on the fallback fleet uses the
 * real baked factory colour & clearcoat instead of snapping from dark metallic grey at the full-pack handoff (#1645).
 */
export const FACTORY_BASE_PAINT: Readonly<Record<string, readonly [number, number, number]>> = Object.freeze({
  saloon: [0.354, 0.048, 0.058],
  paymo: [0.428, 0.452, 0.467],
  suv: [0.319, 0.335, 0.344],
  steiner: [0.408, 0.411, 0.426],
  pious: [0.286, 0.294, 0.303],
  rove: [0.276, 0.278, 0.280],
  polygon: [0.335, 0.333, 0.335],
  furia: [0.329, 0.336, 0.351],
  adler: [0.406, 0.415, 0.432],
  hoshi_wrt: [0.108, 0.185, 0.401],
  caliber_hawk: [0.299, 0.308, 0.328],
  jager_t_pose: [0.540, 0.563, 0.600],
  coupe: [0.391, 0.120, 0.119],
  toro_furia_60: [0.606, 0.182, 0.050],
  valor_duelist: [0.715, 0.397, 0.057],
})

/** Linear luminance of the fleet atlas's neutral paint tile (200/255 sRGB): the `srcLum` every fallback paint texel has. */
export const FLEET_PAINT_TILE_LUM = 0.578

/**
 * Fleet-only brightness gain over `FACTORY_BASE_PAINT`, for the models whose factory fallback door did not match the
 * full pack in matched captures (#1645 C3a). Sent as `refLuminance` (the shader paints `color * tileLum / refLuminance`),
 * so `.color` stays the baked value that garage and finish-only resprays read. The shader caps the gain at 1.35 and
 * `writeCarPaintRec` caps `refLuminance` at 1, so the lowest gain possible is `FLEET_PAINT_TILE_LUM`.
 */
export const FLEET_FACTORY_GAIN: Readonly<Record<string, number>> = Object.freeze({
  suv: FLEET_PAINT_TILE_LUM,
  polygon: 1.35,
})

/**
 * Extracts a linear RGB `HuskPaintOverride` for a street car from its model record + paint variant index.
 * Uses measured factory linear RGB + dielectric clearcoat when no variant is active (`paint < 0`), matching the
 * detailed HSK1 pack across the LOD handoff (#1645).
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
  const variant = paint >= 0 && model.variants && paint < model.variants.length ? model.variants[paint] : null
  if (!variant && model.id) {
    const id = model.id.toLowerCase().trim()
    const factoryRgb = FACTORY_BASE_PAINT[id]
    const gain = FLEET_FACTORY_GAIN[id]
    if (factoryRgb) return { color: factoryRgb, weight: 1, finish: FACTORY_CLEARCOAT, ...(gain && paint < 0 ? { refLuminance: FLEET_PAINT_TILE_LUM / gain } : {}) }
  }
  const body = model.body
  if (!body) return null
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

// ── Shared 4x4 UV tile atlas (64x64 RGBA8) ───────────────────────────────────
// Each 16x16 tile is one flat material; geometry samples tile centres so bilinear filtering never bleeds.
const tileUv = (tx: number, ty: number): readonly [number, number] => [(tx + 0.5) / 4, (ty + 0.5) / 4]
const UV_PAINT = tileUv(0, 0)
const UV_GLASS = tileUv(1, 0)
const UV_TRIM = tileUv(2, 0)
const UV_CHROME = tileUv(3, 0)
const UV_HEADLIGHT = tileUv(0, 1)
const UV_TAILLIGHT = tileUv(1, 1)
const UV_CREAM = tileUv(2, 1)
const UV_TYRE = tileUv(3, 1)
/** Unlit head lamp housing: smoked clear lens over a chrome reflector (never emissive, #1679). */
const UV_LAMP_HOUSING = tileUv(0, 2)
/** Unlit tail lamp lens: deep red, retro-reflective (never emissive). */
const UV_TAIL_LENS = tileUv(1, 2)
/** Gloss black seals, B-pillars and window surrounds that outline the glass. */
const UV_SEAL = tileUv(2, 2)
/** Matte wheel-arch liner. */
const UV_ARCH = tileUv(3, 2)
/** Amber side marker / indicator lens. */
const UV_AMBER = tileUv(0, 3)

/** Atlas UV tiles exported for focused geometry checks (`kits/test/zero-voxel-cars.mjs`). */
export const FLEET_UV = {
  paint: UV_PAINT, glass: UV_GLASS, trim: UV_TRIM, chrome: UV_CHROME, headlight: UV_HEADLIGHT, taillight: UV_TAILLIGHT,
  cream: UV_CREAM, tyre: UV_TYRE, lampHousing: UV_LAMP_HOUSING, tailLens: UV_TAIL_LENS, seal: UV_SEAL, arch: UV_ARCH, amber: UV_AMBER,
} as const

function fillAtlasTile(buf: Uint8Array, w: number, h: number, tx: number, ty: number, r: number, g: number, b: number, a: number) {
  const x0 = tx * (w >> 2), x1 = (tx + 1) * (w >> 2)
  const y0 = ty * (h >> 2), y1 = (ty + 1) * (h >> 2)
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
  // Each tile: colour (sRGB), mask (R glass, G head lamp, B tail lamp, A reflector stored inverted), material (R paintMask, G rough, B metal, A coat).
  const tile = (tx: number, ty: number, c: readonly number[], m: readonly number[], mat: readonly number[]) => {
    fillAtlasTile(colour, w, h, tx, ty, c[0], c[1], c[2], 255)
    fillAtlasTile(mask, w, h, tx, ty, m[0], m[1], m[2], m[3])
    fillAtlasTile(material, w, h, tx, ty, mat[0], mat[1], mat[2], mat[3])
  }
  tile(0, 0, [200, 200, 200], [0, 0, 0, 255], [255, 89, 0, 255]) // body paint (recoloured per instance; matches HUSK_MATERIAL_FALLBACK_RGBA)
  tile(1, 0, [14, 17, 22], [255, 0, 0, 255], [0, 14, 0, 255]) // tinted automotive glass
  tile(2, 0, [32, 34, 38], [0, 0, 0, 255], [0, 210, 18, 0]) // matte trim / grille / bumpers
  tile(3, 0, [215, 220, 228], [0, 0, 0, 255], [0, 46, 235, 180]) // chrome
  tile(0, 1, [240, 244, 255], [0, 255, 0, 255], [0, 24, 0, 255]) // head lamp emitter (DRL, projector)
  tile(1, 1, [185, 20, 20], [0, 0, 255, 0], [0, 28, 0, 255]) // tail lamp emitter
  tile(2, 1, [236, 232, 220], [0, 0, 0, 255], [0, 74, 0, 160]) // transit cream band
  tile(3, 1, [28, 28, 30], [0, 0, 0, 255], [0, 232, 0, 0]) // tyre rubber
  tile(0, 2, [58, 62, 70], [0, 0, 0, 255], [0, 30, 150, 255]) // head lamp housing: smoked lens over reflector
  tile(1, 2, [72, 8, 10], [0, 0, 0, 0], [0, 26, 0, 255]) // tail lens, unlit, retro-reflective
  tile(2, 2, [9, 9, 11], [0, 0, 0, 255], [0, 44, 0, 210]) // gloss black seals and pillars
  tile(3, 2, [7, 7, 8], [0, 0, 0, 255], [0, 245, 0, 0]) // wheel-arch liner
  tile(0, 3, [196, 104, 12], [0, 0, 0, 0], [0, 30, 0, 255]) // amber marker lens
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

  /** Adds one flat triangle, wound so its face normal points along `hint` (outside). */
  addTriFacing(a: readonly number[], b: readonly number[], c: readonly number[], hint: readonly number[], uv: readonly [number, number]) {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2]
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2]
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
    let p1 = b, p2 = c
    if (nx * hint[0] + ny * hint[1] + nz * hint[2] < 0) { p1 = c; p2 = b; nx = -nx; ny = -ny; nz = -nz }
    const i0 = this.addVert(a[0], a[1], a[2], nx, ny, nz, uv[0], uv[1])
    const i1 = this.addVert(p1[0], p1[1], p1[2], nx, ny, nz, uv[0], uv[1])
    const i2 = this.addVert(p2[0], p2[1], p2[2], nx, ny, nz, uv[0], uv[1])
    this.idx.push(i0, i1, i2)
  }

  /** Fans a convex polygon (points in order) from its centroid, facing `hint`. */
  addFan(pts: readonly (readonly number[])[], hint: readonly number[], uv: readonly [number, number]) {
    let cx = 0, cy = 0, cz = 0
    for (const p of pts) { cx += p[0]; cy += p[1]; cz += p[2] }
    const c = [cx / pts.length, cy / pts.length, cz / pts.length]
    for (let i = 0; i < pts.length; i++) this.addTriFacing(c, pts[i], pts[(i + 1) % pts.length], hint, uv)
  }

  /**
   * Lofts a smooth closed cross-section ring across `stations` along X (from rear `-x` to front `+x`).
   * Each station defines `[x, yBot, yBelt, yTop, halfWBot, halfWBelt, halfWTop, greenhouse]`.
   * Glass follows real glazing (#1679): side windows only where both stations are greenhouse, the windscreen and
   * backlight only across the roof crown where the greenhouse starts or ends on a raked roof line (so A and C pillars
   * stay painted and a flat roof never turns to glass), gloss
   * black B-pillars at `opts.pillars`, and glass in an end cap above the belt when its end station is greenhouse.
   */
  addLoftedBody(
    stations: readonly (readonly [x: number, yBot: number, yBelt: number, yTop: number, wBot: number, wBelt: number, wTop: number, glass: number])[],
    profileSteps: number,
    longSubdivs: number,
    upperUv: readonly [number, number] = UV_PAINT,
    lowerUv: readonly [number, number] = UV_PAINT,
    opts: { readonly crown?: number; readonly pillars?: readonly number[]; readonly pillarW?: number; readonly linear?: boolean; readonly wells?: { axles: number[]; radius: number }; readonly archTrim?: boolean } = {},
  ) {
    // [x, yBot, yBelt, yTop, wBot, wBelt, wTop, glass, pillar, glazed crown (both for the segment starting here)]
    type St = [number, number, number, number, number, number, number, number, number, number]
    const dense: St[] = []
    for (let i = 0; i < stations.length; i++) {
      const a = stations[i]
      // Decide from the authored slope before smoothing or inserting pillars.
      const next = stations[i + 1]
      const screen = next && a[7] !== next[7] && Math.abs(a[3] - next[3]) > 2 ? 1 : 0
      dense.push([a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], 0, screen])
      if (i + 1 < stations.length && longSubdivs > 1) {
        const b = stations[i + 1]
        for (let s = 1; s < longSubdivs; s++) {
          const t = s / longSubdivs
          const sm = opts.linear ? t : t * t * (3 - 2 * t)
          dense.push([
            a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * sm,
            a[2] + (b[2] - a[2]) * sm,
            a[3] + (b[3] - a[3]) * sm,
            a[4] + (b[4] - a[4]) * sm,
            a[5] + (b[5] - a[5]) * sm,
            a[6] + (b[6] - a[6]) * sm,
            a[7] > 0.5 && b[7] > 0.5 ? 1 : 0,
            0, screen,
          ])
        }
      }
    }
    // Interpolate the profile without changing the material of the roof segment.
    const insert = (x: number) => {
      const k = dense.findIndex((d, j) => j + 1 < dense.length && d[0] < x && dense[j + 1][0] > x)
      if (k < 0) return
      const a = dense[k], b = dense[k + 1]
      const t = (x - a[0]) / (b[0] - a[0])
      if (t < 0.0001 || t > 0.9999) return
      const st: St = [x, 0, 0, 0, 0, 0, 0, a[7] && b[7] ? 1 : 0, a[8], a[9]]
      for (let q = 1; q < 7; q++) st[q] = a[q] + (b[q] - a[q]) * t
      dense.splice(k + 1, 0, st)
    }
    const pw = opts.pillarW ?? 3
    for (const px of opts.pillars ?? []) {
      insert(px - pw / 2)
      insert(px + pw / 2)
      for (const st of dense) if (st[0] >= px - pw / 2 && st[0] < px + pw / 2) st[8] = 1
    }
    // Cut actual wheel openings. Flat decals on an uncut flank hide the upper half of each live wheel.
    const wells = opts.wells
    if (wells) {
      const rx = wells.radius * 1.36
      const steps = longSubdivs > 1 ? 6 : 4
      for (const ax of wells.axles) {
        for (let k = 0; k <= steps; k++) insert(ax + rx * Math.cos(k * Math.PI / steps))
      }
    }
    const sill = dense.map(st => st[1])
    if (wells) for (const st of dense) {
      for (const ax of wells.axles) {
        const dx = (st[0] - ax) / (wells.radius * 1.36)
        if (Math.abs(dx) >= 1 - 1e-6) continue
        const top = Math.min(st[2] - 0.5, wells.radius * 2.24)
        st[1] += (top - st[1]) * Math.sqrt(1 - dx * dx)
      }
    }

    const crownSteps = Math.max(2, profileSteps)
    const sideSteps = Math.max(1, Math.floor(profileSteps / 2))
    const crownFrac = opts.crown ?? 0.12
    type Zone = 'lower' | 'side' | 'crown'
    const ringOf = (st: St): { y: number; z: number; zone: Zone }[] => {
      const [, yBot, yBelt, yTop, wBot, wBelt, wTop] = st
      const pts: { y: number; z: number; zone: Zone }[] = []
      for (let i = 0; i <= sideSteps; i++) {
        const t = i / sideSteps
        const bulge = Math.sin(t * Math.PI) * 0.04 * wBelt
        pts.push({ y: yBot + (yBelt - yBot) * t, z: -(wBot + (wBelt - wBot) * t + bulge), zone: 'lower' })
      }
      for (let i = 1; i <= sideSteps; i++) {
        const t = i / sideSteps
        pts.push({ y: yBelt + (yTop - yBelt) * t, z: -(wBelt + (wTop - wBelt) * t), zone: 'side' })
      }
      const crownRise = (yTop - yBelt) * crownFrac
      for (let i = 1; i < crownSteps; i++) {
        const t = i / crownSteps
        const ang = (t - 0.5) * Math.PI
        pts.push({ y: yTop + Math.cos(ang) * crownRise, z: Math.sin(ang) * wTop, zone: 'crown' })
      }
      for (let i = 0; i < sideSteps; i++) {
        const t = i / sideSteps
        pts.push({ y: yTop + (yBelt - yTop) * t, z: wTop + (wBelt - wTop) * t, zone: 'side' })
      }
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

    for (let i = 0; i < nSt - 1; i++) {
      const x0 = dense[i][0], x1 = dense[i + 1][0]
      const g0 = dense[i][7] > 0.5, g1 = dense[i + 1][7] > 0.5
      const pillar = dense[i][8] > 0.5 && g0 && g1
      const r0 = rings[i], r1 = rings[i + 1]
      for (let j = 0; j < nRing - 1; j++) {
        const a0 = r0[j], a1 = r0[j + 1]
        const b0 = r1[j], b1 = r1[j + 1]
        let uv: readonly [number, number]
        if (a0.zone === 'lower' && a1.zone === 'lower') uv = lowerUv
        else if (a0.zone === 'crown' || a1.zone === 'crown') uv = dense[i][9] ? UV_GLASS : upperUv
        else uv = pillar ? UV_SEAL : g0 && g1 ? UV_GLASS : upperUv
        this.addQuad([x0, a0.y, a0.z], [x0, a1.y, a1.z], [x1, b1.y, b1.z], [x1, b0.y, b0.z], uv)
      }
      const bl0 = r0[0], br0 = r0[nRing - 1]
      const bl1 = r1[0], br1 = r1[nRing - 1]
      const recess = bl0.y > sill[i] || bl1.y > sill[i + 1]
      const floor = (x: number, p: { y: number; z: number }, y: number) => [x, y, p.z * 0.55] as const
      if (recess) {
        for (const [a, b] of [[bl0, bl1], [br0, br1]]) {
          const side = [0, 0, Math.sign(a.z)]
          const l = floor(x0, a, a.y), r = floor(x1, b, b.y)
          this.addTriFacing([x0, a.y, a.z], [x1, b.y, b.z], r, [0, -1, 0], UV_ARCH)
          this.addTriFacing([x0, a.y, a.z], r, l, [0, -1, 0], UV_ARCH)
          if (b.y > sill[i + 1]) this.addTriFacing(l, r, floor(x1, b, sill[i + 1]), side, UV_ARCH)
          if (a.y > sill[i]) this.addTriFacing(l, floor(x1, b, sill[i + 1]), floor(x0, a, sill[i]), side, UV_ARCH)
        }
        this.addQuad(floor(x0, br0, sill[i]), floor(x0, bl0, sill[i]), floor(x1, bl1, sill[i + 1]), floor(x1, br1, sill[i + 1]), UV_TRIM)
        // A dark strip on the flank along the cut edge, just proud of the panel and never down into the opening.
        if (opts.archTrim) for (const [rim, up, side] of [[0, 1, -1], [nRing - 1, nRing - 2, 1]]) {
          const edge = (ring: typeof r0, x: number) => {
            const a = ring[rim], b = ring[up]
            const t = Math.min(1, 2.4 / (b.y - a.y))
            return [[x, a.y, a.z + side * 0.3], [x, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t + side * 0.3]]
          }
          const [a0, a1] = edge(r0, x0), [b0, b1] = edge(r1, x1)
          this.addTriFacing(a0, b0, b1, [0, 0, side], UV_TRIM)
          this.addTriFacing(a0, b1, a1, [0, 0, side], UV_TRIM)
        }
      } else {
        this.addQuad([x0, br0.y, br0.z], [x0, bl0.y, bl0.z], [x1, bl1.y, bl1.z], [x1, br1.y, br1.z], UV_TRIM)
      }
    }

    // End caps: lower body fan below the belt, upper fan above it (glass when the end station is greenhouse).
    const capEnd = (stIdx: number, front: boolean) => {
      const st = dense[stIdx]
      const x = st[0]
      const r = rings[stIdx]
      const hint = [front ? 1 : -1, 0, 0]
      const P = (p: { y: number; z: number }) => [x, p.y, p.z]
      const lower: number[][] = []
      for (let j = 0; j <= sideSteps; j++) lower.push(P(r[j]))
      for (let j = nRing - 1 - sideSteps; j < nRing; j++) lower.push(P(r[j]))
      this.addFan(lower, hint, lowerUv)
      const upper: number[][] = []
      for (let j = sideSteps; j <= nRing - 1 - sideSteps; j++) upper.push(P(r[j]))
      this.addFan(upper, hint, st[7] > 0.5 ? UV_GLASS : upperUv)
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

type LampStyle = 'swept' | 'strip' | 'round'

/**
 * A lamp cluster on an end face (#1679): an unlit housing (smoked lens over chrome, or the red tail lens) with only
 * small lit emitters inside it (a daytime-running strip and a projector, or a tail bar with an outer return), so a
 * lamp at night reads as a shaped light, never a glowing rectangle. Every lamp face looks straight out of the end, so
 * no emissive side or top face shows past the body. `zIn`/`zOut` are the cluster's half-width edges (mirrored).
 */
function addLampCluster(
  mb: MeshBuilder,
  x: number,
  front: boolean,
  y0: number,
  y1: number,
  zIn: number,
  zOut: number,
  style: LampStyle,
  detailed: boolean,
) {
  const o = front ? 1 : -1
  const hint = [o, 0, 0]
  const xh = x + o * 0.25, xe = x + o * 0.5
  const h = y1 - y0
  const housing = front ? UV_LAMP_HOUSING : UV_TAIL_LENS
  const lit = front ? UV_HEADLIGHT : UV_TAILLIGHT
  const quad = (xx: number, ya: number, yb: number, za: number, zb: number, uv: readonly [number, number]) =>
    mb.addFan([[xx, ya, za], [xx, ya, zb], [xx, yb, zb], [xx, yb, za]], hint, uv)
  const disc = (yc: number, zc: number, r: number, uv: readonly [number, number], n: number) => {
    const pts: number[][] = []
    for (let k = 0; k < n; k++) { const a = (k / n) * Math.PI * 2; pts.push([xe, yc + Math.sin(a) * r, zc + Math.cos(a) * r]) }
    mb.addFan(pts, hint, uv)
  }
  if (style === 'strip') {
    // One full-width light bar: a thin housing with a thinner lit line inside it.
    quad(xh, y0, y1, -zOut, zOut, housing)
    quad(xe, y0 + h * 0.3, y1 - h * 0.3, -zOut + 0.6, zOut - 0.6, lit)
    return
  }
  for (const s of [-1, 1]) {
    const zi = s * zIn, zo = s * zOut
    if (style === 'round') {
      const r = Math.min(h, Math.abs(zOut - zIn)) * 0.5
      const yc = (y0 + y1) * 0.5, zc = (zi + zo) * 0.5
      const pts: number[][] = []
      const n = detailed ? 10 : 6
      for (let k = 0; k < n; k++) { const a = (k / n) * Math.PI * 2; pts.push([xh, yc + Math.sin(a) * r, zc + Math.cos(a) * r]) }
      mb.addFan(pts, hint, front ? UV_CHROME : UV_TAIL_LENS)
      disc(yc, zc, r * 0.62, lit, n)
      continue
    }
    // Swept: the inner edge sits lower than the outer, like a lamp wrapping up into the wing.
    mb.addFan([[xh, y0 + h * 0.35, zi], [xh, y0, zo], [xh, y1, zo], [xh, y1, zi]], hint, housing)
    const w = zo - zi
    if (front) {
      // Daytime-running strip along the top edge and one projector.
      mb.addFan([[xe, y1 - h * 0.30, zi + w * 0.06], [xe, y1 - h * 0.30, zo - w * 0.06], [xe, y1 - h * 0.1, zo - w * 0.06], [xe, y1 - h * 0.1, zi + w * 0.06]], hint, lit)
      if (detailed) disc(y0 + h * 0.36, zi + w * 0.62, h * 0.2, lit, 8)
    } else {
      // Tail bar plus a return down the outer edge.
      mb.addFan([[xe, y1 - h * 0.34, zi + w * 0.08], [xe, y1 - h * 0.34, zo - w * 0.06], [xe, y1 - h * 0.12, zo - w * 0.06], [xe, y1 - h * 0.12, zi + w * 0.08]], hint, lit)
      if (detailed) mb.addFan([[xe, y0 + h * 0.12, zo - w * 0.24], [xe, y0 + h * 0.12, zo - w * 0.06], [xe, y1 - h * 0.34, zo - w * 0.06], [xe, y1 - h * 0.34, zo - w * 0.24]], hint, lit)
    }
  }
}

/** The lamp style each passenger archetype wears, and the lamp anchor points it reports to the street's lights. */
interface PassengerCfg {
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
  /** B-pillar positions as fractions of the half length (four-door cars). */
  pillars?: readonly number[]
  lamps?: LampStyle
  /** Tyre radius in fine cells. */
  wheelR?: number
  /** Replaces the default six stations (the pickup's straight wedge). */
  stations?: (hl: number, hw: number, H: number) => [number, number, number, number, number, number, number, number][]
  linear?: boolean
  crown?: number
  /** Dark trim strips around the cut wheel arches. */
  archTrim?: boolean
}

function makePassengerSpec(sizeCells: readonly [number, number, number], cfg: PassengerCfg): ArchetypeSpec {
  // Convert 10 cm world cells -> 2.5 cm fine cells (* 4)
  const L = sizeCells[0] * 4, H = sizeCells[1] * 4, W = sizeCells[2] * 4
  const hl = L * 0.5, hw = W * 0.5
  const yBot = H * cfg.yBot
  const yBelt = H * cfg.yBelt
  const yRoof = H * cfg.yRoof
  const wRoof = hw * cfg.roofWFrac
  const stations = cfg.stations ? cfg.stations(hl, hw, H) : [
    [-hl, yBot + 2, yBelt * 0.88, yBelt * 0.92, hw * 0.86, hw * 0.92, hw * 0.84, 0],
    [hl * cfg.trunkX, yBot, yBelt, yBelt + 2, hw * 0.94, hw, hw * 0.92, 0],
    [hl * cfg.roofBackX, yBot, yBelt, yRoof, hw * 0.96, hw, wRoof, 1],
    [hl * cfg.windX, yBot, yBelt, yRoof, hw * 0.96, hw, wRoof, 1],
    [hl * cfg.hoodX, yBot, yBelt * 0.94, yBelt * 0.98, hw * 0.94, hw, hw * 0.90, 0],
    [hl, yBot + 1.5, yBelt * cfg.noseDrop, yBelt * (cfg.noseDrop + 0.04), hw * 0.82, hw * 0.88, hw * 0.78, 0],
  ] as [number, number, number, number, number, number, number, number][]
  const nose = stations[stations.length - 1], tail = stations[0]
  const style = cfg.lamps ?? 'swept'
  // Lamp bands sit in the top of each end face, inside its narrowest width.
  const band = (st: readonly number[], frac: number) => {
    const y1 = st[2] - 0.6
    const y0 = style === 'strip' ? y1 - 2.2 : y1 - Math.max(3, (st[2] - st[1]) * frac)
    const zOut = Math.min(st[4], st[5]) * (style === 'strip' ? 0.9 : 0.86)
    return { y0, y1, zOut, zIn: zOut * 0.5 }
  }
  const head = band(nose, 0.34), rear = band(tail, 0.3)
  const lampZ = style === 'strip' ? head.zOut * 0.7 : (head.zIn + head.zOut) * 0.5
  const tailZ = style === 'strip' ? rear.zOut * 0.7 : (rear.zIn + rear.zOut) * 0.5
  const wheelR = cfg.wheelR ?? H * 0.235
  return {
    sizeCells,
    lamps: {
      head: [[hl, (head.y0 + head.y1) * 0.5, -lampZ], [hl, (head.y0 + head.y1) * 0.5, lampZ]],
      tail: [[-hl, (rear.y0 + rear.y1) * 0.5, -tailZ], [-hl, (rear.y0 + rear.y1) * 0.5, tailZ]],
    },
    build(mb, detailed) {
      mb.addLoftedBody(stations, detailed ? 6 : 3, detailed ? 3 : 1, UV_PAINT, UV_PAINT, {
        wells: { axles: [hl * 0.59, -hl * 0.60], radius: wheelR },
        crown: cfg.crown, linear: cfg.linear, archTrim: cfg.archTrim, pillars: (cfg.pillars ?? []).map((f) => f * hl), pillarW: detailed ? 3.2 : 4,
      })
      addLampCluster(mb, hl, true, head.y0, head.y1, head.zIn, head.zOut, style, detailed)
      addLampCluster(mb, -hl, false, rear.y0, rear.y1, rear.zIn, rear.zOut, style, detailed)
      // Grille / lower intake between the lamps, and the rear plate.
      const gy1 = style === 'strip' ? head.y0 - 3 : head.y0 + (head.y1 - head.y0) * 0.3
      const gz = head.zIn * (style === 'strip' ? 1.1 : 0.85)
      mb.addFan([[hl + 0.25, nose[1] + 2, -gz], [hl + 0.25, nose[1] + 2, gz], [hl + 0.25, gy1, gz], [hl + 0.25, gy1, -gz]], [1, 0, 0], UV_TRIM)
      const py = tail[1] + (rear.y0 - tail[1]) * 0.45
      mb.addFan([[-hl - 0.25, py - 2.4, -6], [-hl - 0.25, py - 2.4, 6], [-hl - 0.25, py + 2.4, 6], [-hl - 0.25, py + 2.4, -6]], [-1, 0, 0], UV_CREAM)
      if (detailed) {
        // Lower splitter & rear diffuser, side skirts, mirrors and door handles.
        mb.addBox(hl - 5, hl + 0.8, nose[1] - 1.0, nose[1] + 2.0, -hw * 0.82, hw * 0.82, UV_TRIM)
        mb.addBox(-hl - 0.8, -hl + 5, tail[1] - 1.0, tail[1] + 2.0, -hw * 0.82, hw * 0.82, UV_TRIM)
        mb.addBox(-hl * 0.4, hl * 0.4, yBot - 0.6, yBot + 1.6, -hw * 1.0, -hw * 0.92, UV_TRIM)
        mb.addBox(-hl * 0.4, hl * 0.4, yBot - 0.6, yBot + 1.6, hw * 0.92, hw * 1.0, UV_TRIM)
        const mx = hl * cfg.windX - 3
        mb.addBox(mx - 2.5, mx + 1.5, yBelt + 1.0, yBelt + 4.0, -hw * 1.12, -hw * 0.96, UV_PAINT)
        mb.addBox(mx - 2.5, mx + 1.5, yBelt + 1.0, yBelt + 4.0, hw * 0.96, hw * 1.12, UV_PAINT)
        const handles = (cfg.pillars ?? []).length > 0 ? [cfg.pillars![0] * hl + 5, cfg.pillars![0] * hl - 22] : [hl * cfg.roofBackX + 8]
        for (const hx of handles) {
          mb.addBox(hx - 2, hx + 2, yBelt - 3.2, yBelt - 2.2, -hw * 1.035, -hw * 0.99, UV_CHROME)
          mb.addBox(hx - 2, hx + 2, yBelt - 3.2, yBelt - 2.2, hw * 0.99, hw * 1.035, UV_CHROME)
        }
      }
      if (cfg.spoiler) {
        mb.addBox(-hl + 2, -hl + 10, yBelt + 5, yBelt + 7.5, -hw * 0.92, hw * 0.92, UV_TRIM)
        mb.addBox(-hl + 4, -hl + 8, yBelt, yBelt + 5.5, -hw * 0.62, -hw * 0.54, UV_TRIM)
        mb.addBox(-hl + 4, -hl + 8, yBelt, yBelt + 5.5, hw * 0.54, hw * 0.62, UV_TRIM)
      }
      if (cfg.lidarDome) {
        mb.addCylinderY(hl * 0.04, yRoof + 1, yRoof + 11, 0, 12, 9.5, detailed ? 12 : 6, UV_CHROME, UV_TRIM)
        mb.addBox(-hl * 0.14, hl * 0.22, yRoof, yRoof + 3.5, -hw * 0.42, hw * 0.42, UV_TRIM)
      }
    },
  }
}

/** Lamps for a transit or utility end face: `count` 2 is a pair of round lamps, 1 a single centre lamp. */
function addTransitLamps(mb: MeshBuilder, hl: number, yC: number, hw: number, count: 1 | 2, detailed: boolean, tailY = yC) {
  if (count === 1) {
    addLampClusterSingle(mb, hl, true, yC, detailed)
    addLampClusterSingle(mb, -hl, false, tailY, detailed)
    return
  }
  addLampCluster(mb, hl, true, yC - 5, yC + 5, hw * 0.6, hw * 0.82, 'round', detailed)
  addLampCluster(mb, -hl, false, tailY - 5, tailY + 5, hw * 0.6, hw * 0.82, 'round', detailed)
}

function addLampClusterSingle(mb: MeshBuilder, x: number, front: boolean, yC: number, detailed: boolean) {
  const o = front ? 1 : -1
  const n = detailed ? 10 : 6
  const ring = (r: number, xx: number) => {
    const pts: number[][] = []
    for (let k = 0; k < n; k++) { const a = (k / n) * Math.PI * 2; pts.push([xx, yC + Math.sin(a) * r, Math.cos(a) * r]) }
    return pts
  }
  mb.addFan(ring(7, x + o * 0.25), [o, 0, 0], front ? UV_CHROME : UV_TAIL_LENS)
  mb.addFan(ring(4.4, x + o * 0.5), [o, 0, 0], front ? UV_HEADLIGHT : UV_TAILLIGHT)
}

const ARCHETYPE_SPECS: Readonly<Record<FleetArchetypeId, ArchetypeSpec>> = {
  saloon: makePassengerSpec([47, 14, 21], {
    yBot: 0.18, yBelt: 0.58, yRoof: 0.98,
    trunkX: -0.78, roofBackX: -0.42, windX: 0.22, hoodX: 0.46,
    roofWFrac: 0.74, noseDrop: 0.76, pillars: [-0.08],
  }),
  suv: makePassengerSpec([47, 16, 22], {
    yBot: 0.20, yBelt: 0.56, yRoof: 0.98,
    trunkX: -0.92, roofBackX: -0.78, windX: 0.26, hoodX: 0.48,
    roofWFrac: 0.80, noseDrop: 0.82, pillars: [-0.04, -0.48], wheelR: 15,
  }),
  hatch: makePassengerSpec([43, 15, 20], {
    yBot: 0.18, yBelt: 0.56, yRoof: 0.98,
    trunkX: -0.92, roofBackX: -0.70, windX: 0.24, hoodX: 0.50,
    roofWFrac: 0.76, noseDrop: 0.78, pillars: [-0.14],
  }),
  coupe: makePassengerSpec([45, 13, 20], {
    yBot: 0.16, yBelt: 0.58, yRoof: 0.98,
    trunkX: -0.82, roofBackX: -0.46, windX: 0.16, hoodX: 0.44,
    roofWFrac: 0.70, noseDrop: 0.72, spoiler: true, pillars: [-0.30],
  }),
  supercar: makePassengerSpec([45, 12, 21], {
    yBot: 0.14, yBelt: 0.56, yRoof: 0.98,
    trunkX: -0.86, roofBackX: -0.36, windX: 0.22, hoodX: 0.54,
    roofWFrac: 0.66, noseDrop: 0.58, spoiler: true,
  }),
  robotaxi: makePassengerSpec([47, 19, 22], {
    yBot: 0.16, yBelt: 0.48, yRoof: 0.82,
    trunkX: -0.90, roofBackX: -0.72, windX: 0.26, hoodX: 0.48,
    roofWFrac: 0.78, noseDrop: 0.80, lidarDome: true, pillars: [-0.12], wheelR: 15,
  }),
  // An angular four-door electric pickup: one straight roof line from a low nose to an apex over the front seats and
  // straight down to the bed, flat flanks, a full-width light bar front and rear.
  pickup: makePassengerSpec([57, 19, 21], {
    yBot: 0.24, yBelt: 0.60, yRoof: 0.98,
    trunkX: -0.40, roofBackX: -0.22, windX: 0.04, hoodX: 0.5,
    roofWFrac: 0.68, noseDrop: 0.9, pillars: [-0.07], lamps: 'strip', wheelR: 17, linear: true, crown: 0.03, archTrim: true,
    stations: (hl, hw, H) => {
      const tail = 0.66 * H, apex = 0.98 * H, apexX = 0.04 * hl
      const sail = (x: number) => tail + (apex - tail) * ((x + hl) / (apexX + hl))
      return [
        [-hl, 0.26 * H, 0.62 * H, tail, hw * 0.92, hw * 0.96, hw * 0.9, 0],
        [-0.40 * hl, 0.24 * H, 0.62 * H, sail(-0.40 * hl), hw * 0.96, hw, hw * 0.82, 0],
        [-0.30 * hl, 0.24 * H, 0.62 * H, sail(-0.30 * hl), hw * 0.96, hw, hw * 0.76, 1],
        [apexX, 0.24 * H, 0.62 * H, apex, hw * 0.96, hw, hw * 0.68, 1],
        [0.52 * hl, 0.24 * H, 0.58 * H, 0.64 * H, hw * 0.95, hw, hw * 0.86, 0],
        [hl, 0.28 * H, 0.54 * H, 0.58 * H, hw * 0.9, hw * 0.94, hw * 0.84, 0],
      ]
    },
  }),
  van: {
    sizeCells: [60, 26, 21],
    lamps: { head: [[120, 34, -30], [120, 34, 30]], tail: [[-120, 36, -32], [-120, 36, 32]] },
    build(mb, detailed) {
      const hl = 120, hw = 42, yBot = 16, yBelt = 52, yRoof = 102
      mb.addLoftedBody([
        [-hl, yBot, yBelt, yRoof, hw * 0.94, hw, hw * 0.88, 0],
        [hl * 0.28, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.88, 1],
        [hl * 0.56, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.88, 1],
        [hl * 0.76, yBot, yBelt, yBelt + 8, hw * 0.95, hw, hw * 0.90, 0],
        [hl, yBot + 2, yBelt * 0.82, yBelt * 0.86, hw * 0.88, hw * 0.92, hw * 0.84, 0],
      ], detailed ? 6 : 3, detailed ? 3 : 1, UV_PAINT, UV_PAINT, { wells: { axles: [hl * 0.66, -hl * 0.6], radius: 15 } })
      addLampCluster(mb, hl, true, 28, yBelt * 0.82 - 0.6, hw * 0.44, hw * 0.8, 'swept', detailed)
      addLampCluster(mb, -hl, false, 32, 46, hw * 0.62, hw * 0.86, 'swept', detailed)
      mb.addFan([[hl + 0.25, yBot + 4, -hw * 0.38], [hl + 0.25, yBot + 4, hw * 0.38], [hl + 0.25, 34, hw * 0.38], [hl + 0.25, 34, -hw * 0.38]], [1, 0, 0], UV_TRIM)
    },
  },
  truck: {
    sizeCells: [80, 35, 25],
    lamps: { head: [[160, 30, -36], [160, 30, 36]], tail: [[-160, 40, -38], [-160, 40, 38]] },
    build(mb, detailed) {
      const hl = 160, hw = 50
      mb.addBox(-hl, hl * 0.44, 34, 138, -hw, hw, UV_CREAM, { bottom: UV_TRIM })
      mb.addBox(-hl + 6, hl - 6, 16, 34, -hw * 0.65, hw * 0.65, UV_TRIM)
      mb.addLoftedBody([
        [hl * 0.46, 20, 62, 114, hw * 0.88, hw * 0.92, hw * 0.84, 1],
        [hl * 0.78, 20, 62, 110, hw * 0.88, hw * 0.92, hw * 0.84, 1],
        [hl * 0.86, 20, 56, 62, hw * 0.86, hw * 0.90, hw * 0.84, 0],
        [hl, 22, 50, 54, hw * 0.82, hw * 0.86, hw * 0.80, 0],
      ], detailed ? 5 : 3, detailed ? 2 : 1)
      addTransitLamps(mb, hl, 30, hw * 0.86, 2, detailed, 40)
      mb.addFan([[hl + 0.25, 24, -hw * 0.4], [hl + 0.25, 24, hw * 0.4], [hl + 0.25, 44, hw * 0.4], [hl + 0.25, 44, -hw * 0.4]], [1, 0, 0], UV_TRIM)
    },
  },
  bus: {
    sizeCells: [122, 33, 26],
    lamps: { head: [[244, 26, -36], [244, 26, 36]], tail: [[-244, 30, -36], [-244, 30, 36]] },
    build(mb, detailed) {
      const hl = 244, hw = 52, yBot = 14, yBelt = 46, yRoof = 120
      mb.addLoftedBody([
        [-hl, yBot, yBelt, yRoof, hw * 0.96, hw, hw * 0.94, 1],
        [-hl * 0.92, yBot, yBelt, yRoof, hw * 0.98, hw, hw * 0.95, 1],
        [hl * 0.92, yBot, yBelt, yRoof, hw * 0.98, hw, hw * 0.95, 1],
        [hl, yBot, yBelt, yRoof - 4, hw * 0.94, hw * 0.98, hw * 0.92, 1],
      ], detailed ? 6 : 3, detailed ? 3 : 1, UV_CREAM, UV_PAINT, { pillars: detailed ? [-150, -90, -30, 30, 90, 150] : [-60, 60], pillarW: 5 })
      mb.addBox(-hl * 0.4, hl * 0.4, yRoof, yRoof + 11, -hw * 0.6, hw * 0.6, UV_CREAM)
      addTransitLamps(mb, hl, 26, hw, 2, detailed)
      const segs = detailed ? 12 : 6
      for (const wx of [-hl + 104, hl - 144]) {
        mb.addWheelZ(wx, 20, -hw, -hw + 12, 20, segs, UV_TYRE)
        mb.addWheelZ(wx, 20, hw - 12, hw, 20, segs, UV_TYRE)
      }
    },
  },
  trolley: {
    sizeCells: [122, 46, 26],
    lamps: { head: [[244, 26, -36], [244, 26, 36]], tail: [[-244, 30, -36], [-244, 30, 36]] },
    build(mb, detailed) {
      ARCHETYPE_SPECS.bus.build(mb, detailed)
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
      ], detailed ? 6 : 3, detailed ? 3 : 1, UV_CREAM, UV_PAINT, { pillars: detailed ? [-180, -100, -20, 60, 140, 220] : [-60, 60], pillarW: 5 })
      addTransitLamps(mb, hl, 44, hw, 1, detailed)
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
      ], detailed ? 6 : 3, detailed ? 2 : 1, UV_CREAM, UV_PAINT, { pillars: detailed ? [-90, -30, 30, 90] : [0], pillarW: 4 })
      mb.addBox(-hl * 0.72, hl * 0.72, yRoof, yRoof + 16, -hw * 0.56, hw * 0.56, UV_CREAM)
      addTransitLamps(mb, hl, 40, hw, 1, detailed)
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
 * sharing a single 64x64 RGBA8 material atlas (~3.6 MB total GPU memory, < 5 ms upload).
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
