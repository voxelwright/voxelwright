// WebGPU hardware UI 0.60 ms GPU budget & recovery regression check (#1673).
//
// Measures real WebGPU `timestamp-query` spans at 1920x1080 (Atomic Jade + the engine's
// DISPLAY_TRANSFORM_WGSL) across idle composition, active key/fader interactions, Settings
// tab transitions (primitive count changes), and cold full-panel opens, asserting p95 <= 0.60 ms
// and zero idle rebakes. Also verifies bit-for-bit partial-diff round-trip parity, resize
// recovery, and real `device.lost` recovery.
//
// With the weapon wheel open (#2414) the span runs from the pass's first work to the wheel's own pass: the HUD plates, the
// picture's pyramid the glass reads, and the wheel, still, turning with the sun, and on a phone's direct path. What the
// softened picture behind it costs is the tone map's, with the veil and without, and is told apart from that budget.
//
//   node engine/test/hw-ui-budget.mjs [--budget 0.60] [--igpu]

import { arg, start } from './kit.mjs'

const BUDGET_MS = Number(arg('budget', '0.60'))
const { page, url, check, finish } = await start()
const p = await page({ viewport: { width: 1920, height: 1080 } })
try {
  await p.route(url + '/hw-ui-budget', route => route.fulfill({ contentType: 'text/html', body: '<title>HW-UI GPU Budget</title>' }))
  await p.goto(url + '/hw-ui-budget')
  const report = await p.evaluate(async () => {
    const { createHwUiRenderer } = await import('/page/hw-ui/gpu.ts')
    const { HW_FLAG, wheelPrimitive } = await import('/page/hw-ui/primitives.ts')
    const { KEY_REST, KEY_STEP } = await import('/page/hw-ui/key-light.ts')
    const { HARDWARE_PRESETS } = await import('/kit/src/core/hardware-theme.js')
    const { DISPLAY_TRANSFORM_WGSL, glow } = await import('/page/glow.ts')

    const adapter = await navigator.gpu?.requestAdapter()
    if (!adapter) return { skipped: 'No WebGPU adapter' }
    if (!adapter.features.has('timestamp-query')) return { skipped: 'Adapter lacks timestamp-query' }

    const hasBgraStorage = adapter.features.has('bgra8unorm-storage')
    const hasRg11 = adapter.features.has('rg11b10ufloat-renderable')
    const requiredFeatures = ['timestamp-query']
    if (hasBgraStorage) requiredFeatures.push('bgra8unorm-storage')
    if (hasRg11) requiredFeatures.push('rg11b10ufloat-renderable')
    const device = await adapter.requestDevice({ requiredFeatures })

    const W = 1920, H = 1080, size = [W, H]
    const hdr = device.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const hdrData = new Uint16Array(W * H * 4)
    const f16 = (v) => {
      if (v <= 0) return 0
      const e = Math.floor(Math.log2(v))
      const m = Math.round((v / Math.pow(2, e) - 1) * 1024)
      return ((e + 15) << 10) | (m & 0x3ff)
    }
    const skyR = f16(1.8), skyG = f16(2.2), skyB = f16(3.0)
    const roadR = f16(0.25), roadG = f16(0.24), roadB = f16(0.26)
    const lampR = f16(8.0), lampG = f16(5.0), lampB = f16(1.5)
    for (let y = 0; y < H; y++) {
      const isSky = y < H * 0.45
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        const isLamp = y > 350 && y < 410 && ((x % 320) < 24)
        hdrData[i] = isLamp ? lampR : (isSky ? skyR : roadR)
        hdrData[i + 1] = isLamp ? lampG : (isSky ? skyG : roadG)
        hdrData[i + 2] = isLamp ? lampB : (isSky ? skyB : roadB)
        hdrData[i + 3] = 0x3c00
      }
    }
    device.queue.writeTexture({ texture: hdr }, hdrData, { bytesPerRow: W * 8 }, size)

    const outFormat = hasBgraStorage ? 'bgra8unorm' : 'rgba8unorm'
    const out = device.createTexture({
      size, format: outFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    })
    const scene = { color: hdr.createView(), size }
    const outView = out.createView()

    function makeSettingsPrims({ px = 360, activeTab = 0, pressTab = -1, faderVal = 0.72, activeOpt = 1, extraRow = false } = {}) {
      const py = 200, pw = 1200, ph = 660
      const prims = [
        { kind: 'panel', x: px, y: py, w: pw, h: ph, radius: 14, depth: 12, flags: HW_FLAG.rails },
        { kind: 'keycap', x: px + pw - 240, y: py + 22, w: 120, h: 36, radius: 6.5, flags: HW_FLAG.low },
        { kind: 'pinholeLed', x: px + pw - 224, y: py + 36, w: 8, h: 8, led: 1, color: [0.1, 0.9, 0.3] },
        { kind: 'keycap', x: px + pw - 104, y: py + 22, w: 48, h: 36, radius: 6.5, flags: HW_FLAG.low },
        { kind: 'cavity', x: px + 44, y: py + 84, w: 230, h: 440, radius: 10, flags: HW_FLAG.mounted },
      ]
      for (let i = 0; i < 6; i++) {
        const ty = py + 98 + i * 68, on = i === activeTab
        prims.push({
          kind: 'keycap', x: px + 56, y: ty, w: 206, h: 56, radius: 6.5,
          press: i === pressTab ? 1 : 0, led: on ? 1 : 0, value: 0.08, emitterY: 0.5,
          flags: HW_FLAG.low | HW_FLAG.emitter | HW_FLAG.upright | (on ? HW_FLAG.active : 0),
        })
        prims.push({ kind: 'grooveLed', x: px + 68, y: ty + 14, w: 5, h: 28, radius: 2, led: on ? 1 : 0 })
      }
      prims.push({ kind: 'cavity', x: px + 296, y: py + 84, w: 860, h: 440, radius: 10, flags: HW_FLAG.mounted })
      prims.push({ kind: 'aperture', x: px + 990, y: py + 112, w: 136, h: 48, radius: 6 })
      prims.push({ kind: 'fader', x: px + 332, y: py + 128, w: 620, h: 16, radius: 4, value: faderVal, led: 1 })
      const rows = extraRow ? 4 : 3
      for (let r = 0; r < rows; r++) {
        const ry = py + 190 + r * 78
        prims.push({ kind: 'cavity', x: px + 324, y: ry - 6, w: 804, h: 66, radius: 8, flags: HW_FLAG.flush })
        for (let c = 0; c < 4; c++) {
          const kx = px + 334 + c * 198, on = (r === 0 && c === activeOpt) || (r > 0 && c === 0)
          prims.push({
            kind: 'keycap', x: kx, y: ry, w: 186, h: 52, radius: 6.5,
            led: on ? 1 : 0, value: 0.09, emitterY: 0.5,
            flags: HW_FLAG.emitter | HW_FLAG.upright | (on ? HW_FLAG.active : 0),
          })
          prims.push({ kind: 'grooveLed', x: kx + 12, y: ry + 12, w: 5, h: 28, radius: 2, led: on ? 1 : 0 })
        }
      }
      const fy = py + 566
      for (const [fx, fw, fl] of [[px + 450, 130, 0], [px + 592, 110, 0], [px + 714, 110, 0], [px + 836, 170, 0], [px + 1018, 138, HW_FLAG.primary]]) {
        prims.push({ kind: 'keycap', x: fx, y: fy, w: fw, h: 52, radius: 6.5, flags: fl })
      }
      return prims
    }

    const playHudPrims = [
      { kind: 'panel', x: 20, y: 820, w: 320, h: 240, radius: 10, depth: 8 },
      { kind: 'aperture', x: 34, y: 836, w: 292, h: 170, radius: 6 },
      { kind: 'keycap', x: 34, y: 1014, w: 140, h: 34, radius: 5, flags: HW_FLAG.low | HW_FLAG.active },
      { kind: 'keycap', x: 186, y: 1014, w: 140, h: 34, radius: 5, flags: HW_FLAG.low },
      { kind: 'panel', x: 1520, y: 20, w: 380, h: 64, radius: 10, depth: 8 },
      { kind: 'aperture', x: 1536, y: 32, w: 180, h: 40, radius: 5 },
      { kind: 'keycap', x: 1730, y: 32, w: 72, h: 40, radius: 5, flags: HW_FLAG.low },
      { kind: 'keycap', x: 1814, y: 32, w: 72, h: 40, radius: 5, flags: HW_FLAG.primary },
    ]

    const renderer = await createHwUiRenderer(device, { format: outFormat, display: DISPLAY_TRANSFORM_WGSL, lazy: false })
    renderer.setTheme(HARDWARE_PRESETS['atomic-jade'].build)

    const N = 48
    const qs = device.createQuerySet({ type: 'timestamp', count: N * 2 })
    const resBuf = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    const rdBuf = device.createBuffer({ size: N * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

    /** `last` names the pass the span ends with; it starts with the first, or with `begin`. */
    async function benchPaced(name, frameFn, last = 'hw-ui', begin = null) {
      for (let i = 0; i < 32; i++) {
        const cmd = device.createCommandEncoder()
        frameFn(cmd, i)
        device.queue.submit([cmd.finish()])
      }
      let bakes = 0, guides = 0
      for (let i = 0; i < N; i++) {
        const cmd = device.createCommandEncoder()
        let first = true
        let sawEnd = false
        const origR = cmd.beginRenderPass.bind(cmd)
        const origC = cmd.beginComputePass.bind(cmd)
        const stamp = (d, isLast) => {
          const isFirst = first && (!begin || d.label === begin)
          if (isFirst) first = false
          if (isLast) sawEnd = true
          if (!isFirst && !isLast) return d
          const tw = { querySet: qs }
          if (isFirst) tw.beginningOfPassWriteIndex = i * 2
          if (isLast) tw.endOfPassWriteIndex = i * 2 + 1
          return { ...d, timestampWrites: tw }
        }
        cmd.beginRenderPass = (d) => {
          if (d.label === 'hw-ui-bake') bakes++
          if (d.label === 'hw-ui-guides') guides++
          return origR(stamp(d, d.label === last))
        }
        cmd.beginComputePass = (d) => origC(stamp(d, d.label === last))
        frameFn(cmd, i + 32)
        if (first || !sawEnd) throw new Error(`${name} frame ${i}: missing hardware-ui passes`)
        // Submit each frame individually BEFORE encoding the next so queue.writeBuffer
        // updates to shared uniform/instance buffers are ordered strictly per frame.
        device.queue.submit([cmd.finish()])
      }
      const resolveCmd = device.createCommandEncoder()
      resolveCmd.resolveQuerySet(qs, 0, N * 2, resBuf, 0)
      resolveCmd.copyBufferToBuffer(resBuf, 0, rdBuf, 0, N * 16)
      device.queue.submit([resolveCmd.finish()])
      await device.queue.onSubmittedWorkDone()
      await rdBuf.mapAsync(GPUMapMode.READ)
      const ts = new BigUint64Array(rdBuf.getMappedRange())
      const times = []
      for (let i = 0; i < N; i++) {
        const a = ts[i * 2], b = ts[i * 2 + 1]
        if (b > a) times.push(Number(b - a) / 1e6)
      }
      rdBuf.unmap()
      times.sort((a, b) => a - b)
      return {
        name, bakes, guides, expectedFrames: N, validSamples: times.length,
        min: times.length ? +times[0].toFixed(4) : 0,
        p50: times.length ? +times[Math.floor(times.length / 2)].toFixed(4) : Infinity,
        p95: times.length ? +times[Math.ceil(0.95 * times.length) - 1].toFixed(4) : Infinity,
        max: times.length ? +times[times.length - 1].toFixed(4) : Infinity,
      }
    }

    // The HUD in play as it is drawn (#2437): driving, wanted and hurt, with a street offer up. Its glass is live every frame.
    const glassHud = [
      { kind: 'panel', x: 13, y: 822, w: 319, h: 192, depth: 4.4, chamfer: 4.4, flags: HW_FLAG.glass },
      { kind: 'panel', x: 13, y: 1046, w: 319, h: 21, depth: 4.4, chamfer: 4.4, flags: HW_FLAG.glass },
      { kind: 'panel', x: 1718, y: 13, w: 189, h: 41, depth: 4.4, chamfer: 4.4, flags: HW_FLAG.glass },
      { kind: 'panel', x: 638, y: 13, w: 394, h: 44, depth: 4.4, chamfer: 8.8, flags: HW_FLAG.glass },
      { kind: 'keycap', x: 1041, y: 13, w: 140, h: 44, radius: 6, flags: HW_FLAG.primary },
      { kind: 'keycap', x: 1190, y: 13, w: 84, h: 44, radius: 6 },
      { kind: 'panel', x: 1724, y: 884, w: 171, h: 171, radius: 85.5, depth: 4, flags: HW_FLAG.ring | HW_FLAG.glass },
    ]
    const base = makeSettingsPrims()
    const timings = [
      await benchPaced('play-hud-idle', (cmd, i) => {
        renderer.setPrimitives(playHudPrims)
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, retained: true })
      }),
      await benchPaced('play-hud-glass', (cmd, i) => {
        renderer.setPrimitives(glassHud)
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1.48 })
      }),
      await benchPaced('settings-idle', (cmd, i) => {
        renderer.setPrimitives(base)
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, retained: true })
      }),
      await benchPaced('settings-storage-idle', (cmd, i) => {
        renderer.setPrimitives(base)
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, storage: true })
      }),
      await benchPaced('settings-press', (cmd, i) => {
        renderer.setPrimitives(makeSettingsPrims({ pressTab: i % 2 === 0 ? 0 : -1 }))
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, retained: true })
      }),
      await benchPaced('settings-fader', (cmd, i) => {
        renderer.setPrimitives(makeSettingsPrims({ faderVal: 0.1 + ((i % 20) / 20) * 0.8 }))
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, retained: true })
      }),
      await benchPaced('settings-tab-transition', (cmd, i) => {
        renderer.setPrimitives(makeSettingsPrims({ activeTab: i % 6, activeOpt: i % 4, extraRow: i % 2 === 1 }))
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, retained: true })
      }),
      await benchPaced('settings-full-open', (cmd, i) => {
        renderer.setPrimitives(makeSettingsPrims({ px: 360 + (i % 2) }))
        renderer.encode(cmd, scene, outView, size, { time: i * 0.016, exposure: 1.08, scale: 1, retained: true })
      }),
    ]

    // The wheel, 560 px across as on a 1080p desk, over the HUD that stays beside it.
    const wheelAt = (lit) => wheelPrimitive((W - 560) / 2, (H - 560) / 2, 560, { lit, held: 2, empty: 0b10000 }, [0.55, 0.2, 1])
    const wheelFrame = (cmd, i, { retained = true, key = KEY_REST } = {}) => {
      const frame = { time: i * 0.016, exposure: 1.08, scale: 1, retained, key }
      renderer.setPrimitives(playHudPrims)
      renderer.encode(cmd, scene, outView, size, frame)
      if (!renderer.encodeWheel(cmd, wheelAt((i >> 3) % 8), scene, outView, size, frame)) throw new Error('the wheel was not drawn')
    }
    for (const preset of ['atomic-jade', 'atomic-purple', 'obsidian-walnut']) {
      renderer.setTheme(HARDWARE_PRESETS[preset].build)
      timings.push(await benchPaced(`wheel-open-${preset}-idle`, (cmd, i) => wheelFrame(cmd, i), 'hw-ui-wheel'))
    }
    renderer.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
    timings.push(await benchPaced('wheel-open-direct', (cmd, i) => wheelFrame(cmd, i, { retained: false }), 'hw-ui-wheel'))
    // The sun's side moving a step every frame: the HUD is baked again each time, which no real sun asks for.
    timings.push(await benchPaced('wheel-open-turning', (cmd, i) => wheelFrame(cmd, i, { key: KEY_REST + (1 + (i & 1)) * KEY_STEP }), 'hw-ui-wheel'))
    const parts = {
      pyramid: await benchPaced('pyramid', (cmd, i) => wheelFrame(cmd, i), 'hw-ui-pyramid', 'hw-ui-pyramid'),
      wheel: await benchPaced('wheel', (cmd, i) => wheelFrame(cmd, i), 'hw-ui-wheel', 'hw-ui-wheel'),
    }
    // The picture's own softening, in the tone map: the same frame with it and without.
    const blit = await glow({ device, format: outFormat, canF16: false }, { autoExposure: false })
    const passes = []
    {
      const cmd = device.createCommandEncoder(), begun = cmd.beginRenderPass.bind(cmd)
      cmd.beginRenderPass = (d) => { passes.push(d.label); return begun(d) }
      blit(cmd, { texture: hdr, color: scene.color, size, allocSize: size }, outView, 0, 1, [1.1, 0.1], 0)
      device.queue.submit([cmd.finish()])
    }
    for (const veil of [false, true]) {
      parts[veil ? 'veiled' : 'clear'] = await benchPaced(veil ? 'tone map, veiled' : 'tone map', (cmd, i) => {
        blit.setVeil(veil)
        blit(cmd, { texture: hdr, color: scene.color, size, allocSize: size }, outView, 0, 1 + i * 0.016, [1.1, 0.1], 0)
      }, passes.at(-1), passes.at(-1))
    }

    // Parity & recovery checks on the live GPU
    async function capture(prims, tex = out, sz = size) {
      const [tw, th] = sz
      const bpr = Math.ceil((tw * 4) / 256) * 256
      const rd = device.createBuffer({ size: bpr * th, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      renderer.setPrimitives(prims)
      const cmd = device.createCommandEncoder()
      renderer.encode(cmd, scene, tex.createView(), sz, { time: 0, exposure: 1.08, scale: 1, clear: true, retained: true })
      cmd.copyTextureToBuffer({ texture: tex }, { buffer: rd, bytesPerRow: bpr }, sz)
      device.queue.submit([cmd.finish()])
      await rd.mapAsync(GPUMapMode.READ)
      const outBytes = new Uint8Array(rd.getMappedRange()).slice()
      rd.unmap()
      rd.destroy()
      return outBytes
    }
    const maxDiff = (a, b) => {
      let m = 0
      for (let i = 0; i < a.length; i++) { const d = Math.abs(a[i] - b[i]); if (d > m) m = d }
      return m
    }

    const cold = await capture(base)
    await capture(makeSettingsPrims({ activeTab: 3, activeOpt: 2, extraRow: true }))
    await capture(makeSettingsPrims({ activeTab: 5, activeOpt: 0, extraRow: false }))
    const roundTripDiff = maxDiff(cold, await capture(base))

    device.pushErrorScope('validation')
    const small = device.createTexture({ size: [1280, 720], format: outFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    await capture(base, small, [1280, 720])
    small.destroy()
    const resizeDiff = maxDiff(cold, await capture(base))
    const resizeErr = (await device.popErrorScope())?.message ?? null

    // Real device.lost recovery AFTER populating retained surfaces on the lost device
    const dev2 = await (await navigator.gpu.requestAdapter()).requestDevice()
    const r2 = await createHwUiRenderer(dev2, { format: outFormat, display: DISPLAY_TRANSFORM_WGSL, lazy: false })
    r2.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
    r2.setPrimitives(base)
    const out2 = dev2.createTexture({ size, format: outFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const hdr2 = dev2.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const cmd2 = dev2.createCommandEncoder()
    const preLossDrew = r2.encode(cmd2, { color: hdr2.createView(), size }, out2.createView(), size, { time: 0, exposure: 1.08, scale: 1, retained: true })
    dev2.queue.submit([cmd2.finish()])
    await dev2.queue.onSubmittedWorkDone()
    let lostReason = null
    const lostP = dev2.lost.then(info => { lostReason = info.reason })
    dev2.destroy()
    await lostP
    r2.destroy(); out2.destroy(); hdr2.destroy()
    const dev3 = await (await navigator.gpu.requestAdapter()).requestDevice()
    const r3 = await createHwUiRenderer(dev3, { format: outFormat, display: DISPLAY_TRANSFORM_WGSL, lazy: false })
    r3.setTheme(HARDWARE_PRESETS['atomic-jade'].build)
    r3.setPrimitives(base)
    const out3 = dev3.createTexture({ size, format: outFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const hdr3 = dev3.createTexture({ size, format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
    dev3.pushErrorScope('validation')
    const cmd3 = dev3.createCommandEncoder()
    const reopenedDrew = r3.encode(cmd3, { color: hdr3.createView(), size }, out3.createView(), size, { time: 0, exposure: 1.08, scale: 1, retained: true })
    dev3.queue.submit([cmd3.finish()])
    const reopenErr = (await dev3.popErrorScope())?.message ?? null
    r3.destroy(); out3.destroy(); hdr3.destroy(); dev3.destroy()

    qs.destroy(); resBuf.destroy(); rdBuf.destroy()
    renderer.destroy(); hdr.destroy(); out.destroy(); device.destroy()
    return {
      adapter: adapter.info ? `${adapter.info.vendor}/${adapter.info.architecture}` : 'unknown',
      timings, parts, roundTripDiff, resizeDiff, resizeErr, preLossDrew, lostReason, reopenedDrew, reopenErr,
    }
  })

  if (report.skipped) {
    console.log(`hw-ui-budget: skip (${report.skipped})`)
  } else {
    console.log(`hw-ui-budget: adapter ${report.adapter}, budget <= ${BUDGET_MS.toFixed(2)} ms`)
    for (const t of report.timings) {
      check(
        t.validSamples === t.expectedFrames && t.min > 0 && t.p95 <= BUDGET_MS,
        `${t.name}: p50=${t.p50} ms, p95=${t.p95} ms (min=${t.min} ms, max=${t.max} ms, valid=${t.validSamples}/${t.expectedFrames}, bakes=${t.bakes}, guides=${t.guides}) <= ${BUDGET_MS} ms`,
      )
      if (t.name === 'wheel-open-direct' || t.name === 'play-hud-glass') {
        check(t.bakes === 0, `${t.name}: bakes nothing (got ${t.bakes})`)
        continue
      }
      if (t.name.endsWith('-idle')) {
        check(t.bakes === 0, `${t.name}: zero idle retained bakes (got ${t.bakes})`)
      } else {
        check(t.bakes === t.expectedFrames, `${t.name}: expected ${t.expectedFrames} rebakes (got ${t.bakes})`)
      }
      if (t.name === 'settings-fader') {
        check(t.guides === 0, `${t.name}: zero guide passes on non-emitter fader drag (got ${t.guides})`)
      } else if (!t.name.endsWith('-idle') && !t.name.startsWith('wheel-open')) {
        check(t.guides === t.expectedFrames, `${t.name}: expected ${t.expectedFrames} guide passes (got ${t.guides})`)
      }
    }
    const { pyramid, wheel, clear, veiled } = report.parts
    const told = (t) => `${t.p50} ms (p95 ${t.p95})`
    console.log(`  wheel open, by part: picture's pyramid ${told(pyramid)}, wheel ${told(wheel)}; tone map ${told(clear)}, softened ${told(veiled)}: the softening costs ${(veiled.p50 - clear.p50).toFixed(4)} ms`)
    check([pyramid, wheel, clear, veiled].every((t) => t.validSamples === t.expectedFrames && t.min > 0), 'every part of the open wheel was timed')
    check(report.roundTripDiff === 0, `partial tab-transition round-trip matches cold bake bit-for-bit (maxDiff=${report.roundTripDiff})`)
    check(report.resizeDiff === 0 && !report.resizeErr, `1080p -> 720p -> 1080p resize recovery matches cold bake cleanly (maxDiff=${report.resizeDiff}, err=${report.resizeErr})`)
    check(report.preLossDrew && report.lostReason === 'destroyed' && report.reopenedDrew && !report.reopenErr, `device.lost recovery after populated retained bake recreates renderer cleanly (pre=${report.preLossDrew}, reason=${report.lostReason}, drew=${report.reopenedDrew}, err=${report.reopenErr})`)
  }
} catch (e) { check(false, e instanceof Error ? e.message : String(e)) }
finally { await p.context().close(); await finish('hw-ui-budget') }
