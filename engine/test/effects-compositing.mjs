// Effects stay put and in order (#414 compositing): each check draws the effect itself on a bare WebGPU page over a
// small scene of known depth and reads the picture (or the crumbs' own GPU buffer) back.
//   1. Billow and flame-tongue noise does not jump when the eye crosses a 64-cell anchor line: two eyes 0.2 cells
//      apart across x = 192 must differ no more than two eyes 0.2 cells apart that do not cross it.
//   2. Opaque flame tongues behind a see-through billow are seen through it, not painted over it.
//   3. Debris thrown 25 m from the eye on a slope comes to rest on the ground where it is, not at the eye's height.
//   4. A skid mark over a road that climbs in one-cell steps stays unbroken.
//   5. Crumbs bounce off the depth of the picture when the picture uses only part of the depth texture (dynamic
//      resolution): a wall at the middle of the picture stops sparks thrown at it.
//   6. Sparks are linear HDR bright enough to bloom (over 2.35, the day threshold), not clamped to 1.
//   7. Smoke drawn small (#1878), in a picture a quarter does not divide: as thick at the right and bottom edges as
//      beside them, not over posts and slanting rails in front of it that are thinner than one of its pixels, whole in
//      a gap as thin between near things, and as reactive for TAA where billows glow as they are at full size.
//   8. Debris at night is not black (#1658): a crumb is no darker than the march's night fill leaves the stuff it broke
//      off, a street lamp lights it, and the moon does. In daylight the night colours change nothing.
//
//   node engine/test/effects-compositing.mjs            (frames: COMPOSITING_FRAMES=before|after writes
//                                                         engine/test/out/compositing/<scene>-<tag>.png)
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { start } from './kit.mjs'

const tag = process.env.COMPOSITING_FRAMES ?? null
const outDir = join(dirname(fileURLToPath(import.meta.url)), 'out', 'compositing')

const { url, page: openPage, check, finish } = await start()

