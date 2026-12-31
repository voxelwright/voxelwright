// Real WebGPU regression check for Halton ndcJitter, stationary velocity cancellation,
// far-cull parity, matched-jitter roof stability, and Bay horizon (hills + sea) in `far.ts` & `far-cull.ts`:
//   1. `far.ts` (`farVertex`): shifting jitter from (-0.5, -0.5) to (+0.5, +0.5) shifts far faces by (-1, -1) px.
//   2. `far.ts` (`motionAt`): on a stationary camera with non-zero jitter, `fsVel` / `fsOpaqueVel` emit exact (0, 0)
//      velocity (jitter cancels against unjittered `prevViewProj`).
//   3. `far.ts` (`ours` roof stability): against a matched-jitter marched depth buffer of an oblique roof, a coplanar
//      far roof produces 0 flickering pixels across 4 Halton jitter phases.
//   4. `far-cull.ts` (`- v.jitter.zw` in PREP/TEST): pixel-by-pixel parity (`off === 0`) against unculled `far.ts`
//      under non-zero jitter across sub-pixel strips and faces straddling all 4 screen edges.
//   4b. the same for a tree's crown, whose corners the vertex shader bends (`crownBend`): no holes to the sky.
//   5. `far.ts` (`vsHorizon` hills + `horizon` sea): both the East Bay DEM hill mesh and the analytic sea ray shift
//      with `ndcJitter` and emit `< 0.05 px` stationary velocity in `fsHorizonVel`.
//   6. `far.ts` (`farAir`): the open sea ends in the sky as it is drawn, by day (the look and air tables) and by night (the
//      painted sky), and none of the eight rows under the horizon is brighter than that sky (#2580: a white band by day, a blue one by night).
//
//   node engine/test/far-jitter.mjs
import { start } from './kit.mjs'

const { url, page: open, check, failures, finish } = await start()

