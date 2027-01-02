// The name and the words over a person's head stay readable as the player walks up (#3228). The people pass
// (engine/page/people.ts) draws a real plate into a small made-up street, a house front far behind and striped paving
// before it, each with its true depth, motion and plane, and the real temporal pass (engine/page/taa.ts) resolves it
// frame by frame. At moments of the walk the plate is compared with the same view held still until it has settled:
//   - `like`: how well the two pictures of the plate agree (correlation of their brightness, 1 is the same lettering);
//   - `contrast`: how much of the settled lettering's contrast is left (the slope of one on the other).
// Walks: up to the person with the house behind; with the background going from house to paving; the person running with
// the camera keeping up, and past a still camera; a new line while walking; a name alone, close by and fading in far off; and
// everything still; and right up to the person and stop there, where what the plate has just left must not keep its letters. All
// at native resolution and at the 67% upscale.
// Two people of one name, 6 m apart: each plate keeps its own past when they can be told apart, and has none when they cannot.
// Around the plate, and through its dark ground, the picture must be the one without a plate, and the motion the plate writes
// must be its own. A wall before the plate hides it or not by the plate's
// own 28-cell allowance, counted in pixels.
// A small scene: no city, no marcher, no person's body, no fog or glow after it.
//
//   node engine/test/label-smear-gpu.ts [--module <another people.ts>] [--pictures <folder>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { start } from './kit.mjs'

// The limits stand between what was measured with and without the plate's own motion (RTX 4090, both resolutions, all moments):
/** The least a plate in motion may agree with the settled one, and keep of its contrast: with 0.920 and 0.84 at the worst, without 0.758 and 0.71 at the best. */
const LIKE = 0.85, CONTRAST = 0.78
/** The same for a name still fading in far off, whose settled picture is not fading: with 0.834 and 0.63, and 0.705 and 0.53 when a faint plate takes the motion of what is seen through it. */
const FAR_LIKE = 0.77, FAR_CONTRAST = 0.58
/** The most the picture may differ from the one without a plate (mean brightness, 0 to 1): in a strip at the plate's edge (with 0.041, without 0.144), in the band round it (0.010, 0.023), beyond (0.00015, 0.00066), and through its ground (0.035, 0.058). */
const EDGE = 0.055, ROUND = 0.014, BEYOND = 0.0003, THROUGH = 0.045
/** How far the motion written may be from the plate's own, pixels (with 0.005, without up to 2.6). */
const OFF = 0.03

const arg = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : null }
const moduleFile = arg('module'), pictures = arg('pictures')
if (pictures) mkdirSync(pictures, { recursive: true })

