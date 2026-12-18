// Deterministic GPU shader/lighting verification for the mesh car street PBR upgrade (#961):
//   1. Real envProbeTex cubemap reflections (fails on the old flat 2-colour gradient, passes with cubemap reflections)
//      across chrome, glossy paint, and glass panes.
//   2. Per-part PBR material map bound in group 0 (@binding(8), next to mask):
//      matte trim vs glossy clearcoated paint vs metallic paint vs chrome, two parts in one pass with independent
//      material maps at identical UVs, plus 1x1 default fallback when no material map is authored.
//   3. Direct-sun metallic Fresnel (F0 = mix(0.04, baseCol, metal)) inside the GGX lobe and unclamped clearcoat sun glint.
//   4. Per-instance CarRec paint colour, reference luminance (preserving baked AO/panel gradients and bright recolouring
//      of dark base paints), finish override, and fs_aux agreement across body, cabin, and masked glass.
//   5. Local-light metallic diffuse conservation (metals do not receive bogus Lambertian streetlamp diffuse).
//   6. Retro-reflection on mask.a reflectors under view-aligned headlights vs off-axis viewing.
//   7. Sky SH irradiance diffuse contribution and chassis-height / specular AO darkening.
//   8. The octahedral normal map (#976): a tilted map on an identity tangent frame shades as a flat map on a frame tilted
//      the same way (the vertex normal unchanged), differs from no tilt, `flip-green` mirrors y, and off ignores the map.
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
      { createHuskGpu },
      { CAR_REC_CRASH_OFFSET, CAR_REC_WORDS, LIT_WORDS, writeLitSampling, writeLitViewProj },
      { HUSK_PAINT_FINISHES, writeCarPaintRec },
      { GLOBALS_BYTES },
      { createLocalLights, LIGHT_CAR, LIGHT_LAMP },
      { createWorkbenchKnobs },
      { TUBE_LIGHTS_BYTES },
      { octEncode },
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
      import('/page/normal-oct.ts'),
    ])

    const { device, faults } = await openGpu()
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
      const auxPipe = gpu.pipelineFor('aux', FORMAT, false)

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

      const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      // Globals.day = 1 isolates the selected light from the blue night fill.
      device.queue.writeBuffer(globalsBuf, 26 * 4, new Float32Array([1]))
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
      // Mid-grey sRGB albedo (160 -> ~0.35 linear) on every zone.
      const albedoTex = makeTex('hm-albedo', 'rgba8unorm-srgb', () => [160, 160, 160, 255])
      // Gold sRGB albedo (245, 175, 92 -> ~[0.91, 0.43, 0.11] linear) for direct-sun metallic Fresnel check.
      const goldAlbedoTex = makeTex('hm-gold', 'rgba8unorm-srgb', () => [245, 175, 92, 255])
      // Baked-shading albedo: col 0 lit (186 -> 0.49), col 1 AO crease (136 -> 0.245), col 2 dark black base (48 -> 0.030).
      const shadeAlbedoTex = makeTex('hm-shade', 'rgba8unorm-srgb', (x) => {
        if (x === 0) return [186, 186, 186, 255]
        if (x === 1) return [136, 136, 136, 255]
        if (x === 2) return [48, 48, 48, 255]
        return [186, 186, 186, 255]
      })
      // The flat normal as the lit shader reads it (#976): octahedral (u, v) = (0, 0) in rg16float, 4 bytes a texel.
      const flatNormalTex = makeTex('hm-normal', 'rg16float', () => [0, 0, 0, 0])
      const glassTintTex = makeTex('hm-glass-tint', 'rgba8unorm-srgb', () => [38, 42, 46, 140])
      // Material map A: row 0 cols 0..3 = [matte trim, glossy paint, metallic paint, bare chrome].
      const matTex = makeTex('hm-material', 'rgba8unorm', (x, y) => {
        if (y === 0) {
          if (x === 0) return [0, 204, 0, 0]       // Matte trim: paintMask=0, rough=0.80, metal=0, coat=0
          if (x === 1) return [255, 64, 0, 255]    // Glossy paint: paintMask=1, rough=0.25, metal=0, coat=1
          if (x === 2) return [255, 72, 179, 255]  // Metallic paint: paintMask=1, rough=0.28, metal=0.70, coat=1
          return [0, 26, 255, 0]                   // Chrome: paintMask=0, rough=0.10, metal=1.0, coat=0
        }
        return [255, 64, 0, 255]
      })
      // Material map B (swapped at col 0 & col 3): proves per-part group-0 material binding at identical UVs.
      const altMatTex = makeTex('hm-material-alt', 'rgba8unorm', (x) => {
        if (x === 0) return [0, 26, 255, 0]        // Bare chrome at UV col 0 (where matTex is matte!)
        return [0, 204, 0, 0]                      // Matte trim elsewhere
      })
      // Direct-lobe material map: col 0 dielectric (r=0.15, m=0, c=0), col 1 metallic (r=0.15, m=1, c=0), col 2 clearcoat (r=0.35, m=0, c=1).
      const lobeMatTex = makeTex('hm-lobe-mat', 'rgba8unorm', (x) => {
        if (x === 0) return [0, 38, 0, 0]          // Dielectric rough=0.15, metal=0, coat=0
        if (x === 1) return [0, 38, 255, 0]        // Metallic rough=0.15, metal=1, coat=0
        return [255, 89, 0, 255]                   // Clearcoated glossy paint (coat=1, coatR=0.03)
      })
      // Mask map: row 0 = plain; row 2 col 0 = glass, col 1 = reflector (alpha inverted), col 2 = plain.
      const maskTex = makeTex('hm-mask', 'rgba8unorm', (x, y) => {
        if (y === 2 && x === 0) return [255, 0, 0, 255]
        if (y === 2 && x === 1) return [0, 0, 0, 0]
        return [0, 0, 0, 255]
      })

      const buildQuads = (defs) => {
        const verts = [], frames = [], idx = []
        for (let q = 0; q < defs.length; q++) {
          const { cx, cy, half = 1.6, u, v, uvSpan = 0, wheel = 0, frame = [1, 0, 0, 0, 1, 0, 0, 0, 1] } = defs[q]
          const base = q * 4
          const pts = [
            [cx - half, cy - half, 0],
            [cx + half, cy - half, 0],
            [cx + half, cy + half, 0],
            [cx - half, cy + half, 0],
          ]
          for (const [x, y, z] of pts) {
            verts.push(x, y, z, 0, 0, 1, u + (x - cx) * uvSpan / (2 * half), v + (y - cy) * uvSpan / (2 * half), wheel)
            frames.push(...frame)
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

      const buildPanelStrip = (uvs4, localY = 50, wheels4 = [0, 0, 0, 0]) => buildQuads([
        { cx: -6, cy: localY, u: uvs4[0][0], v: uvs4[0][1], wheel: wheels4[0] },
        { cx: -2, cy: localY, u: uvs4[1][0], v: uvs4[1][1], wheel: wheels4[1] },
        { cx: 2, cy: localY, u: uvs4[2][0], v: uvs4[2][1], wheel: wheels4[2] },
        { cx: 6, cy: localY, u: uvs4[3][0], v: uvs4[3][1], wheel: wheels4[3] },
      ])

      const pbrStrip = buildPanelStrip([[0.125, 0.125], [0.375, 0.125], [0.625, 0.125], [0.875, 0.125]], 50)
      const lowStrip = buildPanelStrip([[0.125, 0.125], [0.375, 0.125], [0.625, 0.125], [0.875, 0.125]], 2)
      const maskStrip = buildPanelStrip([[0.125, 0.625], [0.375, 0.625], [0.625, 0.625], [0.375, 0.125]], 50)
      // Aux agreement strip: [body paint (wheel=0), cabin (wheel=2), wheel (wheel=1), masked glass (mask.r=1)].
      const trimStrip = buildPanelStrip(Array(4).fill([0.375, 0.125]), 50, [4, 5, 6, 2])
      const pad = buildQuads([{ cx: 0, cy: 50, u: 0.375, v: 0.125, wheel: 4 }])
      const auxStrip = buildPanelStrip([[0.375, 0.125], [0.375, 0.125], [0.375, 0.125], [0.125, 0.625]], 50, [0, 2, 1, 0])
      // Centered single quads at (0, 50, 0) so world (0, 0, 0) sits dead-center in the direct-sun GGX lobe (nh = 1.0).
      const centerDiel = buildQuads([{ cx: 0, cy: 50, u: 0.125, v: 0.125 }])
      const centerMetal = buildQuads([{ cx: 0, cy: 50, u: 0.375, v: 0.125 }])
      const centerCoat = buildQuads([{ cx: 0, cy: 50, u: 0.625, v: 0.125 }])
      // Single quad at (-3, 50) and (+3, 50) both sampling UV (0.125, 0.125) for per-part group-0 binding proof.
      const partAQuad = buildQuads([{ cx: -3, cy: 50, u: 0.125, v: 0.125 }])
      const partBQuad = buildQuads([{ cx: 3, cy: 50, u: 0.125, v: 0.125 }])

      const colorTex = device.createTexture({ size: [W, H], format: FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const depthTex = device.createTexture({ size: [W, H], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const bytesPerRow = Math.ceil((W * 8) / 256) * 256
      const readBuf = device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

      const makeBg0 = (albedoView, materialView, normalView = flatNormalTex.createView(), maskView = maskTex.createView()) => device.createBindGroup({
        layout: gpu.bindLayout,
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: albedoView },
          { binding: 2, resource: gpu.sampler },
          { binding: 3, resource: { buffer: tubeBuf } },
          { binding: 4, resource: { buffer: knobsGpu.buffer } },
          { binding: 5, resource: normalView },
          { binding: 6, resource: maskView },
          { binding: 7, resource: { buffer: carsBuf } },
          { binding: 8, resource: materialView },
          { binding: 9, resource: gpu.dummyOccView },
          { binding: 10, resource: gpu.dummyCrashView },
          { binding: 11, resource: gpu.crashSampler },
          { binding: 12, resource: { buffer: gpu.dummyVisibleIds } },
          { binding: 13, resource: { buffer: gpu.dummyMaterials } },
          { binding: 14, resource: { buffer: gpu.partEdges[0] } },        // hard masks: every draw below is an old pack's
        ],
      })
      const bg0 = makeBg0(albedoTex.createView(), matTex.createView())
      const bg0Fallback = makeBg0(albedoTex.createView(), gpu.defaultMatView)
      const bg0AltMat = makeBg0(albedoTex.createView(), altMatTex.createView())
      const bg0Glass = makeBg0(glassTintTex.createView(), gpu.defaultMatView)
      const bg0GoldLobe = makeBg0(goldAlbedoTex.createView(), lobeMatTex.createView())
      const bg0Shade = makeBg0(shadeAlbedoTex.createView(), gpu.defaultMatView)

      const identityWorld = (tx, ty, tz) => Float32Array.from([
        1, 0, 0, 0,
        0, 1, 0, 0,
        0, 0, 1, 0,
        tx, ty, tz, 1,
      ])

      const renderAndSample = async ({
        draws,
        strip,
        bg = bg0,
        instances,
        useEnvProbe = true,
        useSkySh = false,
        sun = [0.25, 0.55, 0.80, 1.0],
        sunColour = [1.0, 0.96, 0.90, 1.0],
        ambient = [0.22, 0.24, 0.28, 1.0],
        eye = [0, 0, 18],
        lookAt = [0, 0, 0],
        mode = 'lit',
        sampleCoords = null,
        normalMap = 0,
        greenSign = 1,
        textureScale,
      }) => {
        const dx = lookAt[0] - eye[0], dy = lookAt[1] - eye[1], dz = lookAt[2] - eye[2]
        const dl = Math.hypot(dx, dy, dz)
        const fwd = [dx / dl, dy / dl, dz / dl]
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
        writeLitSampling(words, { ndcJitter: [0, 0], temporal: textureScale ? { textureScale } : undefined })
        words[68] = eye[0]; words[69] = eye[1]; words[70] = eye[2]; words[71] = 0
        words.set(sun, 72)
        words.set(sunColour, 76)
        words.set(ambient, 80)
        words[84] = -1e9; words[85] = 0.35; words[86] = 1.0; words[87] = 0.03
        words[88] = normalMap; words[89] = greenSign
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
          recs[o + CAR_REC_CRASH_OFFSET + 3] = inst.trim ?? 0
        }
        device.queue.writeBuffer(carsBuf, 0, recs)

        const worldGroup = gpu.worldGroup({
          globals: globalsBuf,
          sunMap: sunMapView,
          localLights: localLights.buffer,
          envProbe: useEnvProbe ? { texture: envProbe.cubeView, sampler: envProbe.sampler, weight: 1, maxMip: envProbe.mips - 1, exposureScale: 1, softboxGain: 0 } : null,
          skySh: useSkySh ? { shBuffer: skyShBuf, exposure: 1.0, blend: 1.0 } : null,
        })

        const pipe = mode === 'glass' ? glassPipe : mode === 'aux' ? auxPipe : litPipe
        const drawList = draws ?? [{ strip, bg }]

        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: colorTex.createView(), clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
          depthStencilAttachment: { view: depthTex.createView(), depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
        })
        pass.setViewport(0, 0, W, H, 0, 1)
        pass.setPipeline(pipe)
        pass.setBindGroup(1, worldGroup)
        for (const d of drawList) {
          pass.setBindGroup(0, d.bg, [0])
          pass.setVertexBuffer(0, d.strip.vb)
          pass.setVertexBuffer(1, d.strip.fb)
          pass.setIndexBuffer(d.strip.ib, 'uint32')
          pass.drawIndexed(d.strip.count, instances.length, 0, 0, 0)
        }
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

      // ── 1. envProbeTex reflections vs flat hemisphere fallback ──
      localLights.clear()
      const inst50 = [{ world: identityWorld(0, -50, 0) }]
      // Each swatch has constant pigment across the moving reflector bowls.
      // Compare lamps on and off so the material's own highlights cancel.
      const lampGain = async (name, mask, colours) => {
        const area = makeTex('hm-' + name, 'rgba8unorm', () => mask)
        const lens = makeTex('hm-lens', 'rgba8unorm', x => [...colours[Math.min(x, 2)], 255])
        const bg = makeBg0(lens.createView(), gpu.defaultMatView, undefined, area.createView())
        const draw = power => renderAndSample({
          strip: pbrStrip, bg, useEnvProbe: false, sun: [0, 1, 0, 0],
          instances: [{ ...inst50[0], [name]: power }],
          sampleCoords: [-6, -2, 2, 6].flatMap(x => Array.from({ length: 9 }, (_, i) => [x - 1 + i * .25, 1, 0])),
        })
        const unlit = await draw(0), lit = await draw(1)
        area.destroy()
        lens.destroy()
        return lit.map((p, i) => p[0] - unlit[i][0])
      }
      const brakeGain = await lampGain('brake', [0, 0, 255, 255], [[76, 76, 76], [18, 9, 9], [180, 12, 12]])
      const headGain = await lampGain('head', [0, 255, 0, 255], [[6, 6, 6], [28, 28, 28], [200, 200, 200]])
      // A 64-texel swatch projects onto 32 render pixels. Colour each mip
      // differently so the real lit shader tells us which one it sampled.
      const mipSwatch = device.createTexture({ size: [64, 64], mipLevelCount: 2, format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      for (let mipLevel = 0; mipLevel < 2; mipLevel++) {
        const n = 64 >> mipLevel
        const data = new Uint8Array(n * n * 4)
        for (let j = 0; j < n * n; j++) data[j * 4 + mipLevel] = data[j * 4 + 3] = 255
        device.queue.writeTexture({ texture: mipSwatch, mipLevel }, data, { bytesPerRow: n * 4 }, [n, n])
      }
      const mipQuad = buildQuads([{ cx: 0, cy: 50, half: 32 * 18 * 0.45 / H, u: 0.5, v: 0.5, uvSpan: 1 }])
      const swatch = { strip: mipQuad, bg: makeBg0(mipSwatch.createView(), gpu.defaultMatView),
        instances: inst50, mode: 'aux', sampleCoords: [[0, 0, 0]] }
      const [nativeMip] = await renderAndSample(swatch)
      const [halfMip] = await renderAndSample({ ...swatch, textureScale: 0.5 })
      mipSwatch.destroy()
      const noProbe = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: false, sun: [0, 1, 0, 0] })
      const withProbe = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: true, sun: [0, 1, 0, 0] })
      const specProbe = await renderAndSample({
        strip: pbrStrip,
        instances: inst50,
        useEnvProbe: true,
        sun: [0.0, 0.0, 1.0, 1.0],
        sunColour: [1.0, 1.0, 1.0, 1.0],
      })
      const glassNoProbe = await renderAndSample({ strip: pbrStrip, bg: bg0Glass, instances: inst50, useEnvProbe: false, sun: [0, 1, 0, 0], mode: 'glass' })
      const glassWithProbe = await renderAndSample({ strip: pbrStrip, bg: bg0Glass, instances: inst50, useEnvProbe: true, sun: [0, 1, 0, 0], mode: 'glass' })

      // ── 2. Per-part materialTex binding in group 0 (two draws in one pass, identical UVs, distinct maps) + fallback ──
      const perPart = await renderAndSample({
        draws: [{ strip: partAQuad, bg: bg0 }, { strip: partBQuad, bg: bg0AltMat }],
        instances: inst50,
        useEnvProbe: true,
        sun: [0, 1, 0, 0],
        sampleCoords: [[-3, 0, 0], [3, 0, 0]],
      })
      const fallbackMat = await renderAndSample({ strip: pbrStrip, bg: bg0Fallback, instances: inst50, useEnvProbe: true, sun: [0, 1, 0, 0] })

      // ── 3. Direct-sun metallic Fresnel (nh=1.0 inside GGX lobe) & unclamped clearcoat glint ──
      const [goldDiel] = await renderAndSample({
        strip: centerDiel, bg: bg0GoldLobe, instances: inst50, useEnvProbe: false,
        sun: [0, 0, 1, 1.0], sunColour: [1, 1, 1, 1], ambient: [0, 0, 0, 1], sampleCoords: [[0, 0, 0]],
      })
      const [goldMetal] = await renderAndSample({
        strip: centerMetal, bg: bg0GoldLobe, instances: inst50, useEnvProbe: false,
        sun: [0, 0, 1, 1.0], sunColour: [1, 1, 1, 1], ambient: [0, 0, 0, 1], sampleCoords: [[0, 0, 0]],
      })
      const [clearcoatPeak] = await renderAndSample({
        strip: centerCoat, bg: bg0GoldLobe, instances: inst50, useEnvProbe: false,
        sun: [0, 0, 1, 1.0], sunColour: [1, 1, 1, 1], ambient: [0, 0, 0, 1], sampleCoords: [[0, 0, 0]],
      })

      // ── 4. Per-instance CarRec paint tint, refLuminance AO preservation, dark-base recolour, finish override, fs_aux ──
      const instRecolour = [
        { world: identityWorld(0, -50 + 2.4, 0), paint: null },
        { world: identityWorld(0, -50 - 2.4, 0), paint: { color: [0.85, 0.04, 0.04], weight: 1.0, refLuminance: 0.35 } },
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
      // Same atlas sample for all four panels. Only the first three take upholstery.
      const trimCase = {
        strip: trimStrip, instances: instRecolour.map((inst, i) => ({ ...inst, trim: i ? 5 : 2 })),
        sampleCoords: recolourPts, useEnvProbe: false, sun: [0, 0.6, 0.8, 1], sunColour: [1, 1, 1, 1],
      }
      const trims = await renderAndSample(trimCase)
      // The auxiliary buffer floors dark albedos at 0.25. Sand leather stays above the floor.
      const trimAux = await renderAndSample({ ...trimCase, mode: 'aux', instances: instRecolour.map((inst, i) => ({ ...inst, trim: i ? 7 : 0 })) })
      // Identical graphite albedo, different specular widths at normal incidence.
      const glint = async trim => (await renderAndSample({
        strip: pad, instances: [{ ...inst50[0], trim }], useEnvProbe: false, sun: [0, 0, 1, 1],
        sunColour: [1, 1, 1, 1], ambient: [0, 0, 0, 1], sampleCoords: [[0, 0, 0]],
      }))[0]
      const cloth = await glint(1), leather = await glint(4)
      // Baked AO/panel shading preservation: col 0 (0.49) vs col 1 (0.245) with refLuminance=0.49;
      // dark black base (col 2, 0.030) with refLuminance=0.030 recolours cleanly to bright crimson without muddying.
      const shadeLit = await renderAndSample({
        strip: pbrStrip, bg: bg0Shade,
        instances: [{ world: identityWorld(0, -50, 0), paint: { color: [0.85, 0.05, 0.05], weight: 1.0, refLuminance: 0.49 } }],
        useEnvProbe: false, sun: [0.0, 0.5, 0.86, 1.0], sunColour: [1, 1, 1, 1], ambient: [0.05, 0.05, 0.05, 1],
      })
      const shadeDarkBase = await renderAndSample({
        strip: pbrStrip, bg: bg0Shade,
        instances: [{ world: identityWorld(0, -50, 0), paint: { color: [0.85, 0.05, 0.05], weight: 1.0, refLuminance: 0.030 } }],
        useEnvProbe: false, sun: [0.0, 0.5, 0.86, 1.0], sunColour: [1, 1, 1, 1], ambient: [0.05, 0.05, 0.05, 1],
      })
      const matteOverride = await renderAndSample({
        strip: pbrStrip,
        instances: [{ world: identityWorld(0, -50, 0), paint: { color: [0.35, 0.35, 0.35], weight: 1.0, finish: HUSK_PAINT_FINISHES.matteWrap } }],
        useEnvProbe: true,
        sun: [0.0, 0.0, 1.0, 1.0],
        sunColour: [1.0, 1.0, 1.0, 1.0],
      })
      const auxTinted = await renderAndSample({
        strip: auxStrip, bg: bg0,
        instances: [{ world: identityWorld(0, -50, 0), paint: { color: [0.90, 0.05, 0.05], weight: 1.0, refLuminance: 0.35 } }],
        useEnvProbe: false, sun: [0, 1, 0, 0], mode: 'aux',
      })

      // ── 5. Local-light metallic diffuse conservation (off-specular streetlamp: metal=1 gets ~0 diffuse vs dielectric) ──
      const viewNight = { eye: [0, 0, 18], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.45 }
      localLights.beginFrame(viewNight, 0, 0, 0, 'high', 1.0, 0.0)
      localLights.addPoint(16, 0, 6, 4.0, 3.8, 3.5, 45, 14, 1.0, LIGHT_LAMP)
      localLights.finishFrame()
      const [localDiel] = await renderAndSample({
        strip: centerDiel, bg: bg0GoldLobe, instances: inst50, useEnvProbe: false,
        sun: [0, 1, 0, 0], ambient: [0, 0, 0, 1], sampleCoords: [[0, 0, 0]],
      })
      const [localMetal] = await renderAndSample({
        strip: centerMetal, bg: bg0GoldLobe, instances: inst50, useEnvProbe: false,
        sun: [0, 1, 0, 0], ambient: [0, 0, 0, 1], sampleCoords: [[0, 0, 0]],
      })

      // ── 6. Retro-reflection on mask.a reflectors under nearby headlight (aligned vs off-axis) ──
      localLights.beginFrame(viewNight, 0, 0, 0, 'high', 1.0, 0.0)
      localLights.addSpot(
        -2, 0, 16,
        0, 0, -1,
        3.0, 2.8, 2.5,
        60, 18,
        Math.cos(45 * Math.PI / 180), Math.cos(25 * Math.PI / 180),
        0.5, 0, 1.0, 100, LIGHT_CAR,
      )
      localLights.finishFrame()
      const retroAligned = await renderAndSample({
        strip: maskStrip,
        instances: inst50,
        useEnvProbe: false,
        sun: [0, 1, 0, 0],
        eye: [-2, 0, 18],
        lookAt: [-2, 0, 0],
        sampleCoords: [[-6, 0, 0], [-2, 0, 0], [2, 0, 0], [6, 0, 0]],
      })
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

      // ── 7. Sky SH irradiance + Chassis-height AO ──
      const withSkySh = await renderAndSample({ strip: pbrStrip, instances: inst50, useEnvProbe: false, useSkySh: true, sun: [0, 1, 0, 0] })
      const lowChassis = await renderAndSample({ strip: lowStrip, instances: [{ world: identityWorld(0, -2, 0) }], useEnvProbe: true, sun: [0, 1, 0, 0] })

      // ── 8. Octahedral normal map (#976) through the lit shader ──
      const tilt = (() => { const v = [0.35, 0.2, 1], l = Math.hypot(...v); return v.map((c) => c / l) })()
      const octTex = (n) => {
        const [u, v] = octEncode(n[0], n[1], n[2])
        const tex = device.createTexture({ size: [4, 4], format: 'rg16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const data = new Uint16Array(32)
        for (let i = 0; i < 16; i++) { data[i * 2] = f32ToF16(u); data[i * 2 + 1] = f32ToF16(v) }
        device.queue.writeTexture({ texture: tex }, data, { bytesPerRow: 16 }, [4, 4])
        return tex
      }
      const tiltTex = octTex(tilt), flipTex = octTex([tilt[0], -tilt[1], tilt[2]])
      // A frame whose N is the tilt: T is x made orthogonal to it, B = N x T (as the identity frame's z x x = y).
      const T = (() => { const d = tilt[0], v = [1 - d * tilt[0], -d * tilt[1], -d * tilt[2]], l = Math.hypot(...v); return v.map((c) => c / l) })()
      const B = [tilt[1] * T[2] - tilt[2] * T[1], tilt[2] * T[0] - tilt[0] * T[2], tilt[0] * T[1] - tilt[1] * T[0]]
      const glossyQuad = buildQuads([{ cx: 0, cy: 50, u: 0.375, v: 0.125 }])
      const tiltedFrameQuad = buildQuads([{ cx: 0, cy: 50, u: 0.375, v: 0.125, frame: [...T, ...B, ...tilt] }])
      const nmCase = { instances: inst50, useEnvProbe: true, sun: [0.25, 0.55, 0.80, 1.0], sampleCoords: [[0, 0, 0]], normalMap: 1 }
      const [nmMapped] = await renderAndSample({ ...nmCase, strip: glossyQuad, bg: makeBg0(albedoTex.createView(), matTex.createView(), tiltTex.createView()) })
      const [nmFramed] = await renderAndSample({ ...nmCase, strip: tiltedFrameQuad })
      const [nmFlat] = await renderAndSample({ ...nmCase, strip: glossyQuad })
      const [nmFlip] = await renderAndSample({ ...nmCase, strip: glossyQuad, greenSign: -1, bg: makeBg0(albedoTex.createView(), matTex.createView(), flipTex.createView()) })
      const [nmOff] = await renderAndSample({ ...nmCase, strip: glossyQuad, normalMap: 0, bg: makeBg0(albedoTex.createView(), matTex.createView(), tiltTex.createView()) })
      const normalMapCase = { nmMapped, nmFramed, nmFlat, nmFlip, nmOff }
      tiltTex.destroy(); flipTex.destroy()
      for (const q of [glossyQuad, tiltedFrameQuad]) { q.vb.destroy(); q.fb.destroy(); q.ib.destroy() }

      envProbe.destroy()
      knobsGpu.buffer.destroy()
      localLights.buffer.destroy()
      globalsBuf.destroy(); sunMapTex.destroy(); tubeBuf.destroy(); uniformBuf.destroy(); carsBuf.destroy(); skyShBuf.destroy()
      albedoTex.destroy(); goldAlbedoTex.destroy(); shadeAlbedoTex.destroy(); flatNormalTex.destroy()
      glassTintTex.destroy(); matTex.destroy(); altMatTex.destroy(); lobeMatTex.destroy(); maskTex.destroy()
      for (const s of [mipQuad, pbrStrip, lowStrip, maskStrip, auxStrip, trimStrip, pad, centerDiel, centerMetal, centerCoat, partAQuad, partBQuad]) {
        s.vb.destroy(); s.fb.destroy(); s.ib.destroy()
      }
      colorTex.destroy(); depthTex.destroy(); readBuf.destroy()

      return {
        faults: faults.slice(), brakeGain, headGain, nativeMip, halfMip, noProbe, withProbe, specProbe, glassNoProbe, glassWithProbe,
        perPart, fallbackMat,
        goldDiel, goldMetal, clearcoatPeak,
        trims, trimAux, cloth, leather, recolour, shadeLit, shadeDarkBase, matteOverride, auxTinted,
        localDiel, localMetal,
        retroAligned, retroOffAxis, withSkySh, lowChassis, normalMapCase,
      }
    } finally {
      device.destroy()
    }
  })

  check(!results.faults.length, results.faults[0] ?? 'stock mesh draws without GPU validation faults')
  const clear = results.brakeGain.slice(0, 9), dim = results.brakeGain.slice(9, 18), bright = results.brakeGain.slice(18)
  const spread = values => Math.max(...values) - Math.min(...values)
  const peak = Math.min(...bright)
  check(peak > .1 && Math.max(...clear.map(Math.abs)) < .01 * peak && Math.max(...dim) < peak,
    `the red lens lights up while the clear reversing strip stays dark (red ${peak.toFixed(4)}, clear ${Math.max(...clear).toFixed(4)})`)
  check(Math.max(spread(clear), spread(dim), spread(bright)) < .01 * peak,
    `brake light follows the lens without reflector rings (dark red strip spread ${spread(dim).toFixed(4)})`)
  const housing = results.headGain.slice(0, 9), projector = results.headGain.slice(9, 18), beam = results.headGain.slice(18)
  check(Math.min(...beam) > .1 && Math.max(...housing) < .1 * Math.min(...beam) &&
    Math.max(spread(housing), spread(projector), spread(beam)) < .01 * Math.min(...beam),
    `headlamp reflectors do not transmit through the housing (spread ${spread(housing).toFixed(4)})`)
  const cyanExcess = (rgb) => (rgb[1] + rgb[2]) * 0.5 - rgb[0]
  const { nativeMip, halfMip } = results
  check(nativeMip[1] > 0.75 && nativeMip[0] < 0.35 && halfMip[0] > 0.75 && halfMip[1] < 0.35,
    `TSR albedo samples the display mip, native RG ${nativeMip.slice(0, 2)}, 0.5x RG ${halfMip.slice(0, 2)}`)
  const lum = (rgb) => 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
  const diff3 = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]))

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

  // 2. Per-part materialTex binding in group 0 & PBR separation
  const [partAMatte, partBChrome] = results.perPart
  check(
    cyanExcess(partBChrome) > 0.35 && cyanExcess(partBChrome) > cyanExcess(partAMatte) * 2.4,
    `per-part group-0 materialTex gives independent PBR responses at identical UVs in one pass (partA matte cyan=${cyanExcess(partAMatte).toFixed(3)} vs partB chrome cyan=${cyanExcess(partBChrome).toFixed(3)})`,
  )
  const [matteSpec, glossySpec] = results.specProbe
  check(
    cyanExcess(chromeEnv) > cyanExcess(matteEnv) * 2.4 &&
    cyanExcess(glossyEnv) > cyanExcess(matteEnv) * 1.15 &&
    cyanExcess(metalEnv) > cyanExcess(glossyEnv) * 1.4 &&
    lum(glossySpec) > lum(matteSpec) * 1.5,
    `PBR material separation: envCyan matte(${cyanExcess(matteEnv).toFixed(3)}) < glossy(${cyanExcess(glossyEnv).toFixed(3)}) < metallic(${cyanExcess(metalEnv).toFixed(3)}) < chrome(${cyanExcess(chromeEnv).toFixed(3)}); directSpecLum matte(${lum(matteSpec).toFixed(3)}) < glossy(${lum(glossySpec).toFixed(3)})`,
  )
  const fb0 = results.fallbackMat[0], fb1 = results.fallbackMat[1]
  check(
    Math.abs(lum(fb0) - lum(fb1)) < 0.02 && cyanExcess(fb0) > cyanExcess(matteEnv),
    `default material fallback keeps existing packs glossy clearcoated (zone0=${fb0.slice(0, 3).map((v) => v.toFixed(3))}, zone1=${fb1.slice(0, 3).map((v) => v.toFixed(3))})`,
  )

  // 3. Direct-sun metallic Fresnel inside the GGX lobe & unclamped clearcoat glint
  const { goldDiel, goldMetal, clearcoatPeak } = results
  check(
    goldMetal[0] > goldMetal[2] * 4.0 &&
    goldMetal[0] > goldDiel[0] * 5.0 &&
    goldDiel[0] / Math.max(goldDiel[2], 1e-4) < 1.6,
    `direct-sun metallic Fresnel tints & boosts F0=mix(0.04,baseCol,metal) inside GGX lobe (goldMetal=${goldMetal.slice(0, 3).map((v) => v.toFixed(2))} vs goldDiel=${goldDiel.slice(0, 3).map((v) => v.toFixed(2))})`,
  )
  check(
    Number.isFinite(lum(clearcoatPeak)) && lum(clearcoatPeak) > 50.0,
    `clearcoat sun glint is unclamped at coatR=0.03 (peakLum=${lum(clearcoatPeak).toFixed(1)})`,
  )

  // 4. Per-instance CarRec paint recolouring, baked-shading preservation, dark-base recolour, finish override, fs_aux
  const [nMatte, nGloss, nMetal, nChrome, rMatte, rGloss, rMetal, rChrome] = results.recolour
  check(
    rGloss[0] > rGloss[1] * 2.5 && rGloss[0] > nGloss[0] + 0.15 && rMetal[0] > rMetal[1] * 1.5,
    `CarRec paint tint recolours painted zones to crimson (glossy=${rGloss.slice(0, 3).map((v) => v.toFixed(3))} vs neutral=${nGloss.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    diff3(nMatte, rMatte) < 0.01 && diff3(nChrome, rChrome) < 0.01,
    `CarRec paint tint preserves trim & chrome untouched (matteDiff=${diff3(nMatte, rMatte).toFixed(4)}, chromeDiff=${diff3(nChrome, rChrome).toFixed(4)})`,
  )
  const [litPanel, aoPanel] = results.shadeLit
  const darkRecoloured = results.shadeDarkBase[2]
  check(
    litPanel[0] > aoPanel[0] * 1.55 && Math.abs(darkRecoloured[0] - litPanel[0]) / Math.max(litPanel[0], 1e-4) < 0.15,
    `refLuminance preserves baked AO contrast (litR=${litPanel[0].toFixed(3)} vs aoR=${aoPanel[0].toFixed(3)}, ratio=${(litPanel[0] / Math.max(aoPanel[0], 1e-4)).toFixed(2)}) and recolours dark base cleanly (darkBaseR=${darkRecoloured[0].toFixed(3)})`,
  )
  check(
    lum(results.matteOverride[1]) < lum(glossySpec) * 0.65 && diff3(results.matteOverride[3], results.specProbe[3]) < 0.01,
    `CarRec matteWrap finish override removes paint clearcoat specular while leaving chrome untouched (matteWrap=${lum(results.matteOverride[1]).toFixed(3)} vs glossy=${lum(glossySpec).toFixed(3)})`,
  )
  const [auxBody, auxCabin, auxWheel, auxGlass] = results.auxTinted
  check(
    auxBody[0] > auxBody[1] * 2.0 &&
    Math.abs(auxCabin[0] - auxCabin[1]) < 0.01 &&
    Math.abs(auxWheel[0] - auxWheel[1]) < 0.01 &&
    auxGlass[0] <= 0.26 && auxGlass[1] <= 0.26,
    `fs_aux agrees with litShade across body paint (${auxBody.slice(0, 3).map((v) => v.toFixed(2))}), cabin (${auxCabin.slice(0, 3).map((v) => v.toFixed(2))}), wheel (${auxWheel.slice(0, 3).map((v) => v.toFixed(2))}), and masked glass (${auxGlass.slice(0, 3).map((v) => v.toFixed(2))})`,
  )

  const [slate, side, insert, hub, saddle, bolster, door, paintedHub] = results.trims
  check(slate[2] > slate[0] && saddle[0] > saddle[2] && lum(slate) > lum(insert) && lum(insert) > lum(side)
    && lum(saddle) > lum(door) && lum(door) > lum(bolster) && Math.abs(hub[0] - hub[2]) < 0.001 && Math.abs(paintedHub[0] - paintedHub[2]) < 0.001,
    'two cars in one draw get coordinated seat, bolster and insert colours with an unchanged hub')
  const [plain, , , original, sand, edge, accent, neutral] = results.trimAux
  check(diff3(plain, original) < 0.001 && diff3(original, neutral) < 0.001 && sand[0] > accent[0] && accent[0] > edge[0],
    'auxiliary albedo preserves authored trim at index zero and tracks the sand leather inserts')
  check(lum(results.leather) > lum(results.cloth) * 1.5,
    `graphite leather has a brighter glint than graphite cloth (${lum(results.leather).toFixed(3)} vs ${lum(results.cloth).toFixed(3)})`)
  // 5. Local-light metallic diffuse conservation
  const { localDiel, localMetal } = results
  check(
    lum(localDiel) > 0.04 && lum(localMetal) < lum(localDiel) * 0.25,
    `local lights suppress Lambertian diffuse on metals (localDiel=${lum(localDiel).toFixed(4)} vs localMetal=${lum(localMetal).toFixed(4)})`,
  )

  // 6. Retro-reflection on mask.a reflectors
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

  // 7. Sky SH irradiance & chassis-height AO
  const [matteSky] = results.withSkySh
  check(
    matteSky[0] > matteNo[0] + 0.15 && matteSky[0] > matteSky[2] * 2.0,
    `sky SH irradiance warms diffuse fill when enabled (withSkySh=${matteSky.slice(0, 3).map((v) => v.toFixed(3))} vs none=${matteNo.slice(0, 3).map((v) => v.toFixed(3))})`,
  )
  check(
    lum(results.lowChassis[1]) < lum(glossyEnv) * 0.92 && lum(results.lowChassis[3]) < lum(chromeEnv) * 0.90,
    `chassis-height & specular AO darken lower sills vs roof (lowGlossy=${lum(results.lowChassis[1]).toFixed(3)} vs roof=${lum(glossyEnv).toFixed(3)}, lowChrome=${lum(results.lowChassis[3]).toFixed(3)} vs roof=${lum(chromeEnv).toFixed(3)})`,
  )

  // 8. Octahedral normal map (#976)
  const { nmMapped, nmFramed, nmFlat, nmFlip, nmOff } = results.normalMapCase
  const rel = (a, b) => diff3(a, b) / Math.max(lum(b), 1e-3)
  const fmt3 = (c) => c.slice(0, 3).map((v) => v.toFixed(3))
  check(
    rel(nmMapped, nmFramed) < 0.01 && rel(nmMapped, nmFlat) > 0.05,
    `a tilted octahedral normal map shades as a flat map on a frame tilted the same way (map=${fmt3(nmMapped)} frame=${fmt3(nmFramed)}), not as no tilt (${fmt3(nmFlat)})`,
  )
  check(rel(nmFlip, nmMapped) < 0.01, `flip-green mirrors the map's y (flipped map, green -1: ${fmt3(nmFlip)} vs ${fmt3(nmMapped)})`)
  check(rel(nmOff, nmFlat) < 0.01, `with the map off the shader ignores it (${fmt3(nmOff)} vs flat ${fmt3(nmFlat)})`)
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('husk-materials')
