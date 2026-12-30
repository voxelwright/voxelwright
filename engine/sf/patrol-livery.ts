// Paints a finished car as a patrol car (#1972): black body, white doors and roof, the door's lettering and star, and a
// light bar of its own on the roof. The car's shape, glass, lamps, cabin and badges stay as they are, so the civilian car and
// the patrol car come from one source, and the next car of the fleet needs only an entry in PATROL_CARS.
//
// The paint goes by where a texel lies on the car, not by where it lies in the picture: every triangle is drawn into the
// texture with its own place in millimetres. What is paint and what is trim comes from the car's mask map and from the colour
// that is there. Dark lines stay dark, so seams, shut lines and recesses survive a new colour.
//
// The light bar is a part called `lamp_bar`, which the pack draws as it draws paint. Its mask map marks the lenses as head
// lamp and tail lamp at once, which page/oracle-glb.ts `litStrobeGlow` reads as a warning lamp on a car that has them.
//
// Millimetres from the middle of the car's box: x to the front, y up, z to the car's right.
//
//   node sf/patrol-livery.ts <car.glb> <car.json> <out.glb> --car caliber_hawk [--record <garage record> --record-out <file> --name <title>]
//   node sf/patrol-livery.ts --decal <out.png>      the door's lettering and star, drawn with rsvg-convert

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readPng, writePng } from './detail.ts'
import { readGlbParts } from './husk-read.ts'
import type { ShippedRecord } from './factory-car.ts'
import type { Bytes, CarManifest, Floats, GlbPart, Picture } from './shapes.ts'

type LensColour = 'red' | 'amber' | 'blue'
/** Where a light bar stands on the roof and how big it is, and its lenses from the car's left to its right. */
export interface LightBarSpec { x: [back: number, front: number]; z: number; y: number; foot: number; height: number; lenses: LensColour[] }
export interface PatrolCar {
  door: [x: number, y: number][]
  doorFrom: number
  decal: [x: number, y: number]
  roof: { x: [back: number, front: number]; y: number; z: number }
  bar: LightBarSpec
}
/** The `outside` node of a car that has every map the paint reads. */
export interface PaintedOutside extends Pick<GlbPart, 'positions' | 'normals' | 'indices'> { uvs: Floats; basePng: Bytes; maskPng: Bytes; materialPng: Bytes }
type ToMm = (point: number[]) => number[]
interface TextureRef { index: number }
/** What is read and added in an assembled car's glTF (assemble/ wrote it, with every one of these lists). */
interface CarGltf {
  scene?: number
  scenes: { nodes: number[] }[]
  nodes: { name?: string; mesh?: number }[]
  meshes: { name?: string; primitives: { attributes: Record<string, number>; indices?: number; material?: number }[] }[]
  materials: { name?: string; doubleSided?: boolean; pbrMetallicRoughness: { baseColorTexture: TextureRef; metallicFactor?: number; roughnessFactor?: number }; extras: { materialTexture: TextureRef; maskTexture?: TextureRef } }[]
  textures: { source: number }[]
  images: { bufferView: number; mimeType?: string; name?: string }[]
  accessors: { bufferView: number; componentType: number; type: string; count: number; min?: number[]; max?: number[] }[]
  bufferViews: { buffer: number; byteOffset: number; byteLength: number }[]
  buffers: { byteLength: number }[]
}

/** The door's picture: millimetres it covers, and pixels of the file. */
const DECAL_MM = [900, 620], DECAL_PX = [1350, 930]
const DECAL_FILE = resolve(dirname(fileURLToPath(import.meta.url)), 'cars/patrol-door.png')

