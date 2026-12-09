// Deterministic GPU shader/lighting verification for the mesh car street PBR upgrade (#961):
//   1. Real envProbeTex cubemap reflections (fails on the old flat 2-colour gradient, passes with cubemap reflections)
//      across chrome, glossy paint, and glass panes.
//   2. Per-pixel PBR material separation via litMaterial(uv) -> vec4f(paintMask, rough, metal, coat):
//      matte trim vs glossy clearcoated paint vs metallic paint vs chrome specular & diffuse response,
//      plus default fallback when no material map is bound.
//   3. Per-instance CarRec paint colour & finish override: recolours paintMask > 0.5 while leaving
//      trim, chrome, glass, and neutral (alpha=0) instances untouched.
//   4. Retro-reflection on mask.a reflectors under view-aligned headlights vs off-axis viewing.
//   5. Sky SH irradiance diffuse contribution and chassis-height / specular AO darkening.
//
// Run with: node engine/test/husk-materials.mjs
import { start } from './kit.mjs'

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  const harnessUrl = `${url}/husk-materials-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Voxelwright Husk Materials GPU Check</title>',
  }))
  await page.goto(harnessUrl)

  const results = await page.evaluate(async () => {
    const [
      { openGpu, DEPTH, NEAR, FAR },
      { createEnvProbe },
      { createHuskGpu, VERTEX_FLOATS },
      { CAR_REC_WORDS, LIT_WORDS, writeLitViewProj },
      { HUSK_PAINT_FINISHES, writeCarPaintRec },
      { GLOBALS_BYTES },
      { createLocalLights, LIGHT_CAR },
      { createWorkbenchKnobs },
      { TUBE_LIGHTS_BYTES },
    ] = await Promise.all([
      import('/probe/gpu.ts'),
      import('/page/env-probe.ts'),
      import('/page/husk-view.ts'),
      import('/page/oracle-glb.ts'),
      import('/page/husk-materials.ts'),
      import('/page/march.ts'),
      import('/page/lights.ts'),
      import('/page/studio/workbench-knobs.ts'),
      import('/page/tube-lights.ts'),
    ])

    const { device } = await openGpu()
    const W = 256, H = 128
    const FORMAT = 'rgba16float'

    const f32ToF16 = (val) => {
      const f32 = new Float32Array([val])
      const u32 = new Uint32Array(f32.buffer)[0]
      const sign = (u32 >>> 16) & 0x8000
      let exp = ((u32 >>> 23) & 0xff) - 112
      let mant = (u32 >>> 13) & 0x3ff
      if (exp <= 0) return sign
      if (exp >= 31) return sign | 0x7c00
      return sign | (exp << 10) | mant
    }
    const f16ToF32 = (h) => {
      const s = h & 0x8000 ? -1 : 1
      const e = (h >>> 10) & 31
      const f = h & 1023
      if (e === 0) return s * 2 ** -14 * (f / 1024)
      if (e === 31) return f ? NaN : s * Infinity
      return s * 2 ** (e - 15) * (1 + f / 1024)
    }

    try {
      const gpu = createHuskGpu(device)
      const litPipe = gpu.pipelineFor('lit', FORMAT, false)
      const glassPipe = gpu.pipelineFor('glass', FORMAT, false)

      // 64x64x6 HDR cubemap with distinct vivid face colours so reflections prove real cubemap sampling.
      const envProbe = await createEnvProbe(device, 64)
      const faceColors = [
        [2.4, 0.12, 0.12, 1.0], // +X red
        [0.12, 2.4, 0.12, 1.0], // -X green
        [0.15, 0.35, 2.6, 1.0], // +Y blue
        [1.8, 1.4, 0.15, 1.0],  // -Y amber
        [0.12, 2.2, 2.2, 1.0],  // +Z cyan
        [2.4, 0.12, 2.4, 1.0],  // -Z magenta
      ]
      for (let face = 0; face < 6; face++) {
        const [r, g, b, a] = faceColors[face]
        const texels = new Uint16Array(64 * 64 * 4)
        const hr = f32ToF16(r), hg = f32ToF16(g), hb = f32ToF16(b), ha = f32ToF16(a)
        for (let i = 0; i < 64 * 64; i++) {
          texels[i * 4] = hr; texels[i * 4 + 1] = hg; texels[i * 4 + 2] = hb; texels[i * 4 + 3] = ha
        }
        device.queue.writeTexture(
          { texture: envProbe.cubeTexture, mipLevel: 0, origin: [0, 0, face] },
          texels,
          { bytesPerRow: 64 * 8, rowsPerImage: 64 },
          [64, 64, 1],
        )
      }
      {
        const enc = device.createCommandEncoder()
        envProbe.prefilterMips(enc)
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
      }

      // Shared GPU buffers: neutral globals, dummy sunMap, tubeLights (zero = street outdoor mode), neutral knobs, localLights.
      const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const sunMapTex = device.createTexture({ size: [1, 1, 4], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const sunMapView = sunMapTex.createView({ dimension: '2d-array' })
      const tubeBuf = device.createBuffer({ size: TUBE_LIGHTS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const knobsGpu = createWorkbenchKnobs(device)
      const localLights = createLocalLights(device)
      const uniformBuf = device.createBuffer({ size: LIT_WORDS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const carsBuf = device.createBuffer({ size: 4 * CAR_REC_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })

      // Warm golden sky SH buffer (L0 constant irradiance = (3.2, 2.0, 0.4) / 0.28209479).
      const skyShBuf = device.createBuffer({ size: 9 * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const shData = new Float32Array(9 * 4)
      shData[0] = 3.2 / 0.28209479
      shData[1] = 2.0 / 0.28209479
      shData[2] = 0.4 / 0.28209479
      device.queue.writeBuffer(skyShBuf, 0, shData)

      // 4x4 textures (texel centres at (col + 0.5) / 4, (row + 0.5) / 4).
      const makeTex = (label, fmt, rgbaFn) => {
        const tex = device.createTexture({ label, size: [4, 4], format: fmt, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const data = new Uint8Array(4 * 4 * 4)
        for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
          const [r, g, b, a] = rgbaFn(x, y)
          const i = (y * 4 + x) * 4
          data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = a
        }
        device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: 16 }, [4, 4])
        return tex
      }
      // Mid-grey sRGB albedo (160 -> ~0.35 linear) on every zone so PBR differences come strictly from materials & lighting.
      const albedoTex = makeTex('hm-albedo', 'rgba8unorm-srgb', () => [160, 160, 160, 255])
      const flatNormalTex = makeTex('hm-normal', 'rgba8unorm', () => [128, 128, 255, 255])
      // Glass tint texture: dark smoked tint with alpha 0.55.
      const glassTintTex = makeTex('hm-glass-tint', 'rgba8unorm-srgb', () => [38, 42, 46, 140])
      // Material map: row 0 cols 0..3 = [matte trim, glossy paint, metallic paint, bare chrome].
      const matTex = makeTex('hm-material', 'rgba8unorm', (x, y) => {
        if (y === 0) {
          if (x === 0) return [0, 204, 0, 0]       // Matte trim: paintMask=0, rough=0.80, metal=0, coat=0
          if (x === 1) return [255, 64, 0, 255]    // Glossy paint: paintMask=1, rough=0.25, metal=0, coat=1
          if (x === 2) return [255, 72, 179, 255]  // Metallic paint: paintMask=1, rough=0.28, metal=0.70, coat=1
          return [0, 26, 255, 0]                   // Chrome: paintMask=0, rough=0.10, metal=1.0, coat=0
        }
        return [255, 64, 0, 255]
      })
      // Mask map: row 0 = plain (alpha=255 inverted -> 0 reflector); row 2 col 0 = glass, col 1 = reflector (alpha=0 -> 1), col 2 = plain.
      const maskTex = makeTex('hm-mask', 'rgba8unorm', (x, y) => {
        if (y === 2 && x === 0) return [255, 0, 0, 255] // glass mask
        if (y === 2 && x === 1) return [0, 0, 0, 0]     // reflector (alpha stored inverted!)
        return [0, 0, 0, 255]
      })

      // Build 4 side-by-side +Z facing quads at x = -6, -2, +2, +6, y in [-1.6, 1.6] shifted up by localY=50.
      const buildPanelStrip = (uvs4, localY = 50) => {
        const verts = [], frames = [], idx = []
        const centers = [-6, -2, 2, 6]
        for (let q = 0; q < 4; q++) {
          const cx = centers[q], [u, v] = uvs4[q]
          const base = q * 4
          const pts = [
            [cx - 1.6, localY - 1.6, 0],
            [cx + 1.6, localY - 1.6, 0],
            [cx + 1.6, localY + 1.6, 0],
            [cx - 1.6, localY + 1.6, 0],
          ]
          for (const [x, y, z] of pts) {
            verts.push(x, y, z, 0, 0, 1, u, v, 0)
            frames.push(1, 0, 0, 0, 1, 0, 0, 0, 1)
          }
          idx.push(base, base + 1, base + 2, base, base + 2, base + 3)
        }
        const vb = device.createBuffer({ size: verts.length * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
        const fb = device.createBuffer({ size: frames.length * 4, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST })
        const ib = device.createBuffer({ size: idx.length * 4, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST })
        device.queue.writeBuffer(vb, 0, Float32Array.from(verts))
        device.queue.writeBuffer(fb, 0, Float32Array.from(frames))
        device.queue.writeBuffer(ib, 0, Uint32Array.from(idx))
        return { vb, fb, ib, count: idx.length }
      }

      // 4 PBR zones (row 0): matte trim, glossy paint, metallic paint, chrome.
      const pbrStrip = buildPanelStrip([[0.125, 0.125], [0.375, 0.125], [0.625, 0.125], [0.875, 0.125]], 50)
      // Same PBR strip at low chassis height (localY = 2 fine cells = 5 cm above ground) for chassis AO comparison.
      const lowStrip = buildPanelStrip([[0.125, 0.125], [0.375, 0.125], [0.625, 0.125], [0.875, 0.125]], 2)
      // Row 2 strip: [glass mask, reflector mask.a=1, plain non-reflector, glossy paint].
      const maskStrip = buildPanelStrip([[0.125, 0.625], [0.375, 0.625], [0.625, 0.625], [0.375, 0.125]], 50)

      const colorTex = device.createTexture({ size: [W, H], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const depthTex = device.createTexture({ size: [W, H], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const bytesPerRow = Math.ceil((W * 8) / 256) * 256
      const readBuf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

      const bg0 = device.createBindGroup({
        layout: gpu.bindLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: albedoTex.createView() },
          { binding: 2, resource: gpu.sampler },
          { binding: 3, resource: { buffer: tubeBuf } },
          { binding: 4, resource: { buffer: knobsGpu.buffer } },
          { binding: 5, resource: flatNormalTex.createView() },
          { binding: 6, resource: maskTex.createView() },
          { binding: 7, resource: { buffer: carsBuf } },
        ],
      })
      const bg0Glass = device.createBindGroup({
        layout: gpu.bindLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: glassTintTex.createView() },
          { binding: 2, resource: gpu.sampler },
          { binding: 3, resource: { buffer: tubeBuf } },
          { binding: 4, resource: { buffer: knobsGpu.buffer } },
          { binding: 5, resource: flatNormalTex.createView() },
          { binding: 6, resource: maskTex.createView() },
          { binding: 7, resource: { buffer: carsBuf } },
        ],
      })

      const identityWorld = (tx, ty, tz) => Float32Array.from([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        tx, ty, tz, 1,
      ])

      const renderAndSample = async ({
        strip,
        instances,
        useEnvProbe = true,
        useSkySh = false,
        useMaterialMap = true,
        sun = [0.25, 0.55, 0.80, 1.0],
        sunColour = [1.0, 0.96, 0.90, 1.0],
        eye = [0, 0, 18],
        lookAt = [0, 0, 0],
        glass = false,
        sampleCoords = null,
      }) => {
        const dx = lookAt[0] - eye[0], dy = lookAt[1] - eye[1], dz = lookAt[2] - eye[2]
        const dl = Math.hypot(dx, dy, dz)
        const fwd = [dx / dl, dy / dl, dz / dl]
        // right = normalize(cross(fwd, up=[0,1,0]))
        const rx = -fwd[2], rz = fwd[0], rl = Math.hypot(rx, rz) || 1
        const right = [rx / rl, 0, rz / rl]
        const up = [
          right[1] * fwd[2] - right[2] * fwd[1],
          right[2] * fwd[0] - right[0] * fwd[2],
          right[0] * fwd[1] - right[1] * fwd[0],
        ]
        const view = { eye, forward: fwd, right, up, tanHalf: 0.45 }
        const vp = writeLitViewProj(new Float32Array(16), eye, view, W / H, NEAR, FAR)

        const words = new Float32Array(LIT_WORDS)
        words.set(vp, 0)
        words.set(vp, 32)
        words[66] = W; words[67] = H
        words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = 0
        words.set(sun, 72)
        words.set(sunColour, 76)
        words.set([0.22, 0.24, 0.28, 1.0], 80)
        words[84] = -1e9; words[85] = 0.35; words[86] = 1.0; words[87] = 0.045
        words[88] = 0; words[89] = 1
        device.queue.writeBuffer(uniformBuf, 0, words)

        const recs = new Float32Array(instances.length * CAR_REC_WORDS)
        for (let i = 0; i < instances.length; i++) {
          const inst = instances[i]
          const o = i * CAR_REC_WORDS
          recs.set(inst.world, o)
          recs.set(inst.world, o + 16)
          recs[o + 32] = inst.head ?? 0
          recs[o + 33] = inst.brake ?? 0
          writeCarPaintRec(recs, o, inst.paint ?? null)
        }
        device.queue.writeBuffer(carsBuf, 0, recs)

        const worldGroup = gpu.worldGroup({
          globals: globalsBuf,
          sunMap: sunMapView,
          localLights: localLights.buffer,
          envProbe: useEnvProbe ? { texture: envProbe.cubeView, sampler: envProbe.sampler, weight: 1, maxMip: envProbe.mips - 1, exposureScale: 1, softboxGain: 0 } : null,
          skySh: useSkySh ? { shBuffer: skyShBuf, exposure: 1.0, blend: 1.0 } : null,
          materialTex: useMaterialMap ? matTex.createView() : null,
        })

        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: colorTex.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: depthTex.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
        })
        pass.setViewport(0, 0, W, H, 0, 1)
        pass.setPipeline(glass ? glassPipe : litPipe)
        pass.setBindGroup(1, worldGroup)
        pass.setBindGroup(0, glass ? bg0Glass : bg0)
        pass.setVertexBuffer(0, strip.vb)
        pass.setVertexBuffer(1, strip.fb)
        pass.setIndexBuffer(strip.ib, 'uint32')
        pass.drawIndexed(strip.count, instances.length, 0, 0, 0)
        pass.end()
        enc.copyTextureToBuffer({ texture: colorTex }, { buffer: readBuf, bytesPerRow, rowsPerImage: H }, [W, H])
        device.queue.submit([enc.finish()])
        await readBuf.mapAsync(GPUMapMode.READ)
        const mapped = new Uint16Array(readBuf.getMappedRange())
        const stride = bytesPerRow / 2
        const pxAt = (x, y) => {
          const i = y * stride + x * 4
          return [f16ToF32(mapped[i]), f16ToF32(mapped[i + 1]), f16ToF32(mapped[i + 2]), f16ToF32(mapped[i + 3])]
        }
        // Project world centres [-6, -2, +2, +6] at y=0, z=0 into viewport coordinates automatically.
        const project = ([wx, wy, wz]) => {
          const cx = vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12]
          const cy = vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13]
          const cw = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15]
          const px = Math.round(((cx / cw) * 0.5 + 0.5) * W)
          const py = Math.round((0.5 - (cy / cw) * 0.5) * H)
          return [Math.max(0, Math.min(W - 1, px)), Math.max(0, Math.min(H - 1, py))]
        }
        const pts = sampleCoords ?? [[-6, 0, 0], [-2, 0, 0], [2, 0, 0], [6, 0, 0]]
        const out = pts.map((pt) => {
          const [px, py] = project(pt)
          return pxAt(px, py)
        })
        readBuf.unmap()
        return out
      }

      // ── 1. envProbeTex reflections vs flat hemisphere fallback (sun off so only env reflection + ambient contribute) ──
      localLights.clear()
      const inst50 = [{ world: identityWorld(0, -50, 0) }]
      const noProbe = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: false, sun: [0, 1, 0, 0] })
      const withProbe = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: true, sun: [0, 1, 0, 0] })
      // Specular sun + grazing-angle check: separates matte plastic trim (no coat, rough) from glossy clearcoated paint,
      // metallic paint, and chrome by real specular + Fresnel response.
      const specProbe = await renderAndSample({
        strip: pbrStrip,
        instances: inst50,
        useEnvProbe: true,
        sun: [0.0, 0.0, 1.0, 1.0],
        sunColour: [1.0, 1.0, 1.0, 1.0],
        eye: [0, 0, 18],
        lookAt: [0, 0, 0],
      })
      const glassNoProbe = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: false, sun: [0, 1, 0, 0], glass: true })
      const glassWithProbe = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: true, sun: [0, 1, 0, 0], glass: true })

      // ── 2. Default fallback material map (materialTex omitted) vs explicit glossy paint ──
      const fallbackMat = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: true, useMaterialMap: false, sun: [0, 1, 0, 0] })

      // ── 3. Per-instance CarRec paint recolouring & finish override in one instanced draw ──
      // Instance 0 at y = +2.4 (neutral no-op), Instance 1 at y = -2.4 (crimson red paint override).
      const instRecolour = [
        { world: identityWorld(0, -50 + 2.4, 0), paint: null },
        { world: identityWorld(0, -50 - 2.4, 0), paint: { color: [0.85, 0.04, 0.04], weight: 1.0 } },
      ]
      const recolourPts = [
        [-6, 2.4, 0], [-2, 2.4, 0], [2, 2.4, 0], [6, 2.4, 0],
        [-6, -2.4, 0], [-2, -2.4, 0], [2, -2.4, 0], [6, -2.4, 0],
      ]
      const recolour = await renderAndSample({
        strip: pbrStrip,
        instances: instRecolour,
        useEnvProbe: true,
        sun: [0.0, 0.3, 0.95, 1.0],
        sampleCoords: recolourPts,
      })
      // Finish override: matteWrap on glossy paint zone drops its specular reflection down to matte trim level.
      const matteOverride = await renderAndSample({
        strip: pbrStrip,
        instances: [{ world: identityWorld(0, -50, 0), paint: { color: [0.35, 0.35, 0.35], weight: 1.0, finish: HUSK_PAINT_FINISHES.matteWrap } }],
        useEnvProbe: true,
        sun: [0.0, 0.0, 1.0, 1.0],
        sunColour: [1.0, 1.0, 1.0, 1.0],
      })

      // ── 4. Retro-reflection on mask.a reflectors under nearby headlight (aligned vs off-axis) ──
      const viewNight = { eye: [0, 0, 18], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.45 }
      localLights.beginFrame(viewNight, 0, 0, 0, 'high', 1.0, 0.0)
      // Place a bright headlight at (-2, 0, 16) aimed at the reflector quad at (-2, 0, 0).
      localLights.addSpot(
        -2, 0, 16,
        0, 0, -1,
        3.0, 2.8, 2.5,
        60, 18,
        Math.cos(45 * Math.PI / 180), Math.cos(25 * Math.PI / 180),
        0.5, 0, 1.0, 100, LIGHT_CAR,
      )
      localLights.finishFrame()
      // Aligned view: camera right behind the headlight at (-2, 0, 18) looking straight at (-2, 0, 0) -> dot(L, v) ~ 1.0.
      const retroAligned = await renderAndSample({
        strip: maskStrip,
        instances: inst50,
        useEnvProbe: false,
        sun: [0, 1, 0, 0],
        eye: [-2, 0, 18],
        lookAt: [-2, 0, 0],
        sampleCoords: [[-6, 0, 0], [-2, 0, 0], [2, 0, 0], [6, 0, 0]],
      })
      // Off-axis view: camera shifted to (14, 0, 14) looking at (-2, 0, 0) -> ~45 deg off the headlight axis.
      const retroOffAxis = await renderAndSample({
        strip: maskStrip,
        instances: inst50,
        useEnvProbe: false,
        sun: [0, 1, 0, 0],
        eye: [14, 0, 14],
        lookAt: [-2, 0, 0],
        sampleCoords: [[-2, 0, 0]],
      })
      localLights.clear()

      // ── 5. Sky SH irradiance + Chassis-height AO ──
      const withSkySh = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: false, useSkySh: true, sun: [0, 1, 0, 0] })
      const lowChassis = await renderAndSample({ strip: lowStrip, instances: [{ world: identityWorld(0, -2, 0) }], useEnvProbe: true, sun: [0, 1, 0, 0] })

      envProbe.destroy()
      knobsGpu.buffer.destroy()
      localLights.buffer.destroy()
      globalsBuf.destroy(); sunMapTex.destroy(); tubeBuf.destroy(); uniformBuf.destroy(); carsBuf.destroy(); skyShBuf.destroy()
      albedoTex.destroy(); flatNormalTex.destroy(); glassTintTex.destroy(); matTex.destroy(); maskTex.destroy()
      for (const s of [pbrStrip, lowStrip, maskStrip]) { s.vb.destroy(); s.fb.destroy(); s.ib.destroy() }
      colorTex.destroy(); depthTex.destroy(); readBuf.destroy()

      return {
        noProbe, withProbe, specProbe, glassNoProbe, glassWithProbe, fallbackMat,
        recolour, matteOverride, retroAligned, retroOffAxis, withSkySh, lowChassis,
      }
    } finally {
      device.destroy()
    }
  })

  const cyanExcess = (rgb) => (rgb[1] + rgb[2]) * 0.5 - rgb[0]
  const lum = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]

  // 1. Real envProbeTex reflections vs flat 2-colour gradient
  const [matteNo, glossyNo, metalNo, chromeNo] = results.noProbe
  const [matteEnv, glossyEnv, metalEnv, chromeEnv] = results.withProbe
  check(
    cyanExcess(chromeEnv) > 0.35 && cyanExcess(chromeEnv) > cyanExcess(chromeNo) + 0.30 && chromeEnv[1] > chromeEnv[0] * 3.0,
    `envProbeTex chrome reflection picks up +Z cyan cubemap face (withProbe=${chromeEnv.slice(0, 3).map((v) => v.toFixed(3))} vs flat=${chromeNo.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    cyanExcess(glossyEnv) > cyanExcess(glossyNo) + 0.03 && lum(glossyEnv) > lum(glossyNo) + 0.02,
    `envProbeTex glossy paint clearcoat picks up cubemap reflection (withProbe=${glossyEnv.slice(0, 3).map((v) => v.toFixed(3))} vs flat=${glossyNo.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    cyanExcess(results.glassWithProbe[1]) > cyanExcess(results.glassNoProbe[1]) + 0.03,
    `envProbeTex glass pane reflects cubemap face (withProbe=${results.glassWithProbe[1].slice(0, 3).map((v) => v.toFixed(3))} vs flat=${results.glassNoProbe[1].slice(0, 3).map((v) => v.toFixed(3))})`,
  )

  // 2. PBR material separation: matte trim vs glossy paint vs metallic paint vs chrome
  const [matteSpec, glossySpec] = results.specProbe
  check(
    cyanExcess(chromeEnv) > cyanExcess(matteEnv) * 2.4 &&
    cyanExcess(glossyEnv) > cyanExcess(matteEnv) * 1.15 &&
    cyanExcess(metalEnv) > cyanExcess(glossyEnv) * 1.4 &&
    lum(glossySpec) > lum(matteSpec) * 1.5,
    `PBR material separation: envCyan matte(${cyanExcess(matteEnv).toFixed(3)}) < glossy(${cyanExcess(glossyEnv).toFixed(3)}) < metallic(${cyanExcess(metalEnv).toFixed(3)}) < chrome(${cyanExcess(chromeEnv).toFixed(3)}); directSpecLum matte(${lum(matteSpec).toFixed(3)}) < glossy(${lum(glossySpec).toFixed(3)})`,
  )
  // Default fallback material map (when materialTex is omitted) stays glossy clearcoated paint across all 4 zones.
  const fb0 = results.fallbackMat[0], fb1 = results.fallbackMat[1]
  check(
    Math.abs(lum(fb0) - lum(fb1)) < 0.02 && cyanExcess(fb0) > cyanExcess(matteEnv),
    `default material fallback keeps existing packs glossy clearcoated (zone0=${fb0.slice(0, 3).map((v) => v.toFixed(3))}, zone1=${fb1.slice(0, 3).map((v) => v.toFixed(3))})`,
  )

  // 3. Per-instance CarRec paint recolouring & finish override
  const [nMatte, nGloss, nMetal, nChrome, rMatte, rGloss, rMetal, rChrome] = results.recolour
  const diff3 = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))
  check(
    rGloss[0] > rGloss[1] * 2.5 && rGloss[0] > nGloss[0] + 0.15 && rMetal[0] > rMetal[1] * 1.5,
    `CarRec paint tint recolours painted zones to crimson (glossy=${rGloss.slice(0, 3).map((v) => v.toFixed(3))} vs neutral=${nGloss.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    diff3(nMatte, rMatte) < 0.01 && diff3(nChrome, rChrome) < 0.01,
    `CarRec paint tint preserves trim & chrome untouched (matteDiff=${diff3(nMatte, rMatte).toFixed(4)}, chromeDiff=${diff3(nChrome, rChrome).toFixed(4)})`,
  )
  check(
    lum(results.matteOverride[1]) < lum(glossySpec) * 0.65 && diff3(results.matteOverride[3], results.specProbe[3]) < 0.01,
    `CarRec matteWrap finish override removes paint clearcoat specular while leaving chrome untouched (matteWrap=${lum(results.matteOverride[1]).toFixed(3)} vs glossy=${lum(glossySpec).toFixed(3)})`,
  )

  // 4. Retro-reflection on mask.a reflectors
  const [, reflAligned, plainAligned] = results.retroAligned
  const [reflOffAxis] = results.retroOffAxis
  check(
    lum(reflAligned) > lum(plainAligned) * 2.2 && reflAligned[0] > plainAligned[0] * 3.0,
    `mask.a reflector lights up strongly under view-aligned headlight (refl=${reflAligned.slice(0, 3).map((v) => v.toFixed(3))} vs plain=${plainAligned.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    lum(reflAligned) > lum(reflOffAxis) * 2.5,
    `mask.a retro-reflection drops sharply off-axis (aligned=${lum(reflAligned).toFixed(3)} vs offAxis=${lum(reflOffAxis).toFixed(3)})`,
  )

  // 5. Sky SH irradiance & chassis-height AO
  const [matteSky] = results.withSkySh
  check(
    matteSky[0] > matteNo[0] + 0.15 && matteSky[0] > matteSky[2] * 2.0,
    `sky SH irradiance warms diffuse fill when enabled (withSkySh=${matteSky.slice(0, 3).map((v) => v.toFixed(3))} vs none=${matteNo.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    lum(results.lowChassis[1]) < lum(glossyEnv) * 0.92 && lum(results.lowChassis[3]) < lum(chromeEnv) * 0.90,
    `chassis-height & specular AO darken lower sills vs roof (lowGlossy=${lum(results.lowChassis[1]).toFixed(3)} vs roof=${lum(glossyEnv).toFixed(3)}, lowChrome=${lum(results.lowChassis[3]).toFixed(3)} vs roof=${lum(chromeEnv).toFixed(3)})`,
  )
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('husk-materials')
