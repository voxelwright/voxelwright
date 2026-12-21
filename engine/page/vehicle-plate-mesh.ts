// License plates as geometry (#2326): one opaque batch added to a decoded sculpted-car tier, off the main thread.
// The plate is flat; its lettering, embossing, screws and stickers come from `vehicle-pbr-plate.ts`, which reads the
// `uv` written here as inches on the plate (x right, y down, from the top left corner as a reader sees it).
import type { SculptedCarPlateSpec, SculptedPlateMount, SculptedPlatePanel, Vec3 } from './sculpted-car-manifest.ts'
import { SCULPTED_OPTICAL_ROLE_CODES } from './sculpted-car-manifest.ts'
import type { SculptedDecodedBatch, SculptedDecodedMaterial, SculptedPartRange } from './sculpted-car-decode.ts'

/** A North American plate, and the shape of its rim (inches). */
export const PLATE_WIDTH_IN = 12
export const PLATE_HEIGHT_IN = 6
export const PLATE_CORNER_IN = 0.6
const INCH = 0.0254
/** `ids.z` of every plate vertex. The vertex shader folds them away on a car whose pose says it carries no plate. */
export const PLATE_VERTEX_ROLE = 12
const STRIDE = 44
const MATERIAL_FLOATS = 32
/** Sheet aluminium stands this far in front of its holder. */
const THICKNESS_M = 0.0015
/** The holder reaches this far into the body, so no daylight shows behind a plate on a curved panel. */
const SEAT_M = 0.004
/** A holder wide enough to be seen stands this far behind its plate. */
const HOLDER_STEP_M = 0.003

const PANEL: Readonly<Record<SculptedPlatePanel, readonly [bone: number, partId: number]>> = {
  body: [0, 0],
  front_bumper: [20, 1],
  rear_bumper: [21, 2],
  tailgate: [23, 4],
}

/** The frame of a mounted plate: `right` and `up` as a reader standing in front of it sees them, `out` towards them. */
export function plateFrame(mount: SculptedPlateMount): { readonly right: Vec3; readonly up: Vec3; readonly out: Vec3; readonly scale: number } {
  const s = mount.atMeters[0] < 0 ? -1 : 1
  const lean = (mount.leanDegrees ?? 0) * Math.PI / 180
  const c = Math.cos(lean), k = Math.sin(lean)
  // From behind the car its right side (+z) is on the reader's right; from in front it is on their left.
  return { right: [0, 0, -s], up: [s * k, c, 0], out: [s * c, -k, 0], scale: mount.scale ?? 1 }
}

interface Tier {
  readonly geo: ArrayBuffer
  readonly indices: Uint32Array
  readonly batches: readonly SculptedDecodedBatch[]
}

const row = (albedo: number, rough: number, f0: number, coat: number, coatR: number, role: number, front: number): number[] => [
  albedo, albedo, albedo, 1,
  rough, 0, coat, coatR,
  0, 0, 0, 0,
  f0, 0, 0, 0,
  0, 0, 0, 0,
  0, 0, 0, role,
  0, 0, 0, 0,
  front, 0, 0, 0,
]

/** The three rows every plated car adds to its material table: rear plate, front plate, black holder. */
export function appendPlateMaterials(
  mats: Float32Array,
  materials: readonly SculptedDecodedMaterial[],
): { readonly mats: Float32Array; readonly materials: SculptedDecodedMaterial[]; readonly first: number } {
  const first = mats.length / MATERIAL_FLOATS
  const out = new Float32Array(mats.length + 3 * MATERIAL_FLOATS)
  out.set(mats)
  const role = SCULPTED_OPTICAL_ROLE_CODES.license_plate
  out.set([
    ...row(0.68, 0.36, 0.04, 0.25, 0.22, role, 0),
    ...row(0.68, 0.36, 0.04, 0.25, 0.22, role, 1),
    ...row(0.018, 0.55, 0.04, 0, 0.5, 0, 0),
  ], mats.length)
  const plain = { tex: [-1, -1, -1, -1, -1, -1], glass: false, nearestMeta: false, paint: false, cabin: false }
  return {
    mats: out,
    first,
    materials: [
      ...materials,
      { ...plain, name: 'license plate, rear', opticalRole: role },
      { ...plain, name: 'license plate, front', opticalRole: role },
      { ...plain, name: 'license plate holder', opticalRole: 0 },
    ],
  }
}