const RED = 'red', AMBER = 'amber', BLUE = 'blue'
/** What the paint and the bar need to know of each car. `door` is its outline from the side, `decal` the middle of its picture. */
export const PATROL_CARS = Object.freeze<Record<string, PatrolCar>>({
  caliber_hawk: {
    door: [[-684, -89], [-680, 0], [-664, 110], [-622, 250], [640, 250], [690, 20], [699, -89], [690, -280], [668, -400], [640, -530], [-480, -530], [-560, -468], [-622, -372], [-668, -230]],
    doorFrom: 640, // |z| from which a point is on the car's side
    decal: [30, -165],
    roof: { x: [-1230, 260], y: 500, z: 529 },
    // Red on the driver's side, blue on the other, from the car's left to its right.
    bar: { x: [-450, -180], z: 590, y: 626, foot: 24, height: 78, lenses: [RED, RED, RED, AMBER, AMBER, BLUE, BLUE, BLUE] },
  },
})

const BLACK = [15, 16, 18], WHITE = [228, 229, 228]
/** The picture of a lens that is off, by colour: the shader takes the colour it shines in from it. */
const LENS: Record<LensColour, number[]> = { red: [196, 14, 18], amber: [226, 122, 10], blue: [14, 52, 214] }

const inside = (poly: PatrolCar['door'], x: number, y: number) => {
  let is = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [ax, ay] = poly[i], [bx, by] = poly[j]
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) is = !is
  }
  return is
}
const smoothstep = (a: number, b: number, v: number) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t) }

/** Which triangle draws each texel of a `size` square picture, and where on the car it lies. Texels just outside take the nearest one's. */
function placesOf(part: Pick<PaintedOutside, 'positions' | 'normals' | 'uvs' | 'indices'>, size: number, toMm: ToMm, gutter = 6) {
  const { positions: P, normals: N, uvs: U, indices: I } = part
  const at = new Float32Array(size * size * 4), has = new Uint8Array(size * size)
  for (let t = 0; t < I.length; t += 3) {
    const [a, b, c] = [I[t], I[t + 1], I[t + 2]]
    const ax = U[2 * a] * size, ay = U[2 * a + 1] * size, bx = U[2 * b] * size, by = U[2 * b + 1] * size, cx = U[2 * c] * size, cy = U[2 * c + 1] * size
    const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
    if (Math.abs(d) < 1e-9) continue
    const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx) - 0.5)), x1 = Math.min(size - 1, Math.ceil(Math.max(ax, bx, cx) - 0.5))
    const y0 = Math.max(0, Math.floor(Math.min(ay, by, cy) - 0.5)), y1 = Math.min(size - 1, Math.ceil(Math.max(ay, by, cy) - 0.5))
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const px = x + 0.5, py = y + 0.5
      const wa = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / d, wb = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / d, wc = 1 - wa - wb
      if (Math.min(wa, wb, wc) < -0.02) continue
      const i = y * size + x, p = [0, 1, 2].map((k) => wa * P[3 * a + k] + wb * P[3 * b + k] + wc * P[3 * c + k])
      const mm = toMm(p)
      at[4 * i] = mm[0]; at[4 * i + 1] = mm[1]; at[4 * i + 2] = mm[2]
      at[4 * i + 3] = wa * N[3 * a + 1] + wb * N[3 * b + 1] + wc * N[3 * c + 1]
      has[i] = 1
    }
  }
  let edge: number[] = []
  for (let i = 0; i < has.length; i++) if (has[i]) edge.push(i)
  for (let g = 0; g < gutter; g++) {
    const next: number[] = []
    for (const i of edge) for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const x = (i % size) + dx, y = Math.floor(i / size) + dy, j = y * size + x
      if (x < 0 || y < 0 || x >= size || y >= size || has[j]) continue
      at.copyWithin(4 * j, 4 * i, 4 * i + 4); has[j] = 1; next.push(j)
    }
    edge = next
  }
  return { at, has }
}

