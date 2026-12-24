// The marks on the world are drawn a box each (decals.ts `apply`, #2590), and the picture is the one that testing every
// mark at every pixel gives (`evalDecals` in a full-screen pass, how it was done before): from above, along the ground,
// with the eye inside a mark's own box, beside a wall and with the jitter temporal upscaling adds. And a system is not
// handed over before its pipelines are there, so no first bullet hole compiles one inside a frame.
//
//   node engine/test/decal-boxes.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()
try {
  const page = await open({ size: [320, 200], dpr: 1 })
  const harness = `${url}/decal-boxes-harness.html`
  await page.route(harness, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>decal boxes</title>' }))
  await page.goto(harness)
  const out = await page.evaluate(async () => {
    const [{ openGpu }, { DECAL_WGSL, createDecalSystem }] = await Promise.all([import('/probe/gpu.ts'), import('/page/decals.ts')])
    const { device } = await openGpu()
    const errors = []
    device.addEventListener('uncapturederror', (e) => errors.push(e.error.message))
    let syncCompiles = 0
    const sync = device.createRenderPipeline.bind(device)
    device.createRenderPipeline = (d) => { if (/world-decals/.test(d.label ?? '')) syncCompiles++; return sync(d) }
    const system = await createDecalSystem(device)
    const W = 480, H = 200, O = [519846, 60, 668923]
    // A street and a wall 30 cells ahead of its middle, marks apart from each other.
    let n = 0
    for (let i = -5; i <= 5; i++) for (let k = -5; k <= 1; k++) {
      const at = [O[0] + i * 13 + 0.3, O[1], O[2] + k * 13 + 0.4]
      if (n % 3 === 0) system.ring.addTireSkid({ from: [at[0] - 5, at[1], at[2] - 1], to: [at[0] + 3, at[1], at[2] + 1], slip: (n % 5) / 5 })
      else if (n % 3 === 1) system.addConcreteSpall(at, [0, 1, 0], 3)
      else system.addBlastScorch(at, [0, 1, 0], 4.5)
      n++
    }
    for (let i = -4; i <= 4; i++) { system.addMetalSlag([O[0] + i * 12, O[1] + 12, O[2] + 30], [0, 0, -1], 3); system.addWoodSplinter([O[0] + i * 12, O[1] + 24, O[2] + 30], [0, 0, -1], 3); n += 2 }

    // And some that lie over each other: the first in the buffer is the one on top.
    for (let i = 0; i < 5; i++) {
      const at = [O[0] - 40 + i * 20, O[1], O[2] + 21]
      system.ring.addTireSkid({ from: [at[0] - 7, at[1], at[2] - 2], to: [at[0] + 5, at[1], at[2] + 2], slip: 0.9 }); system.addConcreteSpall(at, [0, 1, 0], 5); system.addWoodSplinter([at[0] + 2, at[1], at[2] + 1], [0, 1, 0], 4); n += 3
    }

    const tex = (format, usage) => device.createTexture({ size: [W, H], format, usage })
    const vis0 = tex('rgba32uint', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST), vis1 = tex('rgba32float', GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST)
    const RT = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    const boxes = tex('rgba16float', RT), whole = tex('rgba16float', RT)
    const module = device.createShaderModule({ code: `
struct U { fwd: vec4f, right: vec4f, up: vec4f, res: vec4f }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> worldDecals: WorldDecalBuffer;
@group(0) @binding(2) var vis0Tex: texture_2d<u32>;
@group(0) @binding(3) var vis1Tex: texture_2d<f32>;
${DECAL_WGSL}
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(vec2f(f32((i << 1u) & 2u), f32(i & 2u)) * 2.0 - 1.0, 0.0, 1.0); }
@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let ndc = (at.xy + u.res.zw) / u.res.xy * 2.0 - 1.0;
  let rd = normalize(u.fwd.xyz + u.right.xyz * (ndc.x * u.fwd.w * u.right.w) - u.up.xyz * (ndc.y * u.fwd.w));
  let t = textureLoad(vis1Tex, vec2i(at.xy), 0).x;
  let ev = evalDecalsFromVis0(textureLoad(vis0Tex, vec2i(at.xy), 0), rd * t, max(t * 2.0 * u.fwd.w / u.res.y, 0.05));
  let a = clamp(ev.alpha, 0.0, 0.96);
  return vec4f(ev.albedo * a + ev.emissive, a);
}` })
    const full = await device.createRenderPipelineAsync({ layout: 'auto', vertex: { module, entryPoint: 'vs' }, fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba16float', blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'zero', dstFactor: 'one' } } }] } })
    const ubuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const bind = device.createBindGroup({ layout: full.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubuf } }, { binding: 1, resource: { buffer: system.buffer } }, { binding: 2, resource: vis0.createView() }, { binding: 3, resource: vis1.createView() }] })
    const f16 = (h) => { const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, f = h & 1023; return e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? NaN : s * 2 ** (e - 15) * (1 + f / 1024) }
    const read = async (t) => {
      const row = Math.ceil(W * 8 / 256) * 256, b = device.createBuffer({ size: row * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }), enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: t }, { buffer: b, bytesPerRow: row }, [W, H]); device.queue.submit([enc.finish()])
      await b.mapAsync(GPUMapMode.READ)
      const u = new Uint16Array(b.getMappedRange()), o = new Float32Array(W * H * 3)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 3; c++) o[(y * W + x) * 3 + c] = f16(u[y * (row >> 1) + x * 4 + c])
      b.destroy(); return o
    }
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    const unit = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l) }
    const views = [
      ['from above', [4, 60, -90], [0, -0.7, 1], [0, 0]],
      ['along the ground', [-30, 3, -70], [0.4, -0.12, 1], [0, 0]],
      ['inside a mark\'s box', [0.5, 1.2, -13], [0.2, -0.35, 1], [0, 0]],
      ['at the wall, jittered', [8, 17, 12], [0.15, 0.05, 1], [0.41, -0.37]],
      ['looking away', [0, 17, -80], [0, 0.4, -1], [0, 0]],
    ]
    const results = []
    for (const [name, at, dir, jitter] of views) {
      const eye = at.map((v, i) => O[i] + v), forward = unit(dir), right = unit(cross([0, 1, 0], forward)).map((v) => -v), up = cross(right, forward), tanHalf = 0.55, aspect = W / H
      const v0 = new Uint32Array(W * H * 4), v1 = new Float32Array(W * H * 4).fill(-1)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const nx = (x + 0.5 + jitter[0]) / W * 2 - 1, ny = (y + 0.5 + jitter[1]) / H * 2 - 1
        const rd = unit(forward.map((f, i) => f + right[i] * nx * tanHalf * aspect - up[i] * ny * tanHalf))
        const ground = rd[1] < 0 ? -at[1] / rd[1] : Infinity, wall = rd[2] > 0 ? (30 - at[2]) / rd[2] : Infinity, t = Math.min(ground, wall)
        if (!(t < 2000)) continue
        const o = (y * W + x) * 4, p = eye.map((e, i) => Math.floor(e + rd[i] * (t + 1e-3)))
        v0[o] = p[0] >>> 0; v0[o + 1] = p[1] >>> 0; v0[o + 2] = p[2] >>> 0; v0[o + 3] = (1 << 23) | ((ground < wall ? 3 : 6) << 20)
        v1[o] = t
      }
      device.queue.writeTexture({ texture: vis0 }, v0, { bytesPerRow: W * 16 }, [W, H]); device.queue.writeTexture({ texture: vis1 }, v1, { bytesPerRow: W * 16 }, [W, H])
      device.queue.writeBuffer(ubuf, 0, new Float32Array([...forward, tanHalf, ...right, aspect, ...up, 1, W, H, ...jitter]))
      const enc = device.createCommandEncoder(), base = { r: 0.5, g: 0.4, b: 0.3, a: 1 }
      for (const t of [boxes, whole]) enc.beginRenderPass({ colorAttachments: [{ view: t.createView(), loadOp: 'clear', clearValue: base, storeOp: 'store' }] }).end()
      system.apply(enc, { target: boxes.createView(), format: 'rgba16float', vis0: vis0.createView(), vis1: vis1.createView(), view: { eye, forward, right, up, tanHalf }, aspect, viewportSize: [W, H], jitterPx: jitter })
      const pass = enc.beginRenderPass({ colorAttachments: [{ view: whole.createView(), loadOp: 'load', storeOp: 'store' }] })
      pass.setPipeline(full); pass.setBindGroup(0, bind); pass.draw(3); pass.end()
      device.queue.submit([enc.finish()])
      const a = await read(boxes), b = await read(whole)
      let marked = 0, off = 0, worst = 0
      for (let i = 0; i < a.length; i += 3) {
        const m = Math.max(Math.abs(b[i] - 0.5), Math.abs(b[i + 1] - 0.4), Math.abs(b[i + 2] - 0.3)), d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]))
        if (m > 0.01) marked++
        if (!(d <= 0.02)) off++ // (blending eight marks in turn rounds a little differently from adding them up)
        worst = Math.max(worst, d)
      }
      results.push({ name, marked, off, worst })
    }
    const made = system.stats().active
    system.destroy(); device.destroy()
    return { results, errors, syncCompiles, made, n }
  })
  check(out.errors.length === 0, `no graphics errors${out.errors.length ? `: ${out.errors.slice(0, 3).join(' | ')}` : ''}`)
  check(out.made === out.n, `${out.made} of ${out.n} marks lie on the street and the wall`)
  check(out.syncCompiles === 0, `the pipelines were there before the first mark (${out.syncCompiles} compiled inside a frame)`)
  for (const r of out.results) check(r.off === 0 && (r.name === 'looking away' ? r.marked === 0 : r.marked > 1500), `${r.name}: ${r.marked} marked pixels, ${r.off} different (worst ${r.worst.toFixed(4)})`)
} catch (e) {
  check(false, `the check threw: ${e?.stack ?? e}`)
} finally {
  await finish('decal-boxes')
}
