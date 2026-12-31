// The edge of a sidewalk is the kerb's own line (#2504).
// The core cuts a surveyed kerb at 1.25 cm (bay/boundary.rs `curb_rows`), and the page moves each sidewalk and road hit
// along its ray to the smooth street grade (road-surface.ts `roadHit`). Asked only which 10 cm column the moved point was
// in, the page painted the upper part of the kerb's face as sidewalk until the next column began: teeth every 60 cm along
// a street 9.5 degrees off the grid, with pale and speckled patches at the foot.
// This runs the page's real WGSL on the GPU over a kerb cut by the core's rule, at six angles and three slopes:
//   - no pixel is sidewalk where its point lies over the road, and none is kerb face where it lies on the sidewalk,
//     by more than 2 cm (the old rule was up to 10 cm out);
//   - no part of the kerb or the asphalt beside it is taken for a hole and left unsmoothed.
//
//   node test/kerb-edge.mjs   (needs a GPU turn; about 5 s)
import { start } from './kit.mjs'

const { ROAD_SURFACE, ROAD_SIDE, ROAD_WORDS, roadCutWgsl } = await import('../page/road-surface.ts')
const TOLERANCE = 0.2 // cells of 10 cm
const PAVE = 0x0607, ROAD = 0x0906, FINE = 64
const NX = 260, NY = 48, NZ = 260, X0 = -130, Z0 = -130
const fl = Math.floor

/** A straight kerb at `angle`, on a street of `grade`: its height, its cells as the core cuts them, and the hits of rays near it. */
function scene(angle, grade, split) {
  const d = [Math.cos(angle), Math.sin(angle)], from = [0.37 - 30 * d[1], 0.21 + 30 * d[0]]
  const side = (x, z) => -(x - from[0]) * d[1] + (z - from[1]) * d[0] // the sidewalk's is positive
  const height = (x, z) => grade * (x * d[0] + z * d[1]) + 0.02 * z + 24.37
  const column = (x, z) => {
    const s = side(x + 0.5, z + 0.5)
    return { top: Math.round(4 * height(x + 0.5, z + 0.5)) / 4, walk: s >= 0, cut: Math.abs(s) < 0.78 }
  }
  const paved = (x, z, sx, sz) => side(x + (sx + 0.5) / 8, z + (sz + 0.5) / 8) >= 0
  const kinds = new Uint32Array(NX * NY * NZ), words = new Uint32Array(NX * NY * NZ), pool = [0]
  let small = 0
  const at = (x, y, z) => (x - X0) + NX * ((z - Z0) + NZ * y)
  for (let z = Z0; z < Z0 + NZ; z++) for (let x = X0; x < X0 + NX; x++) {
    const c = column(x, z)
    let mask = null, n = 0
    if (c.cut) {
      mask = Array.from({ length: 64 }, (_, i) => paved(x, z, i & 7, i >> 3))
      n = mask.filter(Boolean).length
      if (n === 0 || n === 64) mask = null
    }
    const low = fl(c.top)
    for (let y = low - 3; y <= low + 1; y++) {
      if (y < 0 || y >= NY) continue
      const share = (h) => Math.min(1, Math.max(0, h - y))
      const road = share(c.top), walk = share(c.top + 1)
      const kind = mask ? (road * (64 - n) + walk * n === 0 ? 0 : walk * n > road * (64 - n) ? PAVE : ROAD)
        : (c.walk ? walk : road) > 0 ? (c.walk ? PAVE : ROAD) : 0
      kinds[at(x, y, z)] = kind
      const flat = c.walk ? walk : road
      if (mask ? (road === 1 || kind === 0) : (flat === 0 || flat === 1)) continue
      const solid = (sx, sy, sz) => (sy + 0.5) / 8 < ((mask ? mask[sz * 8 + sx] : c.walk) ? walk : road)
      // As the core's tree (tree.rs `encode_fine`): alike in twos each way, a block is written 4 a side.
      const pick = (side) => (i) => solid(...[i % side, (i / side / side) | 0, ((i / side) | 0) % side].map((v) => v * 8 / side))
      const all = Array.from({ length: 512 }, (_, i) => pick(8)(i)), half = Array.from({ length: 64 }, (_, i) => pick(4)(i))
      const twos = all.every((v, i) => v === half[((i & 7) >> 1) + 4 * ((((i >> 3) & 7) >> 1) + 4 * (i >> 7))])
      words[at(x, y, z)] = ((twos ? 0x40000000 : 0xc0000000) | pool.length) >>> 0
      if (twos && mask) small++
      const bits = twos ? half : all
      for (let w = 0; w < bits.length; w += 32) pool.push(bits.slice(w, w + 32).reduce((n, v, i) => (v ? n | 1 << i : n), 0) >>> 0)
    }
  }
  const eye = [0.5, height(0.5, 0.5) + 17, 0.5]
  /** The first 1.25 cm column a ray meets, by its side or its top. */
  const meet = (rd) => {
    let X = fl(eye[0] * 8), Z = fl(eye[2] * 8), t = 0
    for (let i = 0; i < 4000; i++) {
      const x = fl(X / 8), z = fl(Z / 8)
      if (x < X0 + 2 || z < Z0 + 2 || x >= X0 + NX - 2 || z >= Z0 + NZ - 2) return
      const c = column(x, z), walk = c.cut ? paved(x, z, X - 8 * x, Z - 8 * z) : c.walk
      const top = c.top + (walk ? 1 : 0)
      const tx = ((X + (rd[0] > 0)) / 8 - eye[0]) / rd[0], tz = ((Z + (rd[2] > 0)) / 8 - eye[2]) / rd[2]
      const out = Math.min(tx, tz), on = eye[1] + rd[1] * t < top
      if (on || eye[1] + rd[1] * out < top) {
        const y = on ? fl(eye[1] + rd[1] * t) : Math.ceil(top) - 1
        return { t: on ? t : (top - eye[1]) / rd[1], cell: [x, y, z], face: on ? 1 : 3, kind: (walk ? PAVE : ROAD) | (words[at(x, y, z)] ? FINE : 0) }
      }
      t = out
      if (tx < tz) X += Math.sign(rd[0]); else Z += Math.sign(rd[2])
    }
  }
  const rays = [], hits = []
  for (let along = -70; along <= 70; along += 0.7) for (let across = -2.5; across <= 2.5; across += 0.1) {
    const x = from[0] + d[0] * along - d[1] * across, z = from[1] + d[1] * along + d[0] * across
    const to = [x - eye[0], height(x, z) + 0.5 - eye[1], z - eye[2]], long = Math.hypot(...to)
    const rd = to.map((v) => (Math.abs(v / long) < 1e-5 ? 1e-5 : v / long)), hit = meet(rd)
    if (hit) { rays.push(rd); hits.push(hit) }
  }
  const origin = -600, count = ROAD_SIDE * ROAD_SIDE
  const start = ROAD_WORDS + 1
  const field = new Float32Array(split ? start + 3 * count : ROAD_WORDS)
  if (split) field[ROAD_WORDS - 1] = start - 2
  field[0] = field[1] = origin
  for (let j = 0; j < ROAD_SIDE; j++) for (let i = 0; i < ROAD_SIDE; i++) {
    const k = j * ROAD_SIDE + i, x = origin + 10 * i + 0.5, z = origin + 10 * j + 0.5
    const h = height(x, z)
    // An upper approach 1.4 m above its neighbour. One plane is
    // below every live hit, selecting it makes the whole test fail.
    field[2 + k] = field[2 + count + k] = split ? h - 14 : h
    if (split) {
      field[start + k] = field[start + count + k] = h
      field[start + 2 * count + k] = Math.round((7 - side(x, z)) * 64)
    }
  }
  return { small, eye, side, field, kinds, words, pool: Uint32Array.from(pool), rays, hits }
}