/** Colour and material of a car's outside as a patrol car. Returns the two pictures and how much of each colour there is. */
export function paintPatrol({ outside, toMm, car, decal }: { outside: PaintedOutside; toMm: ToMm; car: PatrolCar; decal: Picture }) {
  const base = readPng(outside.basePng), mask = readPng(outside.maskPng), mat = readPng(outside.materialPng), size = base.width
  if (base.height !== size) throw new Error('the outside has no square colour map')
  const { at, has } = placesOf(outside, size, toMm)
  const colour = new Uint8Array(base.data), material = new Uint8Array(mat.data), painted = { black: 0, white: 0, kept: 0, letters: 0 }
  /** Where a texel of the colour map lies in another of the car's pictures. */
  const spot = (img: Picture, x: number, y: number) => 4 * (Math.min(img.height - 1, Math.floor((y * img.height) / size)) * img.width + Math.min(img.width - 1, Math.floor((x * img.width) / size)))
  const [dw, dh] = DECAL_MM
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, r = base.data[4 * i], g = base.data[4 * i + 1], b = base.data[4 * i + 2]
    if (!has[i]) continue
    const light = (r + g + b) / 3, tint = Math.max(r, g, b) - Math.min(r, g, b)
    const m = spot(mask, x, y), lamp = Math.max(mask.data[m], mask.data[m + 1], mask.data[m + 2])
    // Glass, lamps, coloured markers and dark trim stay as they are.
    if (lamp > 90 || (tint > 46 && tint > light * 0.45) || light < 26) { painted.kept++; continue }
    const X = at[4 * i], Y = at[4 * i + 1], Z = at[4 * i + 2], up = at[4 * i + 3]
    const door = Math.abs(Z) > car.doorFrom && inside(car.door, X, Y)
    const roof = up > 0.55 && Y > car.roof.y && X > car.roof.x[0] && X < car.roof.x[1] && Math.abs(Z) < car.roof.z
    const keep = smoothstep(26, 104, light), to = door || roof ? WHITE : BLACK
    let out = to.map((v) => v * (door || roof ? 0.1 + 0.9 * keep : 0.35 + 0.65 * keep))
    if (door) {
      // Read from outside the car: to the front is right on its right side, and left on its left.
      const u = 0.5 + (Math.sign(Z) * (X - car.decal[0])) / dw, v = 0.5 - (Y - car.decal[1]) / dh
      if (u >= 0 && v >= 0 && u < 1 && v < 1) {
        const j = (Math.floor(v * decal.height) * decal.width + Math.floor(u * decal.width)) * 4, a = decal.data[j + 3] / 255
        if (a > 0.5) painted.letters++
        out = out.map((c, k) => c * (1 - a) + decal.data[j + k] * a)
      }
    }
    painted[door || roof ? 'white' : 'black']++
    for (let k = 0; k < 3; k++) colour[4 * i + k] = Math.round(out[k])
    // Plain paint under its clear coat: no metal in it.
    material[spot(mat, x, y) + 2] = 0
  }
  return { colour, material, size, matSize: [mat.width, mat.height], painted }
}