try {
  const page = await open({ size: [320, 240], dpr: 1 })
  await page.route('**/far-jitter*', (r) => r.fulfill({
    contentType: 'text/html',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><title>Far Jitter</title>',
  }))

  // Builds a valid uncompressed FAR1 tile with one or more sections.
  const makeFarTile = (sectionSpecs) => {
    const allFaces = []
    const sections = []
    for (const sec of sectionSpecs) {
      const startFace = allFaces.length
      for (const f of sec.faces) allFaces.push(f)
      sections.push({
        pos: sec.pos,
        cell: sec.cell ?? 1,
        c0: [1, 0, 0],
        c2: [0, 0, 1],
        layer: sec.layer ?? 'wall',
        lo: sec.lo,
        hi: sec.hi,
        runs: [{ way: sec.way ?? 0, start: startFace, count: sec.faces.length, lods: [sec.faces.length] }],
      })
    }
    const faceBytes = new Uint8Array(allFaces.length * 20)
    const dv = new DataView(faceBytes.buffer)
    for (let i = 0; i < allFaces.length; i++) {
      const f = allFaces[i]
      const w0 = ((f.x & 0x7ff) | ((f.z & 0x7ff) << 11) | ((f.lu & 0x3ff) << 22)) >>> 0
      const w1 = ((f.y0 & 0xffff) | ((f.y1 & 0xffff) << 16)) >>> 0
      const w2 = ((f.lw & 0x3ff) | ((f.axis & 3) << 10) | ((f.side & 1) << 12) | (((f.shade ?? 0) & 0xffff) << 13)) >>> 0
      const w3 = (f.rgbStyle ?? 0x00d0b090) >>> 0
      const w4 = (f.id ?? (i + 1)) >>> 0
      const o = i * 20
      dv.setUint32(o + 0, w0, true)
      dv.setUint32(o + 4, w1, true)
      dv.setUint32(o + 8, w2, true)
      dv.setUint32(o + 12, w3, true)
      dv.setUint32(o + 16, w4, true)
    }
    const head = {
      grouped: false,
      styles: [{ storey: 3.2, bay: 3.0, wide: 0.5, tall: 0.5, glass: [40, 60, 80] }],
      sections,
    }
    const jsonBytes = new TextEncoder().encode(JSON.stringify(head))
    const out = new Uint8Array(8 + jsonBytes.length + faceBytes.length)
    out.set([0x46, 0x41, 0x52, 0x31], 0)
    new DataView(out.buffer).setUint32(4, jsonBytes.length, true)
    out.set(jsonBytes, 8)
    out.set(faceBytes, 8 + jsonBytes.length)
    return out
  }

  // Wall tile (128x128 view at eye=[0,400,0], forward=[0,0,1], tanHalf=0.45 => z=6000 spans [-2700..+2700], 1 px = 42.1875 cells):
  //   - Section 0: large centered wall for shift & velocity checks.
  const wallTileBytes = makeFarTile([{
    pos: [-500, 0, 5000],
    cell: 10,
    lo: [-500, 0, 5000],
    hi: [500, 1000, 7000],
    faces: [{ x: 10, z: 100, lu: 80, lw: 80, y0: 100, y1: 900, axis: 2, side: 0, id: 1 }],
  }])

  // Cull stress tile at z = 6000 (cell = 1):
  //   - Sub-pixel vertical & horizontal strips (width 16 cells = 0.379 px) spanning every sub-pixel phase, so ~half
  //     fall between unjittered pixel centers yet hit pixel centers once shifted by jitter.
  //   - Screen-edge faces straddling x = 0, x = 128, y = 0, y = 128 (pixel centers at 0.5 and 127.5).
  const subPixelFacesV = []
  for (let k = 0; k < 24; k++) {
    subPixelFacesV.push({ x: 20 + k * 48, z: 1000, lu: 16, lw: 16, y0: 200, y1: 600, axis: 2, side: 0, id: 10 + k })
  }
  const subPixelFacesH = []
  for (let k = 0; k < 24; k++) {
    const y0 = 100 + k * 48
    subPixelFacesH.push({ x: 100, z: 1000, lu: 500, lw: 500, y0, y1: y0 + 16, axis: 2, side: 0, id: 50 + k })
  }
  // Right edge: world x = 2700 is px = 128.0. Place strip at world x in [2684..2714] => px in [127.62..128.33].
  // Unjittered misses px 127.5 (round(127.61) == 128 == round(128.34)); jitter +0.45 shifts to [127.17..127.88], hitting 127.5!
  // Left edge: world x = -2700 is px = 0.0. Place strip at world x in [-2714..-2684] => px in [-0.33..0.38].
  // Unjittered misses px 0.5; jitter -0.45 shifts to [0.12..0.83], hitting 0.5!
  // Top edge: world y = 3100 is py = 0.0. Place strip at y in [3084..3114] => py in [-0.33..0.38]; jitter -0.45 hits py 0.5!
  // Bottom edge: world y = -2300 is py = 128.0. Use eye.y = 3000 so bottom edge is at y = 300 (positive uint16 y0/y1!):
  // At eye.y = 3000: y = 300 is py = 128.0; y in [286..316] is py in [127.62..128.33]; y = 5700 is py = 0.0; y in [5684..5714] is py in [-0.33..0.38]!
  const cullTileBytes = makeFarTile([
    {
      pos: [-600, 0, 5000],
      cell: 1,
      lo: [-600, 2600, 5999],
      hi: [700, 3400, 6001],
      faces: subPixelFacesV.map((f) => ({ ...f, y0: f.y0 + 2600, y1: f.y1 + 2600 })),
    },
    {
      pos: [-350, 0, 5000],
      cell: 1,
      lo: [-350, 2600, 5999],
      hi: [400, 4000, 6001],
      faces: subPixelFacesH.map((f) => ({ ...f, y0: f.y0 + 2500, y1: f.y1 + 2500 })),
    },
    {
      pos: [2680, 0, 5000],
      cell: 1,
      lo: [2684, 2400, 5999],
      hi: [2714, 3600, 6001],
      faces: [{ x: 4, z: 1000, lu: 30, lw: 30, y0: 2400, y1: 3600, axis: 2, side: 0, id: 91 }],
    },
    {
      pos: [-2720, 0, 5000],
      cell: 1,
      lo: [-2714, 2400, 5999],
      hi: [-2684, 3600, 6001],
      faces: [{ x: 6, z: 1000, lu: 30, lw: 30, y0: 2400, y1: 3600, axis: 2, side: 0, id: 92 }],
    },
    {
      pos: [-400, 0, 5000],
      cell: 1,
      lo: [-400, 5684, 5999],
      hi: [400, 5714, 6001],
      faces: [{ x: 0, z: 1000, lu: 800, lw: 800, y0: 5684, y1: 5714, axis: 2, side: 0, id: 93 }],
    },
    {
      pos: [-400, 0, 5000],
      cell: 1,
      lo: [-400, 286, 5999],
      hi: [400, 316, 6001],
      faces: [{ x: 0, z: 1000, lu: 800, lw: 800, y0: 286, y1: 316, axis: 2, side: 0, id: 94 }],
    },
    // Separate section strictly outside the left screen edge unjittered (since right=[-1,0,0], world x in [2704..2740]
    // projects to px in [-0.95..-0.095]), yet inside the CPU 1.05x frustum margin. Placed at a disjoint Y span (3800..4800)
    // so no other edge face overlaps it: Stage 1 `prep` rejects it without `- v.jitter.zw` (`z1.x <= 0`), while jitter -0.75
    // shifts it to [-0.20..+0.655], hitting col 0 (pixel center 0.5).
    {
      pos: [2700, 0, 5000],
      cell: 1,
      lo: [2704, 3800, 5999],
      hi: [2740, 4800, 6001],
      faces: [{ x: 4, z: 1000, lu: 36, lw: 36, y0: 3800, y1: 4800, axis: 2, side: 0, id: 95 }],
    },
  ])

  // A tree's crown, a ball of metre boxes: its corners are bent in the vertex shader, so the cull must ask with that room.
  const crownFaces = []
  const inCrown = (x, y, z) => (x - 4) ** 2 + (y - 4) ** 2 + (z - 4) ** 2 < 15
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) for (let z = 0; z < 9; z++) {
    if (!inCrown(x, y, z)) continue
    for (const [axis, dx, dy, dz] of [[1, 1, 0, 0], [0, 0, 1, 0], [2, 0, 0, 1]]) for (const side of [0, 1]) {
      const s = side * 2 - 1
      if (inCrown(x + dx * s, y + dy * s, z + dz * s)) continue
      const top = 3600 + y * 10 + (axis === 0 ? side * 10 : 10)
      crownFaces.push({ x, z, lu: 1, lw: 1, y0: axis === 0 ? top - 10 : 3600 + y * 10, y1: top, axis, side, rgbStyle: 0x00306030, id: 7 })
    }
  }
  const crownTileBytes = makeFarTile([{ pos: [-45, 0, 5900], cell: 10, lo: [-45, 3600, 5900], hi: [45, 3700, 6000], layer: 'tree-crown', faces: crownFaces }])

  // Roof tile for matched-jitter coplanar roof stability across Halton phases.
  const roofTileBytes = makeFarTile([{
    pos: [-700, 0, 5000],
    cell: 10,
    lo: [-700, 0, 5000],
    hi: [700, 400, 7000],
    faces: [{ x: 0, z: 10, lu: 140, lw: 140, y0: 0, y1: 200, axis: 0, side: 1, id: 2 }],
  }])

  // Minimal far-away tile so Bay horizon (`bayHorizon: true`) draws without any FAR1 faces in view.
  const horizonDummyBytes = makeFarTile([{
    pos: [0, 0, 0],
    cell: 10,
    lo: [0, 0, 0],
    hi: [100, 100, 100],
    faces: [{ x: 0, z: 0, lu: 10, lw: 10, y0: 0, y1: 10, axis: 0, side: 1, id: 99 }],
  }])

  const listingFor = (path, bytes, tileKey = '0_1') => ({
    size: 5000,
    bands: [0],
    lods: [0],
    tiles: { [tileKey]: [{ path, bytes, sha256: '' }] },
    ground: [],
  })
  const wallListing = listingFor('wall.far', wallTileBytes.byteLength)
  const cullListing = listingFor('cull.far', cullTileBytes.byteLength)
  const crownListing = listingFor('crown.far', crownTileBytes.byteLength)
  const roofListing = listingFor('roof.far', roofTileBytes.byteLength)
  const horizonListing = listingFor('dummy.far', horizonDummyBytes.byteLength, '0_0')

  await page.route('**/synth-wall/far.json', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(wallListing) }))
  await page.route('**/synth-wall/wall.far', (r) => r.fulfill({ contentType: 'application/octet-stream', body: Buffer.from(wallTileBytes) }))
  await page.route('**/synth-cull/far.json', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(cullListing) }))
  await page.route('**/synth-cull/cull.far', (r) => r.fulfill({ contentType: 'application/octet-stream', body: Buffer.from(cullTileBytes) }))
  await page.route('**/synth-crown/far.json', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(crownListing) }))
  await page.route('**/synth-crown/crown.far', (r) => r.fulfill({ contentType: 'application/octet-stream', body: Buffer.from(crownTileBytes) }))
  await page.route('**/synth-roof/far.json', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(roofListing) }))
  await page.route('**/synth-roof/roof.far', (r) => r.fulfill({ contentType: 'application/octet-stream', body: Buffer.from(roofTileBytes) }))
  await page.route('**/synth-horizon/far.json', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(horizonListing) }))
  await page.route('**/synth-horizon/dummy.far', (r) => r.fulfill({ contentType: 'application/octet-stream', body: Buffer.from(horizonDummyBytes) }))

  await page.goto(`${url}/far-jitter?bay=1`)

  const result = await page.evaluate(async ({ wallListing, cullListing, crownListing, roofListing, horizonListing }) => {
    const { openGpu, DEPTH, NEAR, shader } = await import('/probe/gpu.ts')
    const { GLOBALS_BYTES, GLOBALS_LIGHT_SUN_F32, GLOBALS_SKY_GAIN_F32, SHADE_EXTRA_BYTES, SHADE_EXTRA_SKY_EXPOSURES_F32, VELOCITY_FORMAT } = await import('/page/march.ts')
    const { far } = await import('/page/far.ts')

    const gpu = await openGpu()
    const { device } = gpu
    const faults = []
    device.addEventListener('uncapturederror', (e) => faults.push(e.error.message))

    const W = 128, H = 128
    const size = [W, H]
    const format = 'rgba16float'
    const half = (h) => {
      const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 31, m = h & 1023
      return e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15)
    }
    const basis = (forward, rollRad = 0) => {
      const fl = Math.hypot(...forward)
      const f = forward.map((c) => c / fl)
      const up0 = [0, 1, 0]
      const d = f[1]
      let u = [up0[0] - d * f[0], up0[1] - d * f[1], up0[2] - d * f[2]]
      const ul = Math.hypot(...u)
      u = u.map((c) => c / ul)
      let r = [f[1] * u[2] - f[2] * u[1], f[2] * u[0] - f[0] * u[2], f[0] * u[1] - f[1] * u[0]]
      if (rollRad !== 0) {
        const cs = Math.cos(rollRad), sn = Math.sin(rollRad)
        const r2 = r.map((v, i) => v * cs + u[i] * sn)
        const u2 = u.map((v, i) => v * cs - r[i] * sn)
        r = r2; u = u2
      }
      return { forward: f, up: u, right: r }
    }
    // Column-major view-projection matching march/draw.ts viewProjection (reversed-Z infinite: ndc.z = NEAR / d).
    const viewProj = (v, aspect) => {
      const invTx = 1 / (v.tanHalf * aspect)
      const invTy = 1 / v.tanHalf
      const rx = v.right[0] * invTx, ry = v.right[1] * invTx, rz = v.right[2] * invTx
      const ux = v.up[0] * invTy, uy = v.up[1] * invTy, uz = v.up[2] * invTy
      const fx = v.forward[0], fy = v.forward[1], fz = v.forward[2]
      const ex = v.eye[0], ey = v.eye[1], ez = v.eye[2]
      return new Float32Array([
        rx, ux, 0, fx,
        ry, uy, 0, fy,
        rz, uz, 0, fz,
        -(rx * ex + ry * ey + rz * ez),
        -(ux * ex + uy * ey + uz * ez),
        NEAR,
        -(fx * ex + fy * ey + fz * ez),
      ])
    }

    const colourTex = device.createTexture({ size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const velTex = device.createTexture({ size, format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const depthTex = device.createTexture({ size, format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING })
    const to = { color: colourTex.createView(), depth: depthTex.createView(), size, allocSize: size }

    const globalsBuf = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const shadeExtraBuf = device.createBuffer({ size: SHADE_EXTRA_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const screenTex = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
    const aerialTex = device.createTexture({ dimension: '3d', size: [2, 2, 2], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const lookTex = device.createTexture({ size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    // What section 6 sets of the sky, over the plain numbers the other sections draw with.
    let sky = null
    const globalsF32 = new Float32Array(GLOBALS_BYTES / 4)
    const shadeExtraF32 = new Float32Array(SHADE_EXTRA_BYTES / 4)
    const writeMarchBuffers = (v, jx, jy) => {
      // Match march's 64-cell anchor subtraction so `g.eye + seen` matches `prevViewProj` even at SF coordinates.
      const ax = Math.floor(v.eye[0] / 64) * 64
      const ay = Math.floor(v.eye[1] / 64) * 64
      const az = Math.floor(v.eye[2] / 64) * 64
      const relView = { ...v, eye: [v.eye[0] - ax, v.eye[1] - ay, v.eye[2] - az] }
      globalsF32.fill(0)
      globalsF32[0] = relView.eye[0]; globalsF32[1] = relView.eye[1]; globalsF32[2] = relView.eye[2]; globalsF32[3] = v.tanHalf
      globalsF32[4] = v.right[0]; globalsF32[5] = v.right[1]; globalsF32[6] = v.right[2]; globalsF32[7] = W / H
      globalsF32[8] = v.up[0]; globalsF32[9] = v.up[1]; globalsF32[10] = v.up[2]; globalsF32[11] = 1
      globalsF32[12] = v.forward[0]; globalsF32[13] = v.forward[1]; globalsF32[14] = v.forward[2]; globalsF32[15] = 1
      globalsF32[16] = 0.3; globalsF32[17] = 0.85; globalsF32[18] = -0.43; globalsF32[19] = -ay // g.sea relative to anchor
      globalsF32[20] = W; globalsF32[21] = H; globalsF32[22] = (2 * v.tanHalf) / H
      globalsF32[24] = 1; globalsF32[25] = 1; globalsF32[26] = 1; globalsF32[27] = 1
      globalsF32[28] = 0.4; globalsF32[29] = 0.5; globalsF32[30] = 0.7; globalsF32[31] = 1
      globalsF32[32] = 0.7; globalsF32[33] = 0.8; globalsF32[34] = 0.9; globalsF32[35] = 1
      globalsF32[36] = 0.3; globalsF32[37] = 0.5; globalsF32[38] = 0.8; globalsF32[39] = 0.5
      if (sky) { globalsF32[23] = -ay; sky.globals(globalsF32) }
      device.queue.writeBuffer(globalsBuf, 0, globalsF32)

      shadeExtraF32.fill(0)
      shadeExtraF32.set(viewProj(relView, W / H), 0)
      shadeExtraF32[16] = 1 // prevViewProj valid
      shadeExtraF32[17] = W
      shadeExtraF32[18] = H
      shadeExtraF32[20] = jx
      shadeExtraF32[21] = jy
      sky?.extra(shadeExtraF32)
      device.queue.writeBuffer(shadeExtraBuf, 0, shadeExtraF32)
    }
    const mockMarch = {
      globals: globalsBuf,
      shadeExtra: shadeExtraBuf,
      sun: { s: [0.3, 0.85, -0.43] },
      screen: { portal: false, up: 0, view: screenTex.createView() },
      aerialView: aerialTex.createView(),
      skyView: lookTex.createView(),
      skyViewSampler: device.createSampler({}),
      day: 1, rain: 0, cloud: 0, fog: 0, dull: 0, lights: 0, neonLights: [], under: false, fastShade: false,
      farCover() {},
    }
    // Far writes photo fill and gain even without a photo wedge.
    if (![mockMarch.day, mockMarch.dull].every(Number.isFinite)) throw new Error('far lighting requires finite Marcher.day and Marcher.dull')

    const readColorVel = async (enc) => {
      const colBytes = W * H * 8
      const velBytes = W * H * 4
      const read = device.createBuffer({ size: colBytes + velBytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      enc.copyTextureToBuffer({ texture: colourTex }, { buffer: read, bytesPerRow: W * 8 }, size)
      enc.copyTextureToBuffer({ texture: velTex }, { buffer: read, offset: colBytes, bytesPerRow: W * 4 }, size)
      device.queue.submit([enc.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const raw = read.getMappedRange()
      const c16 = new Uint16Array(raw.slice(0, colBytes))
      const v16 = new Uint16Array(raw.slice(colBytes, colBytes + velBytes))
      read.unmap(); read.destroy()
      let count = 0, sumX = 0, sumY = 0, maxVelPx = 0
      const mask = new Uint8Array(W * H)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x
        const a = half(c16[4 * i + 3])
        if (a > 0.05) {
          mask[i] = 1
          count++
          sumX += x
          sumY += y
          const vx = half(v16[2 * i]) * W
          const vy = half(v16[2 * i + 1]) * H
          const vm = Math.hypot(vx, vy)
          if (vm > maxVelPx) maxVelPx = vm
        }
      }
      // The middle column's colours, from the top down.
      const column = Array.from({ length: H }, (_, y) => [0, 1, 2].map((c) => half(c16[4 * (y * W + W / 2) + c])))
      return { count, meanX: count ? sumX / count : NaN, meanY: count ? sumY / count : NaN, maxVelPx, mask, column, c16 }
    }
    const diffMasks = (a, b) => {
      let off = 0
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) off++
      return off
    }
    const meanEdgeY = (mask) => {
      // Mean first covered row across columns that have an upper boundary strictly inside (1..H-2).
      let sum = 0, n = 0
      for (let x = 0; x < W; x++) {
        let first = -1
        for (let y = 0; y < H; y++) if (mask[y * W + x]) { first = y; break }
        if (first > 1 && first < H - 2) { sum += first; n++ }
      }
      return { mean: n ? sum / n : NaN, cols: n }
    }

    // Synthetic matched-jitter marched depth plane `y = planeY`.
    const planeDepthMod = await shader(device, 'test-roof-depth', /* wgsl */ `
      struct P {
        eye: vec3f, tanHalf: f32,
        right: vec3f, aspect: f32,
        up: vec3f, planeY: f32,
        forward: vec3f, pad: f32,
        resJit: vec4f,
      }
      @group(0) @binding(0) var<uniform> p: P;
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        let q = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
        return vec4f(q * 2.0 - 1.0, 0.5, 1.0);
      }
      @fragment fn fs(@builtin(position) at: vec4f) -> @builtin(frag_depth) f32 {
        let uv = ((at.xy + p.resJit.zw) / p.resJit.xy) * 2.0 - 1.0;
        let rd = normalize(p.forward + p.right * (uv.x * p.tanHalf * p.aspect) - p.up * (uv.y * p.tanHalf));
        if (rd.y >= -1e-4) { return 0.0; }
        let t = (p.planeY - p.eye.y) / rd.y;
        if (t <= 0.0) { return 0.0; }
        let along = t * dot(rd, p.forward);
        return clamp(${NEAR.toFixed(1)} / max(along, ${NEAR.toFixed(1)}), 0.0, 1.0);
      }
    `)
    const planeDepthPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: planeDepthMod, entryPoint: 'vs' },
      fragment: { module: planeDepthMod, entryPoint: 'fs', targets: [] },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
    })
    const planeDepthU = device.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const planeDepthBind = device.createBindGroup({ layout: planeDepthPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: planeDepthU } }] })
    const fillRoofDepth = (enc, v, planeY, jx, jy) => {
      device.queue.writeBuffer(planeDepthU, 0, new Float32Array([
        v.eye[0], v.eye[1], v.eye[2], v.tanHalf,
        v.right[0], v.right[1], v.right[2], W / H,
        v.up[0], v.up[1], v.up[2], planeY,
        v.forward[0], v.forward[1], v.forward[2], 0,
        W, H, jx, jy,
      ]))
      const p = enc.beginRenderPass({
        colorAttachments: [],
        depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      })
      p.setPipeline(planeDepthPipe)
      p.setBindGroup(0, planeDepthBind)
      p.draw(3)
      p.end()
    }

    const waitFarLoaded = async (fObj, v) => {
      for (let i = 0; i < 60; i++) {
        writeMarchBuffers(v, 0, 0)
        const enc = device.createCommandEncoder()
        enc.beginRenderPass({ colorAttachments: [{ view: to.color, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' }], depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end()
        fObj.draw(enc, to, v, null)
        device.queue.submit([enc.finish()])
        if (fObj.stats.faces > 0) break
        await new Promise((r) => setTimeout(r, 25))
      }
    }
    const drawFarFrame = async (fObj, v, jx, jy, { culls = false, roofPlaneY = null } = {}) => {
      fObj.culls = culls
      writeMarchBuffers(v, jx, jy)
      const ndcJitter = [(2 * jx) / W, -(2 * jy) / H]
      const enc = device.createCommandEncoder()
      if (roofPlaneY !== null) {
        fillRoofDepth(enc, v, roofPlaneY, jx, jy)
      } else {
        enc.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end()
      }
      enc.beginRenderPass({
        colorAttachments: [
          { view: to.color, loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
          { view: velTex.createView(), loadOp: 'clear', clearValue: [0, 0, 0, 0], storeOp: 'store' },
        ],
      }).end()
      fObj.draw(enc, to, v, velTex.createView(), ndcJitter)
      return readColorVel(enc)
    }

    // ── 1 & 2. `far.ts` wall: silhouette shift + stationary velocity cancellation ──
    const wallFar = await far(device, format, mockMarch, '/synth-wall/far.json', wallListing)
    wallFar.reach = 500
    const wallView = { ...basis([0, 0, 1]), eye: [0, 400, 0], tanHalf: 0.45 }
    await waitFarLoaded(wallFar, wallView)
    const farNeg = await drawFarFrame(wallFar, wallView, -0.5, -0.5)
    const farPos = await drawFarFrame(wallFar, wallView, +0.5, +0.5)
    const farVelCheck = await drawFarFrame(wallFar, wallView, 0.42, -0.37)
    wallFar.destroy?.()

    // ── 3. `far.ts` coplanar oblique roof stability across Halton jitter phases ──
    const roofFar = await far(device, format, mockMarch, '/synth-roof/far.json', roofListing)
    roofFar.reach = 500
    const roofView = { ...basis([0, -0.18, 1]), eye: [0, 1200, 0], tanHalf: 0.35 }
    await waitFarLoaded(roofFar, roofView)
    const haltonPhases = [[-0.45, -0.35], [0.45, -0.25], [-0.25, 0.45], [0.35, 0.40]]
    let coplanarMaxPixels = 0
    for (const [jx, jy] of haltonPhases) {
      const r = await drawFarFrame(roofFar, roofView, jx, jy, { roofPlaneY: 200 })
      if (r.count > coplanarMaxPixels) coplanarMaxPixels = r.count
    }
    // Control well past the 0.5% margin: marched plane at y=175 is 2.5% behind the far roof at y=200 (eye.y=1200),
    // proving `ours()` genuinely draws the far roof when it is cleanly in front of marched depth.
    const controlRoof = await drawFarFrame(roofFar, roofView, 0.25, -0.25, { roofPlaneY: 175 })
    roofFar.destroy?.()

    // ── 4. `far-cull.ts` pixel-by-pixel parity on sub-pixel strips + 4 screen-edge faces ──
    const cullFar = await far(device, format, mockMarch, '/synth-cull/far.json', cullListing)
    cullFar.reach = 500
    cullFar.detail = 0 // do not CPU-cull thin sub-pixel faces; test GPU far-cull directly
    const cullView = { ...basis([0, 0, 1]), eye: [0, 3000, 0], tanHalf: 0.45 }
    await waitFarLoaded(cullFar, cullView)
    for (let i = 0; i < 120; i++) {
      await drawFarFrame(cullFar, cullView, 0.45, 0.45, { culls: true })
      if (cullFar.stats.cull === 'on' || cullFar.stats.error) break
      await new Promise((r) => setTimeout(r, 50))
    }
    const cullState = cullFar.stats.cull
    const cullError = cullFar.stats.error
    const cullPosNo = await drawFarFrame(cullFar, cullView, +0.45, +0.45, { culls: false })
    const cullPosYes = await drawFarFrame(cullFar, cullView, +0.45, +0.45, { culls: true })
    const cullNegNo = await drawFarFrame(cullFar, cullView, -0.45, -0.45, { culls: false })
    const cullNegYes = await drawFarFrame(cullFar, cullView, -0.45, -0.45, { culls: true })
    const cullPrepNo = await drawFarFrame(cullFar, cullView, -0.75, 0.0, { culls: false })
    const cullPrepYes = await drawFarFrame(cullFar, cullView, -0.75, 0.0, { culls: true })
    const cullOffPos = diffMasks(cullPosNo.mask, cullPosYes.mask)
    const cullOffNeg = diffMasks(cullNegNo.mask, cullNegYes.mask)
    const cullOffPrep = diffMasks(cullPrepNo.mask, cullPrepYes.mask)
    // Verify screen edges (col 0, col W-1, row 0, row H-1) were genuinely exercised by the edge strips!
    let edgeHitsPos = 0, edgeHitsNeg = 0, prepEdgeHits = 0
    for (let y = 0; y < H; y++) {
      if (cullPosNo.mask[y * W + (W - 1)]) edgeHitsPos++
      if (cullNegNo.mask[y * W + 0]) edgeHitsNeg++
      if (cullPrepNo.mask[y * W + 0]) prepEdgeHits++
    }
    for (let x = 0; x < W; x++) {
      if (cullPosNo.mask[(H - 1) * W + x]) edgeHitsPos++
      if (cullNegNo.mask[0 * W + x]) edgeHitsNeg++
    }
    cullFar.destroy?.()
    // 4b: a tree's crown with and without the cull, colour by colour.
    const crownFar = await far(device, format, mockMarch, '/synth-crown/far.json', crownListing)
    crownFar.reach = 500
    crownFar.detail = 0
    const crown = { off: 0, count: 0, state: '' }
    for (const [ex, ey] of [[0, 3645], [900, 3900], [-700, 4400]]) {
      const crownView = { ...basis([-ex, 3645 - ey, 5945]), eye: [ex, ey, 0], tanHalf: 0.012 }
      await waitFarLoaded(crownFar, crownView)
      for (let i = 0; i < 120; i++) {
        await drawFarFrame(crownFar, crownView, 0.2, 0.2, { culls: true })
        if (crownFar.stats.cull === 'on' || crownFar.stats.error) break
        await new Promise((r) => setTimeout(r, 50))
      }
      crown.state = crownFar.stats.cull
      const no = await drawFarFrame(crownFar, crownView, 0.2, 0.2, { culls: false })
      const yes = await drawFarFrame(crownFar, crownView, 0.2, 0.2, { culls: true })
      crown.count += no.count
      for (let i = 0; i < W * H * 4; i += 4) if ([0, 1, 2, 3].some((c) => Math.abs(half(no.c16[i + c]) - half(yes.c16[i + c])) > 0.02)) crown.off++
    }
    crownFar.destroy?.()

    // ── 5. `vsHorizon` (East Bay DEM hills) & `horizon()` (analytic sea ray) ──
    const horizonFar = await far(device, format, mockMarch, '/synth-horizon/far.json', horizonListing, { bayHorizon: true })
    horizonFar.reach = 500
    // 5a: Pure East Bay DEM hills silhouette against open sky (`pitch = +1.5°, fov = 2.5°` => bottom ray is +0.25° > 0, so zero sea pixels).
    const rad = (deg) => (deg * Math.PI) / 180
    const dirOf = (yawDeg, pitchDeg) => [
      Math.sin(rad(yawDeg)) * Math.cos(rad(pitchDeg)),
      Math.sin(rad(pitchDeg)),
      -Math.cos(rad(yawDeg)) * Math.cos(rad(pitchDeg)),
    ]
    const hillsView = { ...basis(dirOf(53, 1.5), rad(15)), eye: [526000, 500, 615000], tanHalf: Math.tan(rad(1.25)) }
    const hillsNeg = await drawFarFrame(horizonFar, hillsView, -0.5, -0.5)
    const hillsPos = await drawFarFrame(horizonFar, hillsView, +0.5, +0.5)
    const hillsVel = await drawFarFrame(horizonFar, hillsView, 0.42, -0.37)
    const hillsEdgeNeg = meanEdgeY(hillsNeg.mask)
    const hillsEdgePos = meanEdgeY(hillsPos.mask)
    // 5b: Pure open-ocean analytic sea (well offshore looking SW away from the Bay DEM, rolled 15° so the horizon tilts in X and Y).
    const seaView = { ...basis(dirOf(-135, -2.0), rad(15)), eye: [420000, 1500, 660000], tanHalf: Math.tan(rad(8)) }
    const seaNeg = await drawFarFrame(horizonFar, seaView, -0.5, -0.5)
    const seaPos = await drawFarFrame(horizonFar, seaView, +0.5, +0.5)
    const seaVel = await drawFarFrame(horizonFar, seaView, 0.42, -0.37)
    const seaEdgeNeg = meanEdgeY(seaNeg.mask)
    const seaEdgePos = meanEdgeY(seaPos.mask)
    // 6: Straight and level over the open sea: the row at the horizon beside the sky just over it.
    const toHalf = (v) => { const f = new Float32Array([v]), b = new Uint32Array(f.buffer)[0]; return v === 0 ? 0 : (((b >>> 23) - 112) << 10) | ((b >>> 13) & 1023) }
    const LOOK = [0.9, 1.2, 1.5], AIR = [0.2, 0.3, 0.45, 0.6], NIGHT = [0.02, 0.03, 0.055]
    device.queue.writeTexture({ texture: lookTex }, new Uint16Array([...LOOK, 1].map(toHalf)), { bytesPerRow: 8 }, [1, 1])
    device.queue.writeTexture({ texture: aerialTex }, new Uint16Array(Array.from({ length: 8 }, () => AIR.map(toHalf)).flat()), { bytesPerRow: 16, rowsPerImage: 2 }, [2, 2, 2])
    const levelView = { ...basis(dirOf(-135, 0)), eye: [420000, 2300, 660000], tanHalf: Math.tan(rad(8)) }
    const ends = {}
    for (const [when, day] of [['day', 1], ['night', 0]]) {
      sky = {
        globals: (g) => {
          const l = GLOBALS_LIGHT_SUN_F32, of = day ? LOOK : NIGHT
          g.fill(0, l, l + 40)
          g[26] = day
          g.set([...of.map((v) => v * 0.8 * day), 0], l) // the sun's light; by night there is none, so nothing on the water is the moon's
          g.set([...of.map((v) => v * 0.4), 1], l + 4)
          g.set([...of, 1], l + 8) // the sky overhead
          g.set([...of, 0], l + 12) // and at the horizon
          g[l + 36] = 1 // air.x: the haze's weight
          g.set([1, 1, 0, 1], GLOBALS_SKY_GAIN_F32)
        },
        extra: (e) => {
          e[28] = day // the look table's share of the sky
          e.set([0, 1, 0], 32)
          e.set([0, 1, 0, day], 36) // no cloud, the whole of the air's table
          e.set([1, 1, 1, 1], SHADE_EXTRA_SKY_EXPOSURES_F32)
        },
      }
      const frame = await drawFarFrame(horizonFar, levelView, 0, 0)
      const first = frame.column.findIndex((_, y) => frame.mask[y * W + W / 2])
      ends[when] = { sky: day ? LOOK : NIGHT, first, rows: first < 0 ? [] : frame.column.slice(first) }
    }
    sky = null
    horizonFar.destroy?.()

    await device.queue.onSubmittedWorkDone()
    return {
      faults,
      farNeg: { count: farNeg.count, meanX: farNeg.meanX, meanY: farNeg.meanY },
      farPos: { count: farPos.count, meanX: farPos.meanX, meanY: farPos.meanY },
      farVelMax: farVelCheck.maxVelPx,
      farVelCount: farVelCheck.count,
      coplanarMaxPixels,
      controlRoofPixels: controlRoof.count,
      cullState, cullError, crown,
      cullPosCount: cullPosNo.count, cullNegCount: cullNegNo.count,
      cullOffPos, cullOffNeg, cullOffPrep, edgeHitsPos, edgeHitsNeg, prepEdgeHits,
      hills: {
        negCount: hillsNeg.count, posCount: hillsPos.count,
        edgeNeg: hillsEdgeNeg.mean, edgePos: hillsEdgePos.mean, cols: Math.min(hillsEdgeNeg.cols, hillsEdgePos.cols),
        velMax: hillsVel.maxVelPx, velCount: hillsVel.count,
      },
      sea: {
        negCount: seaNeg.count, posCount: seaPos.count,
        edgeNeg: seaEdgeNeg.mean, edgePos: seaEdgePos.mean, cols: Math.min(seaEdgeNeg.cols, seaEdgePos.cols),
        velMax: seaVel.maxVelPx, velCount: seaVel.count,
      },
      ends,
    }
  }, { wallListing, cullListing, crownListing, roofListing, horizonListing })

  const dFarX = result.farPos.meanX - result.farNeg.meanX
  const dFarY = result.farPos.meanY - result.farNeg.meanY
  check(
    result.farNeg.count > 200 && result.farPos.count > 200 && Math.abs(dFarX + 1.0) < 0.25 && Math.abs(dFarY + 1.0) < 0.25,
    `far.ts farVertex shifts silhouette with ndcJitter: dx=${dFarX.toFixed(3)} dy=${dFarY.toFixed(3)} (want -1.0, -1.0; pixels ${result.farNeg.count}/${result.farPos.count})`,
  )
  check(
    result.farVelCount > 200 && result.farVelMax < 0.05,
    `far.ts stationary motionAt cancels jitter: maxVel=${result.farVelMax.toFixed(4)} px (want < 0.05 px)`,
  )
  check(
    result.coplanarMaxPixels === 0 && result.controlRoofPixels > 200,
    `far.ts matched-jitter coplanar oblique roof has zero flicker across 4 Halton phases (max leaked=${result.coplanarMaxPixels}) while 2.5%-behind control draws (${result.controlRoofPixels} px > 200)`,
  )
  check(
    result.cullState === 'on' && result.cullPosCount > 100 && result.cullNegCount > 100
      && result.edgeHitsPos >= 10 && result.edgeHitsNeg >= 10 && result.prepEdgeHits >= 10
      && result.cullOffPos === 0 && result.cullOffNeg === 0 && result.cullOffPrep === 0,
    `far-cull pixel-by-pixel parity under jitter (${result.cullState}${result.cullError ? `: ${result.cullError}` : ''}): +0.45 off=${result.cullOffPos}/${result.cullPosCount} (edge=${result.edgeHitsPos}), -0.45 off=${result.cullOffNeg}/${result.cullNegCount} (edge=${result.edgeHitsNeg}), prep off-edge off=${result.cullOffPrep} (edge=${result.prepEdgeHits})`,
  )
  check(
    result.crown.state === 'on' && result.crown.count > 3000 && result.crown.off <= result.crown.count * 0.002,
    `far-cull leaves no holes in a tree's bent crown (${result.crown.state}): ${result.crown.off} of ${result.crown.count} px differ from the crown drawn whole (want at most 1 in 500)`,
  )
  const dHillsY = result.hills.edgePos - result.hills.edgeNeg
  check(
    result.hills.cols >= 40 && Math.abs(dHillsY + 1.0) < 0.35 && result.hills.velCount > 200 && result.hills.velMax < 0.05,
    `far.ts vsHorizon (East Bay hills) shifts with ndcJitter and cancels stationary vel: dy=${dHillsY.toFixed(3)} (want -1.0; cols=${result.hills.cols}), maxVel=${result.hills.velMax.toFixed(4)} px`,
  )
  const dSeaY = result.sea.edgePos - result.sea.edgeNeg
  check(
    result.sea.cols >= 40 && Math.abs(dSeaY + 1.0) < 0.35 && result.sea.velCount > 200 && result.sea.velMax < 0.05,
    `far.ts horizon() analytic sea shifts with ndcJitter and cancels stationary vel: dy=${dSeaY.toFixed(3)} (want -1.0; cols=${result.sea.cols}), maxVel=${result.sea.velMax.toFixed(4)} px`,
  )
  for (const [when, { sky, first, rows }] of Object.entries(result.ends)) {
    const say = (c) => c.map((v) => v.toFixed(3)).join(' ')
    const off = rows.length ? Math.max(...rows[0].map((v, c) => Math.abs(v / sky[c] - 1))) : Infinity
    const over = Math.max(...rows.slice(0, 8).map((row) => Math.max(...row.map((v, c) => v / sky[c]))))
    check(
      first >= 62 && first <= 66 && off < 0.04 && over < 1.04,
      `far.ts farAir: by ${when} the sea ends in the sky it stands before: at the horizon (row ${first}) ${rows.length ? say(rows[0]) : 'nothing'} under a sky of ${say(sky)}, and at most ${over.toFixed(2)} of the sky's light on the eight rows under it, 13 km off and more (want within 0.04, at most 1.04)`,
    )
  }
  check(result.faults.length === 0, `no GPU validation errors${result.faults.length ? `: ${result.faults.join('; ')}` : ''}`)
} catch (e) {
  failures.push(String(e?.stack ?? e))
}
await finish('far-jitter')