/** The plate's outline in inches from its middle, counter-clockwise to its reader, corners rounded by `segments` chords. */
function outline(segments: number, along: number): [number, number][] {
  const w = PLATE_WIDTH_IN / 2, h = PLATE_HEIGHT_IN / 2, r = PLATE_CORNER_IN
  const pts: [number, number][] = []
  const corners = [[w - r, h - r, 0], [-w + r, h - r, 90], [-w + r, -h + r, 180], [w - r, -h + r, 270]]
  corners.forEach(([cx, cy, a0], i) => {
    for (let k = 0; k <= segments; k++) {
      const a = (a0 + 90 * k / segments) * Math.PI / 180
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
    // Extra points along the long edges let a crash bend the plate with its panel.
    if (i % 2 === 0) for (let k = 1; k <= along; k++) pts.push([(w - r) * (i ? -1 : 1) * (1 - 2 * k / (along + 1)), i ? -h : h])
  })
  return pts
}

/**
 * Adds the plates of `spec` to a tier as its last batch, so every earlier index, range and shadow prefix stands as it was.
 * `detail` 2 is drawn beside the car, 1 in traffic; 0 adds nothing (past 450 m a plate is under a pixel).
 */
export function appendPlateGeometry<T extends Tier>(tier: T, spec: SculptedCarPlateSpec, firstMaterial: number, detail: 0 | 1 | 2): T {
  if (detail === 0) return tier
  const verts: number[][] = []
  const tris: number[] = []
  const partRanges: SculptedPartRange[] = []
  const baseVertex = tier.geo.byteLength / STRIDE, baseIndex = tier.indices.length
  const parts = new Set(tier.batches.flatMap((batch) => batch.partRanges.map((range) => range.partId)))

  for (const [mount, material] of [[spec.rear, 0], [spec.front, 1]] as const) {
    if (!mount) continue
    const first = tris.length
    const { right, up, out, scale } = plateFrame(mount)
    // A far tier may have its bumper merged into the body: the plate then stays with the body too.
    const panel = PANEL[mount.panel ?? 'body']
    const [bone, partId] = parts.has(panel[1]) ? panel : PANEL.body
    const at = mount.atMeters
    const inch = INCH * scale
    const vertex = (x: number, y: number, depth: number, n: Vec3, mat: number): number => {
      const p = [0, 1, 2].map((k) => at[k] + right[k] * x * inch + up[k] * y * inch + out[k] * depth)
      // The tangent runs right along the face. An edge that faces right or left takes the way out, or it would have none.
      const along = n[0] * right[0] + n[1] * right[1] + n[2] * right[2]
      const len = Math.sqrt(Math.max(0, 1 - along * along))
      const t = len < 0.1 ? out : [0, 1, 2].map((k) => (right[k] - n[k] * along) / len)
      return verts.push([...p, ...n, ...t, x + PLATE_WIDTH_IN / 2, PLATE_HEIGHT_IN / 2 - y, mat, bone, partId]) - 1
    }
    const mix3 = (a: number, b: number, c: number): Vec3 => [0, 1, 2].map((k) => right[k] * a + up[k] * b + out[k] * c) as unknown as Vec3
    const ring = detail === 2 ? outline(4, 3) : outline(1, 0)
    const n = ring.length

    // The face: rings from the rim to the middle, so a dent has something to bend.
    const shrink = detail === 2 ? [1, 0.7, 0.35] : [1]
    const faceMat = firstMaterial + material
    const rings = shrink.map((k) => ring.map(([x, y]) => vertex(x * k, y * k, THICKNESS_M, out, faceMat)))
    const middle = vertex(0, 0, THICKNESS_M, out, faceMat)
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n
      for (let r = 0; r + 1 < rings.length; r++) {
        tris.push(rings[r][i], rings[r][j], rings[r + 1][j], rings[r][i], rings[r + 1][j], rings[r + 1][i])
      }
      const last = rings[rings.length - 1]
      tris.push(last[i], last[j], middle)
    }
    // Its cut edge, seen from the side.
    if (detail === 2) {
      for (let i = 0; i < n; i++) {
        const [ax, ay] = ring[i], [bx, by] = ring[(i + 1) % n]
        const len = Math.hypot(bx - ax, by - ay)
        const side = mix3((by - ay) / len, -(bx - ax) / len, 0)
        const a = vertex(ax, ay, THICKNESS_M, side, faceMat), b = vertex(bx, by, THICKNESS_M, side, faceMat)
        const c = vertex(bx, by, 0, side, faceMat), d = vertex(ax, ay, 0, side, faceMat)
        tris.push(a, d, c, a, c, b)
      }
    }
    // The holder: a black box from behind the plate into the body. It gets a front only where one shows past the plate.
    const [mx, my] = mount.holderMarginMm ?? [-7, -7]
    const face = mx > 0 || my > 0 ? -HOLDER_STEP_M : 0
    const hx = PLATE_WIDTH_IN / 2 + mx / 1000 / inch, hy = PLATE_HEIGHT_IN / 2 + my / 1000 / inch
    const back = -((mount.holderMm ?? 12) / 1000 + SEAT_M)
    const holder = firstMaterial + 2
    const box: readonly (readonly [Vec3, readonly (readonly [number, number, number])[]])[] = [
      ...(face < 0 ? [[out, [[-hx, -hy, face], [hx, -hy, face], [hx, hy, face], [-hx, hy, face]]] as const] : []),
      [mix3(1, 0, 0), [[hx, -hy, face], [hx, -hy, back], [hx, hy, back], [hx, hy, face]]],
      [mix3(-1, 0, 0), [[-hx, -hy, back], [-hx, -hy, face], [-hx, hy, face], [-hx, hy, back]]],
      [mix3(0, 1, 0), [[-hx, hy, face], [hx, hy, face], [hx, hy, back], [-hx, hy, back]]],
      [mix3(0, -1, 0), [[-hx, -hy, back], [hx, -hy, back], [hx, -hy, face], [-hx, -hy, face]]],
    ]
    for (const [normal, quad] of box) {
      const [a, b, c, d] = quad.map(([x, y, z]) => vertex(x, y, z, normal, holder))
      tris.push(a, b, c, a, c, d)
    }
    partRanges.push({ partId, paneId: 0, first: baseIndex + first, count: tris.length - first })
  }

  const geo = new ArrayBuffer(tier.geo.byteLength + verts.length * STRIDE)
  new Uint8Array(geo).set(new Uint8Array(tier.geo))
  const f32 = new Float32Array(geo), i16 = new Int16Array(geo), u8 = new Uint8Array(geo)
  verts.forEach((v, i) => {
    const at = tier.geo.byteLength + i * STRIDE
    const [px, py, pz, nx, ny, nz, tx, ty, tz, u, w, mat, bone, partId] = v
    f32.set([px, py, pz], at / 4)
    // `n.w` signs the bitangent `cross(n, t) * w`: -1 makes it run down the plate, as `uv.y` does.
    i16.set([nx, ny, nz, -1, tx, ty, tz, 0].map((c) => Math.round(c * 32767)), at / 2 + 6)
    f32.set([u, w], at / 4 + 7)
    u8.set([255, 255, 255, 255, bone, mat, PLATE_VERTEX_ROLE, partId], at + 36)
  })
  const indices = new Uint32Array(baseIndex + tris.length)
  indices.set(tier.indices)
  for (let i = 0; i < tris.length; i++) indices[baseIndex + i] = baseVertex + tris[i]
  const batch: SculptedDecodedBatch = {
    glass: false, cabin: false, plate: true, tex: [-1, -1, -1, -1, -1, -1], first: baseIndex, count: tris.length, partRanges,
  }
  return { ...tier, geo, indices, batches: [...tier.batches, batch] }
}