/** The light bar: a rounded body along z on two feet, with one lens after the other, and its own three small pictures. */
export function lightBar({ x: [x0, x1], z, y, foot, height, lenses }: LightBarSpec) {
  const W = 512, H = 64, TRIM = 8 // pixels of the picture that the housing takes at its top and bottom
  const colour = new Uint8Array(W * H * 4), mask = new Uint8Array(W * H * 4), material = new Uint8Array(W * H * 4)
  for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
    const i = py * W + px, cell = W / lenses.length, n = Math.min(lenses.length - 1, Math.floor(px / cell)), within = px - n * cell
    const lens = py >= TRIM && py < H - TRIM && within > 2 && within < cell - 3
    // Rows of small lamps behind the lens: bright dots in a darker field, so it reads as lamps when it is lit and when it is not.
    const dot = Math.hypot((within % 10) - 5, ((py - TRIM) % 12) - 6) < 3.6, shade = lens ? (dot ? 1 : 0.5) : 1
    const c = lens ? LENS[lenses[n]].map((v) => v * shade) : [17, 18, 20]
    for (let k = 0; k < 3; k++) colour[4 * i + k] = Math.round(c[k])
    colour[4 * i + 3] = 255
    // Head lamp and tail lamp at once is a warning lamp. A mask's fourth channel is the reflector's, and there is none.
    mask[4 * i + 1] = mask[4 * i + 2] = lens ? (dot ? 255 : 140) : 0
    material[4 * i] = 0; material[4 * i + 1] = lens ? 40 : 120; material[4 * i + 2] = 0; material[4 * i + 3] = lens ? 255 : 0
  }
  const P: number[] = [], N: number[] = [], U: number[] = [], I: number[] = []
  const corner = (p: number[], n: number[], uv: number[]) => { P.push(...p); N.push(...n); U.push(...uv); return P.length / 3 - 1 }
  const quad = (a: number, b: number, c: number, d: number) => I.push(a, b, c, a, c, d)
  // The body's outline from the side: bottom, then up the front, over the top and down the back, its edges rounded.
  const y0 = y + foot, y1 = y0 + height, R = Math.min(height * 0.42, 30), outline: number[][] = []
  const arc = (cx: number, cy: number, from: number, to: number, r: number) => { for (let k = 0; k <= 4; k++) { const a = from + ((to - from) * k) / 4; outline.push([cx + r * Math.cos(a), cy + r * Math.sin(a), Math.cos(a), Math.sin(a)]) } }
  arc(x1 - 8, y0 + 8, -Math.PI / 2, 0, 8); arc(x1 - R, y1 - R, 0, Math.PI / 2, R); arc(x0 + R, y1 - R, Math.PI / 2, Math.PI, R); arc(x0 + 8, y0 + 8, Math.PI, 1.5 * Math.PI, 8)
  // How far up the picture each point of the outline lies: the housing's edge at the bottom on both sides, lenses between.
  const run = [0]
  for (let k = 1; k < outline.length; k++) run.push(run[k - 1] + Math.hypot(outline[k][0] - outline[k - 1][0], outline[k][1] - outline[k - 1][1]))
  const total = run[run.length - 1], rings = 2 * lenses.length
  for (let s = 0; s <= rings; s++) {
    const f = s / rings
    outline.forEach(([px, py, nx, ny], k) => corner([px, py, -z + 2 * z * f], [nx, ny, 0], [f, run[k] / total]))
  }
  const m = outline.length
  for (let s = 0; s < rings; s++) for (let k = 0; k + 1 < m; k++) quad(s * m + k, s * m + k + 1, (s + 1) * m + k + 1, (s + 1) * m + k)
  // Underneath, and the two ends: housing.
  const dark = [0.5, 2 / H]
  const flat = (points: number[][], n: number[]) => { const ids = points.map((p) => corner(p, n, dark)); for (let k = 1; k + 1 < ids.length; k++) I.push(ids[0], ids[k], ids[k + 1]) }
  flat([[x0 + 8, y0, -z], [x1 - 8, y0, -z], [x1 - 8, y0, z], [x0 + 8, y0, z]], [0, -1, 0])
  flat(outline.map(([px, py]) => [px, py, z]), [0, 0, 1])
  flat(outline.map(([px, py]) => [px, py, -z]).reverse(), [0, 0, -1])
  // Two feet, let into the roof so that its curve leaves no gap.
  for (const side of [-1, 1]) {
    const [fa, fb] = [side * z * 0.7 - 36, side * z * 0.7 + 36], [xa, xb] = [x0 + 60, x1 - 60], lo = y - 30
    flat([[xb, lo, fa], [xb, y0, fa], [xb, y0, fb], [xb, lo, fb]], [1, 0, 0])
    flat([[xa, lo, fa], [xa, lo, fb], [xa, y0, fb], [xa, y0, fa]], [-1, 0, 0])
    flat([[xa, lo, fb], [xb, lo, fb], [xb, y0, fb], [xa, y0, fb]], [0, 0, 1])
    flat([[xa, lo, fa], [xa, y0, fa], [xb, y0, fa], [xb, lo, fa]], [0, 0, -1])
  }
  // Every triangle the way round that its corners' normals face.
  for (let t = 0; t < I.length; t += 3) {
    const [a, b, c] = [I[t], I[t + 1], I[t + 2]].map((i) => [P[3 * i], P[3 * i + 1], P[3 * i + 2]]), n = [0, 1, 2].map((k) => N[3 * I[t] + k] + N[3 * I[t + 1] + k] + N[3 * I[t + 2] + k])
    const e = b.map((v, k) => v - a[k]), f = c.map((v, k) => v - a[k])
    if ((e[1] * f[2] - e[2] * f[1]) * n[0] + (e[2] * f[0] - e[0] * f[2]) * n[1] + (e[0] * f[1] - e[1] * f[0]) * n[2] < 0) [I[t + 1], I[t + 2]] = [I[t + 2], I[t + 1]]
  }
  return { positions: P, normals: N, uvs: U, indices: I, width: W, height: H, colour, mask, material }
}

