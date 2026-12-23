// Real headless Chrome WebGPU regression check for Track C Visual & Compute V1 (#1557):
//   1. Screen-space micro contact shadows (gtao.ts createContactShadowPass): curb, tire, and character shoe
//      contact occlusion on reversed-Z depth32float, zero false self-shadowing on flat open ground,
//      vis1 overlay-filter anti-double-darkening, and Mobile/Low disable path.
//   2. 64-bin compute HDR log-luminance histogram auto-exposure (glow.ts): strict #1407 daylight lock
//      (adaptGain === 1.0), smooth tunnel dark adaptation & faster bright return, glare clamping,
//      and NaN/Inf/specular-spike immunity with zero flicker.
//   3. Screen-space blue-noise camera-near dither fade (husk-materials.ts CAMERA_NEAR_DITHER_WGSL):
//      solid past fadeStart, ~50% temporally-stable high-frequency stipple mid-band, 0% before near plane,
//      and WGSL compile check of characters.ts / hero-mesh / oracle-glb shaders.
//   4. Shared-memory Single-Pass Downsampler (SPD) parity (hiz-cull.ts & glow.ts): bit-for-bit parity
//      (maxAbsDiff === 0) across all 10 mips of 512x256 Reversed-Z Hi-Z vs reference multi-pass pyramid
//      with 3 dispatches (down from 10), plus 4-mip bloom SPD parity against reference 2x2 averages.
//   5. GPU timing telemetry comparing reference vs SPD Hi-Z and measuring contact + histogram + bloom cost.
//
//   node engine/test/visual-v1-core.mjs
import { start } from './kit.mjs'

const { url, page: openPage, check, failures, finish } = await start()

