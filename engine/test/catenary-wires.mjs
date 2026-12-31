// Automated regression test for analytic overhead catenary wires (#836).
// Verifies:
//   1. Pure catenary sag math, SFWR compact metadata codec (V-midpoint collapse + clearance filter),
//      and `.bay` SFST voxel-wire stripping (preserving poles, lamps, signs, hydrants, and SFPT paint).
//   2. WebGPU shader compilation & pipeline creation (color-only and color+velocity).
//   3. Catenary sag geometry & thin screen-space AA continuity (zero dashed breaks even on sub-pixel
//      distant diagonal wires, smooth anti-aliased edge falloff, non-bloated stroke width).
//   4. Exact depth occlusion against the scene `depth32float` buffer (`NEAR=1, FAR=100000`).
//   5. Analytic camera motion vectors (`rg16float`) for ghost-free TSR/TAA and golden-hour haze attenuation.
//   6. Analytic 2-cascade light-space catenary wire shadows (`rg16float`): sunlit ground darkening with smooth
//      anti-aliased penumbra profile, f64 anchor mismatch alignment, up-sun/above-wire guard, ray-distance
//      penumbra softening, and zero darkening at night/overcast/in-shadow.
import { start } from './kit.mjs'
import { extractBayTileWires, encodeWiresBin, WIRE_DARK_KIND } from '../sf/wires.ts'

const { url, page: open, check, finish } = await start()

/** Build a minimal valid `.bay` binary tile with ground grid, SFST segments, and optional SFPT tail. */
function makeSyntheticBayTile(segments, sfptTail = new Uint8Array(0), groundHeight = 100) {
  const gw = 4
  const head = new Int32Array(16)
  head[0] = 0x31594142 // 'BAY1'
  head[1] = 1
  head[4] = 10 // gstep
  head[5] = gw // gw
  head[6] = 520000 // gx0
  head[7] = 662000 // gz0
  head[8] = 0 // tstep = 0 -> tw = 0
  const groundBytes = gw * gw * 2
  const sfstBytes = segments.length ? 8 + segments.length * 32 : 0
  const buf = new ArrayBuffer(64 + groundBytes + sfstBytes + sfptTail.byteLength)
  const u8 = new Uint8Array(buf)
  const dv = new DataView(buf)
  u8.set(new Uint8Array(head.buffer), 0)
  for (let i = 0; i < gw * gw; i++) dv.setInt16(64 + i * 2, groundHeight, true)
  let o = 64 + groundBytes
  if (segments.length) {
    u8[o] = 0x53; u8[o + 1] = 0x46; u8[o + 2] = 0x53; u8[o + 3] = 0x54
    dv.setUint32(o + 4, segments.length, true)
    o += 8
    for (const seg of segments) {
      for (let k = 0; k < 8; k++) dv.setInt32(o + k * 4, seg[k], true)
      o += 32
    }
  }
  if (sfptTail.byteLength) u8.set(sfptTail, o)
  return buf
}