try {
  const page = await openPage({ size: [960, 540], dpr: 1 })
  await page.route('**/probe-effects-compositing', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }))
  await page.goto(`${url}/probe-effects-compositing`)

  const r = await page.evaluate(async (wantFrames) => {
    const { openGpu, shader, depthFor, NEAR, FAR } = await import('/probe/gpu.ts')
    const { createBillows } = await import('/page/billows.ts')
    const { crumbs } = await import('/page/crumbs.ts')
    const { tracks } = await import('/page/tracks.ts')
    const { puffs } = await import('/page/puffs.ts')
    const gpu = await openGpu()
    const { device } = gpu
    const FORMAT = 'rgba16float'

    // The crumbs' particle buffer is internal: give it COPY_SRC so the check reads the GPU's own positions back.
    const realCreate = device.createBuffer.bind(device)
    let crumbBuffer = null
    device.createBuffer = (d) => {
      if (d.label === 'crumb instances') { crumbBuffer = realCreate({ ...d, usage: d.usage | GPUBufferUsage.COPY_SRC }); return crumbBuffer }
      return realCreate(d)
    }

    // ── Helpers ──
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
    const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return [a[0] / l, a[1] / l, a[2] / l] }
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    const look = (eye, at, fovY = 60) => {
      const forward = norm(sub(at, eye)), right = norm(cross(forward, [0, 1, 0])), up = cross(right, forward)
      return { eye, forward, right, up, tanHalf: Math.tan((fovY * Math.PI) / 360) }
    }
    const target = (size, alloc = size) => {
      const color = device.createTexture({ size: alloc, format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC })
      const depth = depthFor(device, alloc)
      return { colorTex: color, depthTex: depth, color: color.createView(), depth: depth.createView(), size, allocSize: alloc }
    }
    // The same projection every effect uses (rel = point - eye; depth FAR/(FAR-NEAR)*(d-NEAR)/d).
    const BACK = /* wgsl */ `
struct U { right: vec3f, tanHalf: f32, up: vec3f, aspect: f32, forward: vec3f, pad: f32 }
@group(0) @binding(0) var<uniform> u: U;
struct Out { @builtin(position) pos: vec4f, @location(0) col: vec3f }
const NEAR_Z = ${NEAR.toFixed(1)};
const FAR_Z = ${FAR.toFixed(1)};
@vertex fn vs(@location(0) at: vec3f, @location(1) col: vec3f) -> Out {
  let d = dot(at, u.forward);
  var out: Out;
  out.pos = vec4f(dot(at, u.right) / (u.tanHalf * u.aspect), dot(at, u.up) / u.tanHalf, NEAR_Z, d);
  out.col = col;
  return out;
}
@fragment fn fs(in: Out) -> @location(0) vec4f { return vec4f(in.col, 1.0); }
`
    const backMod = await shader(device, 'compositing-backdrop', BACK)
    const backPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: backMod, entryPoint: 'vs', buffers: [{ arrayStride: 24, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' }] }] },
      fragment: { module: backMod, entryPoint: 'fs', targets: [{ format: FORMAT }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' },
    })
    const backU = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const backBind = device.createBindGroup({ layout: backPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: backU } }] })
    /** Quads: [[p0, p1, p2, p3], colour]; drawn eye-relative into `to`, clearing it to `sky` first; `rect` limits the viewport. */
    const backdrop = (encoder, to, view, quads, sky = [0.42, 0.52, 0.66], rect = to.size) => {
      const v = new Float32Array(quads.length * 6 * 6)
      let o = 0
      for (const [ps, c] of quads) {
        for (const k of [0, 1, 2, 0, 2, 3]) {
          const p = ps[k]
          v.set([p[0] - view.eye[0], p[1] - view.eye[1], p[2] - view.eye[2], c[0], c[1], c[2]], o); o += 6
        }
      }
      const vb = device.createBuffer({ size: Math.max(16, v.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(vb, 0, v)
      device.queue.writeBuffer(backU, 0, new Float32Array([...view.right, view.tanHalf, ...view.up, rect[0] / rect[1], ...view.forward, 0]))
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: to.color, loadOp: 'clear', clearValue: [...sky, 1], storeOp: 'store' }],
        depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
      })
      pass.setViewport(0, 0, rect[0], rect[1], 0, 1)
      pass.setScissorRect(0, 0, rect[0], rect[1])
      if (quads.length) { pass.setPipeline(backPipe); pass.setBindGroup(0, backBind); pass.setVertexBuffer(0, vb); pass.draw(quads.length * 6) }
      pass.end()
    }
    const half = (h) => {
      const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, f = h & 0x3ff
      if (e === 0) return s * f * 2 ** -24
      if (e === 31) return f ? NaN : s * Infinity
      return s * (1 + f / 1024) * 2 ** (e - 15)
    }
    /** The colour target as linear RGBA floats, row by row (the active size only). */
    const readColor = async (to) => {
      const [w, h] = to.size, bpr = Math.ceil((to.allocSize[0] * 8) / 256) * 256
      const buf = device.createBuffer({ size: bpr * to.allocSize[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: to.colorTex }, { buffer: buf, bytesPerRow: bpr }, to.allocSize)
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(buf.getMappedRange())
      const out = new Float32Array(w * h * 4)
      for (let y = 0; y < h; y++) for (let x = 0; x < w * 4; x++) out[y * w * 4 + x] = half(u16[(y * bpr) / 2 + x])
      buf.unmap(); buf.destroy()
      return out
    }
    const lum = (px, i) => 0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2]
    const png = async (px, [w, h]) => {
      const c = new OffscreenCanvas(w, h), g = c.getContext('2d'), img = g.createImageData(w, h)
      for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) {
        const v = Math.max(0, px[i * 4 + k]), t = v / (1 + v)
        img.data[i * 4 + k] = Math.round(255 * Math.pow(t, 1 / 2.2))
      }
      for (let i = 0; i < w * h; i++) img.data[i * 4 + 3] = 255
      g.putImageData(img, 0, 0)
      const blob = await c.convertToBlob({ type: 'image/png' })
      const bytes = new Uint8Array(await blob.arrayBuffer())
      let s = ''
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return btoa(s)
    }
    const frames = {}
    const ground = (y, x0, x1, z0, z1, c = [0.34, 0.33, 0.31]) => [[[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]], c]
    const W = 960, H = 540

    // ── 1. Billow and tongue noise across the anchor line x = 192 ──
    const noise = async (setup, eyeAt, lookAt, groundY, name) => {
      const b = await createBillows(device, FORMAT)
      b.setClock(0)
      setup(b, 'blast')
      b.setClock(1.8)
      setup(b, 'flames') // a flame site lives 0.18 s unless seen again: added at the clock it is drawn at
      const to = target([W, H])
      const shots = []
      for (const x of [191.9, 192.1, 191.5, 191.7]) {
        const view = look([x, eyeAt[1], eyeAt[2]], lookAt)
        const enc = device.createCommandEncoder()
        backdrop(enc, to, view, [ground(groundY, -400, 800, -600, 400)])
        b.draw(enc, to, view, [0.5, 0.6, 0.62], 1)
        device.queue.submit([enc.finish()])
        shots.push(await readColor(to))
      }
      // The empty scene from the first eye: what is the effect's.
      const enc = device.createCommandEncoder()
      const v0 = look([191.9, eyeAt[1], eyeAt[2]], lookAt)
      backdrop(enc, to, v0, [ground(groundY, -400, 800, -600, 400)])
      device.queue.submit([enc.finish()])
      const empty = await readColor(to)
      let covered = 0, across = 0, along = 0
      for (let i = 0; i < W * H; i++) {
        if (Math.abs(lum(shots[0], i) - lum(empty, i)) < 1e-3 && Math.abs(lum(shots[1], i) - lum(empty, i)) < 1e-3) continue
        covered++
        across += Math.abs(lum(shots[0], i) - lum(shots[1], i))
        along += Math.abs(lum(shots[2], i) - lum(shots[3], i))
      }
      if (wantFrames) { frames[`${name}-eye-191.9`] = await png(shots[0], [W, H]); frames[`${name}-eye-192.1`] = await png(shots[1], [W, H]) }
      b.dispose()
      return { covered, across: across / Math.max(1, covered), along: along / Math.max(1, covered) }
    }
    const billowNoise = await noise((b, when) => { if (when === 'blast') b.spawnBlast([192, 20, -130], 12) }, [0, 70, 20], [192, 48, -130], 20, 'billow')
    const tongueNoise = await noise((b, when) => {
      if (when === 'flames') for (let k = -4; k <= 4; k++) for (let j = 0; j < 3; j++) b.addFlame([192 + k * 5, 20, -20 - j * 5], 0.85, 14)
    }, [0, 34, 22], [192, 22, -25], 20, 'tongue')

    // ── 2. Tongues behind a billow ──
    const order = await (async () => {
      const make = async (blast, flames) => {
        const b = await createBillows(device, FORMAT)
        b.setClock(0)
        if (blast) b.spawnBlast([0, 0, -80], 12)
        // A young blast out of sight behind the eye in every variant: with none, flame sites raise smoke plumes over
        // themselves, and the flames-only picture would hold smoke the others do not.
        b.spawnBlast([0, 0, 600], 4)
        b.setClock(1.0)
        if (flames) for (let k = -6; k <= 6; k++) for (let j = 0; j < 2; j++) b.addFlame([k * 5, 0, -125 - j * 5], 0.85, 14)
        return b
      }
      const view = look([0, 22, 0], [0, 8, -120])
      const to = target([W, H])
      const shot = async (b) => {
        const enc = device.createCommandEncoder()
        backdrop(enc, to, view, [ground(0, -400, 400, -400, 200)])
        if (b) b.draw(enc, to, view, [0.5, 0.6, 0.62], 1)
        device.queue.submit([enc.finish()])
        return readColor(to)
      }
      const both = await make(true, true), smoke = await make(true, false), fire = await make(false, true)
      const empty = await shot(null), B = await shot(both), S = await shot(smoke), T = await shot(fire)
      let overlap = 0, painted = 0, tongue = 0
      for (let i = 0; i < W * H; i++) {
        const isT = Math.abs(lum(T, i) - lum(empty, i)) > 1e-3
        if (isT) tongue++
        if (!isT || Math.abs(lum(S, i) - lum(empty, i)) < 1e-3) continue
        overlap++
        if (Math.abs(B[i * 4] - T[i * 4]) < 1e-3 && Math.abs(B[i * 4 + 1] - T[i * 4 + 1]) < 1e-3 && Math.abs(B[i * 4 + 2] - T[i * 4 + 2]) < 1e-3) painted++
      }
      if (wantFrames) frames['order'] = await png(B, [W, H])
      for (const b of [both, smoke, fire]) b.dispose()
      return { tongue, overlap, painted }
    })()

    // ── 3. Debris 25 m away on a slope ──
    const slope = (x, z) => Math.floor(0.4 * x)
    const settled = await (async () => {
      const c = await crumbs(device, FORMAT)
      const buffer = crumbBuffer
      const to = target([480, 270])
      const view = look([0, 60, 0], [250, 90, 0])
      const tick = (dt) => {
        c.step(dt, slope)
        const enc = device.createCommandEncoder()
        c.prepare(enc, to, view)
        device.queue.submit([enc.finish()])
      }
      // A first burst by the eye, so the floor patch is the eye's as it is in play.
      c.burst([0, 30, 0], 2, 4, [0.5, 0.5, 0.5], 0.8, 0.1)
      for (let i = 0; i < 10; i++) tick(1 / 30)
      c.burst([250, 110, 10], 2, 200, [0.6, 0.55, 0.5], 0.8, 8, 0.3)
      for (let i = 0; i < 120; i++) tick(1 / 30)
      await device.queue.onSubmittedWorkDone()
      const read = device.createBuffer({ size: buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(buffer, 0, read, 0, buffer.size)
      device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const f = new Float32Array(read.getMappedRange().slice(0))
      read.unmap()
      const anchor = view.eye.map((e) => Math.floor(e / 64) * 64)
      const errs = []
      for (let i = 0; i < f.length / 16; i++) {
        const o = i * 16
        if (f[o + 11] <= 0 || f[o + 3] <= 0) continue
        const x = f[o] + anchor[0], y = f[o + 1] + anchor[1], z = f[o + 2] + anchor[2]
        if (x < 150) continue // the first burst's
        errs.push(y - slope(x, z))
      }
      errs.sort((a, b) => a - b)
      return { live: errs.length, median: errs.length ? errs[errs.length >> 1] : NaN, low: errs[0], high: errs.at(-1), eyeGround: slope(32, 32), burstGround: slope(250, 10) }
    })()

    // ── 4. A skid mark over steps ──
    const skid = await (async () => {
      const t = await tracks(device, FORMAT)
      const step = (x) => Math.floor(x / 5) // a road climbing a cell every 5 cells (20 %)
      const quads = []
      for (let i = -6; i < 22; i++) {
        quads.push(ground(i, i * 5, i * 5 + 5, -30, 30, [0.42, 0.41, 0.4]))
        quads.push([[[i * 5, i - 1, -30], [i * 5, i, -30], [i * 5, i, 30], [i * 5, i - 1, 30]], [0.3, 0.3, 0.3]])
      }
      const at = (x) => [x, step(x), 0]
      for (let x = 0; x <= 80; x += 6.5) t.mark(0, at(x), 1)
      const view = look([40, 130, 45], [40, 8, 0])
      const to = target([W, H])
      const shot = async (marks) => {
        const enc = device.createCommandEncoder()
        backdrop(enc, to, view, quads)
        if (marks) t.draw(enc, to, view, (x, _y, z) => step(x))
        device.queue.submit([enc.finish()])
        return readColor(to)
      }
      const bare = await shot(false), marked = await shot(true)
      // Along the mark's centre line, from its first to its last point: is the road darkened there (within 2 px)?
      const asp = W / H
      const toPx = (p) => {
        const rel = sub(p, view.eye), d = rel[0] * view.forward[0] + rel[1] * view.forward[1] + rel[2] * view.forward[2]
        const nx = (rel[0] * view.right[0] + rel[1] * view.right[1] + rel[2] * view.right[2]) / (view.tanHalf * asp) / d
        const ny = (rel[0] * view.up[0] + rel[1] * view.up[1] + rel[2] * view.up[2]) / view.tanHalf / d
        return [Math.round((nx * 0.5 + 0.5) * W), Math.round((0.5 - ny * 0.5) * H)]
      }
      let samples = 0, seen = 0
      for (let x = 1; x <= 77; x += 0.25) {
        const [px, py] = toPx([x, step(x), 0])
        samples++
        let dark = false
        for (let dy = -2; dy <= 2 && !dark; dy++) for (let dx = -2; dx <= 2 && !dark; dx++) {
          const i = (py + dy) * W + px + dx
          if (lum(marked, i) < 0.5 * lum(bare, i)) dark = true
        }
        if (dark) seen++
      }
      if (wantFrames) frames['skid'] = await png(marked, [W, H])
      return { samples, seen }
    })()

    // ── 5. Crumb bounce with the picture in part of the depth texture ──
    const bounce = await (async () => {
      const c = await crumbs(device, FORMAT)
      const buffer = crumbBuffer
      const size = [256, 144], alloc = [512, 288]
      const to = target(size, alloc)
      const view = look([0, 50, 0], [100, 50, 0])
      // A wall at x = 100 across the whole picture; the rest of the allocation is far (depth 1).
      const enc0 = device.createCommandEncoder()
      backdrop(enc0, to, view, [[[[100, -400, -400], [100, 400, -400], [100, 400, 400], [100, -400, 400]], [0.5, 0.5, 0.5]]], [0.4, 0.5, 0.6], size)
      device.queue.submit([enc0.finish()])
      c.setDepthSource(to.depthTex)
      const deep = () => -1000
      const tick = (dt) => {
        c.step(dt, deep)
        const enc = device.createCommandEncoder()
        c.prepare(enc, to, view)
        device.queue.submit([enc.finish()])
      }
      c.burst([0, 30, 0], 2, 4, [0.5, 0.5, 0.5], 0.8, 0.1)
      for (let i = 0; i < 6; i++) tick(1 / 30)
      c.spark([60, 50, 0], 64, { dir: [1, 0, 0], spread: 0.08, speed: 150, lasts: 3 })
      for (let i = 0; i < 24; i++) tick(1 / 60)
      await device.queue.onSubmittedWorkDone()
      const read = device.createBuffer({ size: buffer.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(buffer, 0, read, 0, buffer.size)
      device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const f = new Float32Array(read.getMappedRange().slice(0))
      read.unmap()
      const kinds = new Uint32Array(f.buffer)
      let live = 0, through = 0, back = 0
      for (let i = 0; i < f.length / 16; i++) {
        const o = i * 16
        if (f[o + 11] <= 0 || kinds[o + 14] !== 3) continue // live sparks only (anchor x is 0: at.x is world x)
        live++
        if (f[o] > 100) through++
        if (f[o + 8] < 0) back++
      }
      return { live, through, back }
    })()

    // ── 6. Spark brightness ──
    const spark = await (async () => {
      const c = await crumbs(device, FORMAT)
      const to = target([480, 270])
      const view = look([0, 50, 0], [100, 50, 0])
      c.light([0.5, 0.6, 0.6], 1)
      c.spark([40, 50, 0], 48, { dir: [0, 1, 0], spread: 0.6, speed: 20, lasts: 2 })
      c.step(1 / 60, () => -1000)
      const enc = device.createCommandEncoder()
      backdrop(enc, to, view, [])
      c.draw(enc, to, view)
      device.queue.submit([enc.finish()])
      const px = await readColor(to)
      let peak = 0
      for (let i = 0; i < 480 * 270; i++) peak = Math.max(peak, px[i * 4], px[i * 4 + 1], px[i * 4 + 2])
      return { peak }
    })()

    // ── 7. Smoke drawn small ──
    const thick = await (async () => {
      const size = [741, 417], w = size[0], h = size[1], to = target(size, [924, 520])
      const view = look([0, 30, 0], [0, 30, -100])
      const p = await puffs(device, FORMAT)
      p.billowsEnabled = false
      for (const x of [-70, 0, 70]) p.dust([x, 30, -150], 100, 60, [0.2, 0.2, 0.2])
      for (let i = 0; i < 30; i++) p.step(1 / 30)
      const wall = [[[-900, -900, -400], [900, -900, -400], [900, 900, -400], [-900, 900, -400]], [1, 1, 1]]
      const posts = Array.from({ length: 11 }, (_, i) => { const x = (i - 5) * 1.71; return [[[x, -40, -20], [x + 0.11, -40, -20], [x + 0.11, 100, -20], [x, 100, -20]], [0, 1, 0]] })
      const shot = async (smoke, near = posts) => {
        const enc = device.createCommandEncoder()
        backdrop(enc, to, view, [wall, ...near])
        if (smoke) p.draw(enc, to, view)
        device.queue.submit([enc.finish()])
        return readColor(to)
      }
      const clear = await shot(false), px = await shot(true)
      if (wantFrames) frames['smoke-small'] = await png(px, size)
      let edge = 0, inner = 0, foot = 0, above = 0, post = 0, kept = 0
      for (let y = 0; y < h; y++) { edge += lum(px, y * w + w - 1) / h; inner += lum(px, y * w + w - 4) / h }
      for (let x = 0; x < w; x++) { foot += lum(px, (h - 1) * w + x) / w; above += lum(px, (h - 4) * w + x) / w }
      for (let i = 0; i < w * h; i++) if (clear[i * 4 + 1] > 0.9 && clear[i * 4] < 0.1) { post++; if (px[i * 4 + 1] > 0.6) kept++ }
      // Rails one pixel wide, up to the right and down to it, each at every place it can have on the small picture's grid
      // (two blocks are 8 px); and gaps as wide between near sheets that slant the same ways.
      const pxAt = 2 * 20 * view.tanHalf / h, rails = []
      for (const way of [1, -1]) for (let k = 0; k < 8; k++) {
        const slant = (from, wide) => { const x = from * pxAt, d = wide * pxAt, L = 260 * pxAt; return [[x - L, 30 - way * L, -20], [x - L + d, 30 - way * L, -20], [x + L + d, 30 + way * L, -20], [x + L, 30 + way * L, -20]] }
        const at = (k - 4) * 41 - 0.5 // (Its edges between the middles of pixels.)
        const rail = [slant(at, 1), [0, 1, 0]], sheets = [[slant(at - 40, 40), [0, 1, 0]], [slant(at + 1, 40), [0, 1, 0]]]
        const bare = await shot(false, [rail]), railed = await shot(true, [rail])
        const open = await shot(false, sheets), gapped = await shot(true, sheets)
        let railPx = 0, railKept = 0, gapPx = 0, gapSmoked = 0
        for (let y = 20; y < h - 20; y++) for (let x = 20; x < w - 20; x++) {
          const i = y * w + x, green = (px, j) => px[j * 4 + 1] > 0.9 && px[j * 4] < 0.1
          if (green(bare, i)) { railPx++; if (railed[i * 4 + 1] > 0.6) railKept++ }
          // (White with green a few pixels to either side of it: in the gap.)
          if (open[i * 4] > 0.9 && green(open, i - 5) && green(open, i + 5)) { gapPx++; if (lum(gapped, i) < 0.75) gapSmoked++ }
        }
        rails.push({ way, k, railPx, gapPx, rail: railKept / railPx, gap: gapSmoked / gapPx })
      }
      return { ...p.cover, edge, inner, foot, above, post, kept, rails }
    })()

    const glow = await (async () => {
      const size = [740, 416], to = target(size), view = look([0, 30, 0], [0, 30, -100])
      const p = await puffs(device, FORMAT)
      p.billows.spawnBlast([0, 10, -70], 14)
      const tex = (format) => device.createTexture({ size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const velocity = tex('rg16float').createView(), mask = tex('r8unorm'), reactive = mask.createView()
      const temporal = { writeVelocity: true, ndcJitter: [0, 0], prevView: view, prevAspect: size[0] / size[1] }
      const read = async (draw) => {
        const bpr = Math.ceil(size[0] / 256) * 256, buf = realCreate({ size: bpr * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const enc = device.createCommandEncoder()
        backdrop(enc, to, view, [])
        draw(enc)
        enc.copyTextureToBuffer({ texture: mask }, { buffer: buf, bytesPerRow: bpr }, size)
        device.queue.submit([enc.finish()])
        await buf.mapAsync(GPUMapMode.READ)
        const all = new Uint8Array(buf.getMappedRange().slice(0))
        buf.destroy()
        return { all, bpr }
      }
      const seen = []
      for (let f = 1; f <= 90; f++) {
        p.step(1 / 30)
        if (f % 15) continue
        const small = await read((enc) => p.draw(enc, to, view, velocity, temporal, reactive, true))
        const full = await read((enc) => p.billows.draw(enc, to, view, undefined, 1, velocity, temporal, reactive, true))
        // By patches of 8 px, so that a glowing crack drawn a little wider or thinner is not told as a fault: where full
        // size says anything, how often small says less (what glows would trail), and how often more.
        let on = 0, less = 0, more = 0, sum = 0
        for (let y = 0; y + 8 <= size[1]; y += 8) for (let x = 0; x + 8 <= size[0]; x += 8) {
          let a = 0, b = 0
          for (let k = 0; k < 64; k++) { const i = (y + (k >> 3)) * full.bpr + x + (k & 7); a += full.all[i] / 16320; b += small.all[i] / 16320 }
          if (a < 0.05) continue
          on++; sum += b - a
          if (b < a - 0.05) less++
          if (b > a + 0.05) more++
        }
        seen.push({ at: f / 30, step: p.cover.step, on, less: less / on, more: more / on, mean: sum / on })
      }
      return seen
    })()

    // ── 8. Debris at night ──
    const night = await (async () => {
      const { createLocalLights } = await import('/page/lights.ts')
      const albedo = [0.6, 0.25, 0.15], fill = [0.08, 0.118, 0.21], sun = [0.3, 0.8, 0.5]
      const size = [480, 270]
      const view = look([0, 20, 0], [40, 12, 0])
      const lamps = createLocalLights(device)
      lamps.beginFrame(view, 0, 0, 0, 'high', 1, 0)
      lamps.addPoint(32, 24, 0, 12, 9, 5, 80, 24, 0, 10)
      lamps.finishFrame()
      const shot = async (options, light) => {
        const c = await crumbs(device, FORMAT, options)
        c.light(sun, ...light)
        // Thrown nowhere, on ground far below: the picture is the same cubes in every shot.
        const roll = Math.random
        let seed = 7
        Math.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
        c.burst([40, 12, 0], 6, 60, albedo, 1.6, 8, 0)
        Math.random = roll
        c.step(1 / 60, () => -1000)
        const to = target(size)
        const enc = device.createCommandEncoder()
        backdrop(enc, to, view, [], [0, 0, 0])
        c.draw(enc, to, view)
        device.queue.submit([enc.finish()])
        const px = await readColor(to)
        const lit = []
        for (let i = 0; i < size[0] * size[1]; i++) if (lum(px, i) > 1e-5 || px[i * 4] > 1e-5) lit.push(lum(px, i))
        lit.sort((a, b) => a - b)
        if (wantFrames) frames[`night-${Object.keys(frames).length}`] = await png(px, size)
        return { px: lit.length, low: lit[0] ?? 0, mean: lit.reduce((a, b) => a + b, 0) / (lit.length || 1) }
      }
      const dark = [0, 0]
      const floor = 0.2126 * albedo[0] * fill[0] + 0.7152 * albedo[1] * fill[1] + 0.0722 * albedo[2] * fill[2]
      return {
        floor,
        night: await shot(undefined, [...dark, [0, 0, 0], fill]),
        lamp: await shot({ localLights: lamps.buffer }, [...dark, [0, 0, 0], fill]),
        moon: await shot(undefined, [...dark, [0.2, 0.26, 0.4], fill]),
        day: await shot(undefined, [1, 1]),
        dayAfterNight: await shot(undefined, [1, 1, [0.2, 0.26, 0.4], fill]),
      }
    })()

    return { billowNoise, tongueNoise, order, settled, skid, bounce, spark, thick, glow, night, frames }
  }, !!tag)

  const { billowNoise: bn, tongueNoise: tn, order, settled, skid, bounce, spark, thick, glow, night } = r
  check(bn.covered > 2000 && bn.across <= 2 * bn.along + 0.002,
    `billow noise holds across the anchor line (mean |Δlum| across x=192 ${bn.across.toFixed(4)}, beside it ${bn.along.toFixed(4)}, over ${bn.covered} px)`)
  check(tn.covered > 300 && tn.across <= 2 * tn.along + 0.002,
    `flame-tongue noise holds across the anchor line (mean |Δlum| across x=192 ${tn.across.toFixed(4)}, beside it ${tn.along.toFixed(4)}, over ${tn.covered} px)`)
  check(order.overlap > 100 && order.painted / order.overlap < 0.1,
    `tongues behind a billow are seen through it (${order.painted} of ${order.overlap} overlapped px show the bare tongue; ${order.tongue} tongue px)`)
  check(settled.live > 100 && Math.abs(settled.median) < 8,
    `debris 25 m away rests on its own ground (median y - ground ${settled.median?.toFixed(1)} cells over ${settled.live} crumbs, range ${settled.low?.toFixed(1)}..${settled.high?.toFixed(1)}; eye ground ${settled.eyeGround}, burst ground ${settled.burstGround})`)
  check(skid.seen / skid.samples > 0.99,
    `a skid mark over one-cell steps is unbroken (${skid.seen} of ${skid.samples} centre-line samples darkened)`)
  check(bounce.live > 32 && bounce.through / bounce.live < 0.1,
    `sparks bounce off the depth of the active picture (${bounce.through} of ${bounce.live} went through the wall, ${bounce.back} came back)`)
  check(spark.peak > 2.35 && spark.peak < 12,
    `sparks are HDR enough to bloom (peak ${spark.peak.toFixed(2)}, day threshold 2.35)`)
  check(thick.step === 4 && thick.inner < 0.6 && Math.abs(thick.edge - thick.inner) < 0.03 && Math.abs(thick.foot - thick.above) < 0.03,
    `smoke ${thick.layers.toFixed(0)} deep, drawn at 1/${thick.step}, is as thick at the edge of the picture as beside it (right ${thick.edge.toFixed(3)} against ${thick.inner.toFixed(3)}, bottom ${thick.foot.toFixed(3)} against ${thick.above.toFixed(3)}; 1 is none)`)
  check(thick.post > 1000 && thick.kept / thick.post > 0.9,
    `and does not cover posts 2 px wide in front of it (${thick.kept} of ${thick.post} px still theirs)`)
  const worst = (what) => thick.rails.reduce((a, b) => (b[what] < a[what] ? b : a))
  const rail = worst('rail'), gap = worst('gap')
  check(thick.rails.every((x) => x.railPx > 300) && rail.rail > 0.9,
    `nor slanting rails 1 px wide, wherever they lie on its grid (the worst of ${thick.rails.length}, way ${rail.way} place ${rail.k}: ${(rail.rail * 100).toFixed(0)}% of ${rail.railPx} px still its own)`)
  check(thick.rails.every((x) => x.gapPx > 100) && gap.gap > 0.9,
    `and shows in gaps 1 px wide between near things (the worst, way ${gap.way} place ${gap.k}: ${(gap.gap * 100).toFixed(0)}% of ${gap.gapPx} px)`)
  const pc = (v) => `${(v * 100).toFixed(1)}%`
  const glowing = glow.filter((x) => x.step > 1 && x.on > 100)
  // (A tenth of the patches may differ: the cracks and edges a half-size picture draws coarser. On the mean it is the same.)
  check(glowing.length >= 3 && glowing.every((x) => x.less < 0.1 && x.more < 0.1 && Math.abs(x.mean) < 0.02),
    `billows drawn small are as reactive as at full size (${glow.map((x) => `${x.at} s 1/${x.step}: ${pc(x.less)} of ${x.on} patches under, ${pc(x.more)} over, ${x.mean.toFixed(3)} on the mean`).join('; ')})`)

  // The darkest shade a burst gives is 0.75 of the colour: that much of the night fill is the least a cube may show.
  check(night.night.px > 200 && night.night.low >= 0.7 * night.floor,
    `debris at night is no darker than the night fill leaves its stuff (darkest ${night.night.low.toFixed(4)}, the fill on it ${night.floor.toFixed(4)}, over ${night.night.px} px)`)
  check(night.lamp.mean > 2 * night.night.mean, `a street lamp lights it (mean ${night.night.mean.toFixed(3)} without, ${night.lamp.mean.toFixed(3)} with)`)
  check(night.moon.mean > 1.1 * night.night.mean, `and the moon does (mean ${night.night.mean.toFixed(3)} without, ${night.moon.mean.toFixed(3)} with)`)
  check(Math.abs(night.day.mean - night.dayAfterNight.mean) < 0.002, `in daylight the night colours change nothing (mean ${night.day.mean.toFixed(3)} and ${night.dayAfterNight.mean.toFixed(3)})`)

  if (tag) {
    mkdirSync(outDir, { recursive: true })
    for (const [name, b64] of Object.entries(r.frames)) {
      const path = join(outDir, `${name}-${tag}.png`)
      writeFileSync(path, Buffer.from(b64, 'base64'))
      console.log(`  frame ${path}`)
    }
  }
} catch (e) {
  check(false, `effects-compositing threw: ${e.stack ?? e}`)
}
await finish('effects-compositing')