/** The car's GLB as a patrol car's: the outside's colour and material replaced, and the bar added. Nothing else is touched. */
export function patrolGlb(glb: Uint8Array, manifest: Pick<CarManifest, 'car_length_mm'>, name: string) {
  const car = PATROL_CARS[name]
  if (!car) throw new Error(`no patrol paint for ${name}: ${Object.keys(PATROL_CARS).join(', ')}`)
  const outside = readGlbParts(glb).find((p) => p.name === 'outside')
  if (!outside?.basePng || !outside.maskPng || !outside.materialPng || !outside.uvs) throw new Error('the car has no outside with colour, mask and material maps')
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity]
  outside.positions.forEach((v, i) => { const k = i % 3; low[k] = Math.min(low[k], v); high[k] = Math.max(high[k], v) })
  const scale = Number(manifest.car_length_mm) / (high[0] - low[0]), middle = low.map((v, k) => (v + high[k]) / 2)
  // The middle of the file's own frame, which the car's numbers were read in, and not that of the box: they differ by a millimetre or so.
  const toMm = (p: number[]) => p.map((v) => v * scale), fromMm = (p: number[]) => p.map((v) => v / scale)
  if (Math.hypot(...middle) * scale > 25) throw new Error('the car is not centred in its file')
  // It has all four maps: checked above.
  const { colour, material, size, matSize, painted } = paintPatrol({ outside: outside as PaintedOutside, toMm, car, decal: readPng(readFileSync(DECAL_FILE)) })
  const bar = lightBar(car.bar)

  const b = Buffer.from(glb), jsonLength = b.readUInt32LE(12), json: CarGltf = JSON.parse(b.toString('utf8', 20, 20 + jsonLength))
  const chunks = [Buffer.from(b.subarray(28 + jsonLength, 28 + jsonLength + b.readUInt32LE(20 + jsonLength)))]
  let length = chunks[0].length
  const view = (bytes: Bytes | Floats | Uint32Array<ArrayBuffer>) => {
    const pad = (4 - (length % 4)) % 4
    if (pad) { chunks.push(Buffer.alloc(pad)); length += pad }
    json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.byteLength })
    chunks.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)); length += bytes.byteLength
    return json.bufferViews.length - 1
  }
  const imageOf = (info: TextureRef) => json.images[json.textures[info.index].source]
  // `outside` was found among this file's nodes above, with its mesh and its maps.
  const body = json.materials[json.meshes[json.nodes.find((n) => n.name === 'outside')!.mesh!].primitives[0].material!]
  imageOf(body.pbrMetallicRoughness.baseColorTexture).bufferView = view(writePng(size, size, colour))
  imageOf(body.extras.materialTexture).bufferView = view(writePng(matSize[0], matSize[1], material))

  const picture = (data: Bytes, label: string) => { json.images.push({ bufferView: view(writePng(bar.width, bar.height, data)), mimeType: 'image/png', name: label }); json.textures.push({ source: json.images.length - 1 }); return { index: json.textures.length - 1 } }
  const accessor = (data: Floats | Uint32Array<ArrayBuffer>, type: 'SCALAR' | 'VEC2' | 'VEC3', componentType: number, extra: { min?: number[]; max?: number[] } = {}) => { json.accessors.push({ bufferView: view(data), componentType, type, count: data.length / { SCALAR: 1, VEC2: 2, VEC3: 3 }[type], ...extra }); return json.accessors.length - 1 }
  const points = new Float32Array(bar.positions.length)
  for (let i = 0; i < points.length; i += 3) points.set(fromMm(bar.positions.slice(i, i + 3)), i)
  const bounds = [Math.min, Math.max].map((f) => [0, 1, 2].map((k) => points.reduce((m, v, i) => (i % 3 === k ? f(m, v) : m), f === Math.min ? Infinity : -Infinity)))
  json.materials.push({
    name: 'lamp_bar', doubleSided: false,
    pbrMetallicRoughness: { baseColorTexture: picture(bar.colour, 'lamp_bar_base'), metallicFactor: 0, roughnessFactor: 0.35 },
    extras: { maskTexture: picture(bar.mask, 'lamp_bar_mask'), materialTexture: picture(bar.material, 'lamp_bar_material') },
  })
  json.meshes.push({ name: 'lamp_bar', primitives: [{
    attributes: { POSITION: accessor(points, 'VEC3', 5126, { min: bounds[0], max: bounds[1] }), NORMAL: accessor(new Float32Array(bar.normals), 'VEC3', 5126), TEXCOORD_0: accessor(new Float32Array(bar.uvs), 'VEC2', 5126) },
    indices: accessor(new Uint32Array(bar.indices), 'SCALAR', 5125), material: json.materials.length - 1,
  }] })
  json.nodes.push({ name: 'lamp_bar', mesh: json.meshes.length - 1 })
  json.scenes[json.scene ?? 0].nodes.push(json.nodes.length - 1)

  const pad = (4 - (length % 4)) % 4
  if (pad) { chunks.push(Buffer.alloc(pad)); length += pad }
  json.buffers[0].byteLength = length
  let text = Buffer.from(JSON.stringify(json))
  if (text.length % 4) text = Buffer.concat([text, Buffer.alloc(4 - (text.length % 4), 0x20)])
  const head = Buffer.alloc(20), mid = Buffer.alloc(8)
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + text.length + length, 8); head.writeUInt32LE(text.length, 12); head.writeUInt32LE(0x4e4f534a, 16)
  mid.writeUInt32LE(length, 0); mid.writeUInt32LE(0x004e4942, 4)
  return { glb: Buffer.concat([head, text, mid, ...chunks]), painted, barTriangles: bar.indices.length / 3 }
}

