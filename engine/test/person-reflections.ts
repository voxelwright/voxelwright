// A person's reflection on a wet road (#3140), drawn on a GPU by engine/page/car-reflections.ts and compared with the
// mirror image worked out here: each road pixel's ray is turned about the road and met with the same boxes the picture
// was made of. Flat road, a road that falls away and one that falls across; standing and running; alone, with a car
// beside, touching, behind and in front, two people close together, somebody behind a low wall or in front of a high one,
// somebody blended as a ghost before a car, and the eighth of eight; on every tier that reads the picture. For each:
//   - what is drawn of a person lies on the mirror image (nothing of them slants off towards a car),
//   - most of each one's mirror image is drawn, and it starts at the shoes,
//   - the car's own reflection is still there, at the right height of the car, and shows nothing of a person,
//     also where somebody stands behind the car on the same ray.
// Then a runner in two colours whom the camera keeps up with, and one who crosses in front of it: two instances of the pass
// draw the same frames, and one forgets its past at the last, so that what differs is what earlier frames leave behind.
// A frame with cars only prints a digest of its texels, for comparing two versions of the pass.
// Who is in the list the game hands over is kits/test/reflected-people.ts.
//
//   node engine/test/person-reflections.ts [--module <another car-reflections.ts>] [--pictures <folder>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { start } from './kit.mjs'

const arg = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : null }
const moduleFile = arg('module'), pictures = arg('pictures')
if (pictures) mkdirSync(pictures, { recursive: true })