const code = /* wgsl */ `
struct Level { cells: vec3i }
struct G { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, level: array<Level, 1> }
struct Ray { rd: vec3f, t: f32, cell: vec3i, face: u32, kind: u32 }
const ROAD_UNIT = 1.0;
@group(0) @binding(0) var<storage, read> g: G;
@group(0) @binding(1) var<storage, read> rays: array<Ray>;
@group(0) @binding(2) var<storage, read> pool: array<u32>;
@group(0) @binding(3) var<storage, read> cells: array<vec2u>;
@group(0) @binding(5) var<storage, read_write> outv: array<vec4f>;
fn cellAt(c: vec3i) -> vec2u {
  let q = c - vec3i(${X0}, 0, ${Z0});
  if (any(q < vec3i(0)) || any(q >= vec3i(${NX}, ${NY}, ${NZ}))) { return vec2u(0u); }
  return cells[u32(q.x + ${NX} * (q.z + ${NZ} * q.y))];
}
fn sectorOf(c: vec3i, L: u32) -> u32 { return 1u; }
fn fineWord(entry: u32, c: vec3i) -> u32 { return cellAt(c).y; }
fn leafFineBlock(word: u32) -> u32 { return word & 0xfffffffu; }
fn roadKind(c: vec3i) -> u32 { let v = cellAt(c); return v.x | select(0u, 64u, v.y != 0u); }
${roadCutWgsl(true)}${ROAD_SURFACE}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&rays)) { return; }
  let r = rays[id.x];
  if (r.t < 0.0) { outv[id.x] = vec4f(f32(pool[0])); return; } // keeps the binding when the shader under test reads no pool
  outv[id.x] = vec4f(roadHit(r.rd, r.t, r.cell, r.face, r.kind), 0.0);
}`

