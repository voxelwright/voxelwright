// ReSTIR-DI's scene denoiser keeps history where the surface is the same and drops it where it is not (#1681), on the
// GPU, in the evaluator the San Francisco realm runs (`evalMode: 'scene'`), against an exact ray-cast box scene:
//   - Rejection rate: history is converged, then every light's colour is set to zero for one frame. The denoised light
//     left is (1 - alpha) of last frame's where the history was kept and none where it was dropped, so
//     1 - left / ((1 - alpha) * before) is the share of pixels that dropped it. Measured on a wall faced head-on, on
//     the floor at a grazing angle, and on a box moving with the camera (a car chased at its own speed).
//   - Still camera: nothing is dropped. Dolly toward the wall at 6 cells a frame (36 m/s at 60 Hz, a wall 11.6 m off
//     then 11.0 m): nothing is dropped (before #1681 the wall, compared with this frame's depth, dropped all of it).
//   - Genuine disocclusion: the camera slides past a pillar; the wall it uncovers drops its history (the pillar's).
//   - Error against a brute-force reference of every light, after a dolly and with moving lights.
//   - The march's two light layers: the denoiser writing them itself gives the same light to the bit as copying its
//     outputs into them, for no more GPU time (timestamps on twin instances, each way first on alternate frames).
//
//   node engine/test/restir-reprojection.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open({ size: [640, 360], dpr: 1 })
  await page.route('**/probe-restir-reprojection', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }),
  )
  await page.goto(`${url}/probe-restir-reprojection`)

  const result = await page.evaluate(async () => {
    const { openGpu, shader, camera, depthFor, NEAR, FAR } = await import('/probe/gpu.ts')
    const { createRestirDI, createRestirLightBuffer, RESTIR_STRUCTS_WGSL, DENOISE_ALPHA_60HZ } = await import('/page/restir.ts')
    const gpu = await openGpu()
    const { device } = gpu
    device.pushErrorScope('validation')
    const W = 640, H = 360

    // Boxes: floor, back wall (front face z = -132), a pillar, and a box that moves with the camera (a car).
    const BOXES = [
      { min: [-400, -4, -400], max: [400, 0, 400], albedo: [0.6, 0.6, 0.6], tag: 1 },
      { min: [-400, 0, -140], max: [400, 160, -132], albedo: [0.55, 0.55, 0.58], tag: 2 },
      { min: [-14, 0, -60], max: [-2, 70, -48], albedo: [0.5, 0.5, 0.6], tag: 3 },
      { min: [24, 0, -30], max: [44, 14, -10], albedo: [0.7, 0.2, 0.2], tag: 4, mover: true },
    ]
    const boxRaw = new ArrayBuffer(16 + BOXES.length * 48)
    const boxU = new Uint32Array(boxRaw), boxF = new Float32Array(boxRaw)
    const boxBuf = device.createBuffer({ size: boxRaw.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    let moverAt = [0, 0, 0]
    const writeBoxes = () => {
      boxU[0] = BOXES.length
      BOXES.forEach((b, i) => {
        const o = 4 + i * 12, shift = b.mover ? moverAt : [0, 0, 0]
        boxF.set([b.min[0] + shift[0], b.min[1] + shift[1], b.min[2] + shift[2], 0.6], o)
        boxF.set([b.max[0] + shift[0], b.max[1] + shift[1], b.max[2] + shift[2], 0], o + 4)
        boxF.set([...b.albedo, b.mover ? 1 : 0], o + 8)
      })
      device.queue.writeBuffer(boxBuf, 0, boxRaw)
    }
    writeBoxes()
    const occBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } }] })
    const occBg = device.createBindGroup({ layout: occBgl, entries: [{ binding: 0, resource: { buffer: boxBuf } }] })
    const BOX_WGSL = /* wgsl */ `
struct SceneBox { bMinRough: vec4f, bMaxMetal: vec4f, albedoPad: vec4f }
struct SceneBoxBuffer { info: vec4u, boxes: array<SceneBox> }
@group(1) @binding(0) var<storage, read> sceneBoxes: SceneBoxBuffer;
fn safeInvDir(d: vec3f) -> vec3f {
  return 1.0 / select(d, select(vec3f(-1e-6), vec3f(1e-6), d >= vec3f(0.0)), abs(d) < vec3f(1e-6));
}
fn traceShadowRay(origin: vec3f, dir: vec3f, maxDist: f32) -> f32 {
  let invD = safeInvDir(dir);
  for (var i = 0u; i < sceneBoxes.info.x; i++) {
    let b = sceneBoxes.boxes[i];
    let t0 = (b.bMinRough.xyz - origin) * invD;
    let t1 = (b.bMaxMetal.xyz - origin) * invD;
    let tEnter = max(max(min(t0, t1).x, min(t0, t1).y), min(t0, t1).z);
    let tExit = min(min(max(t0, t1).x, max(t0, t1).y), max(t0, t1).z);
    if (tExit > max(tEnter, 1e-3) && tEnter < maxDist) { return 0.0; }
  }
  return 1.0;
}`
    // G-buffer: exact ray cast, reversed-Z depth, world normal, albedo (a = box index), material, and the motion of
    // each pixel's own surface: a moving box's point was \`moverDelta\` back last frame.
    const GBUF_WGSL = /* wgsl */ `
struct U { eye: vec4f, fwd: vec4f, right: vec4f, up: vec4f, pEye: vec4f, pFwd: vec4f, pRight: vec4f, pUp: vec4f, info: vec4f, moverDelta: vec4f }
@group(0) @binding(0) var<uniform> u: U;
${BOX_WGSL}
@vertex fn vs(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4f {
  return vec4f(array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[vi], 0.0, 1.0);
}
struct Out { @location(0) normal: vec4f, @location(1) albedo: vec4f, @location(2) material: vec4f, @location(3) velocity: vec2f, @builtin(frag_depth) depth: f32 }
@fragment fn fs(@builtin(position) at: vec4f) -> Out {
  let uv = at.xy * u.info.zw;
  let rd = normalize(u.fwd.xyz + u.right.xyz * ((uv.x * 2.0 - 1.0) * u.eye.w * u.fwd.w) + u.up.xyz * ((1.0 - uv.y * 2.0) * u.eye.w));
  let invD = safeInvDir(rd);
  var best = 1e20; var n = vec3f(0.0); var alb = vec4f(0.0); var moving = 0.0;
  for (var i = 0u; i < sceneBoxes.info.x; i++) {
    let b = sceneBoxes.boxes[i];
    let t0 = (b.bMinRough.xyz - u.eye.xyz) * invD;
    let t1 = (b.bMaxMetal.xyz - u.eye.xyz) * invD;
    let tEnter = max(max(min(t0, t1).x, min(t0, t1).y), min(t0, t1).z);
    let tExit = min(min(max(t0, t1).x, max(t0, t1).y), max(t0, t1).z);
    if (tExit > max(tEnter, 1e-3) && tEnter > 1e-3 && tEnter < best) {
      best = tEnter;
      let rel = (u.eye.xyz + rd * tEnter - (b.bMinRough.xyz + b.bMaxMetal.xyz) * 0.5) / max((b.bMaxMetal.xyz - b.bMinRough.xyz) * 0.5, vec3f(1e-4));
      let a = abs(rel);
      if (a.x >= a.y && a.x >= a.z) { n = vec3f(sign(rel.x), 0.0, 0.0); } else if (a.y >= a.z) { n = vec3f(0.0, sign(rel.y), 0.0); } else { n = vec3f(0.0, 0.0, sign(rel.z)); }
      alb = vec4f(b.albedoPad.rgb, f32(i + 1u));
      moving = b.albedoPad.w;
    }
  }
  if (best > 1e10) { return Out(vec4f(0.0), vec4f(0.0), vec4f(0.5, 0.0, 0.0, 1.0), vec2f(0.0), 0.0); }
  let p = u.eye.xyz + rd * best;
  let z = dot(p - u.eye.xyz, u.fwd.xyz);
  let was = p - u.moverDelta.xyz * moving;
  let rel = was - u.pEye.xyz;
  let pz = dot(rel, u.pFwd.xyz);
  var vel = vec2f(0.0);
  // albedo.a (which ReSTIR does not read) carries the box index + 1, plus 16 when the point was hidden from the last
  // camera behind another box, plus 32 when it was outside the last camera's view: the history a pixel truly lacks.
  var flags = 32.0;
  if (pz > 1e-3) {
    let ndc = vec2f(dot(rel, u.pRight.xyz) / (pz * u.pEye.w * u.pFwd.w), dot(rel, u.pUp.xyz) / (pz * u.pEye.w));
    vel = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5) - uv;
    if (all(abs(ndc) < vec2f(1.0))) {
      let dist = length(rel);
      flags = select(0.0, 16.0, moving < 0.5 && traceShadowRay(u.pEye.xyz, rel / dist, dist - 0.1) < 0.5);
    }
  }
  return Out(vec4f(n, 1.0), vec4f(alb.rgb, alb.a + flags), vec4f(0.6, 0.0, 0.0, 1.0), vel, clamp(u.right.w / max(z, u.right.w), 0.0, 1.0));
}`
    const REF_WGSL = /* wgsl */ `
${RESTIR_STRUCTS_WGSL}
${BOX_WGSL}
struct U { eye: vec4f, fwd: vec4f, right: vec4f, up: vec4f, info: vec4f, counts: vec4u }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> lights: array<ClusterLight>;
@group(0) @binding(2) var depthTex: texture_depth_2d;
@group(0) @binding(3) var normalTex: texture_2d<f32>;
@group(0) @binding(4) var albedoTex: texture_2d<f32>;
@group(0) @binding(5) var outTex: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(8, 8, 1) fn cs_ref(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= u.counts.x || gid.y >= u.counts.y) { return; }
  let px = vec2i(gid.xy);
  let d = textureLoad(depthTex, px, 0);
  let alb = textureLoad(albedoTex, px, 0);
  if (d <= 1e-7) { textureStore(outTex, px, vec4f(0.0)); return; }
  let z = u.right.w / d;
  let uv = (vec2f(gid.xy) + 0.5) * u.info.zw;
  let p = u.eye.xyz + u.fwd.xyz * z + u.right.xyz * ((uv.x * 2.0 - 1.0) * z * u.eye.w * u.fwd.w) + u.up.xyz * ((1.0 - uv.y * 2.0) * z * u.eye.w);
  let n = normalize(textureLoad(normalTex, px, 0).xyz);
  let v = normalize(u.eye.xyz - p);
  var sum = vec3f(0.0);
  for (var i = 0u; i < u.counts.z; i++) {
    let l = lights[i];
    let e = evalRestirLightScene(l, p, n, v, alb.rgb, 0.6, 0.0, 0.0, 0.0);
    if (restirLuma(e.diffuse) <= 1e-7) { continue; }
    let o = p + n * 0.15;
    let toL = l.posRange.xyz - o;
    let dist = length(toL);
    sum += e.diffuse * traceShadowRay(o, toL / dist, dist - 0.075);
  }
  textureStore(outTex, px, vec4f(sum, alb.a));
}`
    const COPY_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(8, 8, 1) fn copy(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ${W}u || gid.y >= ${H}u) { return; }
  textureStore(dst, vec2i(gid.xy), textureLoad(src, vec2i(gid.xy), 0));
}`
    const [gbufMod, refMod, copyMod] = await Promise.all([shader(device, 'reproj-gbuf', GBUF_WGSL), shader(device, 'reproj-ref', REF_WGSL), shader(device, 'reproj-copy', COPY_WGSL)])
    const gbufBgl = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} }] })
    const gbufPipe = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [gbufBgl, occBgl] }),
      vertex: { module: gbufMod, entryPoint: 'vs' },
      fragment: { module: gbufMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }, { format: 'rgba8unorm' }, { format: 'rg16float' }] },
      depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
    })
    const refBgl = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: {} },
      { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'depth' } },
      { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
      { binding: 5, visibility: GPUShaderStage.COMPUTE, storageTexture: { access: 'write-only', format: 'rgba32float' } },
    ] })
    const refPipe = device.createComputePipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [refBgl, occBgl] }), compute: { module: refMod, entryPoint: 'cs_ref' } })
    const copyPipe = device.createComputePipeline({ layout: 'auto', compute: { module: copyMod, entryPoint: 'copy' } })
    const depthTex = depthFor(device, [W, H])
    const tex = (format, usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING) => device.createTexture({ size: [W, H], format, usage })
    const normTex = tex('rgba16float'), albTex = tex('rgba16float'), matTex = tex('rgba8unorm'), velTex = tex('rg16float')
    const readTex = tex('rgba32float', GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC)
    const views = { depth: depthTex.createView(), normal: normTex.createView(), albedo: albTex.createView(), material: matTex.createView(), velocity: velTex.createView() }
    const gbufU = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const gbufBg = device.createBindGroup({ layout: gbufBgl, entries: [{ binding: 0, resource: { buffer: gbufU } }] })
    const refU = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const camU = (f, o, c) => {
      f.set([...c.eye, c.tanHalf, ...c.forward, c.aspect, ...c.right, NEAR, ...c.up, FAR], o)
    }
    const gbuffer = (enc, cam, prev, moverDelta = [0, 0, 0]) => {
      const f = new Float32Array(40)
      camU(f, 0, cam); camU(f, 16, prev)
      f.set([W, H, 1 / W, 1 / H, ...moverDelta, 0], 32)
      device.queue.writeBuffer(gbufU, 0, f)
      const rp = enc.beginRenderPass({
        colorAttachments: [normTex, albTex, matTex, velTex].map((t) => ({ view: t.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] })),
        depthStencilAttachment: { view: views.depth, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setPipeline(gbufPipe); rp.setBindGroup(0, gbufBg); rp.setBindGroup(1, occBg); rp.draw(3); rp.end()
    }
    const readBack = async (enc) => {
      const out = device.createBuffer({ size: W * H * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      enc.copyTextureToBuffer({ texture: readTex }, { buffer: out, bytesPerRow: W * 16 }, [W, H])
      device.queue.submit([enc.finish()])
      await out.mapAsync(GPUMapMode.READ)
      const data = new Float32Array(out.getMappedRange().slice(0))
      out.unmap(); out.destroy()
      return data
    }
    /** The denoised diffuse view, read back as rgba32float. */
    const readView = async (view) => {
      const enc = device.createCommandEncoder()
      const cp = enc.beginComputePass()
      cp.setPipeline(copyPipe)
      cp.setBindGroup(0, device.createBindGroup({ layout: copyPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: view }, { binding: 1, resource: readTex.createView() }] }))
      cp.dispatchWorkgroups(W / 8, Math.ceil(H / 8)); cp.end()
      return readBack(enc)
    }
    /** Brute force over every light at this camera: rgb, and a = which box (index + 1) / 8. */
    const reference = async (cam, lightStore) => {
      const raw = new ArrayBuffer(96), f = new Float32Array(raw), u = new Uint32Array(raw)
      camU(f, 0, cam); f.set([W, H, 1 / W, 1 / H], 16); u[20] = W; u[21] = H; u[22] = lightStore.count
      device.queue.writeBuffer(refU, 0, raw)
      const enc = device.createCommandEncoder()
      gbuffer(enc, cam, cam)
      const cp = enc.beginComputePass()
      cp.setPipeline(refPipe)
      cp.setBindGroup(0, device.createBindGroup({ layout: refBgl, entries: [
        { binding: 0, resource: { buffer: refU } }, { binding: 1, resource: { buffer: lightStore.lightsBuffer } },
        { binding: 2, resource: views.depth }, { binding: 3, resource: views.normal }, { binding: 4, resource: views.albedo }, { binding: 5, resource: readTex.createView() },
      ] }))
      cp.setBindGroup(1, occBg)
      cp.dispatchWorkgroups(W / 8, Math.ceil(H / 8)); cp.end()
      return readBack(enc)
    }

    const restir = await createRestirDI(device, { maxSize: [W, H], evalMode: 'scene', occlusionWgsl: BOX_WGSL, occlusionBindGroupLayout: occBgl })
    const store = createRestirLightBuffer(device, 64)
    const LIGHTS = Array.from({ length: 24 }, (_, i) => ({ at: [-150 + (i % 8) * 42, 18 + Math.floor(i / 8) * 34, -110 + (i % 3) * 30], rgb: [900 + (i % 3) * 300, 800, 700 + (i % 4) * 150] }))
    let lightShift = 0
    const setLights = (scale) => {
      store.beginFrame()
      for (const l of LIGHTS) store.addPoint(l.at[0] + lightShift, l.at[1], l.at[2], l.rgb[0] * scale, l.rgb[1] * scale, l.rgb[2] * scale, 260)
      store.upload()
    }
    const cam = (eye, target) => ({ ...camera(eye, target, 60), aspect: W / H })
    let frameIndex = 0, prevCam = null
    const frame = async (c, opts = {}) => {
      const enc = device.createCommandEncoder()
      gbuffer(enc, c, prevCam ?? c, opts.moverDelta)
      const view = restir.dispatch(enc, { ...views, lightsBuffer: store.lightsBuffer, aliasBuffer: store.aliasBuffer, lightCount: store.count,
        occlusionBindGroup: occBg, camera: c, renderSize: [W, H], reset: !!opts.reset, frameIndex: frameIndex++, dt: 1 / 60 })
      device.queue.submit([enc.finish()])
      prevCam = c
      return view
    }
    /** Per pixel: box index (-1 for sky), and whether last frame's camera at prev saw that point (hidden / outside). */
    const ids = async (c, prev = c) => {
      const enc = device.createCommandEncoder()
      gbuffer(enc, c, prev)
      const cp = enc.beginComputePass()
      cp.setPipeline(copyPipe)
      cp.setBindGroup(0, device.createBindGroup({ layout: copyPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: albTex.createView() }, { binding: 1, resource: readTex.createView() }] }))
      cp.dispatchWorkgroups(W / 8, Math.ceil(H / 8)); cp.end()
      const data = await readBack(enc)
      const id = new Int32Array(W * H), seen = new Uint8Array(W * H)
      for (let i = 0; i < W * H; i++) { const a = Math.round(data[4 * i + 3]); id[i] = (a & 15) - 1; seen[i] = a & 48 ? 0 : 1 }
      return { id, seen }
    }
    const luma = (d, i) => d[4 * i] * 0.2126 + d[4 * i + 1] * 0.7152 + d[4 * i + 2] * 0.0722
    let counted = 0
    const mean = (d, mask) => { let s = 0, n = 0; for (let i = 0; i < W * H; i++) if (mask(i)) { s += luma(d, i); n++ } counted = n; return n ? s / n : 0 }
    /**
     * Converges at `from`, steps to `to` with every light dark, and gives the share of history dropped in each part
     * (by box index): 1 - after / ((1 - alpha) * before).
     */
    const rejection = async (from, to, parts, opts = {}) => {
      setLights(1)
      moverAt = [0, 0, 0]; writeBoxes()
      prevCam = null
      await frame(from, { reset: true })
      for (let i = 0; i < 40; i++) await frame(from, opts.chase ? { moverDelta: [0, 0, 0] } : {})
      const before = await readView(await frame(from))
      const idsBefore = (await ids(from)).id
      setLights(0)
      if (opts.chase) { moverAt = opts.chase; writeBoxes() }
      const after = await readView(await frame(to, { moverDelta: opts.chase ?? [0, 0, 0] }))
      const { id, seen } = await ids(to, from)
      const out = {}
      // 'seen' parts are pixels whose point the last camera saw (history to keep), 'unseen' the ones it did not.
      for (const [name, part, which] of parts) {
        const b = mean(before, (i) => idsBefore[i] === part)
        // 'inside' is the unseen part at least 4 px from any seen pixel: beyond the spatial filter's reach of the wall
        // that kept its history, so what is left there is history the pixel itself kept.
        const inside = (i) => { const x = i % W, y = (i - x) / W; for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) { const j = (y + dy) * W + x + dx; if (x + dx < 0 || x + dx >= W || y + dy < 0 || y + dy >= H || seen[j]) return false } return true }
        const a = mean(after, (i) => id[i] === part && (which === 'unseen' ? !seen[i] : which === 'inside' ? !seen[i] && inside(i) : seen[i]))
        out[name] = b > 0 && counted > 0 ? 1 - a / ((1 - DENOISE_ALPHA_60HZ) * b) : NaN
        out[`${name} px`] = counted
      }
      return out
    }
    // Floor 0, wall 1, pillar 2, mover 3.
    const eye0 = [0, 30, -22], look0 = [0, 30, -132]
    const still = await rejection(cam(eye0, look0), cam(eye0, look0), [['wall', 1], ['floor', 0]])
    const dolly = await rejection(cam([0, 30, -16], look0), cam([0, 30, -22], look0), [['wall', 1], ['floor', 0]])
    // The camera slides 6 cells to the right past the pillar: the wall uncovered to its left is a genuine disocclusion.
    const slideFrom = cam([-20, 30, -20], [-20, 30, -132]), slideTo = cam([-14, 30, -20], [-14, 30, -132])
    const slide = await rejection(slideFrom, slideTo, [['uncovered wall', 1, 'unseen'], ['uncovered inside', 1, 'inside'], ['wall', 1]])
    // A car moving with the camera at 6 cells a frame: its depth does not change, though the world's does.
    const chaseFrom = cam([34, 30, 10], [34, 0, -132]), chaseTo = cam([34, 30, 4], [34, 0, -138])
    const chase = await rejection(chaseFrom, chaseTo, [['car', 3]], { chase: [0, 0, -6] })

    // Error against every light after an 8-frame dolly, and with the lights sliding 1.5 cells a frame.
    setLights(1); moverAt = [0, 0, 0]; writeBoxes(); prevCam = null
    let c = cam([0, 30, 30], look0)
    await frame(c, { reset: true })
    for (let i = 0; i < 30; i++) await frame(c)
    for (let i = 0; i < 8; i++) { c = cam([0, 30, 30 - 6 * (i + 1)], look0); await frame(c) }
    const dollyOut = await readView(await frame(c))
    const dollyRef = await reference(c, store)
    // Without history: the same frame with a reset.
    prevCam = null
    const freshOut = await readView(await frame(c, { reset: true }))
    const rel = (out, ref) => { let e = 0, r = 0; for (let i = 0; i < W * H; i++) if (ref[4 * i + 3] > 0) { e += (luma(out, i) - luma(ref, i)) ** 2; r += luma(ref, i) ** 2 } return Math.sqrt(e / Math.max(r, 1e-9)) }
    const movingLights = []
    for (let i = 0; i < 12; i++) { lightShift += 1.5; setLights(1); await frame(c) }
    const movedOut = await readView(await frame(c))
    const movedRef = await reference(c, store)
    movingLights.push(rel(movedOut, movedRef))

    // The march shades from a two-layer array (diffuse, specular). Before #1681 it copied the denoiser's two outputs
    // into it each frame; now the denoiser's last pass writes the layers. Both ways, frame by frame, on twin instances:
    // the same light to the bit, and the GPU time from ReSTIR's first pass to the light being in the array.
    const layered = () => device.createTexture({ size: [W, H, 2], format: 'rgba16float', usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC })
    const arrCopy = layered(), arrDirect = layered()
    const layers = { diffuse: arrDirect.createView({ dimension: '2d', baseArrayLayer: 0, arrayLayerCount: 1 }), specular: arrDirect.createView({ dimension: '2d', baseArrayLayer: 1, arrayLayerCount: 1 }) }
    const twinA = await createRestirDI(device, { maxSize: [W, H], evalMode: 'scene', occlusionWgsl: BOX_WGSL, occlusionBindGroupLayout: occBgl })
    const twinB = await createRestirDI(device, { maxSize: [W, H], evalMode: 'scene', occlusionWgsl: BOX_WGSL, occlusionBindGroupLayout: occBgl })
    const canTime = device.features.has('timestamp-query')
    const qs = canTime ? device.createQuerySet({ type: 'timestamp', count: 5 }) : null
    const qBuf = canTime ? device.createBuffer({ size: 40, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }) : null
    const times = { copy: [], direct: [], copiesAlone: [] }
    let directReturned = true
    const bench = [cam([0, 30, 30], look0), cam([0, 30, 24], look0), cam([6, 30, 24], look0), cam([6, 32, 18], [0, 20, -132])]
    for (let f = 0; f < 48; f++) {
      const cf = bench[Math.min(3, f >> 3)]
      const enc = device.createCommandEncoder()
      gbuffer(enc, cf, f ? bench[Math.min(3, (f - 1) >> 3)] : cf)
      const base = { ...views, lightsBuffer: store.lightsBuffer, aliasBuffer: store.aliasBuffer, lightCount: store.count, occlusionBindGroup: occBg, camera: cf, renderSize: [W, H], reset: f === 0, frameIndex: 900 + f, dt: 1 / 60 }
      const stamp = (i) => (qs ? { querySet: qs, beginningOfPassWriteIndex: i } : undefined)
      const mark = (i) => { if (qs) enc.beginComputePass({ timestampWrites: { querySet: qs, endOfPassWriteIndex: i } }).end() }
      // Each way runs first on alternate frames, so neither gains from a warm cache or a clock the other woke.
      const viaCopies = () => {
        twinA.dispatch(enc, base, qs ? { ris: stamp(0) } : undefined)
        mark(4)
        enc.copyTextureToTexture({ texture: twinA.outputTexture }, { texture: arrCopy, origin: [0, 0, 0] }, [W, H, 1])
        enc.copyTextureToTexture({ texture: twinA.specOutputTexture }, { texture: arrCopy, origin: [0, 0, 1] }, [W, H, 1])
        mark(1)
      }
      const direct = () => {
        const got = twinB.dispatch(enc, { ...base, outputLayers: layers }, qs ? { ris: stamp(2) } : undefined)
        directReturned &&= got === layers.diffuse
        mark(3)
      }
      if (f % 2) { viaCopies(); direct() } else { direct(); viaCopies() }
      let read = null
      if (qs) {
        read = device.createBuffer({ size: 40, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
        enc.resolveQuerySet(qs, 0, 5, qBuf, 0)
        enc.copyBufferToBuffer(qBuf, 0, read, 0, 40)
      }
      device.queue.submit([enc.finish()])
      if (read && f >= 8) {
        await read.mapAsync(GPUMapMode.READ)
        const t = new BigUint64Array(read.getMappedRange())
        times.copy.push(Number(t[1] - t[0]) / 1e6); times.direct.push(Number(t[3] - t[2]) / 1e6); times.copiesAlone.push(Number(t[1] - t[4]) / 1e6)
        read.unmap()
      }
      read?.destroy()
    }
    const layerData = async (arr, layer) => {
      const enc = device.createCommandEncoder()
      const cp = enc.beginComputePass()
      cp.setPipeline(copyPipe)
      cp.setBindGroup(0, device.createBindGroup({ layout: copyPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: arr.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }) }, { binding: 1, resource: readTex.createView() }] }))
      cp.dispatchWorkgroups(W / 8, Math.ceil(H / 8)); cp.end()
      return readBack(enc)
    }
    let differing = 0, lit = 0
    for (const layer of [0, 1]) {
      const a = await layerData(arrCopy, layer), b = await layerData(arrDirect, layer)
      for (let i = 0; i < a.length; i++) { if (a[i] !== b[i]) differing++; if (layer === 0 && i % 4 === 0 && a[i] > 0) lit++ }
    }
    const median = (v) => { const o = [...v].sort((x, y) => x - y); return o.length ? o[o.length >> 1] : NaN }
    const layersResult = { differing, lit, directReturned, canTime, copyMs: median(times.copy), directMs: median(times.direct), copiesAloneMs: median(times.copiesAlone), samples: times.copy.length }
    // Run the march's real graph callback, with all 24 lights in each cluster. An installation-only
    // check missed the desktop values passed over phone settings at this exact call site (#1664).
    const { addRestirPasses } = await import('/page/march/draw-lighting.ts')
    const storage = (data) => {
      const buf = device.createBuffer({ size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(buf, 0, data)
      return buf
    }
    const clustered = {
      lightsBuffer: store.lightsBuffer,
      clusterGridBuffer: storage(Uint32Array.from({ length: 16 * 9 * 24 * 2 }, (_, i) => i % 2 ? store.count : 0)),
      lightIndexBuffer: storage(Uint32Array.from({ length: store.count }, (_, i) => i)),
      indexPoolCapacity: store.count,
    }
    const sample = async (samplingProfile, options = {}) => {
      const pass = await createRestirDI(device, { maxSize: [W, H], evalMode: 'scene', occlusionWgsl: BOX_WGSL,
        occlusionBindGroupLayout: occBgl, samplingProfile, ...options })
      const enc = device.createCommandEncoder()
      gbuffer(enc, c, c)
      const state = {
        halfAllocW: W, halfAllocH: H, halfDepthView: views.depth, halfAlbedoView: views.albedo,
        halfMatView: views.material, halfVelView: views.velocity, beamBind0: occBg,
        restirJitterBuf: [0, 0], restirPackedTex: arrDirect, restirPackedW: W, restirPackedH: H,
        extRestir: pass, localLights: { clustered }, rain: 0,
        marchGraph: {
          createTransient: () => tex('rgba16float', GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING).createView(),
          addPass: ({ execute }) => execute({ encoder: enc, resolveView: (v) => v }),
        },
      }
      addRestirPasses(state, views, [], { restirDt: 1 / 60 }, c, [0, 0, 0], W * 2, H * 2, W, H, 0.5, 0.5, store.count)
      device.queue.submit([enc.finish()])
      const out = await layerData(arrDirect, 0)
      const { frames, sampling } = pass.stats()
      // Same camera and clusters, this time reading back the last frame after history accumulates.
      const input = { ...views, lightsBuffer: store.lightsBuffer, lightCount: store.count, occlusionBindGroup: occBg,
        camera: c, renderSize: [W, H], shadowBias: 3, outputLayers: layers, dt: 1 / 60,
        cluster: { gridBuffer: clustered.clusterGridBuffer, indexBuffer: clustered.lightIndexBuffer, indexPoolCapacity: store.count } }
      const ms = []
      const read = qs && device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      for (let f = 0; f < 12; f++) {
        const cmd = device.createCommandEncoder()
        pass.dispatch(cmd, input, qs ? { ris: { querySet: qs, beginningOfPassWriteIndex: 0 },
          spatialShade: { querySet: qs, endOfPassWriteIndex: 1 } } : undefined)
        if (qs) {
          cmd.resolveQuerySet(qs, 0, 2, qBuf, 0)
          cmd.copyBufferToBuffer(qBuf, 0, read, 0, 16)
        }
        device.queue.submit([cmd.finish()])
        if (read) {
          await read.mapAsync(GPUMapMode.READ)
          const t = new BigUint64Array(read.getMappedRange())
          if (f >= 2) ms.push(Number(t[1] - t[0]) / 1e6)
          read.unmap()
        }
      }
      read?.destroy()
      const settled = await layerData(arrDirect, 0)
      const cmd = device.createCommandEncoder()
      pass.dispatch(cmd, { ...input, initialCandidates: 90, maxTemporalM: 6, spatialNeighbors: 0, spatialRadius: 0, dt: 1 / 120 })
      device.queue.submit([cmd.finish()])
      const override = pass.stats().sampling
      pass.destroy()
      return { frames, sampling, override, ms: median(ms), error: rel(out, movedRef), settled: rel(settled, movedRef),
        lit: out.some((x, i) => i % 4 === 0 && x > 0) }
    }
    const profiles = {
      desktop: await sample('desktop'),
      phone: await sample('phone'),
      custom: await sample('phone', { initialCandidates: 5, maxTemporalM: 7, spatialNeighbors: 1, spatialRadius: 6 }),
    }
    const error = (await device.popErrorScope())?.message
    device.destroy()
    return {
      adapter: `${gpu.adapter?.info?.vendor ?? '?'} ${gpu.adapter?.info?.architecture ?? ''}`.trim(),
      still, dolly, slide, chase, error,
      layers: layersResult, profiles,
      dollyError: rel(dollyOut, dollyRef), freshError: rel(freshOut, dollyRef), movingLightsError: movingLights[0],
    }
  })
  const r = result
  const W_H = 640 * 360
  console.log(`  adapter: ${r.adapter}`)
  console.log(`  ${JSON.stringify(r)}`)
  const pct = (v) => `${(v * 100).toFixed(1)} %`
  check(!r.error, r.error ?? 'scene-mode ReSTIR, its denoiser and the harness validate')
  for (const [name, expected] of Object.entries({ desktop: [12, 20, 3, 10], phone: [8, 12, 2, 12], custom: [5, 7, 1, 6] })) {
    const { frames, sampling, override, error, settled, lit } = r.profiles[name]
    const actual = [sampling.initialCandidates, sampling.maxTemporalM, sampling.spatialNeighbors, sampling.spatialRadius]
    check(frames === 1 && (!r.layers.canTime || r.profiles[name].ms > 0) && lit && settled < error && Number.isFinite(error) && actual.every((v, i) => v === expected[i]),
      `${name} march dispatch writes light with candidates/M/neighbors/radius ${actual.join('/')}`)
    check(override.initialCandidates === 64 && override.maxTemporalM === 11 && override.spatialNeighbors === 0 && override.spatialRadius === 1,
      `${name} per-dispatch overrides win, clamp and scale temporal confidence at 120 Hz`)
  }
  check(Math.abs(r.still.wall) < 0.05 && Math.abs(r.still.floor) < 0.05, `a still camera keeps the history (drops ${pct(r.still.wall)} on the wall, ${pct(r.still.floor)} on the floor)`)
  check(r.dolly.wall < 0.05, `a dolly toward a still wall at 6 cells a frame keeps its history (drops ${pct(r.dolly.wall)})`)
  check(r.dolly.floor < 0.15, `and the floor seen at a grazing angle keeps most of it (drops ${pct(r.dolly.floor)})`)
  check(r.slide['uncovered inside px'] > 100 && r.slide['uncovered inside'] > 0.98, `the wall a slide uncovers behind a pillar drops its history (${pct(r.slide['uncovered inside'])} of ${r.slide['uncovered inside px']} px past the spatial filter's reach; ${pct(r.slide['uncovered wall'])} of all ${r.slide['uncovered wall px']} uncovered px, the rest filled from the wall beside it)`)
  check(r.slide.wall < 0.05, `while the wall the last camera saw keeps it (drops ${pct(r.slide.wall)})`)
  check(r.chase.car < 0.1, `a car moving with the camera keeps its history (drops ${pct(r.chase.car)})`)
  check(r.dollyError < r.freshError, `after a dolly the denoised light is nearer every light's than a frame without history (relative error ${r.dollyError.toFixed(3)} against ${r.freshError.toFixed(3)})`)
  check(r.movingLightsError < r.freshError * 1.5, `with lights sliding 1.5 cells a frame the error stays near one frame's own (${r.movingLightsError.toFixed(3)})`)
  const L = r.layers
  check(L.directReturned && L.lit > W_H / 4 && L.differing === 0, `the denoiser writing the march's two layers gives the same light to the bit as copying into them (${L.differing} values differ, ${L.lit} lit px)`)
  // Within 2 %: the copies are a fraction of a millisecond in ReSTIR's tens, so frame-to-frame noise is larger than them.
  check(!L.canTime || L.directMs <= L.copyMs * 1.02, L.canTime ? `and costs no more GPU time, within 2 % (median of ${L.samples} frames: ${L.directMs.toFixed(3)} ms direct against ${L.copyMs.toFixed(3)} ms with the copies, which alone took ${L.copiesAloneMs.toFixed(3)} ms)` : 'no timestamp queries on this adapter: GPU time not compared')
} catch (e) {
  check(false, String(e?.stack ?? e))
}
await finish('restir-reprojection')