const { url, page: openPage, check, finish } = await start(undefined)
try {
  const page = await openPage({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-person-refl', (r: any) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  if (moduleFile) {
    const body = stripTypeScriptTypes(readFileSync(moduleFile, 'utf8'))
    await page.route('**/page/car-reflections.ts', (r: any) => r.fulfill({ contentType: 'text/javascript', body }))
  }
  await page.goto(`${url}/probe-person-refl`)

  const result = await page.evaluate(async (wantPictures: boolean) => {
    type V3 = [number, number, number]
    type Box = { lo: V3; hi: V3; kind: number; who?: number }
    type Place = { car?: V3; across?: boolean; people: V3[]; wall?: [z: number, height: number]; told?: boolean; cover?: number }
    // (Through a name, so that the type check does not follow the page's own addresses.)
    const load = (path: string): Promise<any> => import(path)
    const { openGpu, shader, NEAR } = await load('/probe/gpu.ts')
    const { createCarReflections } = await load('/page/car-reflections.ts')
    const { SELF_LIT_FLOATS, SELF_LIT_LIMBS } = await load('/page/character-renderer.ts')
    const { device } = await openGpu()
    const gpuErrors: string[] = []
    device.addEventListener('uncapturederror', (ev: any) => gpuErrors.push(String(ev.error?.message ?? ev.error)))

    const W = 640, H = 360, ASPECT = W / H, TAN = 0.554
    const FEET: V3 = [519_971, 569, 668_909], feet = FEET
    // Behind and above them, as in play, looking a little further down so that more of the reflection is in the picture.
    const eye: V3 = [FEET[0] + 3, FEET[1] + 23, FEET[2] - 48]
    const pitch = -0.32, fl = Math.hypot(pitch, 1)
    const forward: V3 = [0, pitch / fl, 1 / fl], right: V3 = [1, 0, 0], up: V3 = [0, 1 / fl, -pitch / fl]
    const view = { eye, forward, right, up, tanHalf: TAN }
    const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

    /** How far the pass's own blur spreads an edge, pixels: three rows of its half-size filter, and one of the upsampling. */
    const REACH = 8
    const ROAD = 1, BODY = 2, SHOE = 3, CAR = 4, WALL = 5, COAT = 6
    const COLOR: Record<number, V3> = { 0: [0.01, 0.01, 0.02], [ROAD]: [0.04, 0.042, 0.048], [BODY]: [0, 2, 0], [SHOE]: [0, 2, 0], [CAR]: [2, 0, 0], [WALL]: [0.05, 0.05, 0.05], [COAT]: [0, 0, 2] }

    /** The person's parts from their feet up: where its middle is across and along, half its size, and from what height to what. */
    const POSES: Record<string, number[][]> = {
      standing: [[-1.8, 0, 1, 1.4, 0, 1.4], [1.8, 0, 1, 1.4, 0, 1.4], [-1.8, 0, 0.9, 0.9, 1.4, 8], [1.8, 0, 0.9, 0.9, 1.4, 8], [0, 0, 2.7, 1.3, 8, 14.5], [0, 0, 1, 1.1, 14.5, 17.5]],
      running: [[-1.2, 3, 1, 1.4, 0, 1.4], [1.2, -4, 1, 1.4, 3, 4.4], [-1.2, 2.2, 0.9, 1.2, 1.4, 8], [1.2, -2.6, 0.9, 1.6, 4.4, 8], [0, 0.6, 2.9, 1.5, 8, 14.5], [0, 1.4, 1, 1.1, 14.5, 17.5]],
    }
    const personOf = (pose: string, at: V3 = [0, 0, 0], who = 0, coat = false) => {
      const boxes: Box[] = [], rods = new Float32Array(SELF_LIT_FLOATS), FEET: V3 = [feet[0] + at[0], feet[1] + at[1], feet[2] + at[2]]
      for (let k = 0; k < 3; k++) rods[k] = FEET[k] - eye[k]
      const parts = POSES[pose]
      for (let i = 0; i < SELF_LIT_LIMBS; i++) {
        const [x, z, hx, hz, y0, y1] = parts[i % parts.length], r = Math.min(hx, hz), o = 4 + i * 8
        // A rod up the part's middle, then one across it: together they hold the part as the game's rods hold a limb.
        const across = i >= parts.length, mid = (y0 + y1) / 2
        const a = across ? [x - hx + r, mid, z - hz + r] : [x, y0 + r, z], b = across ? [x + hx - r, mid, z + hz - r] : [x, y1 - r, z]
        for (let k = 0; k < 3; k++) { rods[o + k] = FEET[k] + a[k] - eye[k]; rods[o + 4 + k] = FEET[k] + b[k] - eye[k] }
        rods[o + 3] = r
        if (!across) boxes.push({ lo: [FEET[0] + x - hx, FEET[1] + y0, FEET[2] + z - hz], hi: [FEET[0] + x + hx, FEET[1] + y1, FEET[2] + z + hz], kind: i < 2 ? SHOE : coat && i === 4 ? COAT : BODY, who })
      }
      return { boxes, rods }
    }
    /** Where the car is from the feet of the first, whether it stands across, and where each of the people is. */
    const PLACES: Record<string, Place> = {
      alone: { people: [[0, 0, 0]] },
      beside: { car: [-20, 0, 6], people: [[0, 0, 0]] },
      behind: { car: [-5, 0, 38], people: [[0, 0, 0]] },
      // Its side is a hand's breadth inside the box the person is given.
      touching: { car: [-13.9, 0, 6], people: [[0, 0, 0]] },
      // The car is between them and the camera: a ray from the road before it meets the car and then them.
      'in front': { car: [0, 0, 12], across: true, people: [[0, 0, 26]] },
      // The second is seen past the first, through the empty corners of the first one's box; then side by side, boxes overlapping.
      'two in line': { people: [[0, 0, 0], [5, 0, 9]] },
      'two side by side': { people: [[0, 0, 0], [5.8, 0, 1]] },
      // Seven of them behind the camera: what is drawn is the eighth's.
      'the eighth of eight': { people: [...Array.from({ length: 7 }, (_, i): V3 => [5 * i - 15, 0, -62]), [0, 0, 0]] },
      // A planter's height with somebody behind it, as the picture says it, and as the march's own reflection says it too; then
      // somebody with their back to a house.
      'behind a low wall': { people: [[0, 0, 10]], wall: [0, 8] },
      'behind a low wall the march reflects': { people: [[0, 0, 10]], wall: [0, 8], told: true },
      'before a house the march reflects': { people: [[0, 0, 0]], wall: [2.5, 90], told: true },
      // As much of them as is drawn on their way into passive mode, and at the end of it (ghost-look.ts).
      'fading, a car behind': { car: [-5, 0, 38], people: [[0, 0, 0]], cover: 0.7 },
      'faded, a car behind': { car: [-5, 0, 38], people: [[0, 0, 0]], cover: 0.5 },
    }
    const ALONG: V3 = [10.5, 6, 22.5], ACROSS: V3 = [22.5, 6, 10.5]
    const carOf = (at: V3, ground: readonly number[], across = false) => {
      const HALF = across ? ACROSS : ALONG, turn = across ? 0 : -Math.PI / 4
      const c: V3 = [FEET[0] + at[0], FEET[1] + ground[0] * at[0] + ground[1] * at[2], FEET[2] + at[2]]
      return {
        box: { lo: [c[0] - HALF[0], c[1], c[2] - HALF[2]], hi: [c[0] + HALF[0], c[1] + 2 * HALF[1], c[2] + HALF[2]], kind: CAR } as Box,
        body: {
          pos: c, rot: [0, Math.sin(turn), 0, Math.cos(turn)], off: [ALONG[2], 0, ALONG[0]], size: [2 * ALONG[2], 2 * ALONG[1], 2 * ALONG[0]],
          paint: [0.9, 0.02, 0.02], cabinFrac: 0.3, headLamp: 0, brakeLamp: 0, revLamp: 0, strobeRed: 0, strobeBlue: 0, isPlayer: false,
        },
      }
    }

    const rayAt = (x: number, y: number): V3 => {
      const nx = ((x + 0.5) / W) * 2 - 1, ny = 1 - ((y + 0.5) / H) * 2
      const d = [0, 1, 2].map((k) => forward[k] + right[k] * nx * TAN * ASPECT + up[k] * ny * TAN), l = Math.hypot(...d)
      return [d[0] / l, d[1] / l, d[2] / l]
    }
    const meet = (ro: readonly number[], rd: readonly number[], boxes: Box[], most = Infinity) => {
      let best = most, kind = 0, who = -1
      for (const b of boxes) {
        let t0 = 0, t1 = Infinity
        for (let k = 0; k < 3; k++) {
          const inv = 1 / (rd[k] || 1e-9), a = (b.lo[k] - ro[k]) * inv, c = (b.hi[k] - ro[k]) * inv
          t0 = Math.max(t0, Math.min(a, c)); t1 = Math.min(t1, Math.max(a, c))
        }
        if (t1 > t0 && t0 < best) { best = t0; kind = b.kind; who = b.who ?? -1 }
      }
      return { t: best, kind, who }
    }

    // The picture, drawn here: what the march and the overlays would have left.
    const size = [W, H]
    const use = GPUTextureUsage
    const vis0 = device.createTexture({ size, format: 'rgba32uint', usage: use.TEXTURE_BINDING | use.COPY_DST })
    const vis1 = device.createTexture({ size, format: 'rgba32float', usage: use.TEXTURE_BINDING | use.COPY_DST })
    const drawn = device.createTexture({ size, format: 'rgba32float', usage: use.TEXTURE_BINDING | use.COPY_DST })
    const color = device.createTexture({ size, format: 'rgba16float', usage: use.RENDER_ATTACHMENT | use.TEXTURE_BINDING | use.COPY_SRC })
    const depth = device.createTexture({ size, format: 'depth32float', usage: use.RENDER_ATTACHMENT | use.TEXTURE_BINDING })
    const mod = await shader(device, 'person-refl-scene', /* wgsl */ `
@group(0) @binding(0) var drawn: texture_2d<f32>;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0);
}
struct Out { @location(0) color: vec4f, @builtin(frag_depth) depth: f32 }
@fragment fn fs(@builtin(position) at: vec4f) -> Out {
  let p = textureLoad(drawn, vec2i(at.xy), 0);
  return Out(vec4f(p.rgb, 1.0), p.a);
}`)
    const pipe = await device.createRenderPipelineAsync({
      layout: 'auto', vertex: { module: mod, entryPoint: 'vs' }, fragment: { module: mod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' }, primitive: { topology: 'triangle-list' },
    })
    const bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: drawn.createView() }] })
    const staticRefl = device.createTexture({ size: [W / 2, H / 2], format: 'rgba16float', usage: use.TEXTURE_BINDING | use.COPY_DST }), staticView = staticRefl.createView()
    const views = { color: color.createView(), depth: depth.createView(), vis0: vis0.createView(), vis1: vis1.createView() }
    const rowBytes = Math.ceil((W * 8) / 256) * 256
    const readBuf = device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const half = (h: number) => { const e = (h >> 10) & 31, f = h & 1023, s = h & 0x8000 ? -1 : 1; return e === 0 ? s * 2 ** -14 * (f / 1024) : s * 2 ** (e - 15) * (1 + f / 1024) }

    // (The road is wet but holds no pools, which lie level whatever the road does: -1.6 in vis1.y is ground that sheds its water.)
    const folkKind = (k: number) => k === BODY || k === SHOE || k === COAT
    /** Lays the scene down and works out what each road pixel mirrors. */
    const scene = (ground: readonly number[], boxes: Box[], heights = true, cover = 1) => {
      const nl = Math.hypot(ground[0], 1, ground[1]), n: V3 = [-ground[0] / nl, 1 / nl, -ground[1] / nl]
      const code = Math.round(ground[0] * 1800 + 1024) + (Math.round(ground[1] * 1800 + 1024) << 11)
      const v0 = new Uint32Array(W * H * 4), v1 = new Float32Array(W * H * 4), px = new Float32Array(W * H * 4)
      const shown = new Uint8Array(W * H), mirrored = new Uint8Array(W * H), whose = new Int8Array(W * H).fill(-1), hides = new Uint8Array(W * H), height = new Float32Array(W * H), behindWall = new Uint8Array(W * H)
      const cars = boxes.filter((b) => b.kind === CAR), folk = boxes.filter((b) => folkKind(b.kind)), rest = boxes.filter((b) => !folkKind(b.kind))
      // Blue says how high on the car: a reflection taken from another part of it than the mirror image shows is the wrong blue.
      const blue = (y: number) => 2 * Math.max(0, Math.min(1, (y - cars[0].lo[1]) / (cars[0].hi[1] - cars[0].lo[1])))
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x, rd = rayAt(x, y), down = dot(rd, n)
        const t = down < -1e-4 ? dot([FEET[0] - eye[0], FEET[1] - eye[1], FEET[2] - eye[2]], n) / down : Infinity
        const road = t < 1500
        v1[i * 4] = -1
        if (road) { v0[i * 4 + 3] = 6 | (3 << 20) | (1 << 23); v1[i * 4] = t; v1[i * 4 + 1] = -1.6; v1[i * 4 + 2] = code + 1 }
        const over = meet(eye, rd, boxes, road ? t : Infinity)
        shown[i] = over.kind || (road ? ROAD : 0)
        const near = over.kind ? over.t : t
        const paint = (kind: number, t: number): V3 => heights && kind === CAR ? [COLOR[CAR][0], COLOR[CAR][1], blue(eye[1] + rd[1] * t)] : COLOR[kind]
        let see = paint(shown[i], near)
        if (cover < 1 && folkKind(shown[i])) {
          const back = meet(eye, rd, rest, road ? t : Infinity), under = paint(back.kind || (road ? ROAD : 0), back.t)
          see = [0, 1, 2].map((k) => see[k] * cover + under[k] * (1 - cover)) as V3
        }
        px.set(see, i * 4)
        // The wall is the world's, as the road is: the march drew it, and nothing lies over it. (Stone, lit, a side and no top.)
        if (shown[i] === WALL) { v0[i * 4 + 3] = 1 | (1 << 20) | (1 << 23); v1[i * 4] = near; v1[i * 4 + 1] = 0; v1[i * 4 + 2] = 0 }
        px[i * 4 + 3] = shown[i] ? NEAR / Math.max(near * dot(rd, forward), NEAR) : 0
        if (shown[i] === ROAD) {
          const p = [0, 1, 2].map((k) => eye[k] + rd[k] * t + n[k] * 0.01), back = [0, 1, 2].map((k) => rd[k] - 2 * down * n[k])
          const met = meet(p, back, boxes)
          mirrored[i] = met.kind; whose[i] = met.who
          // (2: it meets the wall less than 10 cm below its top: too short a way behind it for the pass's steps, which may draw them there.)
          if (met.kind === WALL && meet(p, back, folk).kind) behindWall[i] = p[1] + back[1] * met.t > rest[rest.length - 1].hi[1] - 1 ? 2 : 1
          if (met.kind === CAR) { height[i] = blue(p[1] + back[1] * met.t); hides[i] = meet(p, back, folk).kind ? 1 : 0 }
        }
      }
      const put = (texture: GPUTexture, data: Uint32Array | Float32Array) => device.queue.writeTexture({ texture }, data, { bytesPerRow: W * 16 }, size)
      put(vis0, v0); put(vis1, v1); put(drawn, px)
      // What the march's own reflection says of each road pixel, one in four: how far the world is that it mirrors.
      const told = new Float16Array(W * H)
      for (let y = 0; y < H / 2; y++) for (let x = 0; x < W / 2; x++) {
        const i = y * 2 * W + x * 2
        if (shown[i] !== ROAD) continue
        const rd = rayAt(x * 2, y * 2), down = dot(rd, n), t = v1[i * 4]
        const met = meet([0, 1, 2].map((k) => eye[k] + rd[k] * t + n[k] * 0.01), [0, 1, 2].map((k) => rd[k] - 2 * down * n[k]), rest.filter((b) => b.kind === WALL))
        told[((y * W) / 2 + x) * 4 + 3] = met.kind ? met.t : 60000
      }
      device.queue.writeTexture({ texture: staticRefl }, told, { bytesPerRow: W * 4 }, [W / 2, H / 2])
      return { shown, mirrored, whose, hides, height, behindWall, px }
    }
    const draw = async (refl: any, tier: string, bodies: unknown[], rods: Float32Array | null, frame: number, moved: V3 = [0, 0, 0], cut = frame === 0, told = false) => {
      const encoder = device.createCommandEncoder()
      const sp = encoder.beginRenderPass({
        colorAttachments: [{ view: views.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: views.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      sp.setPipeline(pipe); sp.setBindGroup(0, bind); sp.draw(3); sp.end()
      const ran = refl.prepare({
        encoder, quality: tier, view: { ...view, eye: [eye[0] + moved[0], eye[1] + moved[1], eye[2] + moved[2]] }, size, allocSize: size, sceneColorView: views.color, sceneDepthView: views.depth, vis0View: views.vis0, vis1View: views.vis1,
        staticReflView: told ? staticView : null, staticReflDims: told ? [W / 2, H / 2] : [1, 1], bodies, people: rods ?? undefined, peopleCount: rods ? rods.length / SELF_LIT_FLOATS : 0, rain: 0, wetness: 0.9, nightDark: 1, day: 0, rainMode: 0,
        time: 2.5 + frame / 60, sunDir: [0.3, -0.4, 0.8], shownDirect: 0, sunColor: [0.1, 0.1, 0.12], ambientColor: [0.14, 0.16, 0.22], ndcJitter: [0, 0],
        cameraCut: cut, writeReactive: false,
      })
      if (ran) { const rp = encoder.beginRenderPass({ colorAttachments: [{ view: views.color, loadOp: 'load', storeOp: 'store' }] }); refl.record(rp, false); rp.end() }
      encoder.copyTextureToBuffer({ texture: color }, { buffer: readBuf, bytesPerRow: rowBytes }, size)
      device.queue.submit([encoder.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const raw = new Uint16Array(readBuf.getMappedRange().slice(0)); readBuf.unmap()
      const out = new Float32Array(W * H * 3)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let k = 0; k < 3; k++) out[(y * W + x) * 3 + k] = half(raw[(y * rowBytes) / 2 + x * 4 + k])
      return { ran: Boolean(ran), out, raw }
    }

    const GROUNDS: Record<string, readonly number[]> = { flat: [0, 0], 'falling away': [0, -0.1], 'falling across': [0.1, 0] }
    const isPerson = folkKind
    const near = (i: number, reach: number, ok: (j: number) => boolean) => {
      const x0 = i % W, y0 = (i / W) | 0
      for (let y = Math.max(0, y0 - reach); y <= Math.min(H - 1, y0 + reach); y++) for (let x = Math.max(0, x0 - reach); x <= Math.min(W - 1, x0 + reach); x++) if (ok(y * W + x)) return true
      return false
    }
    const rows: any[] = [], moving: any[] = [], carsOnly: any[] = [], saved: any[] = []
    const text = (bytes: Uint8Array) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s) }
    for (const tier of ['med', 'high', 'ultra']) {
      const refl = createCarReflections(device, 'rgba16float')
      await refl.warm(tier)
      // One of its own for the frames with cars only: what it drew before then does not depend on the people.
      const plain = createCarReflections(device, 'rgba16float')
      await plain.warm(tier)
      for (const [ground, slope] of Object.entries(GROUNDS)) {
        for (const [where, place] of Object.entries(PLACES)) {
          const car = place.car ? carOf(place.car, slope, place.across) : null
          const bodies = car ? [car.body] : []
          for (const pose of Object.keys(POSES)) {
            const folk = place.people.map((at, who) => personOf(pose, [at[0], slope[0] * at[0] + slope[1] * at[2], at[2]], who))
            const rods = new Float32Array(folk.length * SELF_LIT_FLOATS)
            folk.forEach((one, who) => rods.set(one.rods, who * SELF_LIT_FLOATS))
            const wall = place.wall, base = wall ? FEET[1] + slope[1] * wall[0] : 0
            const walls: Box[] = wall ? [{ lo: [FEET[0] - 60, base - 12, FEET[2] + wall[0]], hi: [FEET[0] + 60, base + wall[1], FEET[2] + wall[0] + 2], kind: WALL }] : []
            const { shown, mirrored, whose, hides, height, behindWall, px } = scene(slope, [...folk.flatMap((one) => one.boxes), ...(car ? [car.box] : []), ...walls], true, place.cover)
            let got: any
            for (let f = 0; f < 3; f++) got = await draw(refl, tier, bodies, rods, f, [0, 0, 0], f === 0, place.told)
            // Left out of the list, as blended ghosts once were: what that would draw beside them.
            const left = place.cover ? (await draw(refl, tier, bodies, null, 0)).out : null
            // Green where there was none is a person; red, the car. Where one's outline crosses the other the pass averages
            // them, at half size and down the blurred copies: that fringe of both colours is not the person out of place.
            const more = (i: number, k: number) => got.out[i * 3 + k] - COLOR[ROAD][k]
            const green = (i: number) => shown[i] === ROAD && more(i, 1) > 0.06
            const only = (i: number) => green(i) && more(i, 1) > 2 * more(i, 0)
            const want = folk.map(() => 0), found = folk.map(() => 0)
            let through = 0, hiddenByWall = 0, leftOut = 0, stray = 0, shoes = 0, shoesFound = 0, carWant = 0, carFound = 0, onBody = 0, bled = 0, hidden = 0, hiddenRed = 0, painted = 0, off = 0
            for (let i = 0; i < W * H; i++) {
              const clear = (reach: number) => !near(i, reach, (j) => isPerson(mirrored[j]) || behindWall[j] === 2)
              if (isPerson(mirrored[i])) { want[whose[i]]++; if (green(i)) found[whose[i]]++ }
              else if (only(i) && clear(REACH) && behindWall[i] !== 2) stray++
              if (behindWall[i] === 1 && clear(REACH)) { hiddenByWall++; if (green(i)) through++ }
              if (left && shown[i] === ROAD && left[i * 3 + 1] - COLOR[ROAD][1] > 0.06 && left[i * 3 + 1] - COLOR[ROAD][1] > left[i * 3 + 2] - COLOR[ROAD][2] + 0.06 && !isPerson(mirrored[i]) && clear(REACH)) leftOut++
              // The first of the reflection: the road that mirrors a shoe and lies against the shoe itself.
              if (mirrored[i] === SHOE && near(i, 3, (j) => shown[j] === SHOE)) { shoes++; if (green(i)) shoesFound++ }
              if (mirrored[i] === CAR) {
                carWant++
                if (more(i, 0) > 0.04) carFound++
                // (More of it than of the car: a few pixels of both are the blur above. Grey is the pass's own stand-in for a
                // part of the car that the picture does not show, with as much blue as green.)
                if (green(i) && more(i, 1) > 1.1 * more(i, 0) && more(i, 1) > 1.5 * more(i, 2) && clear(REACH) && !near(i, 4, (j) => isPerson(shown[j]))) bled++
                if (hides[i]) { hidden++; if (more(i, 0) > 0.04 && more(i, 1) < more(i, 0)) hiddenRed++ }
                // Where the whole neighbourhood mirrors the car and the picture shows that part of it, blue over red is its height.
                if (more(i, 0) > 0.1 && !near(i, 4, (j) => mirrored[j] !== CAR)) { painted++; off += Math.abs((2 * more(i, 2)) / more(i, 0) - height[i]) / 2 }
              }
              if (shown[i] > ROAD && !near(i, 1, (j) => shown[j] === ROAD) && shown[i] !== CAR && Math.abs(got.out[i * 3 + 1] - px[i * 4 + 1]) > 0.01) onBody++
            }
            rows.push({ tier, ground, where, pose, wall: place.wall?.[1] ?? 0, cover: place.cover ?? 1, through, hiddenByWall, leftOut, ran: got.ran, want, found, stray, shoes, shoesFound, carWant, carFound, onBody, bled, hidden, hiddenRed, off: off / Math.max(1, painted), painted })
            if (wantPictures && tier === 'high') {
              const rgb = new Uint8Array(W * H * 6)
              for (let i = 0; i < W * H; i++) for (let k = 0; k < 3; k++) {
                const x = i % W, y = (i / W) | 0
                rgb[(y * W * 2 + x) * 3 + k] = Math.min(255, 255 * Math.sqrt(Math.max(0, got.out[i * 3 + k])))
                const c = mirrored[i] ? COLOR[mirrored[i]][k] * 0.15 : COLOR[shown[i]][k]
                rgb[(y * W * 2 + W + x) * 3 + k] = Math.min(255, 255 * Math.sqrt(c))
              }
              saved.push({ name: `${ground}-${where}-${pose}`.replaceAll(' ', '-'), rgb: text(rgb) })
            }
          }
          // (The frames the digest has always been of.)
          if (car && (where === 'beside' || where === 'behind')) {
            scene(slope, [{ ...car.box }], false)
            let got: any
            for (let f = 0; f < 3; f++) got = await draw(plain, tier, bodies, null, f)
            carsOnly.push({ tier, ground, where, raw: text(new Uint8Array(got.raw.buffer)) })
          }
        }
      }
      // Somebody who runs, in a coat of another colour: the camera keeps up with them, or stands while they cross. Two
      // instances draw the same frames in step (what a ray is offset by goes by how many frames an instance has drawn), and
      // one is told of a cut at the last. What differs is the past: colour where the mirror image has none of it, how far
      // that is from the nearest of it, and how much the image itself has changed.
      const [past, fresh] = [createCarReflections(device, 'rgba16float'), createCarReflections(device, 'rgba16float')]
      await past.warm(tier); await fresh.warm(tier)
      for (const [how, step] of Object.entries({ 'kept up with': [0, 0, 1.6], crossing: [1.6, 0, 0] } as Record<string, V3>)) {
        const follow = how === 'kept up with', FRAMES = 12
        let got: any, last: any, laid: any
        for (let f = 0; f < FRAMES; f++) {
          const one = personOf('running', follow ? [0, 0, 0] : [step[0] * (f - FRAMES + 1), 0, 0], 0, true), moved: V3 = follow ? [0, 0, step[2] * f] : [0, 0, 0]
          laid = scene([0, 0], one.boxes)
          got = await draw(past, tier, [], one.rods, f, moved)
          last = await draw(fresh, tier, [], one.rods, f, moved, f === 0 || f === FRAMES - 1)
        }
        let want = 0, trail = 0, farthest = 0, lost = 0, changed = 0, sharp = 0, differ = 0
        // Green is all of them but the coat, blue the coat.
        const of = [(j: number) => laid.mirrored[j] === BODY || laid.mirrored[j] === SHOE, (j: number) => laid.mirrored[j] === COAT]
        for (let i = 0; i < W * H; i++) {
          if (laid.shown[i] !== ROAD) continue
          if (isPerson(laid.mirrored[i])) want++
          let trails = false
          for (const [c, mine] of of.entries()) {
            const was = last.out[i * 3 + 1 + c], is = got.out[i * 3 + 1 + c]
            if (was !== is) differ++
            if (isPerson(laid.mirrored[i])) { changed += Math.abs(is - was); sharp += was - COLOR[ROAD][1 + c] }
            if (is > was + 0.06 && !mine(i)) {
              trails = true
              let reach = 1
              while (reach < 40 && !near(i, reach, mine)) reach++
              if (reach === 40) lost++
              else farthest = Math.max(farthest, reach)
            }
          }
          if (trails) trail++
        }
        moving.push({ tier, how, want, trail, farthest, lost, differ, changed: changed / sharp })
        if (wantPictures) {
          const rgb = new Uint8Array(W * H * 6)
          for (let i = 0; i < W * H; i++) for (let k = 0; k < 3; k++) [got, last].forEach((o, side) => {
            rgb[(((i / W) | 0) * W * 2 + side * W + (i % W)) * 3 + k] = Math.min(255, 255 * Math.sqrt(Math.max(0, o.out[i * 3 + k])))
          })
          saved.push({ name: `moving-${tier}-${how}`.replaceAll(' ', '-'), rgb: text(rgb) })
        }
      }
      refl.destroy(); plain.destroy(); past.destroy(); fresh.destroy()
    }
    return { rows, moving, carsOnly, saved, gpuErrors, W, H }
  }, Boolean(pictures))

  check(result.gpuErrors.length === 0, `no WebGPU errors (${result.gpuErrors.join('; ')})`)
  for (const r of result.rows) {
    const name = `${r.tier}, ${r.ground}, ${r.pose}, ${['beside', 'behind', 'touching', 'in front'].includes(r.where) ? `a car ${r.where}` : r.where}`
    const share = (a: number, b: number) => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`
    const all = r.want.reduce((a: number, b: number) => a + b, 0)
    if (r.where === 'in front') {
      check(r.hidden > 100 && r.hiddenRed > r.hidden * 0.95, `${name}: the car hides whoever is behind it on the same ray (${share(r.hiddenRed, r.hidden)} of ${r.hidden} px)`)
    } else {
      const low = r.wall > 0 && r.wall < 20
      check(all > (low ? 100 : 1000) && (low || r.shoes > 30), `${name}: there is a mirror image to look for (${all} px, ${r.shoes} at the shoes)`)
      r.want.forEach((want: number, who: number) => want && check(r.found[who] > want * 0.85, `${name}: the mirror image of ${r.want.length > 1 ? `person ${who + 1}` : 'the person'} is drawn (${share(r.found[who], want)} of ${want} px)`))
      if (low) check(r.hiddenByWall > 300 && r.through < r.hiddenByWall * 0.02, `${name}: what the wall hides of them is not drawn (${r.through} of ${r.hiddenByWall} px)`)
      else check(r.shoesFound > r.shoes * 0.8, `${name}: it starts at the shoes (${share(r.shoesFound, r.shoes)} of that edge)`)
    }
    check(r.stray < Math.max(all, 1000) * (r.wall ? 0.02 : 0.01), `${name}: nothing of the person is drawn off it (${r.stray} px)`)
    if (r.cover < 1) check(r.leftOut > 5, `${name}: left out of the list they would streak (${r.leftOut} px)`)
    check(r.onBody === 0, `${name}: nothing is drawn over the person (${r.onBody} px)`)
    if (r.carWant) {
      check(r.carWant > 500 && r.carFound > r.carWant * 0.8, `${name}: the car's reflection is there (${share(r.carFound, r.carWant)} of ${r.carWant} px)`)
      check(r.bled < r.carWant * 0.005, `${name}: and nothing of the person is on it (${r.bled} px)`)
      check(r.off < 0.17, `${name}: and it shows the part of the car it should (${(100 * r.off).toFixed(1)}% of its height off, ${r.painted} px)`)
    }
  }
  for (const m of result.moving) {
    const name = `${m.tier}, a runner ${m.how}`
    check(m.want > 1000 && m.lost === 0, `${name}: all of what the past leaves is near them (${m.lost} px are not within 40 px)`)
    if (m.tier === 'ultra') check(m.differ > 0 && m.farthest <= 14 && m.trail < m.want * 0.2 && m.changed < 0.15, `${name}: leaves no trail (${m.trail} px beside ${m.want}, up to ${m.farthest} px away), and their image keeps its colours (${(100 * m.changed).toFixed(1)}% changed)`)
    else check(m.differ === 0, `${name}: has no past, so the two are the same (${m.differ} differ)`)
  }
  const digest = createHash('sha256')
  for (const c of result.carsOnly) digest.update(`${c.tier} ${c.ground} ${c.where}`).update(Buffer.from(c.raw, 'base64'))
  console.log(`  ${result.carsOnly.length} frames with cars only: texels ${digest.digest('hex').slice(0, 16)}`)
  for (const s of result.saved) writeFileSync(join(pictures!, `${s.name}.ppm`), Buffer.concat([Buffer.from(`P6\n${result.W * 2} ${result.H}\n255\n`), Buffer.from(s.rgb, 'base64')]))
} finally {
  await finish('person-reflections')
}
