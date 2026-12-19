// Automated GPU verification for camera-wrapped toroidal ambient-life volumes (#1558):
//   1. Zero CPU/GPU per-frame allocations after warmup (0 createBuffer/createTexture/createBindGroup, 1 writeBuffer/frame).
//   2. Sunlit vs shaded dust-mote brightness contrast via real `Globals` + `sunMap` (`SUNLIT`) binding.
//   3. Night-only streetlamp moth activation (0 moths in daylight, warm orbiting moths around `LocalLights` streetlamps at night).
//   4. Micro wildlife (2-triangle wing flap), coastal seagulls, wind-blown leaves, manhole steam, TAA reactive mask,
//      reversed-Z opaque depth occlusion, worldRate pause, and tier scaling (`ultra > high > med > min >= phone`).
//   5. GPU frame time within the <= 0.2 ms Desktop High budget (measured via WebGPU `timestamp-query` + paced batch).
//
//   node engine/test/ambient-air.mjs [--cpu]
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { has, start } from './kit.mjs'
import { AMBIENT_AIR_WGSL } from '../page/ambient-air.ts'

/** Pure-CPU verification of moth warm-light selection and rain suppression (#2096). */
function runCpuChecks() {
  const cpuFailures = []
  const cpuCheck = (ok, what) => {
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
    if (!ok) cpuFailures.push(what)
  }
  console.log('\n0. CPU ambient-air moth predicate & rain gate checks (#2096):')

  const warmMatch = AMBIENT_AIR_WGSL.match(/let\s+isWarmStatic\s*=\s*([^;]+);/)
  cpuCheck(Boolean(warmMatch), 'AMBIENT_AIR_WGSL declares isWarmStatic predicate')
  if (warmMatch) {
    const evalWarmStatic = new Function(
      'l',
      `return Boolean(${warmMatch[1]});`,
    )
    const makePoint = (r, g, b, range = 125) => ({
      dirCone: { x: 0, y: -1, z: 0, w: -2.0 },
      posRange: { x: 0, y: 0, z: 0, w: 1 / (range * range) },
      colSpot: { r, g, b, w: 1 },
    })
    const boostCyan = makePoint(0.16 * 5, 0.74 * 5, 1.0 * 5, 125)
    const reverseCool = makePoint(0.92 * 3.6, 0.96 * 3.6, 1.0 * 3.6, 150)
    const headlightWhite = makePoint(1.0 * 5.8, 0.93 * 5.8, 0.82 * 5.8, 380)
    const hazardAmber = makePoint(1.0 * 1.25, 0.28 * 1.25, 0.01 * 1.25, 105)
    const warmAmberLamp = makePoint(1.0 * 3.0, 0.65 * 3.0, 0.25 * 3.0, 140)
    const warmSodiumLamp = makePoint(3.8, 2.2, 0.85, 215)

    cpuCheck(!evalWarmStatic(boostCyan), 'isWarmStatic rejects cyan nitrous boost point light (0.16, 0.74, 1.0)')
    cpuCheck(!evalWarmStatic(reverseCool), 'isWarmStatic rejects cool-white reverse light (0.92, 0.96, 1.0)')
    cpuCheck(!evalWarmStatic(headlightWhite), 'isWarmStatic rejects warm-white headlight colour (1.0, 0.93, 0.82)')
    cpuCheck(!evalWarmStatic(hazardAmber), 'isWarmStatic rejects amber hazard blinker (1.0, 0.28, 0.01)')
    cpuCheck(evalWarmStatic(warmAmberLamp), 'isWarmStatic accepts warm amber static lamp (1.0, 0.65, 0.25)')
    cpuCheck(evalWarmStatic(warmSodiumLamp), 'isWarmStatic accepts warm sodium static lamp (3.8, 2.2, 0.85)')
  }

  const gateMatch = AMBIENT_AIR_WGSL.match(/let\s+nightGate\s*=\s*smoothstep\([^)]+\)\s*\*\s*\(1\.0\s*-\s*smoothstep\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*rain\s*\)\)\s*;/)
  cpuCheck(Boolean(gateMatch), 'AMBIENT_AIR_WGSL declares moth rain smoothstep gate')
  if (gateMatch) {
    const edge0 = Number(gateMatch[1])
    const edge1 = Number(gateMatch[2])
    const smoothstep = (a, b, x) => {
      const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
      return t * t * (3 - 2 * t)
    }
    const rainGate = (r) => 1 - smoothstep(edge0, edge1, r)
    cpuCheck(
      rainGate(0.0) === 1 && rainGate(0.5) === 0 && rainGate(0.85) === 0 && edge1 <= 0.50,
      `moth rain gate reaches 0 by rain >= 0.5 (edges=[${edge0}, ${edge1}], gate(0)=${rainGate(0).toFixed(2)}, gate(0.5)=${rainGate(0.5).toFixed(3)})`,
    )
  }

  const src = readFileSync(fileURLToPath(new URL('../page/ambient-air.ts', import.meta.url)), 'utf8')
  const cpuRainMatch = src.match(/const\s+lampSlots\s*=[^\n]*rain\s*<\s*([0-9.]+)/)
  cpuCheck(
    Boolean(cpuRainMatch) && Number(cpuRainMatch[1]) <= 0.50,
    `CPU lampSlots rain cutoff skips moth draws by rain >= 0.5 (rain < ${cpuRainMatch?.[1] ?? 'missing'})`,
  )

  return cpuFailures
}

const cpuFailures = runCpuChecks()
if (has('cpu')) {
  console.log(`\nambient-air --cpu: ${cpuFailures.length ? `FAIL (${cpuFailures.length})\n  - ${cpuFailures.join('\n  - ')}` : 'PASS'}`)
  process.exit(cpuFailures.length ? 1 : 0)
}
if (cpuFailures.length) {
  console.error(`CPU ambient-air checks failed:\n  - ${cpuFailures.join('\n  - ')}`)
  process.exit(1)
}