const { url, page: open, check, finish } = await start()
try {
  const page = await open({ size: [320, 200], dpr: 1 })
  const blank = `${url}/kerb-edge-harness.html`
  await page.route(blank, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>kerb edge</title>' }))
  await page.goto(blank)
  for (const [name, angle, split] of [['along the grid', 0], ['half a degree off', 0.5], ['9.5 degrees off', -9.5], ['20 degrees off', 20], ['45 degrees off', 45], ['80 degrees off', -80], ['above a divider', 20, true]]) {
    for (const grade of [-0.09, 0, 0.06]) {
      const s = scene(angle * Math.PI / 180, grade, split)
      const rays = new ArrayBuffer(s.rays.length * 48), f = new Float32Array(rays), u = new Int32Array(rays)
      s.rays.forEach((rd, i) => {
        const h = s.hits[i]
        f.set([...rd, h.t], i * 12); u.set([...h.cell, h.face, h.kind], i * 12 + 4)
      })
      const g = new Float32Array(16); g.set(s.eye)
      const cells = new Uint32Array(s.kinds.length * 2)
      s.kinds.forEach((k, i) => { cells[2 * i] = k; cells[2 * i + 1] = s.words[i] })
      const base64 = (b) => Buffer.from(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength).toString('base64')
      const got = await page.evaluate(async ({ code, buffers, n }) => {
        const { openGpu } = await import('/probe/gpu.ts')
        const { device } = await openGpu()
        const module = device.createShaderModule({ code })
        const errors = (await module.getCompilationInfo()).messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}: ${m.message}`)
        if (errors.length) return { errors }
        const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
        const entries = []
        for (const [binding, text] of buffers) {
          const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
          const buffer = device.createBuffer({ size: bytes.length, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
          device.queue.writeBuffer(buffer, 0, bytes)
          entries.push({ binding, resource: { buffer } })
        }
        const size = n * 16
        const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        entries.push({ binding: 5, resource: { buffer: out } })
        const enc = device.createCommandEncoder(), pass = enc.beginComputePass()
        pass.setPipeline(pipe)
        pass.setBindGroup(0, device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries }))
        pass.dispatchWorkgroups(Math.ceil(n / 64))
        pass.end()
        enc.copyBufferToBuffer(out, 0, read, 0, size)
        device.queue.submit([enc.finish()])
        await read.mapAsync(GPUMapMode.READ)
        const values = Array.from(new Float32Array(read.getMappedRange().slice(0)))
        device.destroy()
        return { values, errors: [] }
      }, { code, n: s.rays.length, buffers: [[0, base64(g)], [1, base64(rays)], [2, base64(s.pool)], [3, base64(cells)], [4, base64(s.field)]] })
      const label = `a kerb ${name}, street at ${Math.round(grade * 100)}%`
      if (got.errors.length) { check(false, `${label}: the shader does not compile: ${got.errors.join('; ')}`); continue }
      let top = 0, face = 0, wrongTop = 0, wrongFace = 0, holes = 0, worst = 0
      s.hits.forEach((h, i) => {
        const [t, tag] = got.values.slice(4 * i, 4 * i + 2), walk = (h.kind & 15) === 7
        const at = (d) => s.side(s.eye[0] + s.rays[i][0] * d, s.eye[2] + s.rays[i][2] * d)
        if (walk && tag > 0) { top++; const off = -at(t); if (off > TOLERANCE) wrongTop++; worst = Math.max(worst, off) }
        else if (walk && tag <= -4) {
          face++
          const off = at(t + tag + 8 * Math.round(-tag / 8))
          if (off > TOLERANCE) wrongFace++
          worst = Math.max(worst, off)
        } else if (tag <= 0) holes++
      })
      if (angle === 0) check(s.small > 50, `${label}: ${s.small} cells are cut 4 a side, as the core writes them`)
      check(top > 500 && face > 500, `${label}: ${top} pixels of sidewalk and ${face} of kerb face to judge`)
      check(wrongTop + wrongFace === 0, `${label}: the edge is on the kerb's line (${wrongTop} sidewalk pixels over the road, ${wrongFace} face pixels on the sidewalk, worst ${(worst * 10).toFixed(1)} cm, 2 allowed)`)
      check(holes === 0, `${label}: nothing at the kerb is taken for a hole (${holes} pixels)`)
    }
  }
} catch (e) {
  check(false, `kerb-edge: ${e.message}`)
}
await finish('kerb-edge')
