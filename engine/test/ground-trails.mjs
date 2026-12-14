// Real headless Chrome WebGPU regression check for Track C Visual & Compute V1 (#1559):
//   1. Toroidal wrap continuity across >64 m travel (including San Francisco coordinates ~516k, 664k),
//      seam-straddling stamps, and clean strip-clearing with zero edge-smearing or wrap ghosting.
//   2. Soft-ground finite-difference normal perturbation (inward pit walls), parallax indentation,
//      cavity darkening, and snow micro-crystal sparkle suppression inside compressed footprints/ruts.
//   3. Hard-surface step-by-step fading wet/mud/blood footprints across sidewalk tiles, vehicle wheel
//      wet/muddy fading tire ruts, and time decay back to exact baseline (plus epoch rebase).
//   4. Idle GPU pass skip (0 passes when stationary), Mobile/Low half-resolution preset (1024 vs 2048),
//      full `march-shade.ts` WGSL compile check, and paced GPU cost <= 0.25 ms/frame.
//
//   node engine/test/ground-trails.mjs
import { readFileSync } from 'node:fs'
import { start } from './kit.mjs'
import { readSource } from './lib/page-source.mjs'

const { url, page: openPage, check, failures, finish } = await start()

try {
  // Static regression detector (#1559): ensure march-shade.ts invokes evalGroundTrail exactly once
  // so trail darkening, normal perturbation, and texture fetches can never silently double-apply.
  const marchShadeSrc = readSource(new URL('../page/march-shade.ts', import.meta.url), 'utf8')
  const evalCalls = marchShadeSrc.match(/\bevalGroundTrail\s*\(/g) ?? []
  check(
    evalCalls.length === 1,
    `march-shade.ts invokes evalGroundTrail exactly once per ground pixel (found ${evalCalls.length})`,
  )
  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-ground-trails', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body></body></html>',
  }))
  await page.goto(`${url}/probe-ground-trails`)

  const result = await page.evaluate(async () => {
    const { openGpu, shader, pace, offscreen } = await import('/probe/gpu.ts')
    const {
      createGroundTrails,
      GROUND_TRAIL_HIGH_DIM,
      GROUND_TRAIL_LOW_DIM,
      GROUND_TRAIL_SPAN_CELLS,
      TRAIL_WET_DRY_SEC,
      TRAIL_STAIN_FADE_SEC,
      TRAIL_INDENT_FADE_SEC,
    } = await import('/page/ground-trails.ts')
    const {
      GROUND_TRAIL_WGSL,
      SHADE_EXTRA_WGSL,
      groundTrailBindings,
    } = await import('/page/march-shade-wgsl.ts')
    const {
      SHADE_EXTRA_BYTES,
      SHADE_EXTRA_TRAIL_ORIGIN_F32,
      SHADE_EXTRA_TRAIL_PARAMS_F32,
      marcher,
    } = await import('/page/march.ts')
    const { World } = await import('/page/world.ts')

    const gpu = await openGpu()
    const { device } = gpu

    // IEEE-754 float16 -> float32 decoder.
    const f16ToF32 = (h) => {
      const sign = (h & 0x8000) !== 0 ? -1 : 1
      const exp = (h >> 10) & 0x1f
      const frac = h & 0x3ff
      if (exp === 0) return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024)
      if (exp === 31) return frac === 0 ? sign * Infinity : NaN
      return sign * Math.pow(2, exp - 15) * (1 + frac / 1024)
    }

    const readRgba16fRect = async (tex, x, y, w, h) => {
      const rowBytes = Math.ceil((w * 8) / 256) * 256
      const buf = device.createBuffer({ size: rowBytes * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex, origin: [x, y, 0] }, { buffer: buf, bytesPerRow: rowBytes, rowsPerImage: h }, [w, h])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const u16 = new Uint16Array(buf.getMappedRange())
      const out = new Float32Array(w * h * 4)
      const rowU16 = rowBytes >> 1
      for (let ry = 0; ry < h; ry++) {
        const s = ry * rowU16
        const d = ry * w * 4
        for (let rx = 0; rx < w * 4; rx++) out[d + rx] = f16ToF32(u16[s + rx])
      }
      buf.unmap()
      buf.destroy()
      return out
    }

    // ── 1. Desktop resolution, idle skip & seam-straddling toroidal wrap continuity (>64 m travel at SF coords) ──
    const trails = await createGroundTrails(device, { dim: GROUND_TRAIL_HIGH_DIM })
    const desktopDim = trails.dim
    const desktopCellsPerTexel = trails.cellsPerTexel

    // Start at authentic San Francisco world coordinates (516,000, 10, 664,000).
    const baseX = 516000
    const baseZ = 664000
    const anchor0 = [Math.floor(baseX / 64) * 64, 0, Math.floor(baseZ / 64) * 64]

    // First update initializes and clears the buffer.
    {
      const enc = device.createCommandEncoder()
      trails.update(enc, [baseX, 16, baseZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }

    // Idle frame with zero movement and zero stamps MUST skip the GPU render pass.
    let idleRan = true
    const beforeIdleSkipped = trails.stats().skippedIdleFrames
    {
      const enc = device.createCommandEncoder()
      idleRan = trails.update(enc, [baseX, 16, baseZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }
    const afterIdleStats = trails.stats()

    // Stamp a footprint directly ON the toroidal texture wrap seam (tx === 0 mod dim -> x = k * 640).
    const seamWorldX = Math.round(baseX / GROUND_TRAIL_SPAN_CELLS) * GROUND_TRAIL_SPAN_CELLS
    const seamWorldZ = Math.round(baseZ / GROUND_TRAIL_SPAN_CELLS) * GROUND_TRAIL_SPAN_CELLS
    // Move eye near the seam so it sits cleanly inside the 64 m window.
    trails.stamp({
      x: seamWorldX,
      z: seamWorldZ,
      halfWidth: 1.4,
      halfLength: 2.2,
      dirX: 0,
      dirZ: -1,
      shape: 'footR',
      indent: 0.92,
      wet: 0.80,
      mud: 0.65,
    })
    {
      const enc = device.createCommandEncoder()
      trails.update(enc, [seamWorldX, 16, seamWorldZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }

    // Read both sides of the toroidal seam (x = 0 and x = dim - 1, z = 0 and z = dim - 1).
    const seamTL = await readRgba16fRect(trails.texture, 0, 0, 2, 2)
    const seamTR = await readRgba16fRect(trails.texture, desktopDim - 2, 0, 2, 2)
    const seamBL = await readRgba16fRect(trails.texture, 0, desktopDim - 2, 2, 2)
    const seamBR = await readRgba16fRect(trails.texture, desktopDim - 2, desktopDim - 2, 2, 2)
    const seamCheck = {
      tlIndent: seamTL[0],
      trIndent: seamTR[1 * 4 + 0], // x = dim - 1, y = 0
      blIndent: seamBL[1 * 2 * 4 + 0], // x = 0, y = dim - 1
      brIndent: seamBR[(1 * 2 + 1) * 4 + 0], // x = dim - 1, y = dim - 1
    }

    // Now travel 76 m (+760 cells > 64 m full window wrap!) in 2 m steps, stamping along the way.
    // The original stamp at (seamWorldX, seamWorldZ) MUST be scrolled out and cleared cleanly to 0,
    // while a stamp dropped at +62 m MUST remain intact after the camera continues to +76 m!
    const keptStampX = seamWorldX + 620
    const keptStampZ = seamWorldZ
    for (let step = 1; step <= 38; step++) {
      const ex = seamWorldX + step * 20
      if (step === 31) {
        trails.stamp({
          x: keptStampX,
          z: keptStampZ,
          halfWidth: 1.6,
          halfLength: 2.2,
          dirX: 1,
          dirZ: 0,
          shape: 'footL',
          indent: 0.90,
          wet: 0.75,
          mud: 0.50,
        })
      }
      const enc = device.createCommandEncoder()
      trails.update(enc, [ex, 16, seamWorldZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }

    // Verify original seam texel (0, 0) — which now represents seamWorldX + 640 (just scrolled in!) — was cleared to 0!
    const oldCleared = await readRgba16fRect(trails.texture, 0, 0, 1, 1)
    // Verify the kept stamp at +62 m sits at its exact toroidal texel without drift!
    const keptTx = Math.floor(keptStampX / desktopCellsPerTexel) & (desktopDim - 1)
    const keptTz = Math.floor(keptStampZ / desktopCellsPerTexel) & (desktopDim - 1)
    const keptSample = await readRgba16fRect(trails.texture, keptTx, keptTz, 1, 1)

    // ── 2. Eval shader test: soft-ground finite-difference normals, parallax, snow sparkle suppression, drying/decay ──
    const EVAL_WGSL = /* wgsl */ `
${SHADE_EXTRA_WGSL}
struct EvalU {
  worldPos: vec4f,   // anchor-relative base pos (x, y, z, hitT)
  rayDir: vec4f,     // view ray dir (x, y, z, pad)
  surfInfo: vec4u,   // stuff, ci, mode (0=grid around pos), pad
  baseAlb: vec4f,    // r, g, b, rough
}
@group(0) @binding(0) var<uniform> shadeExtra: ShadeExtra;
@group(0) @binding(1) var<uniform> eu: EvalU;
${groundTrailBindings(0, 2, 3)}
${GROUND_TRAIL_WGSL}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

struct FOut {
  @location(0) albRough: vec4f,
  @location(1) normAo: vec4f,
  @location(2) extra: vec4f, // mirror, sparkle, wet, 0
}

@fragment fn fs(@builtin(position) frag: vec4f) -> FOut {
  // 64 x 64 grid spanning [-4.0, +4.0] cells around eu.worldPos.xz (0.125 cells = 1.25 cm per pixel).
  let off = (frag.xy - vec2f(32.0, 32.0)) * 0.125;
  let p = vec3f(eu.worldPos.x + off.x, eu.worldPos.y, eu.worldPos.z + off.y);
  let rd = normalize(eu.rayDir.xyz);
  let r = evalGroundTrail(p, vec3f(0.0, 1.0, 0.0), rd, eu.baseAlb.rgb, eu.baseAlb.a, eu.surfInfo.x, eu.surfInfo.y, eu.worldPos.w);
  return FOut(vec4f(r.albedo, r.rough), vec4f(r.n, r.ao), vec4f(r.mirror, r.sparkle, r.wet, 0.0));
}
`
    const evalMod = await shader(device, 'ground-trails-eval', EVAL_WGSL)
    const evalBgl = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ],
    })
    const evalPipe = await device.createRenderPipelineAsync({
      label: 'ground-trails-eval-pipe',
      layout: device.createPipelineLayout({ bindGroupLayouts: [evalBgl] }),
      vertex: { module: evalMod, entryPoint: 'vs' },
      fragment: {
        module: evalMod,
        entryPoint: 'fs',
        targets: [{ format: 'rgba16float' }, { format: 'rgba16float' }, { format: 'rgba16float' }],
      },
      primitive: { topology: 'triangle-list' },
    })

    const shadeExtraBuf = device.createBuffer({ size: SHADE_EXTRA_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const shadeExtraF32 = new Float32Array(SHADE_EXTRA_BYTES / 4)
    const evalUBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const evalUF32 = new Float32Array(16)
    const evalUU32 = new Uint32Array(evalUF32.buffer)

    const outTex0 = device.createTexture({ size: [64, 64], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const outTex1 = device.createTexture({ size: [64, 64], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const outTex2 = device.createTexture({ size: [64, 64], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })

    const runEval = async (worldX, worldZ, stuff, ci, baseAlb, baseRough, rayDir = [0.25, -0.88, 0.40], hitT = 32) => {
      const anc = [Math.floor(worldX / 64) * 64, 0, Math.floor(worldZ / 64) * 64]
      const tp = trails.shaderParams(anc)
      shadeExtraF32.fill(0)
      shadeExtraF32[40] = anc[0]; shadeExtraF32[41] = anc[1]; shadeExtraF32[42] = anc[2]
      shadeExtraF32[SHADE_EXTRA_TRAIL_ORIGIN_F32] = tp.originRelX
      shadeExtraF32[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 1] = tp.originRelZ
      shadeExtraF32[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 2] = tp.wrapUvX
      shadeExtraF32[SHADE_EXTRA_TRAIL_ORIGIN_F32 + 3] = tp.wrapUvZ
      shadeExtraF32[SHADE_EXTRA_TRAIL_PARAMS_F32] = tp.active
      shadeExtraF32[SHADE_EXTRA_TRAIL_PARAMS_F32 + 1] = tp.invDim
      shadeExtraF32[SHADE_EXTRA_TRAIL_PARAMS_F32 + 2] = tp.trailTime
      shadeExtraF32[SHADE_EXTRA_TRAIL_PARAMS_F32 + 3] = tp.snowSparkle
      device.queue.writeBuffer(shadeExtraBuf, 0, shadeExtraF32)

      evalUF32[0] = worldX - anc[0]; evalUF32[1] = 0; evalUF32[2] = worldZ - anc[2]; evalUF32[3] = hitT
      evalUF32[4] = rayDir[0]; evalUF32[5] = rayDir[1]; evalUF32[6] = rayDir[2]; evalUF32[7] = 0
      evalUU32[8] = stuff; evalUU32[9] = ci; evalUU32[10] = 0; evalUU32[11] = 0
      evalUF32[12] = baseAlb[0]; evalUF32[13] = baseAlb[1]; evalUF32[14] = baseAlb[2]; evalUF32[15] = baseRough
      device.queue.writeBuffer(evalUBuf, 0, evalUF32)

      const bg = device.createBindGroup({
        layout: evalBgl,
        entries: [
          { binding: 0, resource: { buffer: shadeExtraBuf } },
          { binding: 1, resource: { buffer: evalUBuf } },
          { binding: 2, resource: trails.textureView },
          { binding: 3, resource: trails.sampler },
        ],
      })
      const enc = device.createCommandEncoder()
      const pass = enc.beginRenderPass({
        colorAttachments: [
          { view: outTex0.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
          { view: outTex1.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
          { view: outTex2.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
        ],
      })
      pass.setPipeline(evalPipe)
      pass.setBindGroup(0, bg)
      pass.draw(3)
      pass.end()
      device.queue.submit([enc.finish()])
      const [albRough, normAo, extra] = await Promise.all([
        readRgba16fRect(outTex0, 0, 0, 64, 64),
        readRgba16fRect(outTex1, 0, 0, 64, 64),
        readRgba16fRect(outTex2, 0, 0, 64, 64),
      ])
      return { albRough, normAo, extra }
    }

    // Fresh clean trail area for controlled soft-ground & hard-surface measurements.
    trails.clear()
    const testX = baseX + 120
    const testZ = baseZ + 120
    trails.stamp({
      x: testX,
      z: testZ,
      halfWidth: 1.5,
      halfLength: 2.2,
      dirX: 0,
      dirZ: -1,
      shape: 'footR',
      indent: 0.95,
      wet: 0,
      mud: 0,
    })
    {
      const enc = device.createCommandEncoder()
      trails.update(enc, [testX, 16, testZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }

    // A. Sand indentation: check inward normal tilt on left (-X) vs right (+X) walls + depth darkening & AO drop.
    const sandEval = await runEval(testX, testZ, 4, 0, [0.68, 0.58, 0.38], 0.88, [0, -1, 0], 24)
    let maxPosNx = 0, maxNegNx = 0, minSandAlbR = 1, minSandAo = 1
    let cornerSandAlbR = sandEval.albRough[0]
    let cornerSandAo = sandEval.normAo[3]
    for (let py = 0; py < 64; py++) {
      for (let px = 0; px < 64; px++) {
        const idx = (py * 64 + px) * 4
        const nx = sandEval.normAo[idx]
        const ao = sandEval.normAo[idx + 3]
        const ar = sandEval.albRough[idx]
        if (px < 32 && nx > maxPosNx) maxPosNx = nx
        if (px > 32 && nx < maxNegNx) maxNegNx = nx
        if (ar < minSandAlbR) minSandAlbR = ar
        if (ao < minSandAo) minSandAo = ao
      }
    }

    // B. Snow sparkle suppression inside compressed footprint vs untouched snow outside.
    const snowEval = await runEval(testX, testZ, 4, 1, [0.84, 0.86, 0.90], 0.78, [0.15, -0.94, 0.28], 24)
    let untouchedSparkleSum = 0, untouchedSparkleCount = 0
    let insideSparkleSum = 0, insideSparkleCount = 0
    for (let py = 0; py < 64; py++) {
      for (let px = 0; px < 64; px++) {
        const idx = (py * 64 + px) * 4
        const spark = snowEval.extra[idx + 1]
        const ao = snowEval.normAo[idx + 3]
        if (ao > 0.995) {
          untouchedSparkleSum += spark
          untouchedSparkleCount++
        } else if (ao < 0.84) {
          insideSparkleSum += spark
          insideSparkleCount++
        }
      }
    }
    const snowUntouchedMean = untouchedSparkleCount > 0 ? untouchedSparkleSum / untouchedSparkleCount : 0
    const snowInsideMean = insideSparkleCount > 0 ? insideSparkleSum / insideSparkleCount : 0

    // ── 3. Hard-surface step-by-step fading wet/mud/blood prints + drying & full time decay to baseline ──
    trails.clear()
    // Step 0: step in water puddle (MAT_WATER = 5), then 7 steps across dry concrete sidewalk (MAT_CONCRETE = 7).
    const wetCarries = []
    trails.stepCharacter({ actorId: 'tester-wet', at: [testX - 20, 0.5, testZ], yaw: Math.PI / 2, kind: 5, rain: 0 })
    for (let s = 0; s < 7; s++) {
      wetCarries.push(trails.stepCharacter({
        actorId: 'tester-wet',
        at: [testX + s * 6, 5, testZ],
        yaw: Math.PI / 2,
        kind: 7,
        rain: 0,
      }).wetCarry)
    }
    // Combat blood stain + character stepping through it onto dry sidewalk.
    trails.stampCombatStain([testX - 10, 5, testZ + 20], 4.0, 0.92)
    const bloodCarries = []
    trails.stepCharacter({ actorId: 'tester-blood', at: [testX - 10, 5, testZ + 20], yaw: Math.PI / 2, kind: 7, rain: 0 })
    for (let s = 0; s < 6; s++) {
      bloodCarries.push(trails.stepCharacter({
        actorId: 'tester-blood',
        at: [testX + s * 6, 5, testZ + 20],
        yaw: Math.PI / 2,
        kind: 7,
        rain: 0,
      }).bloodCarry)
    }
    // Vehicle wheel rolling from wet mud (MAT_EARTH = 1, rain = 0.8) onto dry asphalt (MAT_ASPHALT = 6, rain = 0).
    const wheelWetCarries = []
    const wheelMudCarries = []
    trails.stepWheel({ wheelKey: 101, at: [testX - 20, 5, testZ - 20], kind: 1, rain: 0.8 })
    trails.stepWheel({ wheelKey: 101, at: [testX - 10, 5, testZ - 20], kind: 1, rain: 0.8 })
    for (let s = 0; s < 6; s++) {
      const ws = trails.stepWheel({
        wheelKey: 101,
        at: [testX + s * 16, 5, testZ - 20],
        kind: 6,
        rain: 0,
      })
      wheelWetCarries.push(ws.wetCarry)
      wheelMudCarries.push(ws.mudCarry)
    }
    {
      const enc = device.createCommandEncoder()
      trails.update(enc, [testX, 16, testZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }

    // Evaluate fresh wet print (step 0 at testX, testZ) and blood print (step 0 at testX, testZ + 20).
    const baseConc = [0.45, 0.44, 0.42]
    const wetFreshEval = await runEval(testX, testZ, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    let freshWetMax = 0, freshWetMinRough = 1, freshWetMinAlb = 1
    for (let i = 0; i < 64 * 64; i++) {
      const w = wetFreshEval.extra[i * 4 + 2]
      const r = wetFreshEval.albRough[i * 4 + 3]
      const a = wetFreshEval.albRough[i * 4]
      if (w > freshWetMax) freshWetMax = w
      if (r < freshWetMinRough) freshWetMinRough = r
      if (a < freshWetMinAlb) freshWetMinAlb = a
    }

    const bloodFreshEval = await runEval(testX, testZ + 20, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    let freshBloodRedRatio = 0
    for (let i = 0; i < 64 * 64; i++) {
      const r = bloodFreshEval.albRough[i * 4]
      const g = bloodFreshEval.albRough[i * 4 + 1]
      if (r > 0.02 && r / Math.max(g, 0.001) > freshBloodRedRatio) {
        freshBloodRedRatio = r / Math.max(g, 0.001)
      }
    }

    // Advance clock past wet dry time (26 s > TRAIL_WET_DRY_SEC = 24 s): wet print dries completely, blood still visible!
    trails.advanceClock(TRAIL_WET_DRY_SEC + 2.0)
    const wetDriedEval = await runEval(testX, testZ, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    let driedWetMax = 0, driedRoughDiff = 0
    for (let i = 0; i < 64 * 64; i++) {
      const w = wetDriedEval.extra[i * 4 + 2]
      const r = wetDriedEval.albRough[i * 4 + 3]
      if (w > driedWetMax) driedWetMax = w
      const d = Math.abs(r - 0.86)
      if (d > driedRoughDiff) driedRoughDiff = d
    }
    const bloodMidEval = await runEval(testX, testZ + 20, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    let midBloodRedRatio = 0
    for (let i = 0; i < 64 * 64; i++) {
      const r = bloodMidEval.albRough[i * 4]
      const g = bloodMidEval.albRough[i * 4 + 1]
      if (r > 0.02 && r / Math.max(g, 0.001) > midBloodRedRatio) {
        midBloodRedRatio = r / Math.max(g, 0.001)
      }
    }

    // Advance clock past full stain & indent fade (total > 80 s): everything decays cleanly back to exact baseline!
    trails.advanceClock(TRAIL_INDENT_FADE_SEC)
    const decayedBloodEval = await runEval(testX, testZ + 20, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    let maxDecayedAlbErr = 0, maxDecayedNormErr = 0
    for (let i = 0; i < 64 * 64; i++) {
      const er = Math.abs(decayedBloodEval.albRough[i * 4] - baseConc[0])
      const eg = Math.abs(decayedBloodEval.albRough[i * 4 + 1] - baseConc[1])
      const en = Math.abs(decayedBloodEval.normAo[i * 4]) + Math.abs(decayedBloodEval.normAo[i * 4 + 2])
      if (Math.max(er, eg) > maxDecayedAlbErr) maxDecayedAlbErr = Math.max(er, eg)
      if (en > maxDecayedNormErr) maxDecayedNormErr = en
    }

    // Regression detector (High #2): stamping a fresh wet-only print directly over an expired blood spot
    // must NOT resurrect the old blood stain (band-swept decay purge zeroes expired channels before new stamps).
    trails.stamp({
      x: testX,
      z: testZ + 20,
      halfWidth: 1.5,
      halfLength: 2.2,
      dirX: 1,
      dirZ: 0,
      shape: 'footL',
      indent: 0,
      wet: 0.9,
      mud: 0,
      blood: 0,
    })
    {
      const enc = device.createCommandEncoder()
      trails.update(enc, [testX, 16, testZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }
    const overlapEval = await runEval(testX, testZ + 20, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    let overlapMaxRedRatio = 0, overlapMaxWet = 0
    for (let i = 0; i < 64 * 64; i++) {
      const r = overlapEval.albRough[i * 4]
      const g = overlapEval.albRough[i * 4 + 1]
      const w = overlapEval.extra[i * 4 + 2]
      if (w > overlapMaxWet) overlapMaxWet = w
      if (r > 0.02 && r / Math.max(g, 0.001) > overlapMaxRedRatio) {
        overlapMaxRedRatio = r / Math.max(g, 0.001)
      }
    }

    // ── 3b. Neighbouring stamps keep their own lifetimes (#1668) ──
    // An old wet tire rut, then 12 s and a camera scroll later a new one laid edge to edge beside it (touching, not
    // overlapping). At 25 s the old one is past TRAIL_WET_DRY_SEC: none of it may read wet, its rim beside the new rut
    // included, while the new rut (13 s old) still does. The shader reads what the march reads (evalGroundTrail).
    trails.clear()
    const nbX = testX + 200, nbZ = testZ + 60
    const rut = (x, wet, indent = 0) => trails.stamp({ x, z: nbZ, halfWidth: 1.3, halfLength: 3.0, dirX: 0, dirZ: 1, shape: 'tire', indent, wet, mud: 0 })
    const tick = (eye = [nbX, 16, nbZ]) => { const enc = device.createCommandEncoder(); trails.update(enc, eye, 1 / 60); device.queue.submit([enc.finish()]) }
    rut(nbX, 0.9)
    tick()
    trails.advanceClock(12)
    tick([nbX + 30, 16, nbZ + 12]) // the camera scrolls 3 m: the toroidal window shifts
    rut(nbX + 2.7, 0.9)
    tick([nbX + 30, 16, nbZ + 12])
    // The rim test: x in [nbX - 4, nbX + 4] around the shared edge at nbX + 1.35; old rut covers x <= nbX + 1.3.
    const wetIn = (ev, keep, cx = nbX + 1.35) => {
      let m = 0
      for (let py = 8; py < 56; py++) for (let px = 0; px < 64; px++) if (keep(cx + (px + 0.5 - 32) * 0.125)) m = Math.max(m, ev.extra[(py * 64 + px) * 4 + 2])
      return m
    }
    const nbEarly = await runEval(nbX + 1.35, nbZ, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    const nbOldEarly = wetIn(nbEarly, (x) => x <= nbX + 1.2)
    trails.advanceClock(13)
    tick([nbX + 30, 16, nbZ + 12])
    const nbLate = await runEval(nbX + 1.35, nbZ, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    const nbOldLate = wetIn(nbLate, (x) => x <= nbX + 1.2)
    const nbOldCore = wetIn(nbLate, (x) => x <= nbX + 0.6)
    const nbNewLate = wetIn(nbLate, (x) => x >= nbX + 2.0)
    // Overlapping neighbour: a new rut laid 20 s later over the old one's edge re-ages the texels they share (the
    // retained approximation below), and the bilinear gather puts those beside the old rut's own wet texels. The
    // old rut's next texel inward (centre ov - 0.3125, not written by the new rut) must fade on its own clock: at
    // 22 s (wet fade 0.03, before the decay purge zeroes it at 24.5 s) pixels between it and the shared texel carry
    // only their bilinear share of the shared one. With one max timestamp over the four, the old texel read as fresh
    // as the new rut.
    trails.clear()
    const tpx = trails.cellsPerTexel
    const ov = (Math.floor((nbX + 0.8) / tpx) + 0.5) * tpx // first texel centre inside the new rut, at old-rut x ~0.8
    const ovX = ov - 0.8 // old rut centre; the new rut (centre ovX + 2.0) writes texels from ~ovX + 0.73
    const ovRut = (x, wet) => trails.stamp({ x, z: nbZ, halfWidth: 1.3, halfLength: 3.0, dirX: 0, dirZ: 1, shape: 'tire', indent: 0, wet, mud: 0 })
    ovRut(ovX, 0.9)
    tick()
    trails.advanceClock(20)
    tick()
    ovRut(ovX + 2.0, 0.9)
    tick()
    trails.advanceClock(2) // old: 22 s, nearly dry; new: 2 s
    tick()
    const ovEval = await runEval(ov, nbZ, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
    // Pixels whose gather spans the old texel (ov - tpx) and the shared one (ov), nearer the old: bilinear share of
    // the shared texel below a half.
    const ovBand = wetIn(ovEval, (x) => x > ov - tpx + 0.01 && x < ov - tpx * 0.5, ov)
    const ovShared = wetIn(ovEval, (x) => x > ov + 0.05 && x < ov + 0.3, ov)
    const ovCore = wetIn(ovEval, (x) => x < ov - tpx - 0.15, ov)
    // Same-texel overlap (the retained approximation, measured): an old sand indent, a wet-only print over it 30 s
    // later. The shared timestamp re-ages the old indent under the new print; report how long it outlives 75 s.
    trails.clear()
    rut(nbX, 0, 0.95)
    tick()
    trails.advanceClock(30)
    rut(nbX, 0.9, 0)
    tick()
    let overlapIndentLast = 0
    for (let t = 30; t <= 120; t += 5) {
      const ev = await runEval(nbX, nbZ, 4, 0, [0.68, 0.58, 0.38], 0.88, [0, -1, 0], 24)
      let minAo = 1
      for (let i = 0; i < 64 * 64; i++) minAo = Math.min(minAo, ev.normAo[i * 4 + 3])
      if (minAo < 0.99) overlapIndentLast = t
      trails.advanceClock(5)
      tick()
    }
    // Adjacent soft-ground indents (#1668): a fresh sand rut overlapping the edge of a 74 s old one (nearly expired,
    // before the 75.5 s purge zeroes its raw height) must keep the same inward wall normal on its shared edge as a
    // lone fresh rut. Sampling raw neighbour heights and multiplying by the fresh pixel's fade flattens the shared wall.
    const sandBase = [0.68, 0.58, 0.38]
    const wallPeakNx = (ev, cx) => {
      let m = 0
      for (let py = 12; py < 52; py++) {
        for (let px = 0; px < 64; px++) {
          const x = cx + (px + 0.5 - 32) * 0.125
          if (x >= nbX + 0.7 && x <= nbX + 1.35) m = Math.max(m, ev.normAo[(py * 64 + px) * 4])
        }
      }
      return m
    }
    trails.clear()
    rut(nbX + 2.1, 0, 0.95)
    tick()
    trails.advanceClock(2)
    tick()
    const soloSandEval = await runEval(nbX + 1.0, nbZ, 4, 0, sandBase, 0.88, [0, -1, 0], 24)
    const soloWallNx = wallPeakNx(soloSandEval, nbX + 1.0)

    trails.clear()
    rut(nbX, 0, 0.95)
    tick()
    trails.advanceClock(72)
    tick()
    rut(nbX + 2.1, 0, 0.95)
    tick()
    trails.advanceClock(2) // old: 74 s (raw r still ~0.95, indentF ~0.003); new: 2 s (indentF = 1.0)
    tick()
    const adjSandEval = await runEval(nbX + 1.0, nbZ, 4, 0, sandBase, 0.88, [0, -1, 0], 24)
    const adjWallNx = wallPeakNx(adjSandEval, nbX + 1.0)
    const neighbours = { nbOldEarly, ovBand, ovShared, ovCore, nbOldLate, nbOldCore, nbNewLate, overlapIndentLast, soloWallNx, adjWallNx }

    // ── 4. Mobile / Low half-resolution preset (1024 x 1024 = 6.25 cm/texel) ──
    const lowChanged = trails.setResolution(GROUND_TRAIL_LOW_DIM)
    const lowDim = trails.dim
    const lowCellsPerTexel = trails.cellsPerTexel
    {
      const enc = device.createCommandEncoder()
      trails.update(enc, [testX, 16, testZ], 1 / 60)
      device.queue.submit([enc.finish()])
    }
    // ── 5. Paced GPU cost benchmark (active frame: 24 stamps + toroidal 1-texel camera shift) ──
    const paceTarget = offscreen(gpu, [64, 64])
    let stepIdx = 0
    const measureStamps = () => pace(gpu, paceTarget, (enc) => {
      stepIdx++
      const ex = testX + stepIdx * 0.4
      for (let k = 0; k < 24; k++) {
        trails.stamp({
          x: ex + (k - 12) * 3.5,
          z: testZ + ((k & 3) - 1.5) * 4.0,
          halfWidth: 0.85,
          halfLength: 1.75,
          dirX: 1,
          dirZ: 0,
          shape: (k & 1) ? 'footR' : 'tire',
          indent: 0.8,
          wet: 0.6,
          mud: 0.3,
        })
      }
      trails.update(enc, [ex, 16, testZ], 1 / 60)
    }, 120)
    // Same mark, angle and lighting at both resolutions, read back through the scene evaluator.
    const mark = async () => {
      trails.clear()
      tick()
      rut(nbX, 0.9)
      tick()
      const ev = await runEval(nbX, nbZ, 7, 0, baseConc, 0.86, [0, -1, 0], 24)
      return wetIn(ev, () => true, nbX)
    }
    const lowWet = await mark()
    const lowMs = (await measureStamps()).ms
    trails.setResolution(GROUND_TRAIL_HIGH_DIM)
    const highWet = await mark()
    stepIdx = 0
    const activePassMs = (await measureStamps()).ms
    paceTarget.destroy()

    // ── 6. Full march-shade.ts WGSL compile + bind group layout check within <= 16 sampled textures/stage ──
    const miniWorld = new World(device, { grid: [4, 4, 4], levels: 1, poolWords: 4096, workers: 0, merge: (e) => e[0] })
    const miniMarch = await marcher(device, gpu.sceneFormat, miniWorld, gpu.canF16, false, [320, 200])
    miniMarch.setExternalPasses({ groundTrails: trails })
    await miniMarch.checkShaders()
    const marchShadeCompiled = true
    miniMarch.destroy?.()
    miniWorld.destroy?.()

    const gpuFaults = [...gpu.faults]
    const sampledTexLimit = device.limits.maxSampledTexturesPerShaderStage
    outTex0.destroy()
    outTex1.destroy()
    outTex2.destroy()
    shadeExtraBuf.destroy()
    evalUBuf.destroy()
    trails.destroy()

    return {
      sampledTexLimit,
      marchShadeCompiled,
      desktopDim,
      desktopCellsPerTexel,
      lowChanged, lowWet, highWet, lowMs,
      lowDim,
      lowCellsPerTexel,
      idleRan,
      idleSkippedDelta: afterIdleStats.skippedIdleFrames - beforeIdleSkipped,
      seamCheck,
      oldCleared: Array.from(oldCleared),
      keptSample: Array.from(keptSample),
      sand: { maxPosNx, maxNegNx, minSandAlbR, cornerSandAlbR, minSandAo, cornerSandAo },
      snow: { snowUntouchedMean, snowInsideMean, untouchedSparkleCount, insideSparkleCount },
      wetCarries,
      bloodCarries,
      wheelWetCarries,
      wheelMudCarries,
      freshWet: { freshWetMax, freshWetMinRough, freshWetMinAlb },
      driedWet: { driedWetMax, driedRoughDiff },
      blood: { freshBloodRedRatio, midBloodRedRatio, maxDecayedAlbErr, maxDecayedNormErr, overlapMaxRedRatio, overlapMaxWet },
      activePassMs,
      gpuFaults,
      neighbours,
    }
  })

  console.log('ground-trails GPU probe:', JSON.stringify({
    sampledTexLimit: result.sampledTexLimit,
    desktop: `${result.desktopDim} (${(result.desktopCellsPerTexel * 10).toFixed(2)} cm/texel)`,
    low: `${result.lowDim} (${(result.lowCellsPerTexel * 10).toFixed(2)} cm/texel)`,
    activePassMs: Number(result.activePassMs.toFixed(4)),
    sandNormals: { posNx: Number(result.sand.maxPosNx.toFixed(3)), negNx: Number(result.sand.maxNegNx.toFixed(3)) },
    snowSparkle: { untouched: Number(result.snow.snowUntouchedMean.toFixed(4)), inside: Number(result.snow.snowInsideMean.toFixed(4)) },
  }))

  check(result.gpuFaults.length === 0, `zero WebGPU faults (${result.gpuFaults.join('; ')})`)
  check(result.lowWet > 0 && result.highWet > 0 && result.lowMs > 0,
    `wet rut visible on both trail grids (peak wetness ${result.lowWet.toFixed(3)} low / ${result.highWet.toFixed(3)} high, low active cost ${result.lowMs.toFixed(4)} ms/frame)`)
  check(result.marchShadeCompiled === true, `full march-shade.ts compiles cleanly with groundTrails bound within <= 16 sampled textures/stage (adapter limit=${result.sampledTexLimit})`)
  check(
    result.desktopDim === 2048 && Math.abs(result.desktopCellsPerTexel - 0.3125) < 1e-6,
    `desktop trail resolution is 2048x2048 at 3.125 cm/texel (${result.desktopDim}, ${(result.desktopCellsPerTexel * 10).toFixed(3)} cm)`,
  )
  check(
    result.lowChanged && result.lowDim === 1024 && Math.abs(result.lowCellsPerTexel - 0.625) < 1e-6,
    `Mobile/Low preset halves trail resolution to 1024x1024 at 6.25 cm/texel (${result.lowDim}, ${(result.lowCellsPerTexel * 10).toFixed(3)} cm)`,
  )
  check(
    result.idleRan === false && result.idleSkippedDelta >= 1,
    `idle frame with no movement/stamps skips GPU pass completely (idleRan=${result.idleRan}, skippedDelta=${result.idleSkippedDelta})`,
  )
  check(
    result.seamCheck.tlIndent > 0.2 && result.seamCheck.trIndent > 0.2 && result.seamCheck.blIndent > 0.2 && result.seamCheck.brIndent > 0.2,
    `toroidal seam-straddling stamp renders continuously across all 4 wrap corners (${JSON.stringify(result.seamCheck)})`,
  )
  check(
    result.oldCleared[0] === 0 && result.oldCleared[1] === 0 && result.oldCleared[2] === 0 && result.oldCleared[3] === 0,
    `>64 m travel clears scrolled-out toroidal texels cleanly to zero (${result.oldCleared.map((v) => v.toFixed(3)).join(', ')})`,
  )
  check(
    result.keptSample[0] > 0.5 && result.keptSample[1] > 0.4 && result.keptSample[2] > 0.25 && result.keptSample[3] > 0.5,
    `stamp dropped during >64 m travel survives at exact world-locked texel (${result.keptSample.map((v) => v.toFixed(3)).join(', ')})`,
  )
  check(
    result.sand.maxPosNx > 0.18 && result.sand.maxNegNx < -0.18,
    `sand footprint derives opposing inward finite-difference wall normals (+X=${result.sand.maxPosNx.toFixed(3)}, -X=${result.sand.maxNegNx.toFixed(3)})`,
  )
  check(
    result.sand.minSandAlbR < result.sand.cornerSandAlbR * 0.85 && result.sand.minSandAo < result.sand.cornerSandAo - 0.12,
    `sand footprint applies depth darkening & cavity AO (albR ${result.sand.minSandAlbR.toFixed(3)} < ${result.sand.cornerSandAlbR.toFixed(3)}, ao ${result.sand.minSandAo.toFixed(3)})`,
  )
  check(
    result.snow.untouchedSparkleCount > 500 && result.snow.insideSparkleCount > 40 && result.snow.snowUntouchedMean > 0.005 && result.snow.snowInsideMean < result.snow.snowUntouchedMean * 0.15,
    `snow sparkle glints on untouched snow (${result.snow.snowUntouchedMean.toFixed(4)}) and suppresses inside compressed prints (${result.snow.snowInsideMean.toFixed(4)})`,
  )
  const monotonicFade = (arr) => arr.length >= 4 && arr[0] > arr[1] && arr[1] > arr[2] && arr[2] > arr[arr.length - 1]
  check(monotonicFade(result.wetCarries), `wet sidewalk prints fade step-by-step (${result.wetCarries.map((v) => v.toFixed(2)).join(' -> ')})`)
  check(monotonicFade(result.bloodCarries), `blood combat prints fade step-by-step (${result.bloodCarries.map((v) => v.toFixed(2)).join(' -> ')})`)
  check(
    monotonicFade(result.wheelWetCarries) && monotonicFade(result.wheelMudCarries),
    `vehicle wheel tracks exiting wet mud fade over distance (wet: ${result.wheelWetCarries.map((v) => v.toFixed(2)).join('->')}, mud: ${result.wheelMudCarries.map((v) => v.toFixed(2)).join('->')})`,
  )
  check(
    result.freshWet.freshWetMax > 0.45 && result.freshWet.freshWetMinRough < 0.45 && result.freshWet.freshWetMinAlb < 0.40,
    `fresh wet sidewalk print darkens concrete and drops roughness for wet sheen (wet=${result.freshWet.freshWetMax.toFixed(2)}, rough=${result.freshWet.freshWetMinRough.toFixed(2)})`,
  )
  check(
    result.driedWet.driedWetMax < 0.005 && result.driedWet.driedRoughDiff < 0.01,
    `wet print dries completely back to baseline past 24s (wet=${result.driedWet.driedWetMax.toFixed(4)}, roughDiff=${result.driedWet.driedRoughDiff.toFixed(4)})`,
  )
  check(
    result.blood.freshBloodRedRatio > 2.2 && result.blood.midBloodRedRatio > 1.4,
    `combat blood print renders crimson and persists past water dry time (fresh R/G=${result.blood.freshBloodRedRatio.toFixed(1)}, mid R/G=${result.blood.midBloodRedRatio.toFixed(1)})`,
  )
  check(
    result.blood.maxDecayedAlbErr < 0.005 && result.blood.maxDecayedNormErr < 0.005,
    `all prints decay completely back to exact baseline past full lifetime (albErr=${result.blood.maxDecayedAlbErr.toFixed(4)}, normErr=${result.blood.maxDecayedNormErr.toFixed(4)})`,
  )
  check(
    result.blood.overlapMaxWet > 0.45 && result.blood.overlapMaxRedRatio < 1.15,
    `new wet print over expired blood does not resurrect old blood stain (wet=${result.blood.overlapMaxWet.toFixed(2)}, max R/G=${result.blood.overlapMaxRedRatio.toFixed(2)})`,
  )
  {
    const n = result.neighbours
    console.log('neighbour lifetimes (#1668):', JSON.stringify(n))
    check(n.ovShared > 0.15 && n.ovCore <= 0.05 && n.ovBand < 0.5 * n.ovShared,
      `an old rut overlapped by a newer one fades on its own clock up to the shared texels (old at 22 s: core ${n.ovCore.toFixed(3)}, band beside the shared texel ${n.ovBand.toFixed(3)} < half of shared ${n.ovShared.toFixed(3)})`)
    check(n.nbOldEarly > 0.3 && n.nbOldLate <= 0.01 && n.nbNewLate > 0.3,
      `an old rut dries on schedule beside a newer one laid edge to edge after a camera scroll (old at 12 s ${n.nbOldEarly.toFixed(2)}, old at 25 s ${n.nbOldLate.toFixed(3)} incl. rim, core ${n.nbOldCore.toFixed(3)}, new at 13 s ${n.nbNewLate.toFixed(2)})`)
    // The shared-timestamp approximation under one texel: bounded by the newer stamp (30 s later), never longer.
    check(n.overlapIndentLast >= 70 && n.overlapIndentLast <= 75 + 30 + 5,
      `same-texel overlap: an old indent under a wet-only print 30 s newer last shows at ${n.overlapIndentLast} s (own lifetime 75 s, bound 75 + 30 s)`)
    check(n.soloWallNx > 0.25 && Math.abs(n.adjWallNx - n.soloWallNx) < 0.06,
      `fresh sand rut keeps its inward wall normal beside a 74 s old neighbour (solo +X=${n.soloWallNx.toFixed(3)}, beside old +X=${n.adjWallNx.toFixed(3)})`)
  }
  check(
    result.activePassMs <= 0.25,
    `active ground-trail stamp + strip-clear GPU cost <= 0.25 ms/frame (measured ${result.activePassMs.toFixed(4)} ms/frame)`,
  )

} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('ground-trails')
}