const { url, page: openPage, check, finish } = await start(undefined)
try {
  const page = await openPage({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-label-smear', (r: any) => r.fulfill({
    contentType: 'text/html', headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><title>labels in motion</title>',
  }))
  if (moduleFile) {
    const body = stripTypeScriptTypes(readFileSync(moduleFile, 'utf8'))
    await page.route('**/page/people.ts', (r: any) => r.fulfill({ contentType: 'text/javascript', body }))
  }
  await page.goto(`${url}/probe-label-smear`)

  const result = await page.evaluate(async (wantPictures: boolean) => {
    type V3 = [number, number, number]
    type Cam = { eye: V3; forward: V3; right: V3; up: V3; tanHalf: number }
    type Moment = { cam: Cam; at: V3; says: string }
    type Rect = [x0: number, y0: number, x1: number, y1: number]
    // (Through a name, so that the type check does not follow the page's own addresses.)
    const load = (path: string): Promise<any> => import(path)
    const { openGpu, shader, viewProjection, NEAR } = await load('/probe/gpu.ts')
    const { VELOCITY_FORMAT, GLOBALS_BYTES, PANES_FORMAT } = await load('/page/march.ts')
    const { people } = await load('/page/people.ts')
    const { createTaa } = await load('/page/taa.ts')
    const { upscaleJitter } = await load('/page/taa-config.ts')
    const { SunMaps, setSunSide } = await load('/page/sun.ts')
    const { LIGHTS_BYTES } = await load('/page/lights.ts')
    const { signPainter } = await load('/page/sign-paint.ts')
    const { device } = await openGpu()
    const gpuErrors: string[] = []
    device.addEventListener('uncapturederror', (ev: any) => gpuErrors.push(String(ev.error?.message ?? ev.error)))

    const W = 1280, H = 720, TAN = 0.554, HDR = 'rgba16float'
    // (As far from zero as the city's streets are.)
    const HOME: V3 = [519_971, 569, 668_909]
    const use = GPUTextureUsage

    // ── The street ──
    const mod = await shader(device, 'label-smear-scene', /* wgsl */ `
struct S {
  eye: vec4f, right: vec4f, up: vec4f, forward: vec4f,  // from HOME; the scaled axes of the picture
  size: vec2f, jitter: vec2f,
  wall: vec4f,                                          // a wall before the person: where (z), its left and right, its height (0: none)
  now: mat4x4f, was: mat4x4f,
}
@group(0) @binding(0) var<uniform> s: S;
const HOUSE = 400.0;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
struct Hit { p: vec3f, kind: u32, depth: f32 }
fn trace(at: vec2f) -> Hit {
  let ndc = (at / s.size * 2.0 - 1.0) * vec2f(1.0, -1.0) + s.jitter;
  let d = s.forward.xyz + s.right.xyz * ndc.x + s.up.xyz * ndc.y;
  var t = 1e6;
  var kind = 0u;
  if (d.y < 0.0) { t = -s.eye.y / d.y; kind = 1u; }
  let th = (HOUSE - s.eye.z) / d.z;
  if (th > 0.0 && th < t && s.eye.y + d.y * th < 220.0) { t = th; kind = 2u; }
  let tw = (s.wall.x - s.eye.z) / d.z;
  let w = s.eye.xyz + d * tw;
  if (s.wall.w > 0.0 && tw > 0.0 && tw < t && w.x > s.wall.y && w.x < s.wall.z && w.y < s.wall.w) { t = tw; kind = 3u; }
  // (The axis ahead is of length one and the others lie across it: t is how far ahead it is.)
  return Hit(s.eye.xyz + d * t, kind, select(${NEAR} / t, 0.0, kind == 0u));
}
fn paint(h: Hit) -> vec3f {
  if (h.kind == 0u) { return vec3f(0.16, 0.38, 0.85); }
  if (h.kind == 3u) { return vec3f(0.30, 0.28, 0.25); }
  if (h.kind == 2u) {
    // A brick front: windows in pale frames, a course between the floors.
    let c = vec2f(fract(h.p.x / 34.0), fract(h.p.y / 44.0));
    if (c.y > 0.95) { return vec3f(0.62, 0.55, 0.40); }
    if (all(abs(c - 0.5) < vec2f(0.20, 0.28))) { return vec3f(0.03, 0.045, 0.06); }
    if (all(abs(c - 0.5) < vec2f(0.26, 0.33))) { return vec3f(0.62, 0.55, 0.40); }
    return vec3f(0.22, 0.075, 0.055) * (0.85 + 0.15 * step(0.5, fract(h.p.y / 4.0)));
  }
  // Paving with its joints, and a crossing's white stripes beyond the person.
  if (h.p.z > 30.0 && h.p.z < 90.0) { return mix(vec3f(0.09), vec3f(0.80), step(0.5, fract(h.p.x / 16.0))); }
  let j = abs(fract(h.p.xz / 15.0) - 0.5);
  return mix(vec3f(0.42, 0.40, 0.37), vec3f(0.16), step(0.485, max(j.x, j.y)));
}
struct Seen { @location(0) colour: vec4f, @location(1) velocity: vec2f, @builtin(frag_depth) depth: f32 }
@fragment fn fs(@builtin(position) at: vec4f) -> Seen {
  let h = trace(at.xy);
  let a = s.now * vec4f(h.p, 1.0);
  let b = s.was * vec4f(h.p, 1.0);
  return Seen(vec4f(paint(h), 1.0), (b.xy / b.w - a.xy / a.w) * vec2f(0.5, -0.5), h.depth);
}
// What the marcher would say was hit: the cell, its kind and face, and the depth it marched.
struct Vis { @location(0) v0: vec4u, @location(1) v1: vec4f }
@fragment fn fsVis(@builtin(position) at: vec4f) -> Vis {
  let h = trace(at.xy);
  if (h.kind == 0u) { return Vis(vec4u(0u), vec4f(-1.0, 0.0, 0.0, 0.0)); }
  let face = select(5u, 3u, h.kind == 1u);
  return Vis(vec4u(bitcast<vec3u>(vec3i(floor(h.p + 0.01))), (face << 20u) | (1u << 23u) | 1u), vec4f(1.0, 0.0, 0.0, h.depth));
}`)
    const sceneU = new Float32Array(56)
    const uniforms = device.createBuffer({ size: sceneU.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const sceneBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
    const sceneLayout = device.createPipelineLayout({ bindGroupLayouts: [sceneBgl] })
    const sceneGroup = device.createBindGroup({ layout: sceneBgl, entries: [{ binding: 0, resource: { buffer: uniforms } }] })
    const street = await device.createRenderPipelineAsync({
      layout: sceneLayout, vertex: { module: mod, entryPoint: 'vs' }, primitive: { topology: 'triangle-list' },
      fragment: { module: mod, entryPoint: 'fs', targets: [{ format: HDR }, { format: VELOCITY_FORMAT }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    })
    const streetVis = await device.createRenderPipelineAsync({
      layout: sceneLayout, vertex: { module: mod, entryPoint: 'vs' }, primitive: { topology: 'triangle-list' },
      fragment: { module: mod, entryPoint: 'fsVis', targets: [{ format: 'rgba32uint' }, { format: 'rgba32float' }] },
    })

    // ── The person: only their plate. They have a character, as the city's people do, and it is not drawn here. ──
    setSunSide(512)
    const march = {
      globals: device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      sun: new SunMaps(device, 1, [0.3, 0.8, 0.5]),
      localLights: { buffer: device.createBuffer({ size: LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }) },
      panes: () => panes,
    }
    const panes = device.createTexture({ size: [W, H], format: PANES_FORMAT, usage: use.TEXTURE_BINDING }).createView()
    let painted = 0
    const painter = { paint: signPainter().paint, plate: async (job: unknown) => { const made = await signPainter().plate(job); painted++; return made } }
    const character = { beginFrame() {}, claim: () => 'skinned', prepare: () => false, record() {}, castsOwnShadows: true }
    const makeCrowd = async () => {
      const crowd = await people(device, HDR, march, { painter })
      crowd.characters = character
      return crowd
    }

    const texture = (format: GPUTextureFormat, size: number[]) => device.createTexture({ size, format, usage: use.RENDER_ATTACHMENT | use.TEXTURE_BINDING | use.COPY_SRC })
    const table = new Float32Array(65536)
    for (let h = 0; h < 65536; h++) { const e = (h >> 10) & 31, f = h & 1023, s = h & 0x8000 ? -1 : 1; table[h] = e === 0 ? s * 2 ** -24 * f : s * 2 ** (e - 15) * (1 + f / 1024) }
    /** A picture as it is shown, near enough: 0 to 1 a channel. */
    const readPicture = async (from: GPUTexture, w: number, h: number) => {
      const row = Math.ceil((w * 8) / 256) * 256
      const buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: from }, { buffer, bytesPerRow: row }, [w, h])
      device.queue.submit([enc.finish()])
      await buffer.mapAsync(GPUMapMode.READ)
      const raw = new Uint16Array(buffer.getMappedRange()), out = new Float32Array(w * h * 3)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) {
        out[(y * w + x) * 3 + c] = Math.min(1, Math.max(0, table[raw[y * (row / 2) + x * 4 + c]])) ** (1 / 2.2)
      }
      buffer.destroy()
      return out
    }
    type Picture = Float32Array
    const lum = (p: Picture, i: number) => 0.2126 * p[i * 3] + 0.7152 * p[i * 3 + 1] + 0.0722 * p[i * 3 + 2]

    const camera = (eye: V3, pitch: number, turn = 0): Cam => {
      const c = Math.cos(pitch), s = Math.sin(pitch), a = Math.cos(turn), b = Math.sin(turn)
      return { eye: [HOME[0] + eye[0], HOME[1] + eye[1], HOME[2] + eye[2]], forward: [c * b, s, c * a], right: [a, 0, -b], up: [-s * b, c, -s * a], tanHalf: TAN }
    }
    const WALLS = { none: [0, 0, 0, 0] } as const
    /** Where the plate's foot is on the screen, 0 to 1 across and down: 19.5 cells over the person's feet. */
    const foot = ({ cam, at }: Moment) => {
      const d = at.map((v, k) => v + (k === 1 ? 19.5 : 0) - cam.eye[k]), dot = (a: V3) => d[0] * a[0] + d[1] * a[1] + d[2] * a[2], z = dot(cam.forward) * TAN * 2
      return [0.5 + dot(cam.right) / (z * W / H), 0.5 - dot(cam.up) / z]
    }

    /** One eye's pictures, frame after frame: what is drawn, and what the temporal pass makes of it. */
    const makeEye = async (scale: number, named: boolean) => {
      const w = Math.round(W * scale), h = Math.round(H * scale), size = [w, h]
      const colour = texture(HDR, size), velocity = texture(VELOCITY_FORMAT, size), depth = texture('depth32float', size), vis0 = texture('rgba32uint', size), vis1 = texture('rgba32float', size)
      const views = { colour: colour.createView(), velocity: velocity.createView(), depth: depth.createView(), vis0: vis0.createView(), vis1: vis1.createView() }
      const crowd = await makeCrowd(), taa = await createTaa(device, [W, H])
      const person = { at: HOME, yaw: 0, seed: 4242, walking: 0, stride: 0, name: 'Nico', says: '' }
      let twin: object | null = null
      crowd.from.push(() => twin ? [{ ...person, ...(twin as any).first }, { ...person, at: [person.at[0] + 60, person.at[1], person.at[2]], ...(twin as any).second }] : [person])
      let was: Cam | null = null, frame = 0, drew = false, fresh = false
      const step = (m: Moment, wall: readonly number[] = WALLS.none) => {
        const first = was === null, before = was ?? m.cam
        const j = upscaleJitter(frame++, w, W), jitter = [(2 * j[0]) / w, (-2 * j[1]) / h]
        const near = (c: Cam) => ({ ...c, eye: c.eye.map((v, k) => v - HOME[k]) as V3 }), now = near(m.cam), aspect = w / h
        sceneU.set([...now.eye, 0, ...m.cam.right.map((v) => v * TAN * aspect), 0, ...m.cam.up.map((v) => v * TAN), 0, ...m.cam.forward, 0, w, h, ...jitter, ...wall])
        sceneU.set(viewProjection(now, aspect, NEAR, 1e5), 24)
        sceneU.set(viewProjection(near(before), aspect, NEAR, 1e5), 40)
        device.queue.writeBuffer(uniforms, 0, sceneU)
        person.at = m.at; person.says = m.says
        const temporal = { ndcJitter: jitter, prevView: first ? null : before, prevAspect: aspect, writeVelocity: true }
        drew = named && crowd.prepare({ size, format: HDR }, m.cam, 0, true, temporal)
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [views.colour, views.velocity].map((view) => ({ view, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' })),
          depthStencilAttachment: { view: views.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
        })
        pass.setPipeline(street); pass.setBindGroup(0, sceneGroup); pass.draw(3)
        if (drew) crowd.record(pass)
        pass.end()
        const marked = enc.beginRenderPass({ colorAttachments: [views.vis0, views.vis1].map((view) => ({ view, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' })) })
        marked.setPipeline(streetVis); marked.setBindGroup(0, sceneGroup); marked.draw(3)
        marked.end()
        taa.resolve(enc, {
          color: views.colour, depth: views.depth, velocity: views.velocity, vis0: views.vis0, vis1: views.vis1,
          renderSize: size, allocSize: size, outputSize: [W, H], jitter: j, view: m.cam, prevView: first ? null : before, prevAspect: aspect,
          marchScale: 1, voxelHistory: 'steady', dt: 1 / 60, reset: first || fresh,
        })
        device.queue.submit([enc.finish()])
        was = m.cam; fresh = false
      }
      /** Every line's plate is painted and in the sheet before anything is measured. */
      const ready = async (m: Moment, lines: string[]) => {
        for (const says of named ? lines : []) {
          const want = painted + 1
          person.says = says
          for (let k = 0; k < 400 && painted < want; k++) { crowd.prepare({ size, format: HDR }, m.cam, 0, true); await new Promise((r) => setTimeout(r, 5)) }
          if (painted < want) throw new Error(`the plate "${says}" was never painted`)
          await new Promise((r) => setTimeout(r, 5))
        }
      }
      return {
        w, h, step, ready,
        /** The next frame is a new beginning: no past picture, no past plate. */
        forget() { was = null; frame = 0; taa.reset() },
        /** The next frame is the walk's next, but the temporal pass has seen none before it. */
        anew() { fresh = true; taa.reset() },
        shown: () => readPicture(taa.texture, W, H),
        raw: () => readPicture(colour, w, h),
        /** Without a character renderer attached, unclaimed people stay hidden (zero voxel figures). */
        unclaimed(on: boolean) { crowd.characters = on ? null : character },
        /** Adds a carried box prop on the skinned person so the box pass and plate pass share a frame. */
        carryBox(on: boolean) {
          if (on) {
            (person as any).handR = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, person.at[0] + 2, person.at[1] + 10, person.at[2]])
            ;(person as any).look = { carry: [{ on: 'handR', at: [0, 0, 0], size: [1.5, 1.5, 1.5], colour: '#cc4433' }] }
          } else {
            delete (person as any).handR
            delete (person as any).look
          }
        },
        drawn: () => ({ ...crowd.drawn }),
        /** Without a name, and with nothing said, there is no plate over them. */
        nameless(on: boolean) { person.name = on ? '' : 'Nico' },
        /** Another person 6 m to the right of them, the same but for what is given. */
        pair(first: object, second: object) { twin = { first, second } },
        /** What was written as the plate's motion, pixels of the whole screen: just over its foot, and how many of its middle row say they have no past. */
        async motion(m: Moment) {
          const row = Math.ceil((w * 4) / 256) * 256, buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), enc = device.createCommandEncoder()
          enc.copyTextureToBuffer({ texture: velocity }, { buffer, bytesPerRow: row }, [w, h])
          device.queue.submit([enc.finish()])
          await buffer.mapAsync(GPUMapMode.READ)
          const raw = new Uint16Array(buffer.getMappedRange()), f = foot(m), x = Math.floor(f[0] * w), y = Math.floor(f[1] * h) - 2
          const at = (x: number, y: number) => [table[raw[y * (row / 2) + x * 2]], table[raw[y * (row / 2) + x * 2 + 1]]]
          let unknown = 0
          for (let d = -24; d < 24; d++) if (at(x + d, y)[0] >= 1.5) unknown++
          const v = at(x, y)
          buffer.destroy()
          return { v: [v[0] * W, v[1] * H], unknown: unknown / 48 }
        },
        /** How much of the whole screen was written as having no past. */
        async lost() {
          const row = Math.ceil((w * 4) / 256) * 256, buffer = device.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), enc = device.createCommandEncoder()
          enc.copyTextureToBuffer({ texture: velocity }, { buffer, bytesPerRow: row }, [w, h])
          device.queue.submit([enc.finish()])
          await buffer.mapAsync(GPUMapMode.READ)
          const raw = new Uint16Array(buffer.getMappedRange())
          let n = 0
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (table[raw[y * (row / 2) + x * 2]] >= 1.5) n++
          buffer.destroy()
          return n / (w * h)
        },
        destroy() { taa.destroy(); crowd.destroy?.(); for (const t of [colour, velocity, depth, vis0, vis1]) t.destroy() },
      }
    }

    /** The smallest upright rectangle round every pixel of `a` that differs from `b`. */
    const differs = (a: Picture, b: Picture, w: number): Rect => {
      const r: Rect = [1e9, 1e9, -1, -1]
      for (let i = 0; i < a.length / 3; i++) if (Math.abs(lum(a, i) - lum(b, i)) > 0.02) { const x = i % w, y = (i / w) | 0; r[0] = Math.min(r[0], x); r[1] = Math.min(r[1], y); r[2] = Math.max(r[2], x); r[3] = Math.max(r[3], y) }
      return r
    }
    const score = (moved: Picture, settled: Picture, r: Rect) => {
      let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0
      for (let y = r[1]; y <= r[3]; y++) for (let x = r[0]; x <= r[2]; x++) { const i = y * W + x, p = lum(moved, i), q = lum(settled, i); n++; a += p; b += q; aa += p * p; bb += q * q; ab += p * q }
      const va = aa / n - (a / n) ** 2, vb = bb / n - (b / n) ** 2, c = ab / n - (a / n) * (b / n)
      return { like: c / Math.sqrt(Math.max(1e-9, va * vb)), contrast: c / Math.max(1e-9, vb) }
    }
    /**
     * How far the picture is from the one without a plate: the mean in the strip of the 2nd to the 5th pixel outside it, in the band
     * of the 24 after those, and the mean and most of all beyond. (Its own soft edge is in the first.) Of several without one, how far it
     * is outside all of them. With `where`, only the pixels in which that picture is not the first of them.
     */
    const around = (p: Picture, bare: Picture[], r: Rect, where: Picture | null = null) => {
      let edge = 0, edgeN = 0, band = 0, bandN = 0, rest = 0, restN = 0, most = 0
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const out = Math.max(r[0] - x, x - r[2], r[1] - y, y - r[3])
        if (out <= 1) continue
        const i = y * W + x, l = lum(p, i)
        let lo = lum(bare[0], i), hi = lo
        if (where && Math.abs(lum(where, i) - lo) < 0.004) { if (out > 29) restN++; continue }
        for (let k = 1; k < bare.length; k++) { const q = lum(bare[k], i); lo = Math.min(lo, q); hi = Math.max(hi, q) }
        const d = Math.max(0, lo - l, l - hi)
        if (out <= 5) { edge += d; edgeN++ } else if (out <= 29) { band += d; bandN++ } else { rest += d; restN++; most = Math.max(most, d) }
      }
      return { edge: edge / edgeN, band: band / bandN, rest: rest / restN, most }
    }
    /**
     * What lies behind, seen through the plate's dark ground: the mean difference from the picture without a plate, darkened as the
     * plate darkens it (sign-paint.ts: 0.88 of a near black, 0.62 under a name alone; less as it fades in from 90 m to 70 m). Away from the letters, which are where the settled plate is not that.
     */
    const through = (p: Picture, settled: Picture, bare: Picture, r: Rect, cover: number) => {
      const dark = (i: number) => { let l = 0; for (let c = 0; c < 3; c++) l += [0.2126, 0.7152, 0.0722][c] * (bare[i * 3 + c] ** 2.2 * (1 - cover) + 0.0043 * cover) ** (1 / 2.2); return l }
      let sum = 0, n = 0
      for (let y = r[1] + 4; y <= r[3] - 4; y++) for (let x = r[0] + 8; x <= r[2] - 8; x++) {
        let letter = false
        for (let v = -2; v <= 2 && !letter; v++) for (let u = -2; u <= 2 && !letter; u++) { const i = (y + v) * W + x + u; letter = lum(settled, i) - dark(i) > 0.15 }
        if (!letter) { sum += Math.abs(lum(p, y * W + x) - dark(y * W + x)); n++ }
      }
      return { through: sum / Math.max(1, n), ground: n }
    }
    const shots: [string, string][] = []
    const shoot = async (name: string, p: Picture, r: Rect) => {
      if (!wantPictures) return
      // The plate twice its size above, the whole picture below.
      const canvas = new OffscreenCanvas(W, H), pen = canvas.getContext('2d')!, px = pen.createImageData(W, H)
      for (let i = 0; i < W * H; i++) { for (let c = 0; c < 3; c++) px.data[i * 4 + c] = p[i * 3 + c] * 255; px.data[i * 4 + 3] = 255 }
      pen.putImageData(px, 0, 0)
      const all = new OffscreenCanvas(W, H + 200), put = all.getContext('2d')!
      const cw = r[2] - r[0] + 41, ch = r[3] - r[1] + 21
      put.imageSmoothingEnabled = false
      put.drawImage(canvas, r[0] - 20, r[1] - 10, cw, ch, 0, 0, cw * 2, ch * 2)
      put.drawImage(canvas, 0, 200)
      const bytes = new Uint8Array(await (await all.convertToBlob({ type: 'image/png' })).arrayBuffer())
      let text = ''
      for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768))
      shots.push([name, btoa(text)])
    }

    // ── The walks: at a run, 6 m/s, which is one cell a frame at 60 frames a second. ──
    const LINE = 'Straight through the stripes!', OTHER = 'Mind the kerb on the left.'
    const mix = (a: number, b: number, t: number) => a + (b - a) * t
    const from = (k: number): V3 => [-9 + k * 0.02, 0, -260 + k]
    const WALKS: Record<string, { at: number[]; moment: (k: number) => Moment; anew?: number[] }> = {
      // Level, so that the house is behind the plate the whole way.
      'up to them, the house behind': { at: [60, 130, 190], moment: (k) => ({ cam: camera([from(k)[0], 15, from(k)[2]], -0.02), at: HOME, says: LINE }) },
      // From level to well above: the plate goes from the house down over the crossing and the paving.
      'from house to paving': { at: [60, 130, 190], moment: (k) => { const t = Math.min(1, k / 180); return { cam: camera([from(k)[0], mix(16, 62, t), from(k)[2]], mix(-0.02, -0.5, t)), at: HOME, says: LINE } } },
      // They run across and away, and the camera keeps its place behind them: the plate stands still on the screen.
      'they run, the camera keeps up': { at: [60, 130, 190], moment: (k) => { const at: V3 = [k * 0.7, 0, k * 0.7]; return { cam: camera([at[0] - 9, 34, at[2] - 90], -0.2), at: [HOME[0] + at[0], HOME[1], HOME[2] + at[2]], says: LINE } } },
      // They run across while the camera stands.
      'they run past, the camera still': { at: [60, 130, 190], moment: (k) => ({ cam: camera([0, 34, -110], -0.2), at: [HOME[0] - 45 + k * 0.45, HOME[1], HOME[2]], says: LINE }) },
      // A new line at frame 130, looked at on that frame, the next and the fourth.
      'a new line on the way': { at: [130, 131, 133], moment: (k) => ({ cam: camera([from(k)[0], 15, from(k)[2]], -0.02), at: HOME, says: k < 130 ? OTHER : LINE }) },
      // Only a name, from where it is half faded in to where it is whole.
      'only a name, far off': { at: [60, 130, 190], moment: (k) => ({ cam: camera([from(k)[0], 15, -880 + k], -0.02), at: HOME, says: '' }) },
      // The same name close by, its ground less than the words' own (0.62, not 0.88), over the house and then the paving.
      'only a name, close by': { at: [60, 130, 190], moment: (k) => ({ ...WALKS['from house to paving'].moment(k), says: '' }) },
      // (`anew`: where the past of four more walks without a plate begins. What a plate has just left has no older past than that either,
      // and at 67% a wall's edges differ by its age alone, by more than BEYOND.)
      // On to a metre and a half from them at the same run, and there they stop: the plate has just gone up over the house.
      'right up to them, and stop': { at: [246, 247, 249, 254, 278], anew: [150, 200, 225, 240], moment: (k) => ({ cam: camera([from(Math.min(k, 246))[0], 15, from(Math.min(k, 246))[2]], -0.02), at: HOME, says: LINE }) },
      'nobody moves': { at: [60], moment: () => ({ cam: camera([-7, 30, -110], -0.16), at: HOME, says: LINE }) },
    }
    const walks: { scale: number; walk: string; frame: number; rect: Rect; like: number; contrast: number; edge: number; band: number; rest: number; most: number; through: number; ground: number; off: number; unknown: number; ages: number | null; young: number[] }[] = []
    const carried: { scale: number; off: number; unknown: number; moved: number; unclaimedPeople: number; unclaimedBoxes: number }[] = []
    const pairs: { pair: string; scale: number; told: { v: number[]; unknown: number }[] }[] = []
    const gone: { scale: number; frame: number; off: number }[] = []
    const passed: { scale: number; pass: string; plate: number; most: number; lost: number }[] = []
    const SCALES = [1, 0.67]
    for (const scale of SCALES) {
      const moving = await makeEye(scale, true), still = await makeEye(scale, true), bare = await makeEye(scale, false), others = [await makeEye(scale, false), await makeEye(scale, false), await makeEye(scale, false), await makeEye(scale, false)]
      const start = WALKS['nobody moves'].moment(0)
      for (const eye of [moving, still]) await eye.ready(start, [LINE, OTHER, ''])
      for (const [walk, { at, moment, anew }] of Object.entries(WALKS)) {
        moving.forget(); bare.forget()
        for (const eye of others) eye.forget()
        for (let k = 0; k <= at[at.length - 1]; k++) {
          const m = moment(k)
          moving.step(m); bare.step(m)
          if (anew) for (const [i, eye] of others.entries()) { if (k === anew[i]) eye.anew(); eye.step(m) }
          if (!at.includes(k)) continue
          const seen = await moving.shown(), without = await bare.shown()
          const told = await moving.motion(m), now = foot(m), then = foot(moment(Math.max(0, k - 1)))
          const off = Math.hypot(told.v[0] - (then[0] - now[0]) * W, told.v[1] - (then[1] - now[1]) * H)
          // The same view held still: 48 frames settle it.
          still.forget()
          for (let f = 0; f < 48; f++) still.step(m)
          const settled = await still.shown(), olds: Picture[] = []
          if (anew) for (const eye of others) olds.push(await eye.shown())
          // Where the plate is: this frame as drawn, against the same frame without it.
          const drawn = differs(await moving.raw(), await bare.raw(), moving.w)
          const r = drawn.map((v, i) => i < 2 ? Math.floor(v / scale) : Math.ceil(v / scale)) as Rect
          walks.push({ scale, walk, frame: k, rect: r, ...score(seen, settled, r), ...around(seen, [without], r), ...through(seen, settled, without, r, (m.says ? 0.88 : 0.62) * Math.min(1, (900 - Math.hypot(...m.at.map((v, i) => v + (i === 1 ? 9 : 0) - m.cam.eye[i]))) / 200)), off, unknown: told.unknown, ages: anew ? around(seen, [without, ...olds], r).rest : null, young: olds.map((p) => around(p, [without], r, seen).rest) })
          await shoot(`${scale} ${walk} ${k}`, seen, r)
          if (k === at[at.length - 1]) await shoot(`${scale} ${walk} ${k} settled`, settled, r)
          if (anew) await shoot(`${scale} ${walk} ${k} no plate`, without, r)
        }
      }
      // Without a character renderer, unclaimed people draw 0 voxel boxes; with a skinned character carrying a box prop in the same pass, the plate keeps its own motion.
      const { moment } = WALKS['they run past, the camera still']
      moving.forget(); moving.unclaimed(true)
      moving.step(moment(0))
      const noChar = moving.drawn()
      moving.unclaimed(false); moving.forget(); moving.carryBox(true)
      for (let k = 0; k < 4; k++) moving.step(moment(k))
      const told = await moving.motion(moment(3)), now = foot(moment(3)), then = foot(moment(2)), moved = (then[0] - now[0]) * W
      carried.push({ scale, off: Math.hypot(told.v[0] - moved, told.v[1] - (then[1] - now[1]) * H), unknown: told.unknown, moved, unclaimedPeople: noChar.people, unclaimedBoxes: noChar.boxes })
      moving.carryBox(false)
      // The plate goes, and the wall behind it is whole at once.
      const shut = WALKS['nobody moves'].moment(0), none = { ...shut, says: '' }
      moving.forget(); bare.forget()
      for (let k = 0; k < 48; k++) { moving.step(shut); bare.step(shut) }
      const at = differs(await moving.shown(), await bare.shown(), W)
      moving.nameless(true)
      for (let k = 1; k <= 4; k++) {
        moving.step(none); bare.step(none)
        const a = await moving.shown(), b = await bare.shown()
        let sum = 0, n = 0
        for (let y = at[1]; y <= at[3]; y++) for (let x = at[0]; x <= at[2]; x++) { sum += Math.abs(lum(a, y * W + x) - lum(b, y * W + x)); n++ }
        gone.push({ scale, frame: k, off: sum / n })
      }
      moving.nameless(false)
      // The eye shoots past them in one picture: their plate goes, and the rest of the street keeps its past.
      for (const [pass, [a, b, roll]] of Object.entries({
        'level, from a metre and a half before them': [camera([0, 20.27, -15], 0), camera([0, 20.27, -1.2], 0), 0],
        'down past their head, turning left': [camera([0, 32.1, 2], -1.4), camera([-3, 17, 0], -1.4, -0.45), 0.45],
        'down past their head, turning right': [camera([0, 32.1, 2], -1.4), camera([-3, 17, 0], -1.4, 0.45), 0.45],
      } as Record<string, [Cam, Cam, number]>)) {
        const before: Moment = { cam: a, at: HOME, says: LINE }
        moving.forget(); bare.forget()
        for (let k = 0; k < 8; k++) { moving.step(before); bare.step(before) }
        const near = differs(await moving.raw(), await bare.raw(), moving.w)
        moving.step({ ...before, cam: b }); bare.step({ ...before, cam: b })
        // At most: where it was, turned (looking down, a turn of the eye rolls it), and an eighth of the screen more on every side.
        const wide = (near[2] - near[0] + 1) / moving.h, tall = (near[3] - near[1] + 1) / moving.h, across = W / H
        const most = (wide * Math.cos(roll) + tall * Math.sin(roll) + across / 4) * (wide * Math.sin(roll) + tall * Math.cos(roll) + 1 / 4) / across
        passed.push({ scale, pass, plate: wide * tall / across, most, lost: await moving.lost() - await bare.lost() })
      }
      // Two of one name (and so one seed), and nobody moves.
      const m: Moment = { cam: camera([30, 15, -110], -0.02), at: HOME, says: LINE }, other: Moment = { ...m, at: [HOME[0] + 60, HOME[1], HOME[2]] }
      for (const [pair, [first, second]] of Object.entries({
        'two of one name, told apart': [{ who: 'a' }, { who: 'b' }],
        'two of one name with other words, told apart': [{ who: 'a' }, { who: 'b', says: OTHER }],
        'two of one name, not told apart': [{}, {}],
        'two of one name with other words, not told apart': [{}, { says: OTHER }],
      })) {
        moving.pair(first, second); moving.forget()
        for (let k = 0; k < 48; k++) moving.step(m)
        pairs.push({ pair, scale, told: [await moving.motion(m), await moving.motion(other)] })
      }
      for (const eye of [moving, still, bare, ...others]) eye.destroy()
    }

    // ── A wall before the plate. The plate's foot is 110 cells ahead, and it counts as 28 nearer. ──
    const hidden: { wall: string; scale: number; pixels: number }[] = []
    for (const scale of SCALES) {
      const eye = await makeEye(scale, true), bare = await makeEye(scale, false)
      const m: Moment = { cam: camera([0, 19.5, -110], 0), at: HOME, says: LINE }
      await eye.ready(m, [LINE])
      const places: Record<string, readonly number[]> = { none: WALLS.none, '10 before': [-10, -200, 200, 90], '27 before': [-27, -200, 200, 90], '29 before': [-29, -200, 200, 90], '60 before': [-60, -200, 200, 90], '60 before, its left half': [-60, -200, 0, 90] }
      for (const [wall, where] of Object.entries(places)) {
        eye.forget(); bare.forget()
        eye.step(m, where); bare.step(m, where)
        const a = await eye.raw(), b = await bare.raw()
        let pixels = 0
        for (let i = 0; i < a.length / 3; i++) if (a[i * 3] !== b[i * 3] || a[i * 3 + 1] !== b[i * 3 + 1] || a[i * 3 + 2] !== b[i * 3 + 2]) pixels++
        hidden.push({ wall, scale, pixels })
      }
      eye.destroy(); bare.destroy()
    }
    return { walks, carried, gone, passed, pairs, hidden, shots, errors: gpuErrors }
  }, Boolean(pictures))

  for (const [name, png] of result.shots) writeFileSync(join(pictures!, `${name.replaceAll(/[ ,]+/g, '-')}.png`), Buffer.from(png, 'base64'))
  check(result.errors.length === 0, `the plate, the street and the temporal pass draw without a GPU error${result.errors.length ? `: ${result.errors[0]}` : ''}`)
  if (pictures) writeFileSync(join(pictures, 'numbers.json'), JSON.stringify({ walks: result.walks, carried: result.carried, pairs: result.pairs, hidden: result.hidden }, null, 1))
  for (const w of result.walks) {
    const say = `${w.walk}, frame ${w.frame}, at ${w.scale}`
    const far = w.walk === 'only a name, far off', like = far ? FAR_LIKE : LIKE, contrast = far ? FAR_CONTRAST : CONTRAST
    check(w.like >= like && w.contrast >= contrast, `${say}: the lettering is the settled one's (like ${w.like.toFixed(3)}, at least ${like}; contrast ${w.contrast.toFixed(2)}, at least ${contrast})`)
    const beyond = w.ages ?? w.rest, than = w.ages === null ? '' : ` from all of any age, ${w.rest.toFixed(5)} from the oldest, which the younger are themselves by ${w.young.map((v: number) => v.toFixed(5)).join(', ')}`
    check(w.edge <= EDGE && w.band <= ROUND && beyond <= BEYOND, `${say}: round it the picture is the one without a plate (at its edge ${w.edge.toFixed(4)}, near ${w.band.toFixed(4)}, beyond ${beyond.toFixed(5)}${than}, most ${w.most.toFixed(3)})`)
    check(w.through <= THROUGH, `${say}: what lies behind shows through its dark ground as it is (${w.through.toFixed(4)} over ${w.ground} px)`)
    // Only words that were not there a picture ago have no past. Every plate without one would look sharp too, and shimmer.
    if (w.walk === 'a new line on the way' && w.frame === 130) check(w.unknown === 1, `${say}: new words say they have no past (${w.unknown} of them)`)
    else check(w.unknown === 0 && w.off < OFF, `${say}: the plate carries its own motion (${w.off.toFixed(3)} px off, ${w.unknown} without a past)`)
  }
  for (const f of result.carried) check(f.unclaimedPeople === 0 && f.unclaimedBoxes === 0 && f.unknown === 0 && f.off < OFF && Math.abs(f.moved) > 1, `at ${f.scale}: unclaimed people draw 0 voxel boxes (${f.unclaimedPeople}/${f.unclaimedBoxes}) and a plate over a skinned carrier keeps its own motion (${f.off.toFixed(3)} px off of ${f.moved.toFixed(2)}, ${f.unknown} without a past)`)
  for (const g of result.gone) check(g.off <= EDGE, `at ${g.scale}: ${g.frame} after the plate went, the picture there is the one without a plate (${g.off.toFixed(4)})`)
  // (Something is lost: what the plate has left is there. A tenth over for its rim.)
  for (const p of result.passed) check(p.lost > p.plate / 2 && p.lost <= p.most * 1.1, `at ${p.scale}: shooting past a person, ${p.pass}, takes the past from no more than round their plate's place (${(p.lost * 100).toFixed(1)}% of the screen, at most ${(p.most * 110).toFixed(1)}%; the plate ${(p.plate * 100).toFixed(1)}%)`)
  for (const p of result.pairs) for (const [k, t] of p.told.entries()) {
    const say = `at ${p.scale}: ${p.pair}, the ${k ? 'right' : 'left'} one`
    if (p.pair.includes('not told apart')) check(t.unknown === 1, `${say}: says it has no past, not the other's (${t.unknown} of it; ${t.v.map((v: number) => v.toFixed(2))} px)`)
    else check(t.unknown === 0 && Math.hypot(...t.v) < OFF, `${say}: stands still (${t.v.map((v: number) => v.toFixed(2))} px, ${t.unknown} without a past)`)
  }
  // (A faint pixel of the rim can round to the colour behind it, and that is another with a wall there: one in a hundred.)
  for (const scale of new Set(result.hidden.map((h: any) => h.scale))) {
    const px = Object.fromEntries(result.hidden.filter((h: any) => h.scale === scale).map((h: any) => [h.wall, h.pixels])), half = px['60 before, its left half']
    check(px.none > 1000 && Math.abs(px['10 before'] - px.none) <= px.none * 0.01 && px['27 before'] === px['10 before'], `at ${scale}: a wall within the plate's 28 cells hides none of its ${px.none} pixels (10 before: ${px['10 before']}, 27 before: ${px['27 before']})`)
    check(px['29 before'] === 0 && px['60 before'] === 0, `at ${scale}: a wall further before it hides all of it (29 before: ${px['29 before']}, 60 before: ${px['60 before']})`)
    check(Math.abs(half / px.none - 0.5) < 0.02, `at ${scale}: a wall over its left half leaves the right half (${half} of ${px.none})`)
  }
} catch (e) {
  check(false, `label-smear-gpu: ${(e as Error).stack ?? e}`)
}
await finish('label-smear-gpu')