try {
  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-visual-v1', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body></body></html>',
  }))
  await page.goto(`${url}/probe-visual-v1`)

  const result = await page.evaluate(async () => {
    const { openGpu, shader, pace, offscreen, DEPTH, NEAR, FAR } = await import('/probe/gpu.ts')
    const { createContactShadowPass } = await import('/page/gtao.ts')
    const { SELF_LIT_FLOATS, SELF_LIT_LIMBS } = await import('/page/character-renderer.ts')
    const { glow } = await import('/page/glow.ts')
    const {
      createHiZPyramid,
      HIZ_BUILD_WGSL,
      HIZ_MIP_WGSL,
      computeHiZDims,
    } = await import('/page/hiz-cull.ts')
    const {
      CAMERA_NEAR_DITHER_WGSL,
      CHAR_NEAR_FADE_END,
      CHAR_NEAR_FADE_START,
      VEHICLE_NEAR_FADE_END,
      VEHICLE_NEAR_FADE_START,
    } = await import('/page/husk-materials.ts')

    const gpu = await openGpu()
    const { device } = gpu

    // IEEE-754 float16 -> float32 helper.
    const f16ToF32 = (h) => {
      const sign = (h & 0x8000) !== 0 ? -1 : 1
      const exp = (h >> 10) & 0x1f
      const frac = h & 0x3ff
      if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024)
      if (exp === 31) return frac === 0 ? sign * Infinity : NaN
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024)
    }

    const readRgba16f = async (tex, w, h, mipLevel = 0) => {
      const mw = Math.max(1, w >> mipLevel)
      const mh = Math.max(1, h >> mipLevel)
      const rowBytes = Math.ceil((mw * 8) / 256) * 256
      const buf = device.createBuffer({ size: rowBytes * mh, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex, mipLevel }, { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: mh }, [mw, mh])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(buf.getMappedRange())
      const out = new Float32Array(mw * mh * 4)
      const rowU16 = rowBytes >> 1
      for (let y = 0; y < mh; y++) {
        const s = y * rowU16
        const d = y * mw * 4
        for (let x = 0; x < mw * 4; x++) out[d + x] = f16ToF32(u16[s + x])
      }
      buf.unmap()
      buf.destroy()
      return { w: mw, h: mh, data: out }
    }

    const readR32fMip = async (tex, w, h, mipLevel) => {
      const mw = Math.max(1, w >> mipLevel)
      const mh = Math.max(1, h >> mipLevel)
      const rowBytes = Math.ceil((mw * 4) / 256) * 256
      const buf = device.createBuffer({ size: rowBytes * mh, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex, mipLevel }, { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: mh }, [mw, mh])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const f32 = new Float32Array(buf.getMappedRange())
      const out = new Float32Array(mw * mh)
      const rowF32 = rowBytes >> 2
      for (let y = 0; y < mh; y++) {
        out.set(f32.subarray(y * rowF32, y * rowF32 + mw), y * mw)
      }
      buf.unmap()
      buf.destroy()
      return { w: mw, h: mh, data: out }
    }

    // ════════════════════════════════════════════════════════════════════════
    // 1. Screen-space micro contact shadows (curb, wheel/tire, shoe, flat, visFilter)
    // ════════════════════════════════════════════════════════════════════════
    const CW = 320, CH = 180
    const CS_SCENE_WGSL = /* wgsl */ `
struct SceneU {
  renderSize: vec2f,
  tanHalf: vec2f,
  nearZ: f32,
  farZ: f32,
  mode: u32,
  pad: u32,
  camEye: vec4f,
  camRight: vec4f,
  camUp: vec4f,
  camForward: vec4f,
}
@group(0) @binding(0) var<uniform> s: SceneU;
struct VOut { @builtin(position) pos: vec4f }
@vertex fn vs(@builtin(vertex_index) i: u32) -> VOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return VOut(vec4f(p * 2.0 - 1.0, 0.5, 1.0));
}
struct FOut { @location(0) color: vec4f, @location(1) vis1: vec4f, @builtin(frag_depth) depth: f32 }

fn boxHit(ro: vec3f, rd: vec3f, bMin: vec3f, bMax: vec3f) -> f32 {
  let inv = 1.0 / select(rd, vec3f(1e-6), abs(rd) < vec3f(1e-6));
  let t0 = (bMin - ro) * inv;
  let t1 = (bMax - ro) * inv;
  let tNear = min(t0, t1);
  let tFar = max(t0, t1);
  let tn = max(max(tNear.x, tNear.y), tNear.z);
  let tf = min(min(tFar.x, tFar.y), tFar.z);
  if (tf < max(tn, 0.0)) { return 1e9; }
  return select(tf, tn, tn > 0.0);
}

@fragment fn fs(in: VOut) -> FOut {
  let uv = in.pos.xy / s.renderSize;
  let ndc = vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
  let rd = normalize(s.camForward.xyz + s.camRight.xyz * (ndc.x * s.tanHalf.x) + s.camUp.xyz * (ndc.y * s.tanHalf.y));
  let ro = s.camEye.xyz;

  // Ground plane y = 0.
  var worldT = 1e9;
  if (rd.y < -1e-5) {
    let t = -ro.y / rd.y;
    if (t > 0.0) { worldT = t; }
  }
  var bestT = worldT;

  if (s.mode == 1u) {
    // Raised 15 cm sidewalk curb at z in [-30, -24], y in [0, 1.5] (world geometry).
    let ct = boxHit(ro, rd, vec3f(-30.0, 0.0, -30.0), vec3f(30.0, 1.5, -24.0));
    if (ct < bestT) { bestT = ct; worldT = ct; }
  } else if (s.mode == 2u) {
    // Car tire resting on asphalt y = 0: x in [-1.5, 1.5], y in [0, 4.0], z in [-23, -19.5] (overlay geometry).
    let wt = boxHit(ro, rd, vec3f(-1.5, 0.0, -23.0), vec3f(1.5, 4.0, -19.5));
    if (wt < bestT) { bestT = wt; }
  } else if (s.mode == 3u) {
    // Character shoe resting on sidewalk y = 0: x in [-0.8, 0.8], y in [0, 1.8], z in [-18, -15.5] (overlay geometry).
    let st = boxHit(ro, rd, vec3f(-0.8, 0.0, -18.0), vec3f(0.8, 1.8, -15.5));
    if (st < bestT) { bestT = st; }
  } else if (s.mode == 4u) {
    // Diagonal sunlit vertical curb/wall plane facing the camera & sun: n = normalize(0.65, 0.0, 0.76) at distance 18 cells.
    // Regression guard: diagonal refined faces must have ZERO comb/stipple self-occlusion (#1557).
    let wn = normalize(vec3f(0.65, 0.0, 0.76));
    let denom = dot(rd, wn);
    bestT = 1e9;
    worldT = 1e9;
    if (denom < -1e-4) {
      let wt = -(dot(ro, wn) + 18.0) / denom;
      if (wt > 0.0) { bestT = wt; worldT = wt; }
    }
  } else if (s.mode == 5u) {
    // Sunlit box hovering over a far plane (z = -120): tests 2x2 derivative silhouette guard (zero 1-px dark fringe, #1557 M3).
    bestT = 1e9;
    worldT = 1e9;
    if (rd.z < -1e-4) {
      let bgT = (-120.0 - ro.z) / rd.z;
      if (bgT > 0.0) { bestT = bgT; worldT = bgT; }
    }
    let bt = boxHit(ro, rd, vec3f(-3.0, 0.5, -22.0), vec3f(3.0, 5.5, -18.0));
    if (bt < bestT) { bestT = bt; }
  } else if (s.mode == 6u) {
    // A person's chest with a forearm held in front of it, the sun ahead and above: the arm's shadow falls on the chest (#2498).
    let chest = boxHit(ro, rd, vec3f(-2.0, 0.0, -20.0), vec3f(2.0, 16.0, -18.0));
    let arm = boxHit(ro, rd, vec3f(-1.2, 5.0, -17.4), vec3f(1.2, 6.5, -16.4));
    bestT = min(bestT, min(chest, arm));
  }

  let linZ = select(s.farZ, bestT * dot(rd, s.camForward.xyz), bestT < 1e8);
  let revZ = select(0.0, clamp(s.nearZ / max(linZ, s.nearZ), 0.0, 1.0), linZ < s.farZ);
  let visT = select(-1.0, worldT, worldT < 1e8);
  // Write unit white linear color (1.0) so post-pass pixel RGB directly equals contact shadow factor.
  return FOut(vec4f(1.0, 1.0, 1.0, 1.0), vec4f(visT, 0.0, 0.0, 1.0), revZ);
}
`
    const csSceneMod = await shader(device, 'cs-scene', CS_SCENE_WGSL)
    const csScenePipe = await device.createRenderPipelineAsync({
      label: 'cs-scene-pipe',
      layout: 'auto',
      vertex: { module: csSceneMod, entryPoint: 'vs' },
      fragment: {
        module: csSceneMod,
        entryPoint: 'fs',
        targets: [{ format: 'rgba16float' }, { format: 'rgba32float' }],
      },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
    })
    const csSceneUbo = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const csSceneBg = device.createBindGroup({
      layout: csScenePipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: csSceneUbo } }],
    })
    const csColorTex = device.createTexture({
      size: [CW, CH],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const csVis1Tex = device.createTexture({
      size: [CW, CH],
      format: 'rgba32float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    const csDepthTex = device.createTexture({
      size: [CW, CH],
      format: DEPTH,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    const csColorView = csColorTex.createView()
    const csVis1View = csVis1Tex.createView()
    const csDepthView = csDepthTex.createView()

    const contactPass = createContactShadowPass(device, 'rgba16float')
    await contactPass.warm()

    // Camera perched at (0, 8, 0) looking slightly down along -Z toward the ground/curb/tire/shoe.
    const camRight = [1, 0, 0]
    const pitch = -0.34
    const camFwd = [0, Math.sin(pitch), -Math.cos(pitch)]
    const camUp = [0, Math.cos(pitch), Math.sin(pitch)]
    const tanHalfY = Math.tan((60 * Math.PI) / 360)
    const tanHalfX = tanHalfY * (CW / CH)
    // Sun behind the occluder casting contact shadow forward toward +Z onto the ground in front of the occluder.
    const sunRaw = [0, 0.45, -0.893]
    const sunLen = Math.hypot(...sunRaw)
    const sunDir = sunRaw.map((v) => v / sunLen)

    const runContactScene = async (mode, useVisFilter, strength = 1.0, sunOverride = null, bodies = null) => {
      const buf = new ArrayBuffer(96)
      const f = new Float32Array(buf), u = new Uint32Array(buf)
      f[0] = CW; f[1] = CH; f[2] = tanHalfX; f[3] = tanHalfY
      f[4] = NEAR; f[5] = FAR; u[6] = mode; u[7] = 0
      f[8] = 0; f[9] = 8.0; f[10] = 0; f[11] = 0
      f[12] = camRight[0]; f[13] = camRight[1]; f[14] = camRight[2]; f[15] = 0
      f[16] = camUp[0]; f[17] = camUp[1]; f[18] = camUp[2]; f[19] = 0
      f[20] = camFwd[0]; f[21] = camFwd[1]; f[22] = camFwd[2]; f[23] = 0
      device.queue.writeBuffer(csSceneUbo, 0, buf)

      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: csColorView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 1, 1, 1] },
          { view: csVis1View, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 1] },
        ],
        depthStencilAttachment: { view: csDepthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setPipeline(csScenePipe)
      rp.setBindGroup(0, csSceneBg)
      rp.draw(3)
      rp.end()

      const prepared = contactPass.prepare({
        depth: csDepthView,
        vis1: useVisFilter ? csVis1View : null,
        renderSize: [CW, CH],
        projParams: { tanHalfFovY: tanHalfY, aspect: CW / CH, near: NEAR, far: FAR, right: camRight, up: camUp, forward: camFwd },
        sunDir: sunOverride ?? sunDir,
        strength,
        ...(bodies ? { bodies: new Float32Array(bodies), bodyCount: bodies.length / SELF_LIT_FLOATS } : {}),
      })
      if (prepared) {
        const cp = enc.beginRenderPass({
          colorAttachments: [{ view: csColorView, loadOp: 'load', storeOp: 'store' }],
        })
        contactPass.record(cp)
        cp.end()
      }
      device.queue.submit([enc.finish()])
      const { data } = await readRgba16f(csColorTex, CW, CH, 0)
      let minCenter = 1, openMean = 0, openCount = 0, bad = 0
      const cx = CW >> 1
      for (let y = 0; y < CH; y++) {
        for (let x = 0; x < CW; x++) {
          const v = data[(y * CW + x) * 4]
          if (!Number.isFinite(v) || v < 0 || v > 1.01) bad++
        }
        const vCenter = data[(y * CW + cx) * 4]
        if (y > 40 && y < CH - 10) minCenter = Math.min(minCenter, vCenter)
        // Far open foreground road (y near bottom of screen, x away from center)
        if (y >= CH - 25 && y < CH - 10) {
          openMean += data[(y * CW + 40) * 4]
          openCount++
        }
      }
      return { prepared, minCenter, openMean: openMean / Math.max(1, openCount), bad }
    }

    const csFlat = await runContactScene(0, false)
    const csCurb = await runContactScene(1, false)
    const csCurbFiltered = await runContactScene(1, true)
    const csWheel = await runContactScene(2, true)
    const csShoe = await runContactScene(3, true)
    const diagSunRaw = [0.55, 0.65, 0.52]
    const diagSunLen = Math.hypot(...diagSunRaw)
    const diagSun = diagSunRaw.map((v) => v / diagSunLen)
    const csDiagWall = await runContactScene(4, false, 1.0, diagSun)
    const csSilhouette = await runContactScene(5, false, 1.0, diagSun)
    const csDisabled = await runContactScene(2, true, 0.0)
    // A body that answers for its own sun, seen from an eye 8 cells up: where it stands, then its rods, all of them its trunk here.
    const standing = (x, z) => [x, -8, z, 0, ...Array.from({ length: SELF_LIT_LIMBS }, () => [x, -7, z, 3, x, 7, z, 0]).flat()]
    const frontSun = [0, 0.8, 0.6]
    const csBody = await runContactScene(6, true, 1.0, frontSun)
    const csBodyOwn = await runContactScene(6, true, 1.0, frontSun, standing(0, -19))
    // Beside this one, near enough to touch it: a wall or a neighbour in paint keeps the shadows on it.
    const csBodyBeside = await runContactScene(6, true, 1.0, frontSun, standing(6, -19))
    const csShoeOwn = await runContactScene(3, true, 1.0, null, standing(0, -16.8))

    // ════════════════════════════════════════════════════════════════════════
    // 2. 64-bin compute HDR log-luminance histogram auto-exposure (glow.ts)
    // ════════════════════════════════════════════════════════════════════════
    const HW = 256, HH = 144
    const hdrTex = device.createTexture({
      size: [HW, HH],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
    })
    const hdrView = hdrTex.createView()
    const outTex = device.createTexture({
      size: [HW, HH],
      format: gpu.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const outView = outTex.createView()

    const FILL_HDR_WGSL = /* wgsl */ `
struct FillU { rgb: vec4f, flags: vec4f }
@group(0) @binding(0) var<uniform> fu: FillU;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  var c = fu.rgb.rgb;
  // Optional outlier injection: 4% blazing specular pixels + NaN/Inf/negative pixels to prove robustness.
  if (fu.flags.x > 0.5) {
    let x = u32(pos.x);
    let y = u32(pos.y);
    if (x < 24u && y < 24u) { return vec4f(500.0, 500.0, 500.0, 1.0); }
    if (x == 30u && y < 20u) {
      let zero = fu.flags.y;
      return vec4f(zero / zero, 1.0 / zero, -5.0, 1.0);
    }
  }
  // Optional bright bloom pattern for SPD mip parity check.
  if (fu.flags.z > 0.5) {
    let px = pos.xy;
    let d1 = length(px - vec2f(80.0, 50.0));
    let d2 = length(px - vec2f(180.0, 96.0));
    if (d1 < 22.0) { c += vec3f(6.0, 4.5, 3.0); }
    if (d2 < 18.0) { c += vec3f(3.0, 5.0, 8.0); }
  }
  return vec4f(c, 1.0);
}
`
    const fillMod = await shader(device, 'fill-hdr', FILL_HDR_WGSL)
    const fillPipe = await device.createRenderPipelineAsync({
      label: 'fill-hdr-pipe',
      layout: 'auto',
      vertex: { module: fillMod, entryPoint: 'vs' },
      fragment: { module: fillMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
    })
    const fillUbo = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const fillBg = device.createBindGroup({
      layout: fillPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: fillUbo } }],
    })
    const fillHdr = (r, g, b, injectOutliers = false, bloomSpots = false) => {
      device.queue.writeBuffer(fillUbo, 0, new Float32Array([r, g, b, 1, injectOutliers ? 1 : 0, 0, bloomSpots ? 1 : 0, 0]))
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({ colorAttachments: [{ view: hdrView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      rp.setPipeline(fillPipe)
      rp.setBindGroup(0, fillBg)
      rp.draw(3)
      rp.end()
      device.queue.submit([enc.finish()])
    }

    const blit = await glow(gpu, { autoExposure: true })
    const eyeReadBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const readEye = async () => {
      const enc = device.createCommandEncoder()
      enc.copyBufferToBuffer(blit.exposureBuffer, 0, eyeReadBuf, 0, 16)
      device.queue.submit([enc.finish()])
      await eyeReadBuf.mapAsync(GPUMapMode.READ)
      const vals = Array.from(new Float32Array(eyeReadBuf.getMappedRange()))
      eyeReadBuf.unmap()
      return { finalExp: vals[0], adaptGain: vals[1], avgLogLum: vals[2], targetGain: vals[3] }
    }

    const hdrSrc = { texture: hdrTex, color: hdrView, size: [HW, HH], allocSize: [HW, HH] }
    let simTime = 0
    const stepGlow = (dt, night = 0, skyDay = 1) => {
      simTime += dt
      const enc = device.createCommandEncoder()
      blit(enc, hdrSrc, outView, 0, simTime, [1.25, 0.35], night, [1, 1, 1], 0, 0, null, null, null, null, skyDay, 1, 0, 0)
      device.queue.submit([enc.finish()])
    }

    // 2A. Sunlit SF daylight baseline lock (lum = 0.35 -> log2 = -1.51 inside [-2.65, -0.07])
    blit.resetAutoExposure()
    fillHdr(0.35, 0.35, 0.35)
    for (let i = 0; i < 12; i++) stepGlow(0.05, 0, 1)
    const expDay = await readEye()
    const baseExpDay = blit.exposure()

    // 2B. Enter dark tunnel (lum = 0.018 -> log2 = -5.80): must lift smoothly & monotonically
    fillHdr(0.018, 0.018, 0.018)
    const darkTrace = []
    for (let i = 0; i < 30; i++) {
      stepGlow(0.05, 0, 1)
      if (i === 0 || i === 4 || i === 14 || i === 29) darkTrace.push(await readEye())
    }

    // 2C. Exit tunnel back into bright SF daylight (lum = 0.40): must return faster toward 1.0
    fillHdr(0.40, 0.40, 0.40)
    const exitTrace = []
    for (let i = 0; i < 30; i++) {
      stepGlow(0.05, 0, 1)
      if (i === 4 || i === 14 || i === 29) exitTrace.push(await readEye())
    }

    // 2D. Extreme glare (lum = 4.0): must pull down and clamp >= 0.78
    fillHdr(4.0, 4.0, 4.0)
    for (let i = 0; i < 30; i++) stepGlow(0.05, 0, 1)
    const expGlare = await readEye()

    // 2E. NaN / Inf / specular spike immunity on sunlit daylight
    blit.resetAutoExposure()
    fillHdr(0.35, 0.35, 0.35, true, false)
    for (let i = 0; i < 6; i++) stepGlow(0.05, 0, 1)
    const expOutlier = await readEye()

    // 2E-tool. Tool/screenshot blits (time <= 0) must not disturb live eye adaptation state (#1557 L2).
    fillHdr(0.005, 0.005, 0.005, false, false)
    {
      const enc = device.createCommandEncoder()
      blit(enc, hdrSrc, outView, 0, 0, [1.25, 0.35], 0, [1, 1, 1], 0, 0, null, null, null, null, 1, 1, 0, 0)
      device.queue.submit([enc.finish()])
    }
    const expToolBlit = await readEye()

    // 2F. Bloom SPD 4-mip pyramid parity against exact CPU 2x2 averages of mip 0 + localized radial halo falloff check
    fillHdr(0.30, 0.32, 0.35, false, true)
    stepGlow(0.05, 0, 1)
    const bloomPyr = blit.bloomPyramidTexture()
    const qW = Math.ceil(HW / 4), qH = Math.ceil(HH / 4)
    const m0 = await readRgba16f(bloomPyr, qW, qH, 0)
    const m1 = await readRgba16f(bloomPyr, qW, qH, 1)
    const m2 = await readRgba16f(bloomPyr, qW, qH, 2)
    const m3 = await readRgba16f(bloomPyr, qW, qH, 3)

    // Verify bright spot halo energy decays cleanly with radius on final composited output (no collapsed bloom or full-screen wash).
    const bprOut = Math.ceil((HW * 4) / 256) * 256
    const outReadBuf = device.createBuffer({ size: bprOut * HH, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    {
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: outTex }, { buffer: outReadBuf, bytesPerRow: bprOut }, [HW, HH])
      device.queue.submit([enc.finish()])
    }
    await outReadBuf.mapAsync(GPUMapMode.READ)
    const outBytes = new Uint8Array(outReadBuf.getMappedRange())
    const lumaAt = (x, y) => {
      const o = y * bprOut + x * 4
      const r = gpu.format === 'bgra8unorm' ? outBytes[o + 2] : outBytes[o]
      const g = outBytes[o + 1]
      const b = gpu.format === 'bgra8unorm' ? outBytes[o] : outBytes[o + 2]
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
    }
    // Spot 1 sits at (64, 48) with radius 22 px: center (64,48), near halo ring (64,74 = +26px), far background (16,130).
    const bloomHalo = {
      core: lumaAt(64, 48),
      nearRing: lumaAt(64, 74),
      farBg: lumaAt(16, 130),
    }
    outReadBuf.unmap()
    outReadBuf.destroy()

    const verifyBloomMip = (src, dst) => {
      let maxDiff = 0, bad = 0, energy = 0
      for (let y = 0; y < dst.h; y++) {
        for (let x = 0; x < dst.w; x++) {
          let sr = 0, sg = 0, sb = 0, cnt = 0
          for (let dy = 0; dy < 2; dy++) {
            for (let dx = 0; dx < 2; dx++) {
              const sx = x * 2 + dx, sy = y * 2 + dy
              if (sx < src.w && sy < src.h) {
                const si = (sy * src.w + sx) * 4
                sr += src.data[si]; sg += src.data[si + 1]; sb += src.data[si + 2]; cnt++
              }
            }
          }
          const di = (y * dst.w + x) * 4
          const gr = dst.data[di], gg = dst.data[di + 1], gb = dst.data[di + 2]
          if (!Number.isFinite(gr) || !Number.isFinite(gg) || !Number.isFinite(gb)) { bad++; continue }
          energy += gr + gg + gb
          if (cnt > 0) {
            maxDiff = Math.max(maxDiff, Math.abs(gr - sr / cnt), Math.abs(gg - sg / cnt), Math.abs(gb - sb / cnt))
          }
        }
      }
      return { maxDiff, bad, energy }
    }
    const bloomParity = [verifyBloomMip(m0, m1), verifyBloomMip(m1, m2), verifyBloomMip(m2, m3)]

    // 2G. Constant-input SPD upsample energy conservation (day & full night): unit-sum upsample weights must preserve
    // a uniform bright field (ratio spread/mip0 ~= 1.00) with zero amplification in cs_bloom_upsample (#1676).
    const measureUniformUpsampleRatio = async (nightLevel, skyDayLevel) => {
      fillHdr(4.0, 4.0, 4.0, false, false)
      stepGlow(0.05, nightLevel, skyDayLevel)
      const pyr = blit.bloomPyramidTexture()
      const spr = blit.bloomSpreadTexture()
      const base = await readRgba16f(pyr, qW, qH, 0)
      const out = await readRgba16f(spr, qW, qH, 0)
      let baseSum = 0, outSum = 0, cnt = 0
      const margin = 4
      for (let y = margin; y < qH - margin; y++) {
        for (let x = margin; x < qW - margin; x++) {
          const i = (y * qW + x) * 4
          baseSum += (base.data[i] + base.data[i + 1] + base.data[i + 2]) / 3
          outSum += (out.data[i] + out.data[i + 1] + out.data[i + 2]) / 3
          cnt++
        }
      }
      const baseMean = baseSum / Math.max(cnt, 1)
      const outMean = outSum / Math.max(cnt, 1)
      return { baseMean, outMean, ratio: baseMean > 1e-4 ? outMean / baseMean : 0 }
    }
    const bloomConstDay = await measureUniformUpsampleRatio(0, 1)
    const bloomConstNight = await measureUniformUpsampleRatio(1, 0)

    // ════════════════════════════════════════════════════════════════════════
    // 3. Screen-space blue-noise camera-near dither fade (husk-materials.ts)
    // ════════════════════════════════════════════════════════════════════════
    const DW = 128, DH = 128
    const DITHER_TEST_WGSL = /* wgsl */ `
${CAMERA_NEAR_DITHER_WGSL}
struct DitherU { dist: f32, fadeEnd: f32, fadeStart: f32, pad: f32 }
@group(0) @binding(0) var<uniform> du: DitherU;
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  if (cameraNearDitherDiscard(pos.xy, du.dist, du.fadeEnd, du.fadeStart)) { discard; }
  return vec4f(1.0, 0.5, 0.25, 1.0);
}
`
    const ditherMod = await shader(device, 'dither-test', DITHER_TEST_WGSL)
    const ditherPipe = await device.createRenderPipelineAsync({
      label: 'dither-test-pipe',
      layout: 'auto',
      vertex: { module: ditherMod, entryPoint: 'vs' },
      fragment: { module: ditherMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
    })
    const ditherUbo = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const ditherBg = device.createBindGroup({
      layout: ditherPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: ditherUbo } }],
    })
    const ditherTex = device.createTexture({
      size: [DW, DH],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const ditherView = ditherTex.createView()

    const evalDither = async (dist, fadeEnd, fadeStart) => {
      device.queue.writeBuffer(ditherUbo, 0, new Float32Array([dist, fadeEnd, fadeStart, 0]))
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({ colorAttachments: [{ view: ditherView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }] })
      rp.setPipeline(ditherPipe)
      rp.setBindGroup(0, ditherBg)
      rp.draw(3)
      rp.end()
      device.queue.submit([enc.finish()])
      const { data } = await readRgba16f(ditherTex, DW, DH, 0)
      let kept = 0, transitions = 0
      const mask = new Uint8Array(DW * DH)
      for (let y = 0; y < DH; y++) {
        for (let x = 0; x < DW; x++) {
          const on = data[(y * DW + x) * 4] > 0.5 ? 1 : 0
          mask[y * DW + x] = on
          kept += on
          if (x > 0 && on !== mask[y * DW + x - 1]) transitions++
          if (y > 0 && on !== mask[(y - 1) * DW + x]) transitions++
        }
      }
      return { coverage: kept / (DW * DH), edgeDensity: transitions / (2 * DW * DH), mask }
    }

    const dFar = await evalDither(CHAR_NEAR_FADE_START + 3.0, CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START)
    const dMid1 = await evalDither((CHAR_NEAR_FADE_END + CHAR_NEAR_FADE_START) * 0.5, CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START)
    const dMid2 = await evalDither((CHAR_NEAR_FADE_END + CHAR_NEAR_FADE_START) * 0.5, CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START)
    const dClose = await evalDither(CHAR_NEAR_FADE_END - 0.5, CHAR_NEAR_FADE_END, CHAR_NEAR_FADE_START)
    const dVehCockpit = await evalDither(6.5, VEHICLE_NEAR_FADE_END, VEHICLE_NEAR_FADE_START)
    const dVehMid = await evalDither((VEHICLE_NEAR_FADE_END + VEHICLE_NEAR_FADE_START) * 0.5, VEHICLE_NEAR_FADE_END, VEHICLE_NEAR_FADE_START)
    let temporalDiff = 0
    for (let i = 0; i < dMid1.mask.length; i++) if (dMid1.mask[i] !== dMid2.mask[i]) temporalDiff++

    // ════════════════════════════════════════════════════════════════════════
    // 4. Shared-memory SPD Hi-Z bit-for-bit parity vs reference multi-pass (1280x720 -> 512x256, 10 mips)
    // ════════════════════════════════════════════════════════════════════════
    const SW = 1280, SH = 720
    const hizDepthTex = device.createTexture({
      size: [SW, SH],
      format: DEPTH,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    })
    const hizDepthView = hizDepthTex.createView()

    // Rasterize rich NPOT synthetic depth pattern (pillars, steps, sky slits, gradients).
    const DEPTH_PAT_WGSL = /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.5, 1.0);
}
@fragment fn fs(@builtin(position) pos: vec4f) -> @builtin(frag_depth) f32 {
  let x = pos.x;
  let y = pos.y;
  if (y < 140.0 && ((u32(x) / 37u) & 1u) == 0u) { return 0.0; }
  let pillar = step(0.65, fract(x / 113.0)) * step(180.0, y);
  let wave = 0.02 + 0.35 * (0.5 + 0.5 * sin(x * 0.017) * cos(y * 0.023));
  return clamp(mix(wave, 0.82, pillar), 0.0, 1.0);
}
`
    const dpMod = await shader(device, 'depth-pat', DEPTH_PAT_WGSL)
    const dpPipe = await device.createRenderPipelineAsync({
      label: 'depth-pat-pipe',
      layout: 'auto',
      vertex: { module: dpMod, entryPoint: 'vs' },
      fragment: { module: dpMod, entryPoint: 'fs', targets: [] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
    })
    {
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: hizDepthView, depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
      })
      rp.setPipeline(dpPipe)
      rp.draw(3)
      rp.end()
      device.queue.submit([enc.finish()])
    }

    // Build production SPD Hi-Z pyramid
    const spdHiz = createHiZPyramid(device, { maxWidth: 512, maxHeight: 256 })
    await spdHiz.warm()
    const hizDims = computeHiZDims(SW, SH, 512, 256)
    let spdSnap = null
    {
      const enc = device.createCommandEncoder()
      spdSnap = spdHiz.build(enc, hizDepthView, SW, SH)
      device.queue.submit([enc.finish()])
    }

    // Build reference multi-pass Hi-Z pyramid using HIZ_BUILD_WGSL + HIZ_MIP_WGSL
    const refBaseMod = await shader(device, 'ref-hiz-base', HIZ_BUILD_WGSL)
    const refMipMod = await shader(device, 'ref-hiz-mip', HIZ_MIP_WGSL)
    const refBasePipe = await device.createComputePipelineAsync({ label: 'ref-base', layout: 'auto', compute: { module: refBaseMod, entryPoint: 'cs_hiz_base' } })
    const refMipPipe = await device.createComputePipelineAsync({ label: 'ref-mip', layout: 'auto', compute: { module: refMipMod, entryPoint: 'cs_hiz_mip' } })
    const refTex = device.createTexture({
      size: [hizDims.width, hizDims.height],
      mipLevelCount: hizDims.mipCount,
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const refViews = Array.from({ length: hizDims.mipCount }, (_, m) => refTex.createView({ baseMipLevel: m, mipLevelCount: 1 }))
    const refUbos = []
    const refBgs = []
    {
      const u0 = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(u0, 0, new Uint32Array([SW, SH, hizDims.width, hizDims.height]))
      refUbos.push(u0)
      refBgs.push(device.createBindGroup({
        layout: refBasePipe.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: u0 } }, { binding: 1, resource: hizDepthView }, { binding: 2, resource: refViews[0] }],
      }))
      let mw = hizDims.width, mh = hizDims.height
      for (let m = 1; m < hizDims.mipCount; m++) {
        const dw = Math.max(1, mw >> 1), dh = Math.max(1, mh >> 1)
        const um = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(um, 0, new Uint32Array([mw, mh, dw, dh]))
        refUbos.push(um)
        refBgs.push(device.createBindGroup({
          layout: refMipPipe.getBindGroupLayout(0),
          entries: [{ binding: 0, resource: { buffer: um } }, { binding: 1, resource: refViews[m - 1] }, { binding: 2, resource: refViews[m] }],
        }))
        mw = dw; mh = dh
      }
    }
    const runRefHiz = (enc) => {
      const p = enc.beginComputePass({ label: 'ref-hiz' })
      p.setPipeline(refBasePipe)
      p.setBindGroup(0, refBgs[0])
      p.dispatchWorkgroups((hizDims.width + 7) >>> 3, (hizDims.height + 7) >>> 3, 1)
      p.setPipeline(refMipPipe)
      let mw = hizDims.width, mh = hizDims.height
      for (let m = 1; m < hizDims.mipCount; m++) {
        mw = Math.max(1, mw >> 1); mh = Math.max(1, mh >> 1)
        p.setBindGroup(0, refBgs[m])
        p.dispatchWorkgroups((mw + 7) >>> 3, (mh + 7) >>> 3, 1)
      }
      p.end()
    }
    {
      const enc = device.createCommandEncoder()
      runRefHiz(enc)
      device.queue.submit([enc.finish()])
    }

    // Readback SPD mips via a compute copy shader from spdSnap.view (`texture_2d<f32>`), compare every texel across all 10 mips!
    const SPD_READ_WGSL = /* wgsl */ `
struct ReadU { w: u32, h: u32, mip: i32, pad: u32 }
@group(0) @binding(0) var<uniform> ru: ReadU;
@group(0) @binding(1) var hizTex: texture_2d<f32>;
@group(0) @binding(2) var<storage, read_write> dst: array<f32>;
@compute @workgroup_size(8, 8)
fn cs(@builtin(global_invocation_id) gid: vec3u) {
  if (gid.x >= ru.w || gid.y >= ru.h) { return; }
  dst[gid.y * ru.w + gid.x] = textureLoad(hizTex, vec2i(gid.xy), ru.mip).r;
}
`
    const srMod = await shader(device, 'spd-read', SPD_READ_WGSL)
    const srPipe = await device.createComputePipelineAsync({ label: 'spd-read', layout: 'auto', compute: { module: srMod, entryPoint: 'cs' } })
    const srUbo = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const srOut = device.createBuffer({ size: hizDims.width * hizDims.height * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const srMap = device.createBuffer({ size: hizDims.width * hizDims.height * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const srBg = device.createBindGroup({
      layout: srPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: srUbo } }, { binding: 1, resource: spdSnap.view }, { binding: 2, resource: { buffer: srOut } }],
    })

    let hizMaxAbsDiff = 0
    const hizMipDiffs = []
    for (let m = 0; m < hizDims.mipCount; m++) {
      const refMip = await readR32fMip(refTex, hizDims.width, hizDims.height, m)
      device.queue.writeBuffer(srUbo, 0, new Int32Array([refMip.w, refMip.h, m, 0]))
      const enc = device.createCommandEncoder()
      const cp = enc.beginComputePass()
      cp.setPipeline(srPipe)
      cp.setBindGroup(0, srBg)
      cp.dispatchWorkgroups((refMip.w + 7) >>> 3, (refMip.h + 7) >>> 3, 1)
      cp.end()
      const bytes = refMip.w * refMip.h * 4
      enc.copyBufferToBuffer(srOut, 0, srMap, 0, bytes)
      device.queue.submit([enc.finish()])
      await srMap.mapAsync(GPUMapMode.READ, 0, bytes)
      const spdData = new Float32Array(srMap.getMappedRange(0, bytes).slice(0))
      srMap.unmap()
      let mDiff = 0
      for (let i = 0; i < refMip.data.length; i++) {
        const d = Math.abs(spdData[i] - refMip.data[i])
        if (d > mDiff) mDiff = d
      }
      if (mDiff > hizMaxAbsDiff) hizMaxAbsDiff = mDiff
      hizMipDiffs.push(mDiff)
    }

    // ════════════════════════════════════════════════════════════════════════
    // 5. Paced GPU timing at 1280x720 (Hi-Z ref vs SPD, contact shadows, histogram + SPD bloom)
    // ════════════════════════════════════════════════════════════════════════
    const fullColorTex = device.createTexture({ size: [SW, SH], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const fullOutTex = device.createTexture({ size: [SW, SH], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const fullColorView = fullColorTex.createView()
    const fullOutView = fullOutTex.createView()
    const fullSrc = { texture: fullColorTex, color: fullColorView, size: [SW, SH], allocSize: [SW, SH] }

    // Warm up contact pass + glow at 1280x720
    contactPass.prepare({
      depth: hizDepthView,
      vis1: null,
      renderSize: [SW, SH],
      projParams: { tanHalfFovY: tanHalfY, aspect: SW / SH, near: NEAR, far: FAR, right: camRight, up: camUp, forward: camFwd },
      sunDir,
      strength: 1.0,
    })
    {
      const enc = device.createCommandEncoder()
      blit(enc, fullSrc, fullOutView, 0, simTime + 0.016, [1.25, 0.35], 0, [1, 1, 1])
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }

    const paceTarget = offscreen(gpu, [16, 16])
    const hizRefMs = (await pace(gpu, paceTarget, (enc) => { runRefHiz(enc) }, 120)).ms
    const hizSpdMs = (await pace(gpu, paceTarget, (enc) => { spdHiz.build(enc, hizDepthView, SW, SH) }, 120)).ms
    const contactMs = (await pace(gpu, paceTarget, (enc) => {
      const cp = enc.beginRenderPass({ colorAttachments: [{ view: fullColorView, loadOp: 'load', storeOp: 'store' }] })
      contactPass.record(cp)
      cp.end()
    }, 120)).ms
    blit.setAutoExposure(false)
    const glowNoHistMs = (await pace(gpu, paceTarget, (enc) => {
      blit(enc, fullSrc, fullOutView, 0, simTime + 0.016, [1.25, 0.35], 0, [1, 1, 1])
    }, 120)).ms
    blit.setAutoExposure(true)
    const glowWithHistMs = (await pace(gpu, paceTarget, (enc) => {
      blit(enc, fullSrc, fullOutView, 0, simTime + 0.032, [1.25, 0.35], 0, [1, 1, 1])
    }, 120)).ms
    paceTarget.destroy()

    // Cleanup
    contactPass.destroy()
    blit.destroy()
    spdHiz.destroy()
    csSceneUbo.destroy(); csColorTex.destroy(); csVis1Tex.destroy(); csDepthTex.destroy()
    hdrTex.destroy(); outTex.destroy(); fillUbo.destroy(); eyeReadBuf.destroy()
    ditherUbo.destroy(); ditherTex.destroy()
    hizDepthTex.destroy(); refTex.destroy(); for (const b of refUbos) b.destroy()
    srUbo.destroy(); srOut.destroy(); srMap.destroy()
    fullColorTex.destroy(); fullOutTex.destroy()

    return {
      faults: gpu.faults.length,
      contact: { flat: csFlat, curb: csCurb, curbFiltered: csCurbFiltered, wheel: csWheel, shoe: csShoe, diagWall: csDiagWall, silhouette: csSilhouette, disabled: csDisabled, body: csBody, bodyOwn: csBodyOwn, bodyBeside: csBodyBeside, shoeOwn: csShoeOwn },
      exposure: { expDay, baseExpDay, darkTrace, exitTrace, expGlare, expOutlier, expToolBlit },
      bloomParity,
      bloomHalo,
      bloomConst: { day: bloomConstDay, night: bloomConstNight },
      dither: {
        farCov: dFar.coverage,
        midCov: dMid1.coverage,
        midEdgeDensity: dMid1.edgeDensity,
        closeCov: dClose.coverage,
        vehCockpitCov: dVehCockpit.coverage,
        vehMidCov: dVehMid.coverage,
        temporalDiff,
      },
      hiz: {
        dims: hizDims,
        spdDispatches: spdHiz.lastDispatchCount,
        maxAbsDiff: hizMaxAbsDiff,
        mipDiffs: hizMipDiffs,
      },
      timing: { hizRefMs, hizSpdMs, contactMs, glowNoHistMs, glowWithHistMs },
    }
  })

  console.log('\nTrack C Visual & Compute V1 (#1557) — WebGPU Regression Verification:')

  // 1. Contact shadows
  const c = result.contact
  check(c.flat.minCenter > 0.98 && c.flat.bad === 0,
    `contact flat ground zero false self-shadowing (min=${c.flat.minCenter.toFixed(4)}, bad=${c.flat.bad})`)
  check(c.curb.minCenter < 0.78 && c.curb.openMean > 0.99 && c.curb.bad === 0,
    `contact curb darkening=${c.curb.minCenter.toFixed(3)} (< 0.78), open road=${c.curb.openMean.toFixed(4)} (> 0.99)`)
  check(c.curbFiltered.minCenter > 0.98,
    `contact vis1 overlay filter skips pure world-on-world hits (min=${c.curbFiltered.minCenter.toFixed(4)} > 0.98, zero double-darkening)`)
  check(c.wheel.minCenter < 0.78 && c.wheel.openMean > 0.99 && c.wheel.bad === 0,
    `contact wheel/tire darkening=${c.wheel.minCenter.toFixed(3)} (< 0.78), open road=${c.wheel.openMean.toFixed(4)}`)
  check(c.shoe.minCenter < 0.78 && c.shoe.openMean > 0.99 && c.shoe.bad === 0,
    `contact character shoe darkening=${c.shoe.minCenter.toFixed(3)} (< 0.78), open ground=${c.shoe.openMean.toFixed(4)}`)
  check(c.diagWall.minCenter > 0.98 && c.diagWall.bad === 0,
    `contact sunlit diagonal curb/wall face zero comb self-shadowing (min=${c.diagWall.minCenter.toFixed(4)}, bad=${c.diagWall.bad})`)
  check(c.silhouette.minCenter > 0.98 && c.silhouette.bad === 0,
    `contact silhouette edge guard zero 1-px dark fringe on box-over-far-plane (min=${c.silhouette.minCenter.toFixed(4)}, bad=${c.silhouette.bad})`)
  check(c.disabled.prepared === false && c.disabled.minCenter > 0.999,
    `contact Mobile/Low disable skips draw (prepared=${c.disabled.prepared}, min=${c.disabled.minCenter.toFixed(4)})`)
  // A named body is shaded against its own sun. This pass, which knows only flat triangles, drew shards over its clothes.
  check(c.body.minCenter < 0.85 && c.bodyOwn.minCenter > 0.99 && Math.abs(c.bodyBeside.minCenter - c.body.minCenter) < 0.005 && c.bodyOwn.bad === 0,
    `contact leaves a body that has its own light alone (its chest ${c.body.minCenter.toFixed(3)} -> ${c.bodyOwn.minCenter.toFixed(3)}; ${c.bodyBeside.minCenter.toFixed(3)} when that body stands beside it)`)
  check(c.shoeOwn.minCenter < 0.78 && c.shoeOwn.openMean > 0.99,
    `contact keeps that body's shoes on the ground (${c.shoeOwn.minCenter.toFixed(3)} < 0.78)`)

  // 2. 64-bin HDR histogram auto-exposure
  const e = result.exposure
  check(Math.abs(e.expDay.adaptGain - 1.0) < 1e-4 && Math.abs(e.expDay.finalExp - e.baseExpDay) < 1e-4,
    `histogram locks sunlit SF daylight strictly to #1407 baseline (gain=${e.expDay.adaptGain.toFixed(5)}, exp=${e.expDay.finalExp.toFixed(4)} vs ${e.baseExpDay.toFixed(4)})`)
  const d0 = e.darkTrace[0].adaptGain, d1 = e.darkTrace[1].adaptGain, d2 = e.darkTrace[2].adaptGain, d3 = e.darkTrace[3].adaptGain
  check(d3 > d2 && d2 > d1 && d1 > d0 && d3 > 1.35 && d3 <= 1.851,
    `histogram smooth dark tunnel adaptation (${d0.toFixed(3)} -> ${d1.toFixed(3)} -> ${d2.toFixed(3)} -> ${d3.toFixed(3)}, clamped <= 1.85)`)
  const x0 = e.exitTrace[0].adaptGain, x2 = e.exitTrace[2].adaptGain
  check(x0 < d3 && x2 < x0 && Math.abs(x2 - 1.0) < 0.08,
    `histogram fast tunnel-exit recovery back to #1407 daylight (${d3.toFixed(3)} -> ${x0.toFixed(3)} -> ${x2.toFixed(3)})`)
  check(e.expGlare.adaptGain >= 0.779 && e.expGlare.adaptGain < 0.92,
    `histogram glare pull-down clamped >= 0.78 (gain=${e.expGlare.adaptGain.toFixed(3)})`)
  check(Number.isFinite(e.expOutlier.finalExp) && Math.abs(e.expOutlier.adaptGain - 1.0) < 1e-4,
    `histogram NaN/Inf/specular-spike immune (gain=${e.expOutlier.adaptGain.toFixed(5)}, exp=${e.expOutlier.finalExp.toFixed(4)})`)
  check(Math.abs(e.expToolBlit.adaptGain - 1.0) < 1e-4 && Math.abs(e.expToolBlit.finalExp - e.expOutlier.finalExp) < 1e-4,
    `histogram tool/screenshot blit (time=0) leaves live eye state undisturbed (gain=${e.expToolBlit.adaptGain.toFixed(5)})`)

  // 3. Temporally stable IGN camera-near dither fade
  const d = result.dither
  check(d.farCov === 1.0 && d.closeCov === 0.0 && d.midCov > 0.35 && d.midCov < 0.65,
    `camera-near dither fade band: far=${d.farCov.toFixed(2)}, mid=${d.midCov.toFixed(3)}, close=${d.closeCov.toFixed(2)}`)
  check(d.temporalDiff === 0 && d.midEdgeDensity > 0.45,
    `camera-near blue-noise temporally stable (diff=${d.temporalDiff}) & high-frequency stipple (edgeDensity=${d.midEdgeDensity.toFixed(3)})`)
  check(d.vehCockpitCov === 1.0 && d.vehMidCov > 0.35 && d.vehMidCov < 0.65,
    `vehicle near-dither keeps cockpit solid (${d.vehCockpitCov.toFixed(2)}) & stipples at 30 cm (${d.vehMidCov.toFixed(3)})`)

  // 4. Shared-memory SPD parity (Hi-Z & Bloom)
  check(result.hiz.maxAbsDiff === 0 && result.hiz.spdDispatches === 3,
    `Hi-Z SPD 512x256 (10 mips) bit-for-bit parity vs reference (maxAbsDiff=${result.hiz.maxAbsDiff}, dispatches=${result.hiz.spdDispatches} vs 10)`)
  const maxBloomDiff = Math.max(...result.bloomParity.map((b) => b.maxDiff))
  const bloomBad = result.bloomParity.reduce((s, b) => s + b.bad, 0)
  const bloomEnergy = result.bloomParity.every((b) => b.energy > 1.0)
  check(maxBloomDiff < 0.01 && bloomBad === 0 && bloomEnergy,
    `Bloom SPD 4-mip pyramid matches exact 2x2 reference (maxDiff=${maxBloomDiff.toFixed(5)}, bad=${bloomBad}, activeEnergy=${bloomEnergy})`)
  const bh = result.bloomHalo
  check(bh.core > 0.90 && bh.nearRing > bh.farBg + 0.03 && bh.nearRing < bh.core - 0.15 && bh.farBg < 0.72,
    `Bloom SPD localized radial halo falloff (core=${bh.core.toFixed(3)}, nearRing=${bh.nearRing.toFixed(3)}, farBg=${bh.farBg.toFixed(3)})`)
  const bc = result.bloomConst
  check(bc.day.baseMean > 0.5 && Math.abs(bc.day.ratio - 1.0) < 0.01 && bc.night.baseMean > 0.5 && Math.abs(bc.night.ratio - 1.0) < 0.01,
    `Bloom SPD constant-input upsample preserves unit energy (day ratio=${bc.day.ratio.toFixed(4)} [${bc.day.outMean.toFixed(3)}/${bc.day.baseMean.toFixed(3)}], night ratio=${bc.night.ratio.toFixed(4)} [${bc.night.outMean.toFixed(3)}/${bc.night.baseMean.toFixed(3)}])`)

  // 5. Faults & timing
  const t = result.timing
  const histDeltaMs = Math.max(0, t.glowWithHistMs - t.glowNoHistMs)
  console.log(`  timing (1280x720 paced): Hi-Z ref=${t.hizRefMs.toFixed(3)}ms -> SPD=${t.hizSpdMs.toFixed(3)}ms, contact=${t.contactMs.toFixed(3)}ms, histDelta=${histDeltaMs.toFixed(3)}ms, glowTotal=${t.glowWithHistMs.toFixed(3)}ms`)
  check(result.faults === 0, `zero WebGPU device faults (got ${result.faults})`)
} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('visual-v1-core')
}