try {
  // ── 1. CPU codec, V-midpoint collapse, clearance clamp, and SFST stripping ──
  const pole = [520010, 100, 662010, 520010, 196, 662010, 16, 10 | (46 << 8)]
  const lamp = [520020, 185, 662015, 520025, 185, 662015, 12, 15 | (46 << 8)]
  const trolleyWire = [520000, 157, 662010, 520120, 157, 662010, 3, WIRE_DARK_KIND]
  const lidarHalfA = [520000, 192, 662020, 520150, 184, 662020, 3, WIRE_DARK_KIND]
  const lidarHalfB = [520150, 184, 662020, 520300, 192, 662020, 3, WIRE_DARK_KIND]
  const lowBrokenWire = [520000, 120, 662030, 520100, 120, 662030, 3, WIRE_DARK_KIND]
  const sfptSentinel = new Uint8Array([0x53, 0x46, 0x50, 0x54, 0, 0, 0, 0]) // 'SFPT' + count 0
  const syntheticBay = makeSyntheticBayTile([pole, lamp, trolleyWire, lidarHalfA, lidarHalfB, lowBrokenWire], sfptSentinel, 100)

  const extractedMap = new Map()
  const addedCount = extractBayTileWires(new Uint8Array(syntheticBay), extractedMap)
  const extractedSpans = [...extractedMap.values()]
  check(addedCount === 2 && extractedSpans.length === 2, `sf/wires.ts extracted 2 clean spans (collapsed V-lidar + kept trolley, dropped <4.5m wire): got ${addedCount}`)
  const lidarSpan = extractedSpans.find((s) => Math.abs(s[3] - s[0]) === 300)
  check(Boolean(lidarSpan) && lidarSpan[6] === 800, `lidar V-midpoint collapsed into 30m span with 800 mm sag (got ${lidarSpan?.[6]})`)

  const wiresBin = encodeWiresBin(extractedSpans)
  check(wiresBin.byteLength === 12 + 28 * 2 && wiresBin.toString('latin1', 0, 4) === 'SFWR', `SFWR binary encoded cleanly (${wiresBin.byteLength} bytes)`)

  // ── 2–5. Browser WebGPU tests ──
  const page = await open()
  const harnessUrl = `${url}/catenary-wires-harness.html`
  await page.route(harnessUrl, (route) => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><title>Catenary Wires Check</title>',
  }))
  await page.goto(harnessUrl)

  const gpuRes = await page.evaluate(async ({ bayBytes, wiresBytes }) => {
    const [
      { openGpu, FAR, NEAR },
      { createFroxelFog },
      { CATENARY_DEFAULTS, createCatenaryWires, CATENARY_WIRES_WGSL, WIRE_SHADOW_WGSL, wireShadowBindings, evalCatenaryPoint, catenarySagForLength },
      { stripWireFixtures, loadWireSpans, overheadWires, peelCollinearWireDuplicates },
    ] = await Promise.all([
      import('/probe/gpu.ts'),
      import('/page/froxel-fog.ts'),
      import('/page/catenary-wires.ts'),
      import('/page/bay.ts'),
    ])

    // Pure CPU catenary math checks.
    const p0 = evalCatenaryPoint(10, 200, 30, 110, 220, 30, 8, 0)
    const pm = evalCatenaryPoint(10, 200, 30, 110, 220, 30, 8, 0.5)
    const p1 = evalCatenaryPoint(10, 200, 30, 110, 220, 30, 8, 1)
    const pQuarter = evalCatenaryPoint(10, 200, 30, 110, 220, 30, 8, 0.25)
    const sagShort = catenarySagForLength(60)
    const sagLong = catenarySagForLength(150)

    // Verify stripWireFixtures keeps poles, lamps, and trailing SFPT intact while stripping wires.
    const rawBuf = new Uint8Array(bayBytes).buffer
    const stripped = stripWireFixtures(rawBuf)
    const dv = new DataView(stripped)
    const sfstAt = 64 + 4 * 4 * 2
    const keptCount = dv.getUint32(sfstAt + 4, true)
    const sfptAt = sfstAt + 8 + keptCount * 32
    const sfptTag = String.fromCharCode(...new Uint8Array(stripped, sfptAt, 4))

    // Verify SFWR loadWireSpans + overheadWires spatial lookup & deduplication.
    const sfwrBuf = new Uint8Array(wiresBytes).buffer
    const loadedA = loadWireSpans('test-a', sfwrBuf)
    const loadedB = loadWireSpans('test-b', sfwrBuf) // duplicate tile should deduplicate in overheadWires()
    const nearby = overheadWires(520100, 662015, 500)

    // Verify peelCollinearWireDuplicates peels overlapping mid-block duplicate OSM route chains
    // while keeping continuous chains and real 0.6 m (6 cell) parallel twin trolley wires intact (#836).
    const peeled = peelCollinearWireDuplicates([
      // Continuous 3-span main wire (y=240, z=0)
      0, 240, 0, 120, 232, 0, 1.4, 0.14,
      120, 232, 0, 240, 224, 0, 1.4, 0.14,
      240, 224, 0, 360, 216, 0, 1.4, 0.14,
      // Overlapping collinear duplicate route starting mid-block (+10 cells longitudinally, +0.2 cells laterally)
      110, 233, 0.2, 230, 225, 0.2, 1.4, 0.14,
      230, 225, 0.2, 350, 217, 0.2, 1.4, 0.14,
      // Real parallel twin trolley wire 6 cells (0.6 m) sideways in z
      0, 240, 6, 120, 232, 6, 1.4, 0.14,
      120, 232, 6, 240, 224, 6, 1.4, 0.14,
    ])
    const peeledCount = peeled.length / 8
    const fogMaxDefault = CATENARY_DEFAULTS.fogMax
    const fadeStartDefault = CATENARY_DEFAULTS.fadeStart

    // Open real WebGPU device and test shader compile, sag, AA continuity, depth occlusion, velocity, haze.
    const { device } = await openGpu()
    try {
      device.pushErrorScope('validation')
      const mod = device.createShaderModule({ label: 'catenary-check', code: CATENARY_WIRES_WGSL })
      const compInfo = await mod.getCompilationInfo()
      const compileErrors = compInfo.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)

      const W = 320, H = 180
      const colorTex = device.createTexture({
        size: [W, H],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      })
      const velTex = device.createTexture({
        size: [W, H],
        format: 'rg16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      })
      const depthTex = device.createTexture({
        size: [W, H],
        format: 'depth32float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT,
      })
      const target = { color: colorTex.createView(), depth: depthTex.createView(), size: [W, H], format: 'rgba16float' }

      // Helper pipeline to write an occluding depth box into depth32float at a known forward depth `d`.
      const occCode = /* wgsl */ `
        struct OccU { x0: f32, x1: f32, zVal: f32, pad: f32 }
        @group(0) @binding(0) var<uniform> o: OccU;
        @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
          let p = array<vec2f, 6>(
            vec2f(o.x0, -1.0), vec2f(o.x1, -1.0), vec2f(o.x1, 1.0),
            vec2f(o.x0, -1.0), vec2f(o.x1, 1.0), vec2f(o.x0, 1.0),
          )[i];
          return vec4f(p, o.zVal, 1.0);
        }
        @fragment fn fs() -> @location(0) vec4f { return vec4f(0.25, 0.30, 0.35, 1.0); }
      `
      const occMod = device.createShaderModule({ label: 'occ', code: occCode })
      const occPipe = await device.createRenderPipelineAsync({
        layout: 'auto',
        vertex: { module: occMod, entryPoint: 'vs' },
        fragment: { module: occMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
        depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'always' },
      })
      const occBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const occBg = device.createBindGroup({ layout: occPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: occBuf } }] })

      const wires = await createCatenaryWires(device, 'rgba16float')

      // Readback helper for rgba16float (8 bytes/px) or rg16float (4 bytes/px).
      const f16ToF32 = (h) => {
        const s = (h >> 15) & 1, e = (h >> 10) & 31, f = h & 1023
        if (e === 0) return (s ? -1 : 1) * (f / 1024) * 2 ** -14
        if (e === 31) return f ? NaN : (s ? -Infinity : Infinity)
        return (s ? -1 : 1) * (1 + f / 1024) * 2 ** (e - 15)
      }
      const readTex = async (tex, bytesPerPx) => {
        const { width: W, height: H } = tex
        const bpr = Math.ceil((W * bytesPerPx) / 256) * 256
        const rb = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const enc = device.createCommandEncoder()
        enc.copyTextureToBuffer({ texture: tex }, { buffer: rb, bytesPerRow: bpr }, [W, H])
        device.queue.submit([enc.finish()])
        await rb.mapAsync(GPUMapMode.READ)
        const depth = tex.format === 'depth32float'
        const raw = depth ? new Float32Array(rb.getMappedRange().slice(0)) : new Uint16Array(rb.getMappedRange().slice(0))
        rb.unmap()
        rb.destroy()
        const stride = bpr / raw.BYTES_PER_ELEMENT
        const chans = bytesPerPx / raw.BYTES_PER_ELEMENT
        const out = new Float32Array(W * H * chans)
        for (let y = 0; y < H; y++) {
          for (let x = 0; x < W; x++) {
            for (let c = 0; c < chans; c++) {
              const value = raw[y * stride + x * chans + c]
              out[(y * W + x) * chans + c] = depth ? value : f16ToF32(value)
            }
          }
        }
        return out
      }

      // Camera at San Francisco scale (tests f64 anchor subtraction too!).
      const anchor = [520000, 192, 662000]
      const cam = {
        eye: [520000, 200, 662000],
        forward: [0, 0, -1],
        right: [1, 0, 0],
        up: [0, 1, 0],
        tanHalf: Math.tan((35 * Math.PI) / 180),
      }
      const prevCam = { ...cam, eye: [519995, 200, 662000] } // shifted 5 cells west
      const lighting = {
        sunDir: [0.3, 0.2, -0.93],
        sunColor: [1.4, 0.85, 0.42],
        ambientColor: [0.35, 0.30, 0.34],
        hazeColor: [0.95, 0.70, 0.45],
        hazeDensity: 0.00055,
        hazeNear: 160,
        day: 1,
        goldenLow: 0.85,
      }
      const SKY_R = 1.6, SKY_G = 1.35, SKY_B = 1.05

      // ── Case A: Close sagged horizontal wire (upper half) + distant 140m sub-pixel diagonal wire (lower half) ──
      // Close wire at z = 662000 - 200 (20 m ahead), x in [-160, +160], y = 248, sag = 24 cells (2.4 m) -> screen y ~ 45..75
      // Distant diagonal wire at z = 662000 - 1400 (140 m ahead), x in [-900, +900], y = 20 -> 140, sag = 10 cells -> screen y ~ 115..160
      wires.setSpans([
        520000 - 160, 248, 662000 - 200, 520000 + 160, 248, 662000 - 200, 24, 0.15,
        520000 - 900, 20, 662000 - 1400, 520000 + 900, 140, 662000 - 1400, 10, 0.15,
      ], anchor)
      {
        const enc = device.createCommandEncoder()
        const clearPass = enc.beginRenderPass({
          colorAttachments: [
            { view: colorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [SKY_R, SKY_G, SKY_B, 1] },
            { view: velTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          ],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
        })
        clearPass.end()
        wires.draw(enc, target, cam, lighting, null, velTex.createView(), {
          ndcJitter: [0, 0],
          prevView: prevCam,
          prevAspect: W / H,
          writeVelocity: true,
        })
        device.queue.submit([enc.finish()])
      }
      const imgA = await readTex(colorTex, 8)
      const velA = await readTex(velTex, 4)

      // Measure close wire row position at left (x=80), center (x=160), right (x=240) to verify catenary sag!
      const darkestRowInBand = (img, x, yMin, yMax) => {
        let bestY = -1, bestDrop = 0, darkPx = 0, softPx = 0
        for (let y = yMin; y <= yMax; y++) {
          const i = (y * W + x) * 4
          const drop = (SKY_R - img[i]) + (SKY_G - img[i + 1]) + (SKY_B - img[i + 2])
          if (drop > 0.08) darkPx++
          if (drop > 0.08 && drop < 2.2) softPx++
          if (drop > bestDrop) { bestDrop = drop; bestY = y }
        }
        return { bestY, bestDrop, darkPx, softPx }
      }
      const leftClose = darkestRowInBand(imgA, 80, 10, 95)
      const midClose = darkestRowInBand(imgA, 160, 10, 95)
      const rightClose = darkestRowInBand(imgA, 240, 10, 95)

      // Measure distant (140 m, sub-pixel!) diagonal wire continuity across 140 columns (x = 90..230) in lower half (y = 85..175).
      let distColsHit = 0, distColsTotal = 0, distMaxWidth = 0, distSoftTotal = 0
      for (let x = 90; x < 230; x++) {
        distColsTotal++
        let hits = 0
        for (let y = 85; y < 175; y++) {
          const i = (y * W + x) * 4
          const drop = (SKY_R - imgA[i]) + (SKY_G - imgA[i + 1]) + (SKY_B - imgA[i + 2])
          if (drop > 0.04) {
            hits++
            if (drop < 1.8) distSoftTotal++
          }
        }
        if (hits > 0) distColsHit++
        if (hits > distMaxWidth) distMaxWidth = hits
      }

      // Check motion vector at close wire center pixel (must be finite, non-zero, and not sentinel 2.0)
      const vi = (midClose.bestY * W + 160) * 2
      const mvx = velA[vi], mvy = velA[vi + 1]
      // Compare close vs distant wire luminance for golden-hour atmospheric haze attenuation!
      const closeCenterLuma = imgA[(midClose.bestY * W + 160) * 4]
      const distProbe = darkestRowInBand(imgA, 160, 85, 175)
      const distCenterLuma = distProbe.bestY >= 0 ? imgA[(distProbe.bestY * W + 160) * 4] : 0

      // ── Case A2: a line that moved keeps no history (taa.ts, velocity 2), one beside it does, and so does it once it is still (#1450) ──
      const marks = []
      for (const y of [254, null]) {
        if (y !== null) wires.setSpans([
          520000 - 160, y, 662000 - 200, 520000 + 160, y, 662000 - 200, 24, 0.15,
          520000 - 900, 20, 662000 - 1400, 520000 + 900, 140, 662000 - 1400, 10, 0.15,
        ], anchor)
        const enc = device.createCommandEncoder()
        enc.beginRenderPass({
          colorAttachments: [
            { view: colorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [SKY_R, SKY_G, SKY_B, 1] },
            { view: velTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
          ],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
        }).end()
        wires.draw(enc, target, cam, lighting, null, velTex.createView(), { ndcJitter: [0, 0], prevView: prevCam, prevAspect: W / H, writeVelocity: true })
        device.queue.submit([enc.finish()])
        const vel = await readTex(velTex, 4), count = { near: 0, far: 0 }
        for (let i = 0; i < W * H; i++) if (vel[i * 2] > 1.5) count[i < 95 * W ? 'near' : 'far']++
        marks.push(count)
      }

      // ── Case B: Depth occlusion against `to.depth` (`NEAR=1, FAR=100000`) ──
      // Put occluder wall at d = 150 cells (15 m) across NDC x in [-0.35, +0.35], and wire behind it at d = 300 cells (30 m).
      const occZ = NEAR / 150
      device.queue.writeBuffer(occBuf, 0, new Float32Array([-0.35, 0.35, occZ, 0]))
      wires.setSpans([
        520000 - 260, 210, 662000 - 300, 520000 + 260, 210, 662000 - 300, 6, 0.16,
      ], anchor)
      {
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: colorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [SKY_R, SKY_G, SKY_B, 1] }],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
        })
        pass.setViewport(0, 0, W, H, 0, 1)
        pass.setPipeline(occPipe)
        pass.setBindGroup(0, occBg)
        pass.draw(6)
        pass.end()
        wires.draw(enc, target, cam, lighting)
        device.queue.submit([enc.finish()])
      }
      const imgB = await readTex(colorTex, 8)
      const occLeft = darkestRowInBand(imgB, 55, 20, 150) // outside occluder -> visible
      const occRight = darkestRowInBand(imgB, 265, 20, 150) // outside occluder -> visible
      // Inside occluder (x=160), wall color is constant [0.25, 0.30, 0.35]; check zero wire darkening below 0.24
      let occCenterMinR = 1.0
      for (let y = 20; y < 150; y++) occCenterMinR = Math.min(occCenterMinR, imgB[(y * W + 160) * 4])

      // ── Case C: Bright sunlit HDR parapet (5.0 linear) does not wash out 35 m wire + 275 m tile-edge smooth taper ──
      wires.setSpans([
        520000 - 280, 210, 662000 - 350, 520000 + 280, 210, 662000 - 350, 6, 0.14,
      ], anchor)
      {
        const enc = device.createCommandEncoder()
        const pass = enc.beginRenderPass({
          colorAttachments: [{ view: colorTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [5.0, 4.8, 4.5, 1] }],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0, depthStoreOp: 'store' },
        })
        pass.end()
        wires.draw(enc, target, cam, { ...lighting, hazeDensity: 0.00012, hazeNear: 360 })
        device.queue.submit([enc.finish()])
      }
      const imgC = await readTex(colorTex, 8)
      let hdrColsHit = 0, hdrMaxCenterR = 0
      for (let x = 100; x < 220; x++) {
        let minR = 99
        for (let y = 50; y < 140; y++) minR = Math.min(minR, imgC[(y * W + x) * 4])
        if (minR < 0.35) hdrColsHit++
        if (minR > hdrMaxCenterR) hdrMaxCenterR = minR
      }

      // ── Case D: Analytic 2-cascade light-space catenary wire shadows (sunlit AA profile, above-wire guard, night/overcast off, height softening) ──
      // Put a single east-west wire at SF coords y = 270 (7 m above ground y = 200), z = 662000, x in [-300, +300],
      // with spanAnchor != marchAnchor to prove f64 anchor-relative alignment at San Francisco coordinates!
      const shadowSpanAnchor = [519936, 192, 661952]
      const shadowMarchAnchor = [520000, 192, 662016]
      const shadowEye = [520000, 220, 662000]
      const middaySun = [0, 0.96, 0.28] // shines slightly from +Z toward -Z
      wires.setSpans([
        520000 - 300, 270, 662000, 520000 + 300, 270, 662000, 1.0, 0.15,
      ], shadowSpanAnchor)

      // Probe shader evaluating sampleCatenaryWireShadow at 64 world points in one dispatch.
      const probeWgsl = /* wgsl */ `
        ${WIRE_SHADOW_WGSL}
        ${wireShadowBindings(0, 0)}
        @group(0) @binding(3) var<storage, read> pts: array<vec4f>;
        @group(0) @binding(4) var<storage, read_write> outVis: array<f32>;
        @compute @workgroup_size(64) fn cs(@builtin(global_invocation_id) id: vec3u) {
          let i = id.x;
          if (i >= arrayLength(&pts)) { return; }
          let p = pts[i].xyz;
          outVis[i] = sampleCatenaryWireShadow(p, vec3f(0.0, 1.0, 0.0));
        }
      `
      const probeMod = device.createShaderModule({ label: 'wire-shadow-probe', code: probeWgsl })
      const probeComp = await probeMod.getCompilationInfo()
      const shadowCompileErrors = probeComp.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
      const probePipe = await device.createComputePipelineAsync({
        layout: 'auto',
        compute: { module: probeMod, entryPoint: 'cs' },
      })
      const N_PTS = 64
      const ptsBuf = device.createBuffer({ size: N_PTS * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const outBuf = device.createBuffer({ size: N_PTS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const readBuf = device.createBuffer({ size: N_PTS * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const probeBg = device.createBindGroup({
        layout: probePipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: wires.shadowUniformBuffer } },
          { binding: 1, resource: wires.shadowTextureView },
          { binding: 2, resource: wires.shadowSampler },
          { binding: 3, resource: { buffer: ptsBuf } },
          { binding: 4, resource: { buffer: outBuf } },
        ],
      })

      // Ground plane y = 200 (70 cells = 7 m below wire mid-span y = 269).
      // Projected shadow centerline on y = 200 is at zShadow = 662000 - (69 / 0.96) * 0.28 = 661979.875.
      const wireMidY = 269
      const zShadowLow = 662000 - ((wireMidY - 200) / middaySun[1]) * middaySun[2]
      const zShadowDeep = 662000 - ((wireMidY - 40) / middaySun[1]) * middaySun[2] // 22.9 m below wire -> softer penumbra
      const zAbove = 662000 + ((295 - wireMidY) / middaySun[1]) * middaySun[2] // 2.6 m ABOVE wire -> must be 1.0!
      const ptsData = new Float32Array(N_PTS * 4)
      // Slots 0..47: 48-sample fine transect across zShadowLow (step 0.25 cells = 2.5 cm, spanning -6..+5.75 cells)
      for (let i = 0; i < 48; i++) {
        const dz = (i - 24) * 0.25
        ptsData[i * 4 + 0] = 520000 - shadowMarchAnchor[0]
        ptsData[i * 4 + 1] = 200 - shadowMarchAnchor[1]
        ptsData[i * 4 + 2] = (zShadowLow + dz) - shadowMarchAnchor[2]
        ptsData[i * 4 + 3] = 0
      }
      // Slot 48: sunlit open ground 30 cells sideways
      ptsData[48 * 4 + 0] = 520000 - shadowMarchAnchor[0]
      ptsData[48 * 4 + 1] = 200 - shadowMarchAnchor[1]
      ptsData[48 * 4 + 2] = (zShadowLow + 30) - shadowMarchAnchor[2]
      // Slot 49: roof surface ABOVE the wire (must stay 1.0)
      ptsData[49 * 4 + 0] = 520000 - shadowMarchAnchor[0]
      ptsData[49 * 4 + 1] = 295 - shadowMarchAnchor[1]
      ptsData[49 * 4 + 2] = zAbove - shadowMarchAnchor[2]
      // Slot 50: deeper ground 23 m below wire (must be softer / higher visibility than 7 m below)
      ptsData[50 * 4 + 0] = 520000 - shadowMarchAnchor[0]
      ptsData[50 * 4 + 1] = 40 - shadowMarchAnchor[1]
      ptsData[50 * 4 + 2] = zShadowDeep - shadowMarchAnchor[2]
      device.queue.writeBuffer(ptsBuf, 0, ptsData)

      const runShadowProbe = async (sunDir, strength) => {
        const enc = device.createCommandEncoder()
        wires.renderShadows(enc, shadowEye, sunDir, shadowMarchAnchor, strength)
        const cpass = enc.beginComputePass()
        cpass.setPipeline(probePipe)
        cpass.setBindGroup(0, probeBg)
        cpass.dispatchWorkgroups(1)
        cpass.end()
        enc.copyBufferToBuffer(outBuf, 0, readBuf, 0, N_PTS * 4)
        device.queue.submit([enc.finish()])
        await readBuf.mapAsync(GPUMapMode.READ)
        const res = new Float32Array(readBuf.getMappedRange().slice(0))
        readBuf.unmap()
        return res
      }

      const visDay = await runShadowProbe(middaySun, 1.0)
      const rendersAfter1 = wires.stats().shadowRenders
      // Second identical call must reuse cached light-space shadow cascades (0 extra renders!).
      await runShadowProbe(middaySun, 1.0)
      const rendersAfter2 = wires.stats().shadowRenders
      // Night / disabled strength=0 must return 1.0 everywhere.
      const visNight = await runShadowProbe(middaySun, 0.0)
      const shadowActiveNight = wires.shadowActive

      let shadowMinVis = 1, shadowSoftSamples = 0, shadowMaxJump = 0
      for (let i = 0; i < 48; i++) {
        shadowMinVis = Math.min(shadowMinVis, visDay[i])
        if (visDay[i] > 0.62 && visDay[i] < 0.96) shadowSoftSamples++
        if (i > 0) shadowMaxJump = Math.max(shadowMaxJump, Math.abs(visDay[i] - visDay[i - 1]))
      }
      const shadowOpenVis = visDay[48]
      const shadowAboveVis = visDay[49]
      const shadowDeepVis = visDay[50]
      const shadowNightMin = Math.min(...visNight.subarray(0, 51))

      ptsBuf.destroy()
      outBuf.destroy()
      readBuf.destroy()

      // Case E (#3053). The odd viewport puts the equator at a pixel centre. A 0.8 px core
      // gives 100%, 50%, 0% coverage at offsets 0, 1, 2. Use a larger allocation to catch bad UVs.
      const fogRows = []
      const size = [321, 181], aspect = size[0] / size[1]
      const attachment = (format, extra = 0) => device.createTexture({
        format, size: [416, 224], usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | extra,
      })
      const hdr = attachment('rgba16float'), motion = attachment('rg16float')
      const depth = attachment('depth32float', GPUTextureUsage.TEXTURE_BINDING)
      const to = { color: hdr.createView(), depth: depth.createView(), size, format: hdr.format }
      const velocity = motion.createView()
      const fog = await createFroxelFog(device, [80, 45, 64])
      const white = Array(3).fill(4 * Math.PI)
      const medium = {
        view: cam, aspect, nearDist: 20, maxDist: 6000, ambientNearDist: 0, baseDensity: 0.01,
        heightDensity: 0, ambientSky: white, ambientGround: white, albedo: [1, 1, 1], sunVisibility: 0,
        noiseAmount: 0, localLights: [], temporalJitter: false, reset: true,
      }
      const dark = { ...lighting, sunColor: [0, 0, 0], ambientColor: [0, 0, 0], hazeDensity: 0, fadeStart: 2500, maxDist: 3000 }
      for (const d of [100, 1420]) {
        wires.clear()
        const z = cam.eye[2] - d, radius = 0.8 * 2 * d * cam.tanHalf / size[1]
        wires.setSpans([cam.eye[0] - d, 200, z, cam.eye[0] + d, 200, z, 0, radius], anchor)
        for (const [name, backdrop, red, skyWeight = 1] of [
          ['sky', 0, .32], ['wall', 3020, .25], ['blended', 2020, .8], ['occluded', 50, .25],
          ['weighted sky', 0, .32, .65], ['lit', 0, .32], ['dry', 0, .32],
        ]) {
          const useFog = name !== 'dry', writeVelocity = name !== 'weighted sky'
          const enc = device.createCommandEncoder()
          const sceneZ = backdrop ? NEAR / backdrop : 0
          enc.beginRenderPass({
            colorAttachments: [
              { view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [red, .44, .6, 1] },
              { view: velocity, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
            ],
            depthStencilAttachment: { view: to.depth, depthLoadOp: 'clear', depthClearValue: sceneZ, depthStoreOp: 'store' },
          }).end()
          const light = name === 'lit' ? { ...dark, ambientColor: [10, 0, 0] } : dark
          wires.prepare(to, cam, light, null, { ndcJitter: [0, 0], prevView: prevCam, prevAspect: aspect, writeVelocity })
          if (useFog) {
            // Refresh once, then carry the integrated volume over different backgrounds.
            if (name === 'sky') fog.update(enc, medium)
            fog.apply(enc, { target: to.color, format: hdr.format, depth: to.depth, viewportSize: size, skyWeight })
          }
          const colors = [{ view: to.color, loadOp: 'load', storeOp: 'store' }]
          if (writeVelocity) colors.push({ view: velocity, loadOp: 'load', storeOp: 'store' })
          const pass = enc.beginRenderPass({
            colorAttachments: colors, depthStencilAttachment: { view: to.depth, depthReadOnly: true },
          })
          pass.setViewport(0, 0, ...size, 0, 1)
          pass.setScissorRect(0, 0, ...size)
          wires.record(pass, useFog ? fog : undefined)
          pass.end()
          device.queue.submit([enc.finish()])
          const [rgb, vel, zs] = await Promise.all([readTex(hdr, 8), readTex(motion, 4), readTex(depth, 4)])
          const rows = [88, 89, 90, 91, 92].map(y => {
            const i = y * hdr.width + 160
            return { r: rgb[i * 4], z: zs[i], vx: vel[i * 2], vy: vel[i * 2 + 1] }
          })
          fogRows.push({ name, d, backdrop, red, skyWeight, rows, offAxis: rgb[(90 * hdr.width + 257) * 4] })
        }
      }
      fog.destroy()
      hdr.destroy()
      motion.destroy()
      depth.destroy()

      const validationErr = await device.popErrorScope()
      wires.destroy()
      occBuf.destroy()
      colorTex.destroy()
      velTex.destroy()
      depthTex.destroy()

      return {
        p0, pm, p1, pQuarter, sagShort, sagLong,
        keptCount, sfptTag, loadedA, loadedB, nearbyLen: nearby.length, peeledCount, fogMaxDefault, fadeStartDefault,
        fogRows, compileErrors, shadowCompileErrors, validationErr: validationErr?.message ?? null,
        leftClose, midClose, rightClose,
        distColsHit, distColsTotal, distMaxWidth, distSoftTotal,
        mvx, mvy, marks, closeCenterLuma, distCenterLuma,
        occLeft, occRight, occCenterMinR, hdrColsHit, hdrMaxCenterR, maxDistDefault: CATENARY_DEFAULTS.maxDist,
        shadowMinVis, shadowSoftSamples, shadowMaxJump, shadowOpenVis, shadowAboveVis, shadowDeepVis, shadowNightMin,
        shadowActiveNight, rendersAfter1, rendersAfter2,
      }
    } finally {
      device.destroy()
    }
  }, { bayBytes: Array.from(new Uint8Array(syntheticBay)), wiresBytes: Array.from(wiresBin) })

  // Assertions
  check(gpuRes.p0[1] === 200 && gpuRes.p1[1] === 220 && Math.abs(gpuRes.pm[1] - 202) < 1e-6 && Math.abs(gpuRes.pQuarter[1] - 199) < 1e-6,
    `catenary sag geometry exact (p0.y=${gpuRes.p0[1]}, p0.25.y=${gpuRes.pQuarter[1]}, mid.y=${gpuRes.pm[1]}, p1.y=${gpuRes.p1[1]})`)
  check(gpuRes.sagLong > gpuRes.sagShort && gpuRes.sagShort >= 0.12 && gpuRes.sagLong <= 0.65, `catenary sag scales gently for tensioned trolley spans (${gpuRes.sagShort.toFixed(2)} -> ${gpuRes.sagLong.toFixed(2)} cells)`)
  check(gpuRes.keptCount === 2 && gpuRes.sfptTag === 'SFPT', `stripWireFixtures kept pole+lamp (count=${gpuRes.keptCount}) and preserved SFPT tail (${gpuRes.sfptTag})`)
  check(gpuRes.loadedA === 2 && gpuRes.loadedB === 2 && gpuRes.nearbyLen === 16, `SFWR loadWireSpans + overheadWires deduplicated across tiles (${gpuRes.nearbyLen / 8} unique spans)`)
  check(gpuRes.peeledCount === 5, `peelCollinearWireDuplicates peeled overlapping mid-block duplicate route while preserving 0.6 m twin wire (${gpuRes.peeledCount} spans kept of 7)`)
  check(gpuRes.fogMaxDefault <= 0.25, `default fogMax bounded low to keep backlit golden-hour wires crisp dark silhouettes (fogMax=${gpuRes.fogMaxDefault})`)
  check(gpuRes.fadeStartDefault >= 1400 && gpuRes.maxDistDefault <= 2900, `far fade tapers smoothly inside L0 tile streaming edge (${gpuRes.fadeStartDefault}..${gpuRes.maxDistDefault} cells)`)
  check(gpuRes.hdrColsHit === 120 && gpuRes.hdrMaxCenterR < 0.35,
    `35 m wire stays crisp and dark over 5.0 linear HDR sunlit parapet with zero washout (${gpuRes.hdrColsHit}/120 cols, maxCenterR=${gpuRes.hdrMaxCenterR.toFixed(3)})`)

  check(gpuRes.compileErrors.length === 0 && !gpuRes.validationErr,
    `WGSL shader compiled with 0 errors and 0 WebGPU validation errors (${gpuRes.compileErrors.join('; ') || gpuRes.validationErr || 'ok'})`)
  check(gpuRes.midClose.bestY > gpuRes.leftClose.bestY + 4 && gpuRes.midClose.bestY > gpuRes.rightClose.bestY + 4,
    `rendered catenary droops visibly at mid-span (left y=${gpuRes.leftClose.bestY}, mid y=${gpuRes.midClose.bestY}, right y=${gpuRes.rightClose.bestY})`)
  check(gpuRes.midClose.softPx > 0 && gpuRes.midClose.darkPx <= 6,
    `close wire has smooth AA fringe and thin profile (darkPx=${gpuRes.midClose.darkPx}, softPx=${gpuRes.midClose.softPx})`)
  check(gpuRes.distColsHit === gpuRes.distColsTotal && gpuRes.distMaxWidth <= 5 && gpuRes.distSoftTotal > 0,
    `140 m sub-pixel diagonal wire stays 100% continuous with zero dashed gaps (${gpuRes.distColsHit}/${gpuRes.distColsTotal} cols, maxW=${gpuRes.distMaxWidth}px, softPx=${gpuRes.distSoftTotal})`)
  check(Number.isFinite(gpuRes.mvx) && Number.isFinite(gpuRes.mvy) && Math.abs(gpuRes.mvx) > 0.002 && Math.abs(gpuRes.mvx) < 1.5,
    `analytic camera motion vector written cleanly (mv=[${gpuRes.mvx.toFixed(4)}, ${gpuRes.mvy.toFixed(4)}])`)
  const [moved, still] = gpuRes.marks
  check(moved.near > 100 && moved.far === 0 && still.near === 0 && still.far === 0,
    `a line that moved is drawn with no history (${moved.near} px), one that did not keeps its own (${moved.far}), and so do both once still (${still.near}, ${still.far})`)
  check(gpuRes.distCenterLuma > gpuRes.closeCenterLuma + 0.03 && gpuRes.distCenterLuma < 0.55,
    `distant 140 m wire softens gently into golden-hour haze without washing out to pale tan (close R=${gpuRes.closeCenterLuma.toFixed(3)}, distant R=${gpuRes.distCenterLuma.toFixed(3)})`)
  check(gpuRes.occLeft.bestDrop > 0.5 && gpuRes.occRight.bestDrop > 0.5 && gpuRes.occCenterMinR >= 0.245,
    `depth occlusion against depth32float clean (left drop=${gpuRes.occLeft.bestDrop.toFixed(2)}, right drop=${gpuRes.occRight.bestDrop.toFixed(2)}, center minR=${gpuRes.occCenterMinR.toFixed(3)})`)
  check(gpuRes.shadowCompileErrors.length === 0,
    `WIRE_SHADOW_WGSL compiled with 0 errors (${gpuRes.shadowCompileErrors.join('; ') || 'ok'})`)
  check(gpuRes.shadowMinVis >= 0.24 && gpuRes.shadowMinVis <= 0.72 && gpuRes.shadowOpenVis >= 0.995,
    `sunlit ground darkens cleanly under overhead SF wire with spanAnchor!=marchAnchor (center vis=${gpuRes.shadowMinVis.toFixed(3)}, open=${gpuRes.shadowOpenVis.toFixed(3)})`)
  check(gpuRes.shadowSoftSamples >= 4 && gpuRes.shadowMaxJump < 0.22,
    `wire shadow cross-section has smooth anti-aliased penumbra with zero harsh steps (softSamples=${gpuRes.shadowSoftSamples}, maxStep=${gpuRes.shadowMaxJump.toFixed(3)})`)
  check(gpuRes.shadowAboveVis >= 0.999,
    `surface above/up-sun of overhead wire receives zero shadow (aboveVis=${gpuRes.shadowAboveVis.toFixed(4)})`)
  check(gpuRes.shadowDeepVis > gpuRes.shadowMinVis + 0.05 && gpuRes.shadowDeepVis < 0.98,
    `higher ray-distance shadow softens naturally via solar penumbra attenuation (7m vis=${gpuRes.shadowMinVis.toFixed(3)} -> 23m vis=${gpuRes.shadowDeepVis.toFixed(3)})`)
  check(gpuRes.shadowNightMin >= 0.9999 && !gpuRes.shadowActiveNight,
    `night/overcast strength=0 produces exact 1.0 visibility with shadowActive=false (minVis=${gpuRes.shadowNightMin.toFixed(4)})`)
  check(gpuRes.rendersAfter1 === 2 && gpuRes.rendersAfter2 === 2,
    `wire shadow cascades cache static spans across unchanged camera/sun frames (renders ${gpuRes.rendersAfter1} -> ${gpuRes.rendersAfter2})`)
  // Independent Beer-Lambert solution for a white equilibrium medium starting 2 m forward.
  // No slice interpolation, shader helper or GPU background readback enters the expected values.
  for (const { name, d, backdrop, red, skyWeight, rows, offAxis } of gpuRes.fogRows) {
    const fog = (r, cells, rayLength = 1) => name === 'dry' ? r : 1 - (1 - r) * Math.exp(-.01 * (cells / 10 - 2) * rayLength)
    const bg = red + skyWeight * (fog(red, backdrop || 6000) - red)
    const covered = name !== 'occluded'
    // Horizontal lit cylinder under 10 units of ambient. Top and bottom see different hemispheres.
    const material = name === 'lit' ? [0, .26, .1015, .063, 0] : [0, 0, 0, 0, 0]
    const vx = 5 / (2 * d * Math.tan(35 * Math.PI / 180) * (321 / 181))
    const ok = rows.every(({ r, z, vx: x, vy: y }, i) => {
      const a = covered ? [0, .5, 1, .5, 0][i] : 0
      const expected = bg + a * (fog(material[i], d) - bg)
      const motion = a && name !== 'weighted sky' ? vx : 0
      return Math.abs(r - expected) < .01
        && z === Math.fround(backdrop ? 1 / backdrop : 0) && Math.abs(x - motion) < .0001 && Math.abs(y) < .0001
    })
    check(ok, `${d / 10} m wire over ${name}: coverage, unchanged depth and velocity (R=${rows.map(p => p.r.toFixed(4))})`)
    if (name === 'sky' && d === 1420) {
      const length = Math.hypot(1, 2 * (257 - 160) * Math.tan(35 * Math.PI / 180) / 181)
      check(Math.abs(offAxis - fog(0, d, length)) < .015, `oblique wire uses forward depth (R=${offAxis})`)
    }
  }
} catch (error) {
  check(false, error.stack ?? String(error))
}

await finish('catenary-wires')