/**
 * The patrol car's record from the civilian car's. Its body is built again from the marked file, so that the light bar has
 * cells of its own: a damaged car is drawn only where its cells are. Black under the mesh, and one look, so there is no
 * civilian paint to pick. Everything else (wheels, seats, motor) is the civilian car's.
 */
export async function patrolRecord({ glb, manifest, civilian, name }: { glb: Uint8Array; manifest: CarManifest; civilian: ShippedRecord; name: string }) {
  const { buildCoarseCoreRecordFromAssembled } = await import('./coarse-core.ts')
  const { record } = buildCoarseCoreRecordFromAssembled({ glbBytes: glb, manifest, name, colours: ['black'] })
  if (record.size.join() !== civilian.size.join()) throw new Error(`the light bar does not fit the body: ${record.size} cells, and ${civilian.size} without it`)
  const black = record.variants[0].body
  return { ...civilian, name, body: { ...record.body, palette: black }, variants: [{ name: 'patrol', body: black, looks: [] }] }
}

/** The door's lettering on its arch and the star under it. The star's shield is the bay's own: a bridge tower over water. */
export function doorDecalSvg() {
  const [w, h] = DECAL_MM, gold = '#b98a2b', dark = '#2c2410', blue = '#16336f', cx = w / 2
  // Each letter by its own width in the font (thousandths of the size), as a line of type is set; an arch has no text path here.
  const letters = 'HIGHWAY PATROL', cy = 560, r = 452, type = 76, gap = 5
  const wide: Record<string, number> = { H: 722, I: 278, G: 778, W: 944, A: 722, Y: 667, ' ': 278, P: 667, T: 611, R: 722, O: 778, L: 611 }
  const widths = [...letters].map((c) => (wide[c] / 1000) * type + gap), sum = widths.reduce((a, b) => a + b, 0)
  let run = 0, arch = ''
  ;[...letters].forEach((c, i) => {
    const a = (run + widths[i] / 2 - sum / 2) / r
    run += widths[i]
    if (c !== ' ') arch += `<g transform="translate(${(cx + r * Math.sin(a)).toFixed(1)} ${(cy - r * Math.cos(a)).toFixed(1)}) rotate(${((a * 180) / Math.PI).toFixed(2)})"><text text-anchor="middle" y="${type * 0.3}">${c}</text></g>`
  })
  const sx = cx, sy = 408, star = Array.from({ length: 14 }, (_, k) => { const a = (k * Math.PI) / 7, q = k % 2 ? 96 : 178; return `${(sx + q * Math.sin(a)).toFixed(1)},${(sy - q * Math.cos(a)).toFixed(1)}` }).join(' ')
  const tower = `<g fill="none" stroke="${gold}" stroke-width="5"><path d="M${sx - 9} ${sy + 26}V${sy - 40}M${sx + 9} ${sy + 26}V${sy - 40}M${sx - 9} ${sy - 36}H${sx + 9}M${sx - 9} ${sy - 14}H${sx + 9}"/><path d="M${sx - 50} ${sy - 2}Q${sx - 22} ${sy - 6} ${sx - 9} ${sy - 36}M${sx + 50} ${sy - 2}Q${sx + 22} ${sy - 6} ${sx + 9} ${sy - 36}M${sx - 52} ${sy + 12}H${sx + 52}" stroke-width="4"/></g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${DECAL_PX[0]}" height="${DECAL_PX[1]}">
<g font-family="Liberation Sans, Arial, sans-serif" font-weight="700" font-size="${type}" fill="${gold}" stroke="${dark}" stroke-width="3" paint-order="stroke">${arch}</g>
<polygon points="${star}" fill="${gold}" stroke="${dark}" stroke-width="5" stroke-linejoin="round"/>
<circle cx="${sx}" cy="${sy}" r="82" fill="${blue}" stroke="${dark}" stroke-width="4"/><circle cx="${sx}" cy="${sy}" r="58" fill="#eceae0" stroke="${gold}" stroke-width="5"/>
${Array.from({ length: 14 }, (_, k) => { const a = (k * Math.PI) / 7; return `<circle cx="${(sx + 70 * Math.sin(a)).toFixed(1)}" cy="${(sy - 70 * Math.cos(a)).toFixed(1)}" r="4" fill="#eceae0"/>` }).join('')}
<clipPath id="s"><circle cx="${sx}" cy="${sy}" r="55"/></clipPath><g clip-path="url(#s)"><rect x="${sx - 60}" y="${sy + 26}" width="120" height="40" fill="${blue}"/>${tower}</g>
</svg>`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1] }
  const decal = flag('--decal')
  if (decal) writeFileSync(decal, execFileSync('rsvg-convert', ['--format', 'png'], { input: doorDecalSvg() }))
  else {
    const name = flag('--car'), record = flag('--record'), recordOut = flag('--record-out'), title = flag('--name'), [glb, manifest, out] = args
    if (!name || !out || !record !== !recordOut || (record && !title)) { console.error('usage: node sf/patrol-livery.ts <car.glb> <car.json> <out.glb> --car <id> [--record <file> --record-out <file> --name <title>], or --decal <out.png>'); process.exit(2) }
    const made = patrolGlb(readFileSync(glb), JSON.parse(readFileSync(manifest, 'utf8')), name)
    writeFileSync(out, made.glb)
    console.log(`${out}: ${made.glb.length} bytes; texels black ${made.painted.black}, white ${made.painted.white}, lettering ${made.painted.letters}, kept ${made.painted.kept}; bar of ${made.barTriangles} triangles`)
    // The line above asks for all three or none.
    if (record) writeFileSync(recordOut!, JSON.stringify(await patrolRecord({ glb: made.glb, manifest: JSON.parse(readFileSync(manifest, 'utf8')), civilian: JSON.parse(readFileSync(record, 'utf8')), name: title! })))
  }
}
