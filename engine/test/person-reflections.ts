// A person's reflection on a wet road (#3140), drawn on a GPU by engine/page/car-reflections.ts and compared with the
// mirror image worked out here: each road pixel's ray is turned about the road and met with the same boxes the picture
// was made of. Flat road, a road that falls away and one that falls across; standing and running; alone, with a car
// beside and with a car behind; on every tier that reads the picture. For each:
//   - what is drawn of the person lies on the mirror image (nothing of them slants off towards a car),
//   - most of the mirror image is drawn, and it starts at the shoes,
//   - the car's own reflection is still there.
// A frame with cars only prints a digest of its texels, for comparing two versions of the pass.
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
    type Box = { lo: V3; hi: V3; kind: number }
    // (Through a name, so that the type check does not follow the page's own addresses.)
    const load = (path: string): Promise<any> => import(path)
    const { openGpu, shader, NEAR } = await load('/probe/gpu.ts')
    const { createCarReflections } = await load('/page/car-reflections.ts')
    const { SELF_LIT_FLOATS, SELF_LIT_LIMBS } = await load('/page/character-renderer.ts')
    const { device } = await openGpu()
    const gpuErrors: string[] = []
    device.addEventListener('uncapturederror', (ev: any) => gpuErrors.push(String(ev.error?.message ?? ev.error)))

    const W = 640, H = 360, ASPECT = W / H, TAN = 0.554
    const FEET: V3 = [519_971, 569, 668_909]
    // Behind and above them, as in play, looking a little further down so that more of the reflection is in the picture.
    const eye: V3 = [FEET[0] + 3, FEET[1] + 23, FEET[2] - 48]
    const pitch = -0.32, fl = Math.hypot(pitch, 1)
    const forward: V3 = [0, pitch / fl, 1 / fl], right: V3 = [1, 0, 0], up: V3 = [0, 1 / fl, -pitch / fl]
    const view = { eye, forward, right, up, tanHalf: TAN }
    const dot = (a: readonly number[], b: readonly number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

    /** How far the pass's own blur spreads an edge, pixels: three rows of its half-size filter, and one of the upsampling. */
    const REACH = 8
    const ROAD = 1, BODY = 2, SHOE = 3, CAR = 4
    const COLOR: Record<number, V3> = { 0: [0.01, 0.01, 0.02], [ROAD]: [0.04, 0.042, 0.048], [BODY]: [0, 2, 0], [SHOE]: [0, 2, 0], [CAR]: [2, 0, 0] }

    /** The person's parts from their feet up: where its middle is across and along, half its size, and from what height to what. */
    const POSES: Record<string, number[][]> = {
      standing: [[-1.8, 0, 1, 1.4, 0, 1.4], [1.8, 0, 1, 1.4, 0, 1.4], [-1.8, 0, 0.9, 0.9, 1.4, 8], [1.8, 0, 0.9, 0.9, 1.4, 8], [0, 0, 2.7, 1.3, 8, 14.5], [0, 0, 1, 1.1, 14.5, 17.5]],
      running: [[-1.2, 3, 1, 1.4, 0, 1.4], [1.2, -4, 1, 1.4, 3, 4.4], [-1.2, 2.2, 0.9, 1.2, 1.4, 8], [1.2, -2.6, 0.9, 1.6, 4.4, 8], [0, 0.6, 2.9, 1.5, 8, 14.5], [0, 1.4, 1, 1.1, 14.5, 17.5]],
    }
    const personOf = (pose: string) => {
      const boxes: Box[] = [], rods = new Float32Array(SELF_LIT_FLOATS)
      for (let k = 0; k < 3; k++) rods[k] = FEET[k] - eye[k]
      const parts = POSES[pose]
      for (let i = 0; i < SELF_LIT_LIMBS; i++) {
        const [x, z, hx, hz, y0, y1] = parts[i % parts.length], r = Math.min(hx, hz), o = 4 + i * 8
        // A rod up the part's middle, then one across it: together they hold the part as the game's rods hold a limb.
        const across = i >= parts.length, mid = (y0 + y1) / 2
        const a = across ? [x - hx + r, mid, z - hz + r] : [x, y0 + r, z], b = across ? [x + hx - r, mid, z + hz - r] : [x, y1 - r, z]
        for (let k = 0; k < 3; k++) { rods[o + k] = FEET[k] + a[k] - eye[k]; rods[o + 4 + k] = FEET[k] + b[k] - eye[k] }
        rods[o + 3] = r
        if (!across) boxes.push({ lo: [FEET[0] + x - hx, FEET[1] + y0, FEET[2] + z - hz], hi: [FEET[0] + x + hx, FEET[1] + y1, FEET[2] + z + hz], kind: i < 2 ? SHOE : BODY })
      }
      return { boxes, rods }
    }
    const CARS: Record<string, V3 | null> = { alone: null, beside: [-20, 0, 6], behind: [-5, 0, 38] }
    const HALF: V3 = [10.5, 6, 22.5]
    const carOf = (at: V3, ground: readonly number[]) => {
      const c: V3 = [FEET[0] + at[0], FEET[1] + ground[0] * at[0] + ground[1] * at[2], FEET[2] + at[2]]
      return {
        box: { lo: [c[0] - HALF[0], c[1], c[2] - HALF[2]], hi: [c[0] + HALF[0], c[1] + 2 * HALF[1], c[2] + HALF[2]], kind: CAR } as Box,
        body: {
          pos: c, rot: [0, Math.sin(-Math.PI / 4), 0, Math.cos(-Math.PI / 4)], off: [HALF[2], 0, HALF[0]], size: [2 * HALF[2], 2 * HALF[1], 2 * HALF[0]],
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
      let best = most, kind = 0
      for (const b of boxes) {
        let t0 = 0, t1 = Infinity
        for (let k = 0; k < 3; k++) {
          const inv = 1 / (rd[k] || 1e-9), a = (b.lo[k] - ro[k]) * inv, c = (b.hi[k] - ro[k]) * inv
          t0 = Math.max(t0, Math.min(a, c)); t1 = Math.min(t1, Math.max(a, c))
        }
        if (t1 > t0 && t0 < best) { best = t0; kind = b.kind }
      }
      return { t: best, kind }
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
    const views = { color: color.createView(), depth: depth.createView(), vis0: vis0.createView(), vis1: vis1.createView() }
    const rowBytes = Math.ceil((W * 8) / 256) * 256
    const readBuf = device.createBuffer({ size: rowBytes * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const half = (h: number) => { const e = (h >> 10) & 31, f = h & 1023, s = h & 0x8000 ? -1 : 1; return e === 0 ? s * 2 ** -14 * (f / 1024) : s * 2 ** (e - 15) * (1 + f / 1024) }

    // (The road is wet but holds no pools, which lie level whatever the road does: -1.6 in vis1.y is ground that sheds its water.)
    /** Lays the scene down and works out what each road pixel mirrors. */
    const scene = (ground: readonly number[], boxes: Box[]) => {
      const nl = Math.hypot(ground[0], 1, ground[1]), n: V3 = [-ground[0] / nl, 1 / nl, -ground[1] / nl]
      const code = Math.round(ground[0] * 1800 + 1024) + (Math.round(ground[1] * 1800 + 1024) << 11)
      const v0 = new Uint32Array(W * H * 4), v1 = new Float32Array(W * H * 4), px = new Float32Array(W * H * 4)
      const shown = new Uint8Array(W * H), mirrored = new Uint8Array(W * H)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x, rd = rayAt(x, y), down = dot(rd, n)
        const t = down < -1e-4 ? dot([FEET[0] - eye[0], FEET[1] - eye[1], FEET[2] - eye[2]], n) / down : Infinity
        const road = t < 1500
        v1[i * 4] = -1
        if (road) { v0[i * 4 + 3] = 6 | (3 << 20) | (1 << 23); v1[i * 4] = t; v1[i * 4 + 1] = -1.6; v1[i * 4 + 2] = code + 1 }
        const over = meet(eye, rd, boxes, road ? t : Infinity)
        shown[i] = over.kind || (road ? ROAD : 0)
        const near = over.kind ? over.t : t
        px.set(COLOR[shown[i]], i * 4)
        px[i * 4 + 3] = shown[i] ? NEAR / Math.max(near * dot(rd, forward), NEAR) : 0
        if (shown[i] === ROAD) {
          const p = [0, 1, 2].map((k) => eye[k] + rd[k] * t + n[k] * 0.01), back = [0, 1, 2].map((k) => rd[k] - 2 * down * n[k])
          mirrored[i] = meet(p, back, boxes).kind
        }
      }
      const put = (texture: GPUTexture, data: Uint32Array | Float32Array) => device.queue.writeTexture({ texture }, data, { bytesPerRow: W * 16 }, size)
      put(vis0, v0); put(vis1, v1); put(drawn, px)
      return { shown, mirrored }
    }
    const draw = async (refl: any, tier: string, bodies: unknown[], rods: Float32Array | null, frame: number) => {
      const encoder = device.createCommandEncoder()
      const sp = encoder.beginRenderPass({
        colorAttachments: [{ view: views.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
        depthStencilAttachment: { view: views.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      sp.setPipeline(pipe); sp.setBindGroup(0, bind); sp.draw(3); sp.end()
      const ran = refl.prepare({
        encoder, quality: tier, view, size, allocSize: size, sceneColorView: views.color, sceneDepthView: views.depth, vis0View: views.vis0, vis1View: views.vis1,
        staticReflView: null, staticReflDims: [1, 1], bodies, people: rods ?? undefined, peopleCount: rods ? 1 : 0, rain: 0, wetness: 0.9, nightDark: 1, day: 0, rainMode: 0,
        time: 2.5 + frame / 60, sunDir: [0.3, -0.4, 0.8], shownDirect: 0, sunColor: [0.1, 0.1, 0.12], ambientColor: [0.14, 0.16, 0.22], ndcJitter: [0, 0],
        cameraCut: frame === 0, writeReactive: false,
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
    const rows: any[] = [], carsOnly: any[] = [], saved: any[] = []
    const text = (bytes: Uint8Array) => { let s = ''; for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192)); return btoa(s) }
    for (const tier of ['med', 'high', 'ultra']) {
      const refl = createCarReflections(device, 'rgba16float')
      await refl.warm(tier)
      // One of its own for the frames with cars only: what it drew before then does not depend on the people.
      const plain = createCarReflections(device, 'rgba16float')
      await plain.warm(tier)
      for (const [ground, slope] of Object.entries(GROUNDS)) {
        for (const [where, at] of Object.entries(CARS)) {
          const car = at ? carOf(at, slope) : null
          const bodies = car ? [car.body] : []
          for (const pose of Object.keys(POSES)) {
            const person = personOf(pose)
            const { shown, mirrored } = scene(slope, [...person.boxes, ...(car ? [car.box] : [])])
            let got: any
            for (let f = 0; f < 3; f++) got = await draw(refl, tier, bodies, person.rods, f)
            const isPerson = (k: number) => k === BODY || k === SHOE
            // Green where there was none is the person; red, the car. Where one's outline crosses the other the pass averages
            // them, at half size and down the blurred copies: that fringe of both colours is not the person out of place.
            const more = (i: number, k: number) => got.out[i * 3 + k] - COLOR[ROAD][k]
            const green = (i: number) => shown[i] === ROAD && more(i, 1) > 0.06
            const only = (i: number) => green(i) && more(i, 1) > 2 * more(i, 0)
            const near = (i: number, reach: number, ok: (j: number) => boolean) => {
              const x0 = i % W, y0 = (i / W) | 0
              for (let y = Math.max(0, y0 - reach); y <= Math.min(H - 1, y0 + reach); y++) for (let x = Math.max(0, x0 - reach); x <= Math.min(W - 1, x0 + reach); x++) if (ok(y * W + x)) return true
              return false
            }
            let want = 0, found = 0, stray = 0, shoes = 0, shoesFound = 0, carWant = 0, carFound = 0, onBody = 0
            for (let i = 0; i < W * H; i++) {
              if (isPerson(mirrored[i])) { want++; if (green(i)) found++ }
              else if (only(i) && !near(i, REACH, (j) => isPerson(mirrored[j]))) stray++
              // The first of the reflection: the road that mirrors a shoe and lies against the shoe itself.
              if (mirrored[i] === SHOE && near(i, 3, (j) => shown[j] === SHOE)) { shoes++; if (green(i)) shoesFound++ }
              if (mirrored[i] === CAR) { carWant++; if (more(i, 0) > 0.04) carFound++ }
              if (shown[i] > ROAD && !near(i, 1, (j) => shown[j] === ROAD) && Math.abs(got.out[i * 3 + 1] - COLOR[shown[i]][1]) > 0.01) onBody++
            }
            rows.push({ tier, ground, where, pose, ran: got.ran, want, found, stray, shoes, shoesFound, carWant, carFound, onBody })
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
          if (car) {
            scene(slope, [car.box])
            let got: any
            for (let f = 0; f < 3; f++) got = await draw(plain, tier, bodies, null, f)
            carsOnly.push({ tier, ground, where, raw: text(new Uint8Array(got.raw.buffer)) })
          }
        }
      }
      refl.destroy(); plain.destroy()
    }
    return { rows, carsOnly, saved, gpuErrors, W, H }
  }, Boolean(pictures))

  check(result.gpuErrors.length === 0, `no WebGPU errors (${result.gpuErrors.join('; ')})`)
  for (const r of result.rows) {
    const name = `${r.tier}, ${r.ground}, ${r.pose}, ${r.where === 'alone' ? 'alone' : `a car ${r.where}`}`
    const share = (a: number, b: number) => `${((100 * a) / Math.max(1, b)).toFixed(1)}%`
    check(r.want > 1000 && r.shoes > 30, `${name}: there is a mirror image to look for (${r.want} px, ${r.shoes} at the shoes)`)
    check(r.found > r.want * 0.85, `${name}: the person's mirror image is drawn (${share(r.found, r.want)} of it)`)
    check(r.stray < r.want * 0.01, `${name}: nothing of the person is drawn off it (${r.stray} px)`)
    check(r.shoesFound > r.shoes * 0.8, `${name}: it starts at the shoes (${share(r.shoesFound, r.shoes)} of that edge)`)
    check(r.onBody === 0, `${name}: nothing is drawn over the person or the car (${r.onBody} px)`)
    if (r.where !== 'alone') check(r.carWant > 500 && r.carFound > r.carWant * 0.8, `${name}: the car's reflection is there (${share(r.carFound, r.carWant)} of ${r.carWant} px)`)
  }
  const digest = createHash('sha256')
  for (const c of result.carsOnly) digest.update(`${c.tier} ${c.ground} ${c.where}`).update(Buffer.from(c.raw, 'base64'))
  console.log(`  ${result.carsOnly.length} frames with cars only: texels ${digest.digest('hex').slice(0, 16)}`)
  for (const s of result.saved) writeFileSync(join(pictures!, `${s.name}.ppm`), Buffer.concat([Buffer.from(`P6\n${result.W * 2} ${result.H}\n255\n`), Buffer.from(s.rgb, 'base64')]))
} finally {
  await finish('person-reflections')
}