const { url, page: open, check, finish } = await start()

try {
  const page = await open()
  const harnessUrl = `${url}/ambient-air-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Ambient Air GPU Verification</title>',
  }))
  await page.goto(harnessUrl, { waitUntil: 'domcontentloaded' })

  const res = await page.evaluate(async () => {
    const [
      { openGpu, camera, depthFor, NEAR, readMappedTimestampBuffer },
      { createAmbientAir, ambientAirBudgetFor },
      { GLOBALS_BYTES, MAX_LEVELS },
      { LIGHTS_BYTES, MAX_LOCAL_LIGHTS },
      { SUN_SIDE },
      { REACTIVE_FORMAT },
    ] = await Promise.all([
      import('/probe/gpu.ts'),
      import('/page/ambient-air.ts'),
      import('/page/march.ts'),
      import('/page/lights.ts'),
      import('/page/sun.ts'),
      import('/page/taa.ts'),
    ])

    const gpu = await openGpu()
    const { device, faults } = gpu
    device.pushErrorScope('validation')

    const W = 512, H = 256
    const colorTex = device.createTexture({
      label: 'aa-test-color',
      size: [W, H],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const colorView = colorTex.createView()
    const depthTex = depthFor(device, [W, H])
    const depthView = depthTex.createView()
    const reactTex = device.createTexture({
      label: 'aa-test-reactive',
      size: [W, H],
      format: REACTIVE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const reactView = reactTex.createView()

    const target = {
      texture: colorTex,
      color: colorView,
      depth: depthView,
      depthTexture: depthTex,
      size: [W, H],
      allocSize: [W, H],
      format: 'rgba8unorm',
    }

    const readRgba8 = async (tex, width, height) => {
      const bpr = Math.ceil((width * 4) / 256) * 256
      const buf = device.createBuffer({
        size: bpr * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: height }, [width, height])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const mapped = new Uint8Array(buf.getMappedRange())
      const out = new Uint8Array(width * height * 4)
      for (let y = 0; y < height; y++) {
        out.set(mapped.subarray(y * bpr, y * bpr + width * 4), y * width * 4)
      }
      buf.unmap()
      buf.destroy()
      return out
    }

    const readR8 = async (tex, width, height) => {
      const bpr = Math.ceil(width / 256) * 256
      const buf = device.createBuffer({
        size: bpr * height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      })
      const enc = device.createCommandEncoder()
      enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: bpr, rowsPerImage: height }, [width, height])
      device.queue.submit([enc.finish()])
      await buf.mapAsync(GPUMapMode.READ)
      const mapped = new Uint8Array(buf.getMappedRange())
      const out = new Uint8Array(width * height)
      for (let y = 0; y < height; y++) {
        out.set(mapped.subarray(y * bpr, y * bpr + width), y * width)
      }
      buf.unmap()
      buf.destroy()
      return out
    }

    const clearTargets = (enc, depthClear = 0.0) => {
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: reactView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
        depthStencilAttachment: {
          view: depthView,
          depthLoadOp: 'clear',
          depthClearValue: depthClear,
          depthStoreOp: 'store',
        },
      })
      rp.end()
    }

    // Build a real Globals + SunMap at SF-scale coordinates (~667k cells) with a non-zero 64-cell anchor,
    // exercising the anchor-relative Globals, sunMap, LocalLights, and f64-wrapped toroidal paths end-to-end.
    // Left half of view (x < eye.x) is 100% sunlit and right half (x >= eye.x) is deeply shadowed.
    const SF_EYE = [522505.25, 236.5, 667326.75]
    const SF_ANC = [Math.floor(SF_EYE[0] / 64) * 64, Math.floor(SF_EYE[1] / 64) * 64, Math.floor(SF_EYE[2] / 64) * 64]
    const REL_EYE = [SF_EYE[0] - SF_ANC[0], SF_EYE[1] - SF_ANC[1], SF_EYE[2] - SF_ANC[2]]

    const globalsBuf = device.createBuffer({
      label: 'aa-test-globals',
      size: GLOBALS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    const gBuf = new ArrayBuffer(GLOBALS_BYTES)
    const gF32 = new Float32Array(gBuf)
    const gU32 = new Uint32Array(gBuf)

    // Camera at SF_EYE looking downward (-39 deg, top of 68 deg FOV is -5 deg below eye.y) so high-altitude seagulls
    // (birdAnchorY >= eye.y + 28) stay strictly above the frustum and Test 1 isolates sunlit vs shaded dust motes cleanly.
    const camDay = camera(SF_EYE, [SF_EYE[0], SF_EYE[1] - 130, SF_EYE[2] - 100], 68)
    // Globals layout (march.ts):
    // 0..3: eye (anchor-rel), tanHalf | 4..7: right, aspect | 8..11: up, time | 12..15: forward, levels
    // 16..19: sun, flags | 20..23: res(2), most, sea (-ancY) | 24..27: pixel, detail, day, low
    // 28..31: sunU, sunFar (dot(anc, sun)) | 32..35: sunV, sunMaps
    // 36..36+MAX_LEVELS*20: level[L] (20 f32 each: boxMin, scale, boxSize, roof, wrap(3), pad1, cells(3), pad2, roofs(4))
    // 36+MAX_LEVELS*20..36+MAX_LEVELS*32: sunLevel[L] (12 f32 each: base(2), pad(2), drawn0(4), drawn1(4))
    // s = 36 + MAX_LEVELS*32 + 32: starts(+0), air(+4), fog(+8, fog.w = ancX), fogTint(+12, fogTint.a = ancZ)
    gF32[0] = REL_EYE[0]; gF32[1] = REL_EYE[1]; gF32[2] = REL_EYE[2]; gF32[3] = camDay.tanHalf
    gF32[4] = camDay.right[0]; gF32[5] = camDay.right[1]; gF32[6] = camDay.right[2]; gF32[7] = W / H
    gF32[8] = camDay.up[0]; gF32[9] = camDay.up[1]; gF32[10] = camDay.up[2]; gF32[11] = 1
    gF32[12] = camDay.forward[0]; gF32[13] = camDay.forward[1]; gF32[14] = camDay.forward[2]; gU32[15] = 1
    // Overhead sun along +Y, sunU = +X, sunV = +Z -> u = q.x, v = q.z.
    gF32[16] = 0; gF32[17] = 1; gF32[18] = 0; gU32[19] = 1
    gF32[20] = W; gF32[21] = H; gU32[22] = 0; gF32[23] = -SF_ANC[1]
    gF32[24] = 1; gF32[25] = 1; gF32[26] = 1; gF32[27] = 0
    gF32[28] = 1; gF32[29] = 0; gF32[30] = 0; gF32[31] = SF_ANC[1]
    gF32[32] = 0; gF32[33] = 0; gF32[34] = 1; gU32[35] = 1
    // level[0].scale = 1.0 (texel = 1 cell)
    gF32[36 + 3] = 1.0
    // sunLevel[0]: center shadow boundary at REL_EYE.xz so x < eye.x is sunlit and x >= eye.x is shadowed.
    const sl0 = 36 + MAX_LEVELS * 20
    gF32[sl0 + 0] = -REL_EYE[0]; gF32[sl0 + 1] = -REL_EYE[2]
    for (let k = 4; k < 12; k++) gU32[sl0 + k] = 0xffffffff
    // Anchor XZ in g.fog.w and g.fogTint.a (matching march.ts tell()).
    const sOff = (144 + MAX_LEVELS * 128 + 128) / 4
    gF32[sOff + 11] = SF_ANC[0]
    gF32[sOff + 15] = SF_ANC[2]
    device.queue.writeBuffer(globalsBuf, 0, gBuf)

    // Populate sunMap (r32float, SUN_SIDE x SUN_SIDE x 1):
    // For x in [-SUN_SIDE/2, 0), wrapped tx = (x + SUN_SIDE) & (SUN_SIDE - 1) is in [SUN_SIDE/2, SUN_SIDE-1] -> blocker = 0 (sunlit!).
    // For x in [0, SUN_SIDE/2), wrapped tx is in [0, SUN_SIDE/2 - 1] -> blocker = 5000 (deep shadow!).
    const sunTex = device.createTexture({
      label: 'aa-test-sunmap',
      size: [SUN_SIDE, SUN_SIDE, 1],
      format: 'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    })
    const sunData = new Float32Array(SUN_SIDE * SUN_SIDE)
    const halfSide = SUN_SIDE >> 1
    for (let y = 0; y < SUN_SIDE; y++) {
      const row = y * SUN_SIDE
      for (let x = 0; x < SUN_SIDE; x++) {
        sunData[row + x] = x >= halfSide ? 0.0 : 5000.0
      }
    }
    device.queue.writeTexture(
      { texture: sunTex },
      sunData,
      { bytesPerRow: SUN_SIDE * 4, rowsPerImage: SUN_SIDE },
      [SUN_SIDE, SUN_SIDE, 1],
    )
    const sunView = sunTex.createView({ dimension: '2d-array' })

    // Build a real LocalLights uniform buffer with 1 warm streetlamp directly ahead of REL_EYE in anchor-relative coords.
    const lightsBuf = device.createBuffer({
      label: 'aa-test-lights',
      size: LIGHTS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    const lBuf = new ArrayBuffer(LIGHTS_BYTES)
    const lF32 = new Float32Array(lBuf)
    const lU32 = new Uint32Array(lBuf)
    // Header: grid (0..3), info (4..7)
    lF32[0] = -256; lF32[1] = -256; lF32[2] = 1 / 64; lF32[3] = 0
    lU32[4] = 1 // 1 active streetlamp
    lU32[5] = 2 // high quality
    lU32[6] = 0
    lU32[7] = 0
    // Mark all 64 spatial tiles with bit 0
    for (let i = 8; i < 8 + 128; i += 2) lU32[i] = 1
    // item[0] starts at float offset 8 + 128 = 136 (anchor-relative coordinates)
    const item0 = 8 + 128
    lF32[item0 + 0] = REL_EYE[0]; lF32[item0 + 1] = REL_EYE[1] + 2; lF32[item0 + 2] = REL_EYE[2] - 45; lF32[item0 + 3] = 1 / (215 * 215)
    lF32[item0 + 4] = 0; lF32[item0 + 5] = -1; lF32[item0 + 6] = 0; lF32[item0 + 7] = -0.05 // streetlamp cone
    lF32[item0 + 8] = 3.8; lF32[item0 + 9] = 2.2; lF32[item0 + 10] = 0.85; lF32[item0 + 11] = 1 / (0.58 - (-0.05))
    lF32[item0 + 12] = 1 / (82 * 82); lF32[item0 + 13] = 0; lF32[item0 + 14] = 0; lF32[item0 + 15] = 1
    device.queue.writeBuffer(lightsBuf, 0, lBuf)

    const air = await createAmbientAir(device, 'rgba8unorm', { defer: false })

    const worldBindings = {
      globals: globalsBuf,
      sunMap: sunView,
      localLights: lightsBuf,
      hasSunMap: true,
      hasLocalLights: true,
      activeLightCount: 1,
    }

    // ── Test 1: Sunlit vs Shaded Dust-Mote Brightness Contrast ──
    // Set eye high above ground (groundY = -400) so only dust motes & sky birds are active; look level so birds are above FOV -> isolates sunlit dust motes cleanly!
    const dayParams = {
      view: camDay,
      target,
      dt: 0.016,
      worldRate: 1,
      day: 1.0,
      sunDir: [0, 1, 0],
      sunDirect: 1.0,
      sunColor: [1.6, 1.45, 1.15],
      fillColor: [0.35, 0.42, 0.55],
      rain: 0,
      cloud: 0,
      fog: 0,
      tier: 'ultra',
      phone: false,
      groundY: -400, // suppresses insects/leaves/steam cleanly so dust shadow contrast is isolated
      seaY: -500,
      coastalWeight: 1,
      ndcJitter: [0, 0],
      worldBindings,
    }
    const enc1 = device.createCommandEncoder()
    clearTargets(enc1, 0.0)
    air.draw(enc1, dayParams, { reactiveView: reactView, reactiveLoadOp: 'load' })
    device.queue.submit([enc1.finish()])
    const dayStats = {
      moths: air.stats().counts.moths,
      dust: air.stats().counts.dust,
      duskNight: air.stats().duskNightWeight,
    }
    const dayPx = await readRgba8(colorTex, W, H)
    const dayReact = await readR8(reactTex, W, H)
    let sunlitSum = 0, sunlitLitPx = 0, sunlitR = 0, sunlitB = 0
    let shadedSum = 0, shadedLitPx = 0
    let reactNonZero = 0
    const seam = 20
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        const r = dayPx[i], g = dayPx[i + 1], b = dayPx[i + 2], a = dayPx[i + 3]
        const lum = r + g + b
        if (dayReact[y * W + x] > 0) reactNonZero++
        if (x < (W >> 1) - seam) {
          sunlitSum += lum
          if (a > 2 && lum > 2) { sunlitLitPx++; sunlitR += r; sunlitB += b }
        } else if (x > (W >> 1) + seam) {
          shadedSum += lum
          if (a > 2 && lum > 2) shadedLitPx++
        }
      }
    }
    const shadowContrastRatio = shadedSum > 0 ? sunlitSum / shadedSum : (sunlitSum > 0 ? Infinity : 0)

    // ── Test 2: Night-Only Streetlamp Moth Activation & Animation (at SF-scale coords) ──
    const camNight = camera(SF_EYE, [SF_EYE[0], SF_EYE[1], SF_EYE[2] - 100], 68)
    const nightParams = {
      ...dayParams,
      view: camNight,
      dt: 0.016,
      day: 0.0,
      sunDir: [0, -0.5, 0.866],
      sunDirect: 0.0,
      sunColor: [0.04, 0.06, 0.12],
      fillColor: [0.06, 0.08, 0.14],
      groundY: -400, // suppresses leaves/steam so lamp moths are isolated cleanly
      seaY: -500,
    }
    const enc2 = device.createCommandEncoder()
    clearTargets(enc2, 0.0)
    air.draw(enc2, nightParams, { reactiveView: reactView, reactiveLoadOp: 'load' })
    device.queue.submit([enc2.finish()])
    const nightStats = {
      dust: air.stats().counts.dust,
      moths: air.stats().counts.moths,
      insects: air.stats().counts.insects,
      birds: air.stats().counts.birds,
      duskNight: air.stats().duskNightWeight,
    }
    const nightPx0 = await readRgba8(colorTex, W, H)

    // Advance clock 0.20 s and re-render to verify orbital wing-flap animation.
    const enc2b = device.createCommandEncoder()
    clearTargets(enc2b, 0.0)
    air.draw(enc2b, { ...nightParams, dt: 0.1 }, { reactiveView: reactView, reactiveLoadOp: 'load' })
    device.queue.submit([enc2b.finish()])
    const nightPx1 = await readRgba8(colorTex, W, H)

    let mothCenterPx = 0, mothCenterR = 0, mothCenterB = 0, mothEdgePx = 0, mothAnimDiff = 0
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        const r = nightPx0[i], g = nightPx0[i + 1], b = nightPx0[i + 2], a = nightPx0[i + 3]
        const dx = Math.abs(x - (W >> 1))
        const dy = Math.abs(y - (H >> 1))
        if (a > 4 && r + g + b > 6) {
          if (dx < 110 && dy < 95) { mothCenterPx++; mothCenterR += r; mothCenterB += b }
          else if (dx > 180) mothEdgePx++
        }
        if (Math.abs(nightPx0[i] - nightPx1[i]) + Math.abs(nightPx0[i + 3] - nightPx1[i + 3]) > 4) mothAnimDiff++
      }
    }

    // ── Test 3: All Daytime Street + Sky Classes (Insects, Birds, Wind Leaves, Manhole Steam) + Depth Occlusion ──
    const streetView = camera(SF_EYE, [SF_EYE[0], SF_EYE[1] + 6, SF_EYE[2] - 100], 70)
    const streetParams = {
      ...dayParams,
      view: streetView,
      dt: 0.032,
      groundY: SF_EYE[1] - 17, // 1.7 m below eye -> street level
      groundSlope: 0.0,
      seaY: 0,
      fog: 0.25,
      cloud: 0.2,
      tier: 'high',
    }
    const enc3 = device.createCommandEncoder()
    clearTargets(enc3, 0.0) // sky depth = 0 (open)
    air.draw(enc3, streetParams)
    device.queue.submit([enc3.finish()])
    const streetCounts = { ...air.stats().counts }
    const openPx = await readRgba8(colorTex, W, H)
    let openLitPx = 0
    for (let i = 0; i < openPx.length; i += 4) if (openPx[i + 3] > 2) openLitPx++

    // Now fill depth with a near opaque wall at distance 5 cells (reversed-Z = NEAR / 5.0 = 0.2) -> everything must be occluded!
    const enc3occ = device.createCommandEncoder()
    clearTargets(enc3occ, NEAR / 5.0)
    air.draw(enc3occ, streetParams)
    device.queue.submit([enc3occ.finish()])
    const occPx = await readRgba8(colorTex, W, H)
    let occLitPx = 0
    for (let i = 0; i < occPx.length; i += 4) if (occPx[i + 3] > 2) occLitPx++

    // ── Test 4: World-Clock Pause (`worldRate = 0`) & Tier Scaling ──
    const clockBeforePause = air.stats().airClock
    air.prepare({ ...streetParams, dt: 0.05, worldRate: 0 })
    const clockAfterPause = air.stats().airClock

    // Over open Bay water (groundY <= seaY): land-bound leaves, insects, and manhole steam must suppress to 0 while coastal seagulls remain active.
    air.prepare({ ...streetParams, groundY: 0, seaY: 0, dt: 0.016, tier: 'high' })
    const overWaterCounts = { ...air.stats().counts }

    // Unloaded tile (groundY undefined): must NOT fall back to fake land — suppress land-bound classes cleanly while keeping birds.
    air.prepare({ ...streetParams, groundY: undefined, seaY: 0, dt: 0.016, tier: 'high' })
    const unloadedGroundCounts = { ...air.stats().counts }

    // Clear sunny midday (day=1, fog=0, rain=0, cloud=0): manhole steam must be suppressed to 0 (no sourceless grey smudges).
    air.prepare({ ...streetParams, day: 1.0, fog: 0, rain: 0, cloud: 0, dt: 0.016, tier: 'high' })
    const clearMiddaySteam = air.stats().counts.steam

    // Steep SF hill (groundSlope = 0.25): manhole steam must fade out to 0 so wisps never float downhill.
    air.prepare({ ...streetParams, day: 0.0, fog: 0.6, groundSlope: 0.25, dt: 0.016, tier: 'high' })
    const steepHillSteam = air.stats().counts.steam

    const tierTotals = {}
    for (const [label, tier, isPhone] of [
      ['ultra', 'ultra', false],
      ['high', 'high', false],
      ['med', 'med', false],
      ['min', 'min', false],
      ['phone', 'min', true],
    ]) {
      air.prepare({ ...streetParams, tier, phone: isPhone, dt: 0.016 })
      tierTotals[label] = air.stats().counts.total
    }

    // ── Test 5: Zero CPU/GPU Per-Frame Allocations & Single Uniform Upload Across 60 Moving Frames (SF Coords) ──
    const sfCam = camera([522505, 236, 667326], [522505, 236, 667226], 68)
    // Warm bind group cache on this target/world before counting.
    air.prepare({ ...streetParams, view: sfCam, groundY: 219, tier: 'high' })
    let allocBuffers = 0, allocTextures = 0, allocBindGroups = 0, allocPipelines = 0, writeBufferCalls = 0, writeBufferBytes = 0
    const origCreateBuffer = device.createBuffer.bind(device)
    const origCreateTexture = device.createTexture.bind(device)
    const origCreateBindGroup = device.createBindGroup.bind(device)
    const origCreatePipe = device.createRenderPipeline.bind(device)
    const origCreatePipeAsync = device.createRenderPipelineAsync.bind(device)
    const origWriteBuffer = device.queue.writeBuffer.bind(device.queue)
    device.createBuffer = (...a) => { allocBuffers++; return origCreateBuffer(...a) }
    device.createTexture = (...a) => { allocTextures++; return origCreateTexture(...a) }
    device.createBindGroup = (...a) => { allocBindGroups++; return origCreateBindGroup(...a) }
    device.createRenderPipeline = (...a) => { allocPipelines++; return origCreatePipe(...a) }
    device.createRenderPipelineAsync = (...a) => { allocPipelines++; return origCreatePipeAsync(...a) }
    device.queue.writeBuffer = (buf, off, data, ...rest) => {
      writeBufferCalls++
      writeBufferBytes += data?.byteLength ?? 0
      return origWriteBuffer(buf, off, data, ...rest)
    }

    const FRAMES_ALLOC = 60
    const movingEye = [522505, 236, 667326]
    const movingView = {
      eye: movingEye,
      forward: sfCam.forward,
      right: sfCam.right,
      up: sfCam.up,
      tanHalf: sfCam.tanHalf,
    }
    const allocParams = {
      ...streetParams,
      view: movingView,
      groundY: 219,
      tier: 'high',
    }
    for (let f = 0; f < FRAMES_ALLOC; f++) {
      // Move across 64-cell anchor boundaries every ~6 frames.
      movingEye[0] += 11.5
      movingEye[2] -= 9.3
      const enc = device.createCommandEncoder()
      air.draw(enc, allocParams, { reactiveView: reactView, reactiveLoadOp: 'load' })
      device.queue.submit([enc.finish()])
    }
    device.createBuffer = origCreateBuffer
    device.createTexture = origCreateTexture
    device.createBindGroup = origCreateBindGroup
    device.createRenderPipeline = origCreatePipe
    device.createRenderPipelineAsync = origCreatePipeAsync
    device.queue.writeBuffer = origWriteBuffer
    await device.queue.onSubmittedWorkDone()

    // ── Test 6: GPU Frame-Time Budget at 1280x720 Desktop High (<= 0.2 ms) ──
    const BW = 1280, BH = 720
    const benchColor = device.createTexture({
      label: 'aa-bench-color',
      size: [BW, BH],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    })
    const benchDepth = depthFor(device, [BW, BH])
    const benchReact = device.createTexture({
      label: 'aa-bench-react',
      size: [BW, BH],
      format: REACTIVE_FORMAT,
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    })
    const benchTarget = {
      texture: benchColor,
      color: benchColor.createView(),
      depth: benchDepth.createView(),
      depthTexture: benchDepth,
      size: [BW, BH],
      allocSize: [BW, BH],
      format: 'rgba16float',
    }
    const benchAir = await createAmbientAir(device, 'rgba16float', { defer: false })
    const benchParams = {
      ...streetParams,
      target: benchTarget,
      tier: 'high',
      phone: false,
    }
    // Warm up 8 frames on 1280x720 HDR target.
    {
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          { view: benchReact.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        ],
        depthStencilAttachment: { view: benchTarget.depth, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
      })
      rp.end()
      for (let i = 0; i < 8; i++) benchAir.draw(enc, benchParams, { reactiveView: benchReact.createView(), reactiveLoadOp: 'load' })
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
    }

    // Measure incremental GPU cost of `ambientAir.record()` inside an active post-overlay pass (matching `overlayGraph` pass merging)
    // by timing 32 recorded draws inside one pass minus 1 empty pass load/store, AND also reporting standalone pass time.
    const BENCH_REPS = 32
    let gpuRecordMs = null
    let gpuStandaloneMs = null
    let timingMode = 'paced'
    if (gpu.canTime) {
      const qs = device.createQuerySet({ type: 'timestamp', count: 6 })
      const resolved = device.createBuffer({ size: 48, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const benchReactView = benchReact.createView()
      benchAir.prepare(benchParams)
      const enc = device.createCommandEncoder()
      // Pass 0: empty load+store baseline (same attachments as merged post-overlay pass).
      const emptyPass = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'load', storeOp: 'store' },
          { view: benchReactView, loadOp: 'load', storeOp: 'store' },
        ],
        timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      })
      emptyPass.end()
      // Pass 1: 1 standalone pass (load+store + 1x ambientAir.record).
      benchAir.draw(enc, benchParams, {
        reactiveView: benchReactView,
        reactiveLoadOp: 'load',
        timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
      })
      // Pass 2: 32x ambientAir.record inside one merged pass -> isolates pure vertex+fragment draw cost.
      const mergedPass = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'load', storeOp: 'store' },
          { view: benchReactView, loadOp: 'load', storeOp: 'store' },
        ],
        timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 4, endOfPassWriteIndex: 5 },
      })
      mergedPass.setViewport(0, 0, BW, BH, 0, 1)
      mergedPass.setScissorRect(0, 0, BW, BH)
      for (let i = 0; i < BENCH_REPS; i++) benchAir.record(mergedPass, true)
      mergedPass.end()

      enc.resolveQuerySet(qs, 0, 6, resolved, 0)
      enc.copyBufferToBuffer(resolved, 0, readBuf, 0, 48)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      await readBuf.mapAsync(GPUMapMode.READ)
      const stamps = new BigUint64Array(readBuf.getMappedRange())
      const emptyMs = Number(stamps[1] - stamps[0]) / 1e6
      const singleMs = Number(stamps[3] - stamps[2]) / 1e6
      const mergedMs = Number(stamps[5] - stamps[4]) / 1e6
      readBuf.unmap()
      qs.destroy(); resolved.destroy(); readBuf.destroy()
      if (mergedMs > 0) {
        gpuRecordMs = Math.max(0, (mergedMs - emptyMs) / BENCH_REPS)
        gpuStandaloneMs = singleMs
        timingMode = `timestamp-query (record=${gpuRecordMs.toFixed(4)}ms, standalone=${singleMs.toFixed(4)}ms, emptyPass=${emptyMs.toFixed(4)}ms)`
      }
    }
    if (gpuRecordMs === null) {
      const benchReactView = benchReact.createView()
      benchAir.prepare(benchParams)
      const t0 = performance.now()
      const enc = device.createCommandEncoder()
      const mergedPass = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'load', storeOp: 'store' },
          { view: benchReactView, loadOp: 'load', storeOp: 'store' },
        ],
      })
      mergedPass.setViewport(0, 0, BW, BH, 0, 1)
      mergedPass.setScissorRect(0, 0, BW, BH)
      for (let i = 0; i < BENCH_REPS; i++) benchAir.record(mergedPass, true)
      mergedPass.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      gpuRecordMs = (performance.now() - t0) / BENCH_REPS
    }

    const dayBenchStats = { ...benchAir.stats().counts }

    // Worst-case foggy-night GPU timing (near-camera steam + moths + wind leaves at 1280x720 High).
    const nightFogParams = {
      ...streetParams,
      target: benchTarget,
      day: 0.0,
      sunDirect: 0.0,
      fog: 0.85,
      rain: 0.4,
      cloud: 0.9,
      groundSlope: 0.0,
      tier: 'high',
      phone: false,
    }
    let gpuNightFogMs = null
    if (gpu.canTime) {
      const qs = device.createQuerySet({ type: 'timestamp', count: 4 })
      const resolved = device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const benchReactView = benchReact.createView()
      benchAir.prepare(nightFogParams)
      const enc = device.createCommandEncoder()
      const emptyPass = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'load', storeOp: 'store' },
          { view: benchReactView, loadOp: 'load', storeOp: 'store' },
        ],
        timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      })
      emptyPass.end()
      const mergedPass = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'load', storeOp: 'store' },
          { view: benchReactView, loadOp: 'load', storeOp: 'store' },
        ],
        timestampWrites: { querySet: qs, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
      })
      mergedPass.setViewport(0, 0, BW, BH, 0, 1)
      mergedPass.setScissorRect(0, 0, BW, BH)
      for (let i = 0; i < BENCH_REPS; i++) benchAir.record(mergedPass, true)
      mergedPass.end()
      enc.resolveQuerySet(qs, 0, 4, resolved, 0)
      enc.copyBufferToBuffer(resolved, 0, readBuf, 0, 32)
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      await readBuf.mapAsync(GPUMapMode.READ)
      const stamps = new BigUint64Array(readBuf.getMappedRange())
      const emptyMs = Number(stamps[1] - stamps[0]) / 1e6
      const mergedMs = Number(stamps[3] - stamps[2]) / 1e6
      readBuf.unmap()
      qs.destroy(); resolved.destroy(); readBuf.destroy()
      if (mergedMs > 0) gpuNightFogMs = Math.max(0, (mergedMs - emptyMs) / BENCH_REPS)
    }
    if (gpuNightFogMs === null) {
      const benchReactView = benchReact.createView()
      benchAir.prepare(nightFogParams)
      const t0 = performance.now()
      const enc = device.createCommandEncoder()
      const mergedPass = enc.beginRenderPass({
        colorAttachments: [
          { view: benchTarget.color, loadOp: 'load', storeOp: 'store' },
          { view: benchReactView, loadOp: 'load', storeOp: 'store' },
        ],
      })
      mergedPass.setViewport(0, 0, BW, BH, 0, 1)
      mergedPass.setScissorRect(0, 0, BW, BH)
      for (let i = 0; i < BENCH_REPS; i++) benchAir.record(mergedPass, true)
      mergedPass.end()
      device.queue.submit([enc.finish()])
      await device.queue.onSubmittedWorkDone()
      gpuNightFogMs = (performance.now() - t0) / BENCH_REPS
    }
    const nightFogStats = { ...benchAir.stats().counts }

    // ── Test 7: Coastal Seagull Max On-Screen Wingspan Guard (<= 40 px at 1280x720) ──
    // Prevents any near-camera 2-triangle gull from appearing as an oversized dark shard against the Bay sky.
    const gullTex = device.createTexture({
      label: 'aa-gull-color',
      size: [BW, BH],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    })
    const gullTarget = {
      texture: gullTex,
      color: gullTex.createView(),
      depth: benchTarget.depth,
      depthTexture: benchDepth,
      size: [BW, BH],
      allocSize: [BW, BH],
      format: 'rgba8unorm',
    }
    let birdClusterCount = 0
    let maxBirdSpanPx = 0
    const gullEye = [534250, 135, 665650]
    const visited = new Uint8Array(BW * BH)
    const stack = new Int32Array(BW * BH)
    for (let dir = 0; dir < 4; dir++) {
      const ang = dir * (Math.PI * 0.5)
      const gullCam = camera(gullEye, [gullEye[0] + Math.cos(ang) * 100, gullEye[1] + 22, gullEye[2] + Math.sin(ang) * 100], 68)
      const enc = device.createCommandEncoder()
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: gullTarget.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        depthStencilAttachment: { view: gullTarget.depth, depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
      })
      rp.end()
      air.draw(enc, {
        ...streetParams,
        view: gullCam,
        target: gullTarget,
        groundY: 0,
        seaY: 0,
        day: 1.0,
        sunDirect: 1.0,
        rain: 0,
        fog: 0,
        tier: 'ultra',
        dt: 0.05,
      })
      device.queue.submit([enc.finish()])
      const px = await readRgba8(gullTex, BW, BH)
      visited.fill(0)
      for (let y = 0; y < BH; y++) {
        for (let x = 0; x < BW; x++) {
          const idx = y * BW + x
          if (visited[idx] || px[idx * 4 + 3] <= 4) continue
          visited[idx] = 1
          let sp = 0
          stack[sp++] = idx
          let minX = x, maxX = x, minY = y, maxY = y
          while (sp > 0) {
            const cur = stack[--sp]
            const cx = cur % BW
            const cy = (cur - cx) / BW
            if (cx < minX) minX = cx
            if (cx > maxX) maxX = cx
            if (cy < minY) minY = cy
            if (cy > maxY) maxY = cy
            for (let dy = -1; dy <= 1; dy++) {
              const ny = cy + dy
              if (ny < 0 || ny >= BH) continue
              for (let dx = -1; dx <= 1; dx++) {
                const nx = cx + dx
                if (nx < 0 || nx >= BW) continue
                const nIdx = ny * BW + nx
                if (!visited[nIdx] && px[nIdx * 4 + 3] > 4) {
                  visited[nIdx] = 1
                  stack[sp++] = nIdx
                }
              }
            }
          }
          birdClusterCount++
          const span = Math.max(maxX - minX + 1, maxY - minY + 1)
          if (span > maxBirdSpanPx) maxBirdSpanPx = span
        }
      }
    }
    gullTex.destroy()

    benchAir.destroy()
    benchColor.destroy(); benchDepth.destroy(); benchReact.destroy()
    air.destroy()
    colorTex.destroy(); depthTex.destroy(); reactTex.destroy()
    globalsBuf.destroy(); sunTex.destroy(); lightsBuf.destroy()

    const valErr = await device.popErrorScope()
    return {
      valErr: valErr ? valErr.message : null,
      faults: [...faults],
      dayStats,
      sunlitSum,
      sunlitLitPx,
      sunlitR,
      sunlitB,
      shadedSum,
      shadedLitPx,
      shadowContrastRatio: Number.isFinite(shadowContrastRatio) ? shadowContrastRatio : 999999,
      reactNonZero,
      nightStats,
      mothCenterPx,
      mothCenterR,
      mothCenterB,
      mothEdgePx,
      mothAnimDiff,
      streetCounts,
      openLitPx,
      occLitPx,
      clockBeforePause,
      clockAfterPause,
      overWaterCounts,
      unloadedGroundCounts,
      clearMiddaySteam,
      steepHillSteam,
      tierTotals,
      allocBuffers,
      allocTextures,
      allocBindGroups,
      allocPipelines,
      writeBufferCalls,
      writeBufferBytes,
      framesAlloc: FRAMES_ALLOC,
      gpuPassMs: gpuRecordMs,
      gpuStandaloneMs,
      gpuNightFogMs,
      timingMode,
      benchStats: dayBenchStats,
      nightFogStats,
      birdClusterCount,
      maxBirdSpanPx,
    }
  })

  check(res.valErr === null && res.faults.length === 0, `zero WebGPU validation/device faults (valErr=${res.valErr}, faults=${res.faults.length})`)
  check(
    res.dayStats.dust > 0 && res.sunlitLitPx >= 20 && res.sunlitR > res.sunlitB && res.shadedLitPx === 0 && res.shadowContrastRatio >= 50,
    `sunlit dust motes strictly lit in sun shaft vs dark in shadow (sunlitPx=${res.sunlitLitPx}, shadedPx=${res.shadedLitPx}, R=${res.sunlitR}>B=${res.sunlitB}, contrast=${res.shadowContrastRatio.toFixed(1)}x)`,
  )
  check(res.reactNonZero > 0, `TAA reactive mask written for moving ambient particles (${res.reactNonZero} pixels)`)
  check(
    res.dayStats.moths === 0 && res.dayStats.duskNight === 0,
    `moths strictly inactive in daylight (moths=${res.dayStats.moths}, duskNight=${res.dayStats.duskNight})`,
  )
  check(
    res.nightStats.moths > 0 && res.nightStats.dust === 0 && res.nightStats.birds === 0 && res.mothCenterPx >= 10 && res.mothCenterR > res.mothCenterB && res.mothEdgePx === 0 && res.mothAnimDiff >= 10,
    `night-only streetlamp moths orbit warm lamp & animate (moths=${res.nightStats.moths}, centerPx=${res.mothCenterPx}, edgePx=${res.mothEdgePx}, R=${res.mothCenterR}>B=${res.mothCenterB}, animDiffPx=${res.mothAnimDiff})`,
  )
  check(
    res.streetCounts.insects > 0 && res.streetCounts.birds > 0 && res.streetCounts.leaves > 0 && res.streetCounts.steam > 0 && res.openLitPx > 50,
    `all street & sky classes active (insects=${res.streetCounts.insects}, birds=${res.streetCounts.birds}, leaves=${res.streetCounts.leaves}, steam=${res.streetCounts.steam}, openPx=${res.openLitPx})`,
  )
  check(res.occLitPx === 0, `reversed-Z opaque depth occlusion hides ambient particles behind near wall (occLitPx=${res.occLitPx})`)
  check(res.clockAfterPause === res.clockBeforePause, `worldRate=0 pauses ambient-air clock (${res.clockBeforePause.toFixed(4)} === ${res.clockAfterPause.toFixed(4)})`)
  check(
    res.overWaterCounts.dust === 0 && res.overWaterCounts.leaves === 0 && res.overWaterCounts.steam === 0 && res.overWaterCounts.insects === 0 && res.overWaterCounts.birds > 0,
    `over-water Bay view suppresses dust/leaves/steam/insects while keeping coastal seagulls (birds=${res.overWaterCounts.birds}, dust=${res.overWaterCounts.dust}, leaves=${res.overWaterCounts.leaves}, steam=${res.overWaterCounts.steam}, insects=${res.overWaterCounts.insects})`,
  )
  check(
    res.unloadedGroundCounts.dust === 0 && res.unloadedGroundCounts.leaves === 0 && res.unloadedGroundCounts.steam === 0 && res.unloadedGroundCounts.insects === 0 && res.unloadedGroundCounts.birds > 0,
    `unloaded groundY (undefined) suppresses land classes without fake land fallback (birds=${res.unloadedGroundCounts.birds}, dust=${res.unloadedGroundCounts.dust}, steam=${res.unloadedGroundCounts.steam})`,
  )
  check(
    res.clearMiddaySteam === 0 && res.steepHillSteam === 0,
    `manhole steam suppresses on clear sunny midday (steam=${res.clearMiddaySteam}) and steep SF hills (slope=0.25 -> steam=${res.steepHillSteam})`,
  )
  check(
    res.tierTotals.ultra > res.tierTotals.high && res.tierTotals.high > res.tierTotals.med && res.tierTotals.med > res.tierTotals.min && res.tierTotals.min >= res.tierTotals.phone && res.tierTotals.phone > 0,
    `instance budgets scale cleanly across tiers (ultra=${res.tierTotals.ultra} > high=${res.tierTotals.high} > med=${res.tierTotals.med} > min=${res.tierTotals.min} >= phone=${res.tierTotals.phone})`,
  )
  check(
    res.allocBuffers === 0 && res.allocTextures === 0 && res.allocBindGroups === 0 && res.allocPipelines === 0 && res.writeBufferCalls === res.framesAlloc && res.writeBufferBytes === res.framesAlloc * 256,
    `zero GPU resource allocations & 1x256B upload/frame across ${res.framesAlloc} moving SF frames (buf=${res.allocBuffers}, tex=${res.allocTextures}, bg=${res.allocBindGroups}, pipe=${res.allocPipelines}, writes=${res.writeBufferCalls}, bytes=${res.writeBufferBytes})`,
  )
  check(
    res.gpuPassMs !== null && res.gpuPassMs <= 0.2 && res.gpuNightFogMs !== null && res.gpuNightFogMs <= 0.2,
    `1280x720 Desktop High GPU cost within <= 0.2 ms budget (day=${res.gpuPassMs?.toFixed(4)} ms, nightFog=${res.gpuNightFogMs?.toFixed(4)} ms via ${res.timingMode}; day=${res.benchStats.total} inst, nightFog=${res.nightFogStats.total} inst)`,
  )
  check(
    res.birdClusterCount > 0 && res.maxBirdSpanPx <= 40,
    `coastal seagulls stay tasteful distant silhouettes <= 40 px wingspan at 1280x720 (clusters=${res.birdClusterCount}, maxSpanPx=${res.maxBirdSpanPx})`,
  )
} finally {
  await finish('ambient-air')
}
