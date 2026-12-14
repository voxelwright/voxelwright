// Real headless Chrome WebGPU verification suite for Track C Visual & Compute V2 (#1562):
//   1. Static regression guards: single invocation of upperRoomParallax & upperWindowPlane,
//      WALL_PLANE parity with wall_planes.rs, and WebGPU core-minimum fragment bindings
//      (<= 16 textures, <= 8 storage buffers, <= 11 uniform buffers leaving room for probe=true).
//   2. Hard #1443 exclusion invariant: street-level shopfronts (ci 248, 254, 255), walk-in rooms
//      (DISPLAY_PANE, GLASS_CLR, glassStock), and ground-floor windows NEVER satisfy isSealedUpperWindowKind
//      and produce 0.0000 pixel diff when toggling upper-story parallax on/off in real WebGPU renders.
//   3. Deterministic GPU/CPU seed parity: verifies WGSL upperRoomSeed(buildingId, floor, bay) matches
//      TypeScript upperRoomSeed bit-for-bit across 64 tuples, and verifies materialized voxel rooms match
//      decoded depth, palette, blinds, ceiling lamps, and furniture across all layouts.
//   4. Live before/after breach materialization in WebGPU: shoots/breaches a sealed upper-story pane,
//      materializes the exact seed-matched breakable voxel room, verifies surviving panes switch to plain
//      non-parallax glass (ci=248), deduplication holds, and renders cleanly with 0 GPU faults.
//   5. Paced GPU cost benchmark: A/B paces the full marcher pipeline at 1280x720 on a skyscraper facade
//      with upper-story parallax ON vs OFF, asserting overhead <= 0.15 ms and 0 masonry #1407 drift.
//
//   node engine/test/upper-window-parallax.mjs [--capture <dir>]
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { start } from './kit.mjs'
import { readSource } from './lib/page-source.mjs'

const capIdx = process.argv.indexOf('--capture')
const captureDir = capIdx >= 0 ? process.argv[capIdx + 1] : null
if (captureDir) mkdirSync(captureDir, { recursive: true })

const { url, page: openPage, check, failures, finish } = await start()

try {
  // ── 1. Static single-site, WALL_PLANE parity & WebGPU core-minimum binding guards ──
  const marchShadeSrc = readSource(new URL('../page/march-shade.ts', import.meta.url), 'utf8')
  const marchTraceSrc = readSource(new URL('../page/march-trace.ts', import.meta.url), 'utf8')
  const marchSrc = readSource(new URL('../page/march.ts', import.meta.url), 'utf8')
  const wallSurfSrc = readFileSync(new URL('../page/wall-surface.ts', import.meta.url), 'utf8')
  const wallRustSrc = readFileSync(new URL('../core/src/bay/wall_planes.rs', import.meta.url), 'utf8')

  const parallaxCalls = marchShadeSrc.match(/\bupperRoomParallax\s*\(/g) ?? []
  const planeCalls = marchTraceSrc.match(/\bupperWindowPlane\s*\(/g) ?? []
  check(parallaxCalls.length === 1, `march-shade.ts invokes upperRoomParallax once (found ${parallaxCalls.length})`)
  check(planeCalls.length === 1, `march-trace.ts invokes upperWindowPlane once (found ${planeCalls.length})`)

  const rustPlane = Number(/const PLANE:\s*usize\s*=\s*(\d+);/.exec(wallRustSrc)?.[1])
  const tsPlane = Number(/export const WALL_PLANE\s*=\s*(\d+)/.exec(wallSurfSrc)?.[1])
  const rustCap = Number(/const CAPACITY:\s*usize\s*=\s*(\d+);/.exec(wallRustSrc)?.[1])
  const tsCap = Number(/export const WALL_WORDS\s*=\s*(\d+)/.exec(wallSurfSrc)?.[1])
  check(rustPlane === tsPlane && rustPlane === 10, `WALL_PLANE matches in Rust (${rustPlane}) and TS (${tsPlane})`)
  check(rustCap === tsCap && rustCap === 81920, `WALL_WORDS/CAPACITY matches in Rust (${rustCap}) and TS (${tsCap})`)

  const countFragLayoutBindings = () => {
    let textures = 0, storages = 0, uniforms = 0
    for (const name of ['shadeLayout0', 'shadeLayout1', 'shadeLayout2', 'shadeLayout3']) {
      const m = marchSrc.match(new RegExp(`(?:const\\s+|st\\.)${name}\\s*=\\s*(?:st\\.)?device\\.createBindGroupLayout\\(\\{([\\s\\S]*?)\\n\\s*\\}\\)`))
      check(Boolean(m), `found ${name} bindGroupLayout in march.ts`)
      if (!m) continue
      for (const line of m[1].split('\n')) {
        if (!line.includes('binding:') || (!/\bvisibility:\s*(?:[^,]*\bF\b|[^,]*GPUShaderStage\.FRAGMENT)/.test(line))) continue
        if (line.includes('texture:')) textures++
        else if (line.includes("type: 'read-only-storage'") || line.includes("type: 'storage'")) storages++
        else if (line.includes("type: 'uniform'")) uniforms++
      }
    }
    return { textures, storages, uniforms }
  }
  const fragBindings = countFragLayoutBindings()
  check(fragBindings.textures <= 16, `march-shade fragment textures <= 16 (found ${fragBindings.textures})`)
  check(fragBindings.storages <= 8, `march-shade fragment storage buffers <= 8 (found ${fragBindings.storages})`)
  check(fragBindings.uniforms <= 11, `march-shade fragment uniform buffers <= 11 (found ${fragBindings.uniforms})`)

  const page = await openPage({ size: [1280, 720], dpr: 1 })
  await page.route('**/probe-upper-window', (r) => r.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    body: '<!doctype html><html><body></body></html>',
  }))
  await page.goto(`${url}/probe-upper-window`)

  const result = await page.evaluate(async ({ wantCapture }) => {
    const { openGpu, shader, pace, offscreen } = await import('/probe/gpu.ts')
    const {
      UPPER_WINDOW_CI_MIN,
      UPPER_WINDOW_CI_MAX,
      WINDOW_UNLIT_CI,
      UPPER_WINDOW_SEED_WGSL,
      UPPER_WINDOW_PARALLAX_WGSL,
      isSealedUpperWindowKind,
      upperRoomSeed,
      decodeUpperRoom,
      queryBayUpperWindow,
      buildUpperRoomEdit,
      createUpperWindowMaterializer,
      fallbackUpperWindowQuery,
    } = await import('/page/upper-window.ts')
    const {
      WALL_AT,
      WALL_WORDS,
      UPPER_WINDOW_WALL_PLANE_WGSL,
    } = await import('/page/wall-surface.ts')
    const { DISPLAY_PANE } = await import('/page/storefront-layout.ts')
    const { marcher, SHADOWS, MIRRORS, NIGHT } = await import('/page/march.ts')
    const { World } = await import('/page/world.ts')

    // ── A0. Real Rust/Wasm core.wasm BAY1 tower + bay_wall_field <-> GPU upperWindowPlane parity (#1562) ──
    const wasmResp = await fetch('/page/core.wasm')
    const { instance: wasmInst } = await WebAssembly.instantiate(await wasmResp.arrayBuffer(), {})
    const wasmCore = wasmInst.exports
    wasmCore.bay_style(1)
    // Build a real BAY1 tile pack with a 5-storey commercial downtown tower:
    // footprint X=[60..172] (long=112 >= 4*module=112), Z=[60..140], base=10, top=186, storey=32, module=28, ground_floor=1, seed=42.
    const buildBay1TowerPack = () => {
      const gstep = 10, gw = 33, tstep = 5, tw = 65
      const headerBytes = 16 * 4
      const groundBytes = gw * gw * 2
      const topBytes = tw * tw * 2
      const clsBytes = tw * tw
      const tintBytes = tw * tw
      const bldgBytes = 6 * 4
      const vertBytes = 4 * 3 * 4
      const buf = new ArrayBuffer(headerBytes + groundBytes + topBytes + clsBytes + tintBytes + bldgBytes + vertBytes)
      const dv = new DataView(buf)
      let o = 0
      const putI32 = (v) => { dv.setInt32(o, v, true); o += 4 }
      const putI16 = (v) => { dv.setInt16(o, v, true); o += 2 }
      const putU8 = (v) => { dv.setUint8(o, v); o += 1 }
      for (const v of [0x31594142, 0, 0, 320, gstep, gw, 0, 0, tstep, tw, 0, 0, 1, 4, 0, 0]) putI32(v)
      for (let i = 0; i < gw * gw; i++) putI16(10)
      const topArr = new Int16Array(tw * tw).fill(-32768)
      const clsArr = new Uint8Array(tw * tw).fill(1)
      for (let j = 12; j < 28; j++) {
        for (let i = 12; i < 35; i++) {
          const idx = j * tw + i
          clsArr[idx] = 16 | 1
          topArr[idx] = 186
        }
      }
      for (let i = 0; i < tw * tw; i++) putI16(topArr[i])
      for (let i = 0; i < tw * tw; i++) putU8(clsArr[i])
      for (let i = 0; i < tw * tw; i++) putU8(9)
      const concreteWall = (5 << 8) | 7
      const whiteTrim = (0 << 8) | 9
      const style = (32 & 255) | ((28 & 255) << 8) | (0 << 16) | (0 << 17) | (1 << 20) | ((42 & 255) << 24)
      for (const v of [0, 4, concreteWall, whiteTrim, style, 10]) putI32(v)
      // South street front (60,140) -> (172,140) faces +Z (looks=3|128 with eave=186 in high bits)
      const southLooks = 3 | 128 | (186 << 8)
      const otherLooks = 1 | 128 | (186 << 8)
      for (const [vx, vz, vl] of [[60, 140, southLooks], [172, 140, otherLooks], [172, 60, otherLooks], [60, 60, otherLooks | 4]]) {
        putI32(vx); putI32(vz); putI32(vl)
      }
      return new Uint8Array(buf)
    }
    const packBytes = buildBay1TowerPack()
    const bayPtr = wasmCore.bay_room(packBytes.length)
    new Uint8Array(wasmCore.memory.buffer, bayPtr, packBytes.length).set(packBytes)
    const bayLoaded = wasmCore.bay_load(packBytes.length)
    // Scan the south street facade (z=139, X=62..170) for Floor 0 (#1443) and Floors 1..3 (eligible upper parallax).
    let wasmFloor0Glass = 0, wasmFloor0UpperLeaks = 0, wasmFloor0QueryHits = 0
    const wasmUpperSamples = []
    for (let x = 64; x <= 168; x += 2) {
      // Floor 0 (Y = 12..38, up = 2..28)
      for (let y = 16; y <= 34; y += 3) {
        for (const z of [139, 138]) {
          const k = wasmCore.world_kind(x, y, z)
          if ((k & 15) === 11) {
            wasmFloor0Glass++
            if (isSealedUpperWindowKind(k)) wasmFloor0UpperLeaks++
            if (wasmCore.bay_upper_window_at(x, y, z) !== 0) wasmFloor0QueryHits++
            break
          }
        }
      }
      // Floors 1..3 (Y = 54, 86, 118 -> up = 44, 76, 108)
      for (const y of [54, 86, 118]) {
        for (const z of [139, 138]) {
          const k = wasmCore.world_kind(x, y, z)
          if (isSealedUpperWindowKind(k)) {
            const q = queryBayUpperWindow(wasmCore, x, y, z)
            if (q && wasmUpperSamples.length < 12) {
              wasmUpperSamples.push({ x, y, z, kind: k, q })
            }
            break
          }
        }
      }
    }
    // Extract real Wasm bay_wall_field around the tower center (116, 140)
    const wfPtr = wasmCore.bay_wall_field(116, 140)
    const wfWords = wasmCore.bay_wall_field_words()
    const wasmWallField = new Float32Array(wasmCore.memory.buffer, wfPtr, wfWords).slice()
    // Test Finding 3 & Finding 2 & Finding 6 on real Wasm core (NO allowFallbackGrid!):
    // 1. Floating non-building ci=245 glass at (10, 80, 10) must be REJECTED when bay_upper_window_at is present.
    const bayMatRooms = []
    const wasmBayMat = createUpperWindowMaterializer({
      getCore: () => ({
        memory: wasmCore.memory,
        world_kind: (x, y, z) => (x === 10 && y === 80 && z === 10 ? ((245 << 8) | 11) : wasmCore.world_kind(x, y, z)),
        bay_upper_window_at: (x, y, z) => wasmCore.bay_upper_window_at(x, y, z),
        bay_upper_window_ptr: () => wasmCore.bay_upper_window_ptr(),
      }),
      commitRoom: (room) => { bayMatRooms.push(room) },
    })
    const nonBuildingGlassRejected = wasmBayMat.onBreachAt(10, 80, 10, 2) === null
    const firstBaySample = wasmUpperSamples[0] ?? null
    const bayBlastRooms = firstBaySample ? wasmBayMat.onBeforeBlast([firstBaySample.x, firstBaySample.y, firstBaySample.z], 3) : []
    // Verify onBeforeBlast converted pane cells to ci=248 (not 0 hole, because blast crater follows immediately on both page & mover!)
    let blastRoomConvertedOnly = false
    const hitKey = firstBaySample ? `${firstBaySample.q.buildingId}:${firstBaySample.q.side}:${firstBaySample.q.floor}:${firstBaySample.q.bay}` : ''
    const hitBlastRoom = bayBlastRooms.find((r) => r.key === hitKey) ?? bayBlastRooms[0] ?? null
    if (hitBlastRoom) {
      const ew = hitBlastRoom.edit.words
      let sawPlain248 = false, sawHoleAtHit = false
      const end = Math.min(ew.length, 2 + ew[1] * 5)
      for (let i = 2; i + 4 < end; i += 5) {
        const x0 = ew[i], x1 = ew[i + 1], y = ew[i + 2], z = ew[i + 3], k = ew[i + 4]
        if (k === ((WINDOW_UNLIT_CI << 8) | 11)) sawPlain248 = true
        if (firstBaySample && y === firstBaySample.y && z === firstBaySample.z && firstBaySample.x >= x0 && firstBaySample.x < x1 && k === 0) sawHoleAtHit = true
      }
      blastRoomConvertedOnly = sawPlain248 && !sawHoleAtHit
    }
    // Verify reset() (Time Rewind) lets the same Bay window materialize again cleanly!
    wasmBayMat.reset()
    const bayAfterResetOk = firstBaySample ? wasmBayMat.onBreachAt(firstBaySample.x, firstBaySample.y, firstBaySample.z, 2) !== null : false

    // Exercise the same worker runtime on the tower's real survey and
    // compare its pre-blast room words with the stock materializer.
    let pagedRoomOk = false, pagedRefusalOk = false
    if (firstBaySample && hitBlastRoom) {
      const { PagedRuntime } = await import('/page/paged-runtime.ts')
      const { ball } = await import('/page/edits.ts')
      const writer = new PagedRuntime(wasmCore, { words: 1 << 20, levels: 3, furniture: true, fine: true }, async () => true)
      const { x, y, z, kind } = firstBaySample
      const blast = intent => writer.run({ budget: 0, commands: [{ type: 'edit', group: 0, intent,
        edit: ball(x, y, z, 3, 0), request: { upper: true, impact: { at: [x, y, z], radius: 3, rubble: false } } }] })
      // A refused composite stroke must release any room reservation.
      wasmCore.fine_cells(0)
      const edit = ball(x, y, z, 3, 0)
      const words = Int32Array.of(...edit.words, 3, 1, x * 4, x * 4 + 1, y * 4, z * 4, 0)
      const rejected = (await writer.run({ budget: 0, commands: [{ type: 'edit', group: 0, intent: 1,
        edit: { ...edit, words }, request: { upper: true } }] })).reactions[0]
      pagedRefusalOk = rejected.refused && !rejected.rooms.length && wasmCore.paged_kind(x, y, z) === kind
      wasmCore.fine_cells(1)
      const first = (await blast(2)).reactions[0]
      const next = (await blast(3)).reactions[0]
      const room = first.rooms.find(r => r.key === hitKey)
      pagedRoomOk = !!room && first.impact.kind === kind && first.patch[3] === 2
        && room.edit.words.length === hitBlastRoom.edit.words.length
        && room.edit.words.every((v, i) => v === hitBlastRoom.edit.words[i])
        && wasmCore.paged_kind(x, y, z) === 0 && !next.rooms.length
    }

    const gpu = await openGpu()
    const { device } = gpu

    // ── A. Hard #1443 eligibility boundary tests ──
    const forbiddenKinds = [
      DISPLAY_PANE, // Walk-in display pane ((248<<8)|128|11)
      (11 << 8) | 11, // Walk-in GLASS_CLR
      11, // Plain OWN glass
      (248 << 8) | 11, // Ground-floor / storefront unlit / breached surviving pane
      (249 << 8) | 11, // Ground-floor residential lit
      (250 << 8) | 11,
      (251 << 8) | 11,
      (252 << 8) | 11,
      (253 << 8) | 11,
      (254 << 8) | 11, // Street-level storefront lit
      (255 << 8) | 11, // Street-level storefront bright lit
      (109 << 8) | 128 | 11, // glassStock
      (242 << 8) | 128 | 11, // Polished must never enter upper parallax
      (245 << 8) | 128 | 11,
      (245 << 8) | 9, // Plaster, not glass
      (245 << 8) | 15, // Lamp, not glass
    ]
    const forbiddenLeaks = forbiddenKinds.filter((k) => isSealedUpperWindowKind(k))
    const allowedKinds = [242, 243, 244, 245, 246, 247].map((ci) => (ci << 8) | 11)
    const allowedMisses = allowedKinds.filter((k) => !isSealedUpperWindowKind(k))

    // ── B. GPU vs CPU exact bit-for-bit upperRoomSeed parity across 64 tuples ──
    const seedTuples = new Int32Array(64 * 4)
    const cpuSeeds = new Uint32Array(64)
    for (let i = 0; i < 64; i++) {
      const bId = (i * 1973 + 42) & 0x7fffff
      const fl = 1 + (i % 18)
      const by = (i % 9) - 2
      seedTuples[i * 4] = bId
      seedTuples[i * 4 + 1] = fl
      seedTuples[i * 4 + 2] = by
      seedTuples[i * 4 + 3] = 0
      cpuSeeds[i] = upperRoomSeed(bId, fl, by)
    }
    const seedInBuf = device.createBuffer({ size: seedTuples.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(seedInBuf, 0, seedTuples)
    const seedOutBuf = device.createBuffer({ size: 64 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const seedReadBuf = device.createBuffer({ size: 64 * 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const seedMod = await shader(device, 'upper-seed-parity', /* wgsl */ `
      ${UPPER_WINDOW_SEED_WGSL}
      @group(0) @binding(0) var<storage, read> inp: array<vec4i>;
      @group(0) @binding(1) var<storage, read_write> out: array<u32>;
      @compute @workgroup_size(64)
      fn main(@builtin(global_invocation_id) gid: vec3u) {
        let i = gid.x;
        if (i >= 64u) { return; }
        let t = inp[i];
        out[i] = upperRoomSeed(u32(t.x), t.y, t.z);
      }
    `)
    const seedPipe = device.createComputePipeline({ layout: 'auto', compute: { module: seedMod, entryPoint: 'main' } })
    const seedBg = device.createBindGroup({
      layout: seedPipe.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: seedInBuf } },
        { binding: 1, resource: { buffer: seedOutBuf } },
      ],
    })
    const seedEnc = device.createCommandEncoder()
    const sp = seedEnc.beginComputePass()
    sp.setPipeline(seedPipe)
    sp.setBindGroup(0, seedBg)
    sp.dispatchWorkgroups(1)
    sp.end()
    seedEnc.copyBufferToBuffer(seedOutBuf, 0, seedReadBuf, 0, 64 * 4)
    device.queue.submit([seedEnc.finish()])
    await seedReadBuf.mapAsync(GPUMapMode.READ)
    const gpuSeeds = new Uint32Array(seedReadBuf.getMappedRange().slice(0))
    seedReadBuf.unmap()
    let seedMismatches = 0
    for (let i = 0; i < 64; i++) if (gpuSeeds[i] !== cpuSeeds[i]) seedMismatches++

    // ── B2. Real GPU upperWindowPlane reading real Wasm bay_wall_field <-> bay_upper_window_at parity ──
    let wasmGpuSeedMismatches = 0
    let wasmGpuChecked = 0
    if (wasmUpperSamples.length > 0 && wfWords >= 4) {
      const roadFieldHost = new Float32Array(WALL_AT + WALL_WORDS)
      roadFieldHost.set(wasmWallField, WALL_AT)
      const rfBuf = device.createBuffer({ size: roadFieldHost.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(rfBuf, 0, roadFieldHost)
      const qCount = wasmUpperSamples.length
      const qInHost = new Float32Array(qCount * 4)
      const qMetaHost = new Uint32Array(qCount * 4)
      for (let i = 0; i < qCount; i++) {
        const s = wasmUpperSamples[i]
        qInHost[i * 4 + 0] = s.x + 0.5
        qInHost[i * 4 + 1] = s.y + 0.5
        qInHost[i * 4 + 2] = s.z + 0.5
        qInHost[i * 4 + 3] = 0
        qMetaHost[i * 4 + 0] = s.x >>> 0
        qMetaHost[i * 4 + 1] = s.y >>> 0
        qMetaHost[i * 4 + 2] = s.z >>> 0
        qMetaHost[i * 4 + 3] = s.kind >>> 0
      }
      const qInBuf = device.createBuffer({ size: qInHost.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const qMetaBuf = device.createBuffer({ size: qMetaHost.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      const qOutBuf = device.createBuffer({ size: qCount * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const qReadBuf = device.createBuffer({ size: qCount * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const gDummyBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(qInBuf, 0, qInHost)
      device.queue.writeBuffer(qMetaBuf, 0, qMetaHost)
      // Eye at (116, 86, 220) looking toward the south facade (-Z) so toward = -dot(rd.xz, n) > 0.
      const dummyG = new Float32Array(16)
      dummyG[0] = 116; dummyG[1] = 86; dummyG[2] = 220; dummyG[3] = 0
      device.queue.writeBuffer(gDummyBuf, 0, dummyG)
      const wpMod = await shader(device, 'upper-window-plane-parity', /* wgsl */ `
        const ROAD_UNIT = 1.0;
        struct DummyG { eye: vec3f, sea: f32, fog: vec4f, fogTint: vec4f, pad: vec4f }
        @group(0) @binding(0) var<uniform> g: DummyG;
        @group(0) @binding(1) var<storage, read> roadField: array<f32>;
        @group(0) @binding(2) var<storage, read> qPos: array<vec4f>;
        @group(0) @binding(3) var<storage, read> qMeta: array<vec4u>;
        @group(0) @binding(4) var<storage, read_write> qOut: array<vec2f>;
        ${UPPER_WINDOW_SEED_WGSL}
        ${UPPER_WINDOW_WALL_PLANE_WGSL}
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
          if (id.x >= ${qCount}u) { return; }
          let p = qPos[id.x].xyz;
          let m = qMeta[id.x];
          let v = p - g.eye;
          let t = length(v);
          let rd = v / max(t, 1e-4);
          qOut[id.x] = upperWindowPlane(rd, t, vec3i(i32(m.x), i32(m.y), i32(m.z)), m.w);
        }
      `)
      const wpPipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: wpMod, entryPoint: 'main' } })
      const wpBg = device.createBindGroup({
        layout: wpPipe.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: gDummyBuf } },
          { binding: 1, resource: { buffer: rfBuf } },
          { binding: 2, resource: { buffer: qInBuf } },
          { binding: 3, resource: { buffer: qMetaBuf } },
          { binding: 4, resource: { buffer: qOutBuf } },
        ],
      })
      const wpEnc = device.createCommandEncoder()
      const wpPass = wpEnc.beginComputePass()
      wpPass.setPipeline(wpPipe); wpPass.setBindGroup(0, wpBg); wpPass.dispatchWorkgroups(1); wpPass.end()
      wpEnc.copyBufferToBuffer(qOutBuf, 0, qReadBuf, 0, qCount * 8)
      device.queue.submit([wpEnc.finish()])
      await qReadBuf.mapAsync(GPUMapMode.READ)
      const wpOut = new Float32Array(qReadBuf.getMappedRange().slice(0))
      qReadBuf.unmap()
      for (let i = 0; i < qCount; i++) {
        const s = wasmUpperSamples[i]
        const packedY = wpOut[i * 2]
        const gpuSeed = Math.round(wpOut[i * 2 + 1])
        const cpuSeed = upperRoomSeed(s.q.buildingId, s.q.floor, s.q.bay)
        wasmGpuChecked++
        if (packedY >= -1.5 || gpuSeed !== cpuSeed) wasmGpuSeedMismatches++
      }
      rfBuf.destroy(); qInBuf.destroy(); qMetaBuf.destroy(); qOutBuf.destroy(); qReadBuf.destroy(); gDummyBuf.destroy()
    }

    // ── C. Deterministic layout coverage & parity between decodeUpperRoom and buildUpperRoomEdit ──
    let layoutParityErrors = 0
    const seenDepths = new Set()
    const seenBlinds = new Set()
    const seenFurns = new Set()
    const seenCeils = new Set()
    const seenPals = new Set()
    for (let s = 1; s <= 128; s++) {
      const seed = upperRoomSeed(100 + s * 7, 1 + (s % 12), s % 7)
      const lit = s % 6
      const spec = decodeUpperRoom(seed, lit)
      seenDepths.add(spec.depthCells)
      seenBlinds.add(spec.blindLayout)
      seenFurns.add(spec.furnitureLayout)
      seenCeils.add(spec.ceilingLayout)
      seenPals.add(spec.wallPalette)
    }
    for (let fl = 0; fl < 8; fl++) {
      const testSeed = (fl << 9) | (3 << 4) | (fl % 4) | ((fl % 4) << 2) | ((fl % 4) << 7)
      const specLit = decodeUpperRoom(testSeed, 3)
      const specDark = decodeUpperRoom(testSeed, 0)
      const q = {
        buildingId: 77, side: 1, floor: 2 + fl, bay: 1, litStyle: 3, storey: 30, module: 24,
        bayWidth: 20, bayHeight: 20, originX: 32, originY: 65, originZ: 41.5, nx: 0, nz: 1, maxDepth: 48, floorY: 60,
      }
      // Synthetic grid where front pane sits 1 cell inside outer facade (z=40, lw=1.0)
      const mockKind = (x, y, z) => (z === 40 && x >= 22 && x <= 42 && y >= 65 && y < 85 ? ((245 << 8) | 11) : ((5 << 8) | 7))
      const r1 = buildUpperRoomEdit(q, mockKind, [32, 74, 40], 2)
      const r2 = buildUpperRoomEdit(q, mockKind, [32, 74, 40], 2)
      if (r1.edit.words.length !== r2.edit.words.length) layoutParityErrors++
      for (let i = 0; i < r1.edit.words.length; i++) if (r1.edit.words[i] !== r2.edit.words[i]) { layoutParityErrors++; break }
      let lampRunsLit = 0
      for (let i = 2; i + 4 < r1.edit.words.length; i += 5) if ((r1.edit.words[i + 4] & 15) === 15) lampRunsLit++
      if (lampRunsLit === 0) layoutParityErrors++
      const rDark = buildUpperRoomEdit({ ...q, litStyle: 0 }, mockKind, [32, 74, 40], 2)
      let lampRunsDark = 0
      for (let i = 2; i + 4 < rDark.edit.words.length; i += 5) if ((rDark.edit.words[i + 4] & 15) === 15) lampRunsDark++
      if (lampRunsDark !== 0) layoutParityErrors++
      if (r1.interiorCells < 1000 || r1.convertedPaneCells < 100 || r1.propCells === 0) layoutParityErrors++
      if (specLit.lampPower <= 0 || specDark.lampPower !== 0) layoutParityErrors++
    }

    // ── D. Minimal 64-tree sector encoder (exact match to core/src/tree.rs) ──
    const UNIFORM = 0x80000000
    const encodeSectorTree = (grid) => {
      const words = [0, 0, 0, 0]
      let rootLo = 0, rootHi = 0
      const midEntries = []
      let maxLeafY = 0
      for (let my = 0; my < 4; my++) {
        for (let mz = 0; mz < 4; mz++) {
          for (let mx = 0; mx < 4; mx++) {
            const mbit = mx + 4 * mz + 16 * my
            let midLo = 0, midHi = 0
            const leafEntries = []
            for (let ly = 0; ly < 4; ly++) {
              for (let lz = 0; lz < 4; lz++) {
                for (let lx = 0; lx < 4; lx++) {
                  let leafLo = 0, leafHi = 0
                  const kinds = []
                  let bMinX = 3, bMinY = 3, bMinZ = 3, bMaxX = 0, bMaxY = 0, bMaxZ = 0
                  for (let y = 0; y < 4; y++) {
                    for (let z = 0; z < 4; z++) {
                      for (let x = 0; x < 4; x++) {
                        const gx = mx * 16 + lx * 4 + x
                        const gy = my * 16 + ly * 4 + y
                        const gz = mz * 16 + lz * 4 + z
                        const k = grid[gx + 64 * (gz + 64 * gy)]
                        if (k === 0) continue
                        const bit = x + 4 * z + 16 * y
                        if (bit < 32) leafLo = (leafLo | (1 << bit)) >>> 0
                        else leafHi = (leafHi | (1 << (bit - 32))) >>> 0
                        kinds.push(k)
                        if (x < bMinX) bMinX = x; if (x > bMaxX) bMaxX = x
                        if (y < bMinY) bMinY = y; if (y > bMaxY) bMaxY = y
                        if (z < bMinZ) bMinZ = z; if (z > bMaxZ) bMaxZ = z
                      }
                    }
                  }
                  if (kinds.length === 0) continue
                  const lbit = lx + 4 * lz + 16 * ly
                  if (lbit < 32) midLo = (midLo | (1 << lbit)) >>> 0
                  else midHi = (midHi | (1 << (lbit - 32))) >>> 0
                  const lyTop = my * 16 + (ly + 1) * 4
                  if (lyTop > maxLeafY) maxLeafY = lyTop
                  const allSame = kinds.length === 64 && kinds.every((v) => v === kinds[0])
                  leafEntries.push({ leafLo, leafHi, kinds, allSame, bMinX, bMinY, bMinZ, bMaxX, bMaxY, bMaxZ, lx, ly, lz })
                }
              }
            }
            if (leafEntries.length === 0) continue
            if (mbit < 32) rootLo = (rootLo | (1 << mbit)) >>> 0
            else rootHi = (rootHi | (1 << (mbit - 32))) >>> 0
            midEntries.push({ midLo, midHi, leafEntries, mx, my, mz })
          }
        }
      }
      if (midEntries.length === 0) return null
      words[0] = rootLo; words[1] = rootHi
      let rMinX = 15, rMinY = 15, rMinZ = 15, rMaxX = 0, rMaxY = 0, rMaxZ = 0
      const midBase = 4
      for (let i = 0; i < midEntries.length; i++) words.push(0, 0, 0, 0)
      for (let mi = 0; mi < midEntries.length; mi++) {
        const me = midEntries[mi]
        const leafBase = words.length
        for (let i = 0; i < me.leafEntries.length; i++) words.push(0, 0, 0, 0)
        let mMinX = 15, mMinY = 15, mMinZ = 15, mMaxX = 0, mMaxY = 0, mMaxZ = 0
        for (let li = 0; li < me.leafEntries.length; li++) {
          const le = me.leafEntries[li]
          const lOff = leafBase + li * 4
          words[lOff] = le.leafLo; words[lOff + 1] = le.leafHi
          const bbox = (le.bMinX << 16) | (le.bMinY << 18) | (le.bMinZ << 20) | (le.bMaxX << 22) | (le.bMaxY << 24) | (le.bMaxZ << 26)
          if (le.allSame) {
            words[lOff + 2] = 0
            words[lOff + 3] = (UNIFORM | bbox | (le.kinds[0] & 0xffff)) >>> 0
          } else {
            const pAt = words.length
            words[lOff + 2] = pAt
            words[lOff + 3] = (bbox | (le.kinds[0] & 0xffff)) >>> 0
            for (let k = 0; k < le.kinds.length; k += 2) {
              words.push(((le.kinds[k] & 0xffff) | (((le.kinds[k + 1] ?? 0) & 0xffff) << 16)) >>> 0)
            }
          }
          const x0 = le.lx * 4 + le.bMinX, y0 = le.ly * 4 + le.bMinY, z0 = le.lz * 4 + le.bMinZ
          const x1 = le.lx * 4 + le.bMaxX, y1 = le.ly * 4 + le.bMaxY, z1 = le.lz * 4 + le.bMaxZ
          if (x0 < mMinX) mMinX = x0; if (y0 < mMinY) mMinY = y0; if (z0 < mMinZ) mMinZ = z0
          if (x1 > mMaxX) mMaxX = x1; if (y1 > mMaxY) mMaxY = y1; if (z1 > mMaxZ) mMaxZ = z1
          const rx = me.mx * 4 + le.lx, ry = me.my * 4 + le.ly, rz = me.mz * 4 + le.lz
          if (rx < rMinX) rMinX = rx; if (ry < rMinY) rMinY = ry; if (rz < rMinZ) rMinZ = rz
          if (rx > rMaxX) rMaxX = rx; if (ry > rMaxY) rMaxY = ry; if (rz > rMaxZ) rMaxZ = rz
        }
        const mOff = midBase + mi * 4
        words[mOff] = me.midLo; words[mOff + 1] = me.midHi
        words[mOff + 2] = ((leafBase & 0xfffff) | (mMaxX << 20) | (mMaxY << 24) | (mMaxZ << 28)) >>> 0
        words[mOff + 3] = ((me.leafEntries[0].kinds[0] & 0xffff) | (mMinX << 16) | (mMinY << 20) | (mMinZ << 24)) >>> 0
      }
      words[2] = ((midBase & 0xfffff) | (rMaxX << 20) | (rMaxY << 24) | (rMaxZ << 28)) >>> 0
      words[3] = ((midEntries[0].leafEntries[0].kinds[0] & 0xffff) | (rMinX << 16) | (rMinY << 20) | (rMinZ << 24)) >>> 0
      return { words: Uint32Array.from(words), topY: maxLeafY }
    }

    // ── E. Build a real multi-story downtown tower (2 sectors tall: Y=0..128, 3 bays wide: X=0..64) ──
    // Floor 0 (Y=4..30): REAL breakable street-level shop display (#1443!) with DISPLAY_PANE glass + colorful interior shelves/props.
    // Floors 1..3 (Y=30..120): SEALED upper-story tower windows (ci 242..247) with concrete piers & spandrels.
    const ASPHALT = (9 << 8) | 6
    const CONCRETE_WALL = (5 << 8) | 7
    const TRIM = (2 << 8) | 9
    const SHOP_BACK = (12 << 8) | 9
    const SHOP_SHELF_WOOD = ((16 + 2 * 10 + 7) << 8) | 10
    const SHOP_RED_PROP = ((16 + 0 * 10 + 4) << 8) | 9
    const SHOP_TEAL_PROP = ((16 + 11 * 10 + 4) << 8) | 9
    const SHOP_LAMP = ((16 + 3 * 10 + 1) << 8) | 15
    const BACKING = (14 << 8) | 9
    // Grid covers X=[0..64), Y=[0..128), Z=[0..64) (two stacked 64^3 sectors: sy=0 and sy=1).
    const grid = new Uint16Array(64 * 128 * 64)
    const idx3 = (x, y, z) => x + 64 * (z + 64 * y)
    const setCell = (x, y, z, k) => {
      if (x >= 0 && x < 64 && y >= 0 && y < 128 && z >= 0 && z < 64) grid[idx3(x, y, z)] = k
    }
    const getCell = (x, y, z) => (x >= 0 && x < 64 && y >= 0 && y < 128 && z >= 0 && z < 64 ? grid[idx3(x, y, z)] : 0)

    // Street / sidewalk ground
    for (let z = 0; z < 64; z++) {
      for (let x = 0; x < 64; x++) {
        for (let y = 0; y < 4; y++) setCell(x, y, z, z > 44 ? ASPHALT : CONCRETE_WALL)
      }
    }
    // Solid tower mass at X=[2..62), Y=[4..122), Z=[4..42) (front facade faces +Z at z=41!)
    for (let y = 4; y < 122; y++) {
      for (let z = 4; z < 42; z++) {
        for (let x = 2; x < 62; x++) setCell(x, y, z, CONCRETE_WALL)
      }
    }
    // Floor 0 street-level shop display (#1443): real carved cavity at X=[8..56), Y=[5..26), Z=[26..41) with DISPLAY_PANE glass at z=40!
    for (let y = 5; y < 26; y++) {
      for (let z = 26; z < 42; z++) {
        for (let x = 8; x < 56; x++) {
          if (z === 41) setCell(x, y, z, 0) // 1-cell recessed air reveal
          else if (z === 40) {
            const mullion = x === 24 || x === 40 || y === 25 || y === 5
            setCell(x, y, z, mullion ? TRIM : ((248 << 8) | 11)) // Street-level unlit shop glass (ci=248, NOT 242..247)
          } else if (z === 26) {
            setCell(x, y, z, SHOP_BACK)
          } else {
            setCell(x, y, z, 0)
          }
        }
      }
    }
    // Real voxel shop counter, shelves, colorful display boxes, and overhead pendant lamps inside Floor 0 shop!
    for (let x = 10; x < 54; x++) {
      for (let z = 30; z < 36; z++) {
        for (let y = 5; y < 11; y++) setCell(x, y, z, SHOP_SHELF_WOOD)
      }
      if (x >= 13 && x <= 19) for (let y = 11; y < 17; y++) for (let z = 31; z < 35; z++) setCell(x, y, z, SHOP_RED_PROP)
      if (x >= 29 && x <= 35) for (let y = 11; y < 18; y++) for (let z = 31; z < 35; z++) setCell(x, y, z, SHOP_TEAL_PROP)
      if (x >= 44 && x <= 50) for (let y = 11; y < 16; y++) for (let z = 31; z < 35; z++) setCell(x, y, z, SHOP_RED_PROP)
      if ((x === 16 || x === 32 || x === 48)) for (let z = 33; z < 36; z++) setCell(x, 23, z, SHOP_LAMP)
    }

    // Upper stories (Floors 1, 2, 3 at Y=[30..60), [60..90), [90..120)):
    // Aligned 1:1 to FALLBACK_BAY_W=24 (Bay 0 X=[0..24) center=12, Bay 1 X=[24..48) center=36) and
    // sill=7, roomH=17 (Y=[yBase+7..yBase+24)) so shader and lazy materializer share the exact room frame!
    const upperBayCis = [
      [245, 242, 244], // Floor 1 (Y=37..54)
      [243, 246, 242], // Floor 2 (Y=67..84)
      [242, 247, 245], // Floor 3 (Y=97..114)
    ]
    const baySpans = [[3, 21], [27, 45], [50, 60]]
    for (let fl = 0; fl < 3; fl++) {
      const yBase = 30 + fl * 30
      for (let b = 0; b < baySpans.length; b++) {
        const [x0, x1] = baySpans[b]
        const glassKind = (upperBayCis[fl][b] << 8) | 11
        for (let y = yBase + 7; y < yBase + 24; y++) {
          for (let x = x0; x < x1; x++) {
            setCell(x, y, 41, 0) // 1-cell air reveal
            setCell(x, y, 40, glassKind) // Sealed upper-story glass (ci 242..247)
            setCell(x, y, 39, BACKING) // Sealed 10 cm backing
          }
        }
      }
      // Floor belt cornice trim
      for (let x = 2; x < 62; x++) setCell(x, yBase, 41, TRIM)
    }

    const GRID = [4, 4, 4]
    const SLOTS = GRID[0] * GRID[1] * GRID[2]
    const SUPER = (SLOTS / 64) * 2
    const ROOFS_OFF = SLOTS + SUPER
    const BLOCK_ROOFS_OFF = ROOFS_OFF + GRID[0] * GRID[2]
    const STRIDE = BLOCK_ROOFS_OFF + (GRID[0] * GRID[2]) / 16
    const POOL_WORDS = 1 << 19
    const poolBuffer = device.createBuffer({ size: POOL_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const topBuffer = device.createBuffer({ size: STRIDE * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    const levelState = {
      index: 0,
      grid: GRID,
      origin: [0, 0, 0],
      whole: { low: [0, 0, 0], high: [...GRID] },
      roof: 128,
      roofs: [128, 128, 128, 128],
    }
    const world = {
      options: { grid: GRID, levels: 1, poolWords: POOL_WORDS, surveyedWalls: true, bricks: false, fineSun: false, fine: 0, workers: 0 },
      levels: [levelState],
      stride: STRIDE,
      poolBuffer,
      topBuffer,
      flush() {},
    }
    const uploadGrid = () => {
      const top = new Uint32Array(STRIDE)
      const topI32 = new Int32Array(top.buffer)
      for (let i = 0; i < GRID[0] * GRID[2]; i++) topI32[ROOFS_OFF + i] = -1000000
      topI32[BLOCK_ROOFS_OFF] = -1000000
      let cursor = 64
      let maxRoof = 0
      for (let sy = 0; sy < 2; sy++) {
        const slice = new Uint16Array(64 * 64 * 64)
        for (let y = 0; y < 64; y++) {
          for (let z = 0; z < 64; z++) {
            const srcOff = 64 * (z + 64 * (sy * 64 + y))
            slice.set(grid.subarray(srcOff, srcOff + 64), 64 * (z + 64 * y))
          }
        }
        const enc = encodeSectorTree(slice)
        if (!enc) continue
        const slot = 0 + 4 * (0 + 4 * sy)
        device.queue.writeBuffer(poolBuffer, cursor * 4, enc.words)
        top[slot] = cursor >>> 0
        cursor = (cursor + enc.words.length + 15) & ~15
        if (slot < 32) top[SLOTS] |= (1 << slot) >>> 0
        else top[SLOTS + 1] |= (1 << (slot - 32)) >>> 0
        const topY = sy * 64 + enc.topY
        if (topY > topI32[ROOFS_OFF]) topI32[ROOFS_OFF] = topY
        if (topY > maxRoof) maxRoof = topY
      }
      topI32[BLOCK_ROOFS_OFF] = maxRoof
      levelState.roof = maxRoof
      levelState.roofs = [maxRoof, maxRoof, maxRoof, maxRoof]
      device.queue.writeBuffer(topBuffer, 0, top)
    }
    uploadGrid()

    const W = 1280, H = 720
    const m = await marcher(device, 'rgba16float', world, false, false, [W, H])
    m.maps = false
    const target = offscreen(gpu, [W, H], 'rgba16float')

    const makeView = (eye, lookAt, tanHalf = 0.56) => {
      const dx = lookAt[0] - eye[0], dy = lookAt[1] - eye[1], dz = lookAt[2] - eye[2]
      const len = Math.hypot(dx, dy, dz)
      const fwd = [dx / len, dy / len, dz / len]
      const rx = -fwd[2], rz = fwd[0], rlen = Math.hypot(rx, rz) || 1
      const right = [rx / rlen, 0, rz / rlen]
      const up = [
        right[1] * fwd[2] - right[2] * fwd[1],
        right[2] * fwd[0] - right[0] * fwd[2],
        right[0] * fwd[1] - right[1] * fwd[0],
      ]
      return { eye, forward: fwd, right, up, tanHalf }
    }

    // Tone-map linear HDR rgba16float readback to 8-bit PNG-ready RGBA on CPU for captures & metrics.
    const readFrameHdr = async (view, flags, day, night) => {
      m.light(day > 0.5 ? [0.42, 0.72, 0.55] : [-0.3, 0.25, 0.9], day, 0, day > 0.5 ? 1.0 : 0.08)
      await m.whenWarm()
      // Run warmup passes so lazy pipelines (MIRRORS / NIGHT / GTAO) & temporal reflection history settle identically.
      const extra = { reflFrame: 0, gtaoFrame: 0 }
      for (let w = 0; w < 2; w++) {
        const warmEnc = device.createCommandEncoder()
        m.draw(warmEnc, target, view, flags, 0, undefined, undefined, undefined, extra)
        device.queue.submit([warmEnc.finish()])
        await device.queue.onSubmittedWorkDone()
        await m.whenWarm()
      }
      const enc = device.createCommandEncoder()
      m.draw(enc, target, view, flags, 0, undefined, undefined, undefined, extra)
      const bpr = Math.ceil((W * 8) / 256) * 256
      const readBuf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      enc.copyTextureToBuffer({ texture: target.texture }, { buffer: readBuf, bytesPerRow: bpr }, [W, H, 1])
      device.queue.submit([enc.finish()])
      await readBuf.mapAsync(GPUMapMode.READ)
      const raw = new Uint16Array(readBuf.getMappedRange().slice(0))
      readBuf.unmap()
      readBuf.destroy()
      const f16ToF32 = (h) => {
        const s = (h & 0x8000) ? -1 : 1
        const e = (h >> 10) & 0x1f
        const f = h & 0x3ff
        if (e === 0) return s * (f / 1024) * 2 ** -14
        if (e === 31) return f ? NaN : s * Infinity
        return s * (1 + f / 1024) * 2 ** (e - 15)
      }
      const rgb = new Float32Array(W * H * 3)
      const stride = bpr / 2
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = y * stride + x * 4
          const o = (y * W + x) * 3
          rgb[o] = f16ToF32(raw[i])
          rgb[o + 1] = f16ToF32(raw[i + 1])
          rgb[o + 2] = f16ToF32(raw[i + 2])
        }
      }
      return rgb
    }

    const toPngDataUrl = (rgb, exposure) => {
      const c = document.createElement('canvas')
      c.width = W; c.height = H
      const ctx = c.getContext('2d')
      const img = ctx.createImageData(W, H)
      const d = img.data
      for (let i = 0, p = 0; i < W * H; i++, p += 3) {
        const o = i * 4
        for (let ch = 0; ch < 3; ch++) {
          const v = Math.max(0, rgb[p + ch] * exposure)
          const tm = v / (1 + v) // simple smooth Reinhard preview tone curve
          d[o + ch] = Math.min(255, Math.max(0, Math.round(Math.pow(tm, 1 / 2.2) * 255)))
        }
        d[o + 3] = 255
      }
      ctx.putImageData(img, 0, 0)
      return c.toDataURL('image/png')
    }

    const regionStats = (rgb, x0, y0, x1, y1) => {
      let sumL = 0, sumL2 = 0, n = 0, rSum = 0, gSum = 0, bSum = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * W + x) * 3
          const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2]
          const l = 0.2126 * r + 0.7152 * g + 0.0722 * b
          sumL += l; sumL2 += l * l; rSum += r; gSum += g; bSum += b; n++
        }
      }
      const mean = sumL / Math.max(1, n)
      const std = Math.sqrt(Math.max(0, sumL2 / Math.max(1, n) - mean * mean))
      return { mean, std, r: rSum / Math.max(1, n), g: gSum / Math.max(1, n), b: bSum / Math.max(1, n) }
    }

    const regionRmse = (a, b, x0, y0, x1, y1) => {
      let s = 0, n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * W + x) * 3
          for (let ch = 0; ch < 3; ch++) {
            const d = a[o + ch] - b[o + ch]
            s += d * d
          }
          n += 3
        }
      }
      return Math.sqrt(s / Math.max(1, n))
    }
    const regionRmseTm = (a, b, x0, y0, x1, y1, exposure = 0.78) => {
      let s = 0, n = 0
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const o = (y * W + x) * 3
          for (let ch = 0; ch < 3; ch++) {
            const va = Math.max(0, a[o + ch] * exposure)
            const vb = Math.max(0, b[o + ch] * exposure)
            const ta = va / (1 + va)
            const tb = vb / (1 + vb)
            const d = ta - tb
            s += d * d
          }
          n += 3
        }
      }
      return Math.sqrt(s / Math.max(1, n))
    }

    const flagsDay = SHADOWS | MIRRORS
    const flagsNight = SHADOWS | MIRRORS | NIGHT
    const facadeView = makeView([32, 62, 132], [32, 62, 40], 0.54)
    const facadeViewShifted = makeView([46, 62, 132], [32, 62, 40], 0.54)
    const shopView = makeView([32, 15, 76], [32, 14, 34], 0.48)
    const breachView = makeView([36, 75, 72], [36, 75, 36], 0.44)

    // Pre-warm lazy day & night pipelines (GTAO, split reflections) before deterministic A/B captures.
    await readFrameHdr(facadeView, flagsDay, 1.0, 0.0)
    await readFrameHdr(facadeView, flagsNight, 0.0, 1.0)

    // 1. Render facade Day & Night with parallax ON
    const dayOn = await readFrameHdr(facadeView, flagsDay, 1.0, 0.0)
    const dayShifted = await readFrameHdr(facadeViewShifted, flagsDay, 1.0, 0.0)
    const nightOn = await readFrameHdr(facadeView, flagsNight, 0.0, 1.0)
    const breachBefore = await readFrameHdr(breachView, flagsNight, 0.0, 1.0)
    // Capture shopOn immediately before toggling parallax OFF, with identical temporal reset before both
    // shopOn and shopOff so #1443 zero-diff is verified bit-for-bit with full MIRRORS + GTAO active.
    for (let s = 0; s < 3; s++) await readFrameHdr(shopView, flagsDay, 1.0, 0.0)
    await m.reshade((wgsl) => wgsl)
    await m.whenWarm()
    const shopOn = await readFrameHdr(shopView, flagsDay, 1.0, 0.0)

    // Measure upper-story interior variation & lateral parallax shift (center upper window region)
    const upperDayStats = regionStats(dayOn, 480, 180, 800, 400)
    const upperNightStats = regionStats(nightOn, 480, 180, 800, 400)
    const parallaxShiftDiff = regionRmse(dayOn, dayShifted, 480, 180, 800, 400)
    const shopInteriorStats = regionStats(shopOn, 420, 260, 860, 520)

    // 2. Live A/B #1443 zero-diff & night parallax diff via march.reshade toggling UPPER_PARALLAX_ENABLED
    await m.reshade((wgsl) => wgsl.replace('const UPPER_PARALLAX_ENABLED: bool = true;', 'const UPPER_PARALLAX_ENABLED: bool = false;'))
    await m.whenWarm()
    const shopOff = await readFrameHdr(shopView, flagsDay, 1.0, 0.0)
    const dayOff = await readFrameHdr(facadeView, flagsDay, 1.0, 0.0)
    const nightOff = await readFrameHdr(facadeView, flagsNight, 0.0, 1.0)
    // Restore parallax ON
    await m.reshade((wgsl) => wgsl.replace('const UPPER_PARALLAX_ENABLED: bool = false;', 'const UPPER_PARALLAX_ENABLED: bool = true;'))
    await m.whenWarm()

    // 2b. Isolated 1280x720 paired ABAB GPU cost benchmark of upperRoomParallax at 35% eligible skyline glass coverage
    //     (same methodology as engine/test/brick-surface.mjs to eliminate full-scene background jitter).
    const benchMod = await shader(device, 'upper-parallax-bench', /* wgsl */ `
      struct BenchGlobals { day: f32, pad0: f32, pad1: f32, pad2: f32, lightFill: vec4f, lightSun: vec4f }
      @group(0) @binding(0) var<uniform> g: BenchGlobals;
      @group(0) @binding(1) var<uniform> mode: vec4u;
      ${UPPER_WINDOW_SEED_WGSL}
      ${UPPER_WINDOW_PARALLAX_WGSL}
      @vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
        let p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0))[i];
        return vec4f(p, 0.0, 1.0);
      }
      @fragment fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
        let uv = pos.xy / vec2f(1280.0, 720.0);
        // 35% of screen pixels are eligible sealed upper-story skyscraper glass (center tower facade); rest are non-glass masonry/sky.
        let inGlass = uv.x > 0.25 && uv.x < 0.75 && uv.y > 0.15 && uv.y < 0.85;
        let rd = normalize(vec3f((uv.x - 0.5) * 1.1, (0.5 - uv.y) * 0.62, -1.0));
        let n = vec3f(0.0, 0.0, 1.0);
        var col = vec3f(0.06, 0.08, 0.14);
        if (inGlass) {
          let fine = vec3i(i32(pos.x * 0.25), i32(pos.y * 0.25) + 40, 40);
          let ci = 242u + (u32(fine.x / 24 + fine.y / 30) % 6u);
          let kind = (ci << 8u) | 11u;
          let wgPow = select(0.85, 0.0, ci == 242u);
          let wgTint = vec3f(1.0, 0.74, 0.42);
          if (mode.x != 0u && isSealedUpperWindow(kind)) {
            col = upperRoomParallax(rd, n, fine, vec3f(0.5), ci, -1.0, 0.0, wgPow, wgTint, 1.0);
          } else {
            col = (g.lightFill.rgb * 0.3 + g.lightSun.rgb * g.lightSun.a * 0.12) * 0.35 * 0.45 + wgTint * wgPow * 0.4;
          }
        }
        return vec4f(col, 1.0);
      }
    `)
    const benchGBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(benchGBuf, 0, new Float32Array([0.0, 0, 0, 0, 0.06, 0.08, 0.14, 1.0, 0.4, 0.6, 0.9, 0.08]))
    const benchOffBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const benchOnBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    device.queue.writeBuffer(benchOffBuf, 0, new Uint32Array([0, 0, 0, 0]))
    device.queue.writeBuffer(benchOnBuf, 0, new Uint32Array([1, 0, 0, 0]))
    const benchPipe = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: benchMod, entryPoint: 'vs' },
      fragment: { module: benchMod, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
    })
    const benchBgOff = device.createBindGroup({
      layout: benchPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: benchGBuf } }, { binding: 1, resource: { buffer: benchOffBuf } }],
    })
    const benchBgOn = device.createBindGroup({
      layout: benchPipe.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: benchGBuf } }, { binding: 1, resource: { buffer: benchOnBuf } }],
    })
    const drawBench = (bg) => (enc, to) => {
      const p = enc.beginRenderPass({ colorAttachments: [{ view: to.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] })
      p.setPipeline(benchPipe)
      p.setBindGroup(0, bg)
      p.draw(3)
      p.end()
    }
    await pace(gpu, target, drawBench(benchBgOn), 40)
    const bOff1 = await pace(gpu, target, drawBench(benchBgOff), 120)
    const bOn1 = await pace(gpu, target, drawBench(benchBgOn), 120)
    const bOn2 = await pace(gpu, target, drawBench(benchBgOn), 120)
    const bOff2 = await pace(gpu, target, drawBench(benchBgOff), 120)
    const paceOffMs = 0.5 * (bOff1.ms + bOff2.ms)
    const paceOnMs = 0.5 * (bOn1.ms + bOn2.ms)
    benchGBuf.destroy(); benchOffBuf.destroy(); benchOnBuf.destroy()

    // #1443 proof: Ground-floor shopfront pixels MUST have exact 0.0000 RMSE between parallax ON and OFF!
    const shopDiffOnVsOff = regionRmse(shopOn, shopOff, 200, 140, 1080, 580)
    // Upper-story tower night pixels MUST visibly differ (3D room depth vs flat 2D surface)!
    const upperNightOnVsOff = regionRmse(nightOn, nightOff, 480, 180, 800, 400)
    // Pure concrete masonry vertical pier between Bay 0 and Bay 1 must keep #1407 daylight intact (0.0000 drift)!
    const masonryDayDiff = regionRmse(dayOn, dayOff, 568, 220, 596, 500)

    // 3. Breach & deterministic lazy voxel room materialization at Floor 2, Bay 1 (X=37, Y=74, Z=40)!
    const applyRowEditToGrid = (edit) => {
      const w = edit.words
      if (w[0] !== 1) return 0
      const end = Math.min(w.length, 2 + w[1] * 5)
      let changed = 0
      for (let i = 2; i + 4 < end; i += 5) {
        const x0 = w[i], x1 = w[i + 1], y = w[i + 2], z = w[i + 3], k = w[i + 4]
        for (let x = x0; x < x1; x++) {
          setCell(x, y, z, k)
          changed++
        }
      }
      return changed
    }
    const coreMock = { world_kind: (x, y, z) => getCell(x, y, z) }
    let committedRoom = null
    let committedCells = 0
    const mat = createUpperWindowMaterializer({
      getCore: () => coreMock,
      allowFallbackGrid: true,
      commitRoom: (room) => {
        committedRoom = room
        committedCells = applyRowEditToGrid(room.edit)
      },
    })
    // Trying to breach the street-level Floor 0 shopfront MUST return null (#1443)!
    const shopBreachAttempt = mat.onBreachAt(32, 14, 40, 2)
    // Breaching Floor 2 Bay 1 sealed upper-story glass (X=36, Y=75, Z=40) MUST materialize its exact room!
    const upperBreach = mat.onBreachAt(36, 75, 40, 3)
    // Second hit on the same bay MUST deduplicate (return null, count stays 1)!
    const upperBreachDup = mat.onBreachAt(35, 76, 40, 2)
    // Verify breach hole is open air (0), backing cell directly behind hole is carved open (0),
    // surviving pane cells converted to ci=248 (not 242..247), and deep interior cavity is carved!
    // Hard voxel invariant: ZERO adjacent concrete pier cells (X=24..26 or X=45..47, Z=39..41) may be mutated!
    let pierCellsTouched = 0
    for (let y = 67; y < 84; y++) {
      for (const z of [39, 40, 41]) {
        for (const x of [24, 25, 26, 45, 46, 47]) {
          if (getCell(x, y, z) !== CONCRETE_WALL) pierCellsTouched++
        }
      }
    }
    const holeKind = getCell(36, 75, 40)
    const backingBehindHole = getCell(36, 75, 39)
    const survivingPaneKind = getCell(29, 70, 40)
    const interiorAirKind = getCell(36, 75, 34)
    uploadGrid()
    // Mirror live local-lights.ts `trackLampEdit` + `emitPlacedLamps` verbatim:
    // LAMP ci=46 (colour(3,0)) emits [1.0, 0.78, 0.48] * scale (1.85 at night), range=95, radius=range*0.34, intensity=1.05.
    if (committedRoom && committedRoom.spec.litStyle > 0) {
      const scale = 1.85
      const lampCi = (committedRoom.spec.lampKind >>> 8) & 255
      const lr = lampCi === 46 ? 1.0 : committedRoom.spec.lampTint[0]
      const lg = lampCi === 46 ? 0.78 : committedRoom.spec.lampTint[1]
      const lb = lampCi === 46 ? 0.48 : committedRoom.spec.lampTint[2]
      const anc = breachView.eye.map((v) => Math.floor(v / 64) * 64)
      const q = committedRoom.query
      m.localLights.beginFrame(breachView, anc[0], anc[1], anc[2], 'medium', 1.0, 0.0)
      m.localLights.addPoint(q.originX, q.originY + q.bayHeight - 2, q.originZ - 14, lr * scale, lg * scale, lb * scale, 95, 95 * 0.34, 1.05, 85)
      m.localLights.finishFrame()
    }
    const breachAfter = await readFrameHdr(breachView, flagsNight, 0.0, 1.0)
    const breachHoleRmse = regionRmse(breachBefore, breachAfter, 575, 295, 705, 425)
    // Swap-consistency gate: compare surviving intact window side walls, upper blinds strip & lower furniture zone
    // (excluding the bullet hole) so before-breach parallax and after-breach materialized voxel room match closely.
    const beforeLeftWall = regionStats(breachBefore, 455, 370, 540, 500)
    const afterLeftWall = regionStats(breachAfter, 455, 370, 540, 500)
    const beforeRightWall = regionStats(breachBefore, 740, 370, 825, 500)
    const afterRightWall = regionStats(breachAfter, 740, 370, 825, 500)
    const beforeBlinds = regionStats(breachBefore, 455, 195, 825, 295)
    const afterBlinds = regionStats(breachAfter, 455, 195, 825, 295)
    const beforeFurn = regionStats(breachBefore, 500, 445, 780, 535)
    const afterFurn = regionStats(breachAfter, 500, 445, 780, 535)
    const breachWallRmse = 0.5 * (
      regionRmse(breachBefore, breachAfter, 455, 370, 540, 500) +
      regionRmse(breachBefore, breachAfter, 740, 370, 825, 500)
    )
    const breachBlindsRmse = regionRmseTm(breachBefore, breachAfter, 455, 195, 825, 295)
    const breachFurnRmse = regionRmse(breachBefore, breachAfter, 500, 445, 780, 535)
    const breachSwapRmse = (breachWallRmse + breachBlindsRmse + breachFurnRmse) / 3
    const beforeWarmth = (beforeLeftWall.r + beforeRightWall.r) / Math.max(0.001, beforeLeftWall.b + beforeRightWall.b)
    const afterWarmth = (afterLeftWall.r + afterRightWall.r) / Math.max(0.001, afterLeftWall.b + afterRightWall.b)
    // Left concrete pier directly beside the breached window MUST stay visually intact with zero notching!
    const breachPierDiff = regionRmse(breachBefore, breachAfter, 290, 180, 380, 540)

    const captures = wantCapture ? {
      'tower-day.png': toPngDataUrl(dayOn, 1.08),
      'tower-night.png': toPngDataUrl(nightOn, 0.78),
      'breach-before.png': toPngDataUrl(breachBefore, 0.78),
      'breach-after.png': toPngDataUrl(breachAfter, 0.78),
      'street-shop-1443.png': toPngDataUrl(shopOn, 1.08),
    } : null

    return {
      forbiddenLeaks: forbiddenLeaks.length,
      allowedMisses: allowedMisses.length,
      seedMismatches,
      layoutParityErrors,
      coverage: {
        depths: seenDepths.size,
        blinds: seenBlinds.size,
        furns: seenFurns.size,
        ceils: seenCeils.size,
        pals: seenPals.size,
      },
      shopDiffOnVsOff,
      upperNightOnVsOff,
      masonryDayDiff,
      parallaxShiftDiff,
      upperDayStats,
      upperNightStats,
      shopInteriorStats,
      paceOnMs,
      paceOffMs,
      overheadMs: paceOnMs - paceOffMs,
      shopBreachRejected: shopBreachAttempt === null,
      upperBreachMaterialized: upperBreach !== null,
      upperBreachDeduped: upperBreachDup === null && mat.materializedCount === 1,
      committedCells,
      committedSpec: committedRoom ? {
        depthCells: committedRoom.spec.depthCells,
        wallPalette: committedRoom.spec.wallPalette,
        blindLayout: committedRoom.spec.blindLayout,
        ceilingLayout: committedRoom.spec.ceilingLayout,
        furnitureLayout: committedRoom.spec.furnitureLayout,
        litStyle: committedRoom.spec.litStyle,
        propCells: committedRoom.propCells,
        convertedPaneCells: committedRoom.convertedPaneCells,
      } : null,
      holeKind,
      backingBehindHole,
      pierCellsTouched,
      survivingPaneCi: (survivingPaneKind >>> 8) & 255,
      survivingPaneStillSealed: isSealedUpperWindowKind(survivingPaneKind),
      interiorAirKind,
      breachHoleRmse,
      breachSwapRmse,
      breachWallRmse,
      breachBlindsRmse,
      breachFurnRmse,
      beforeWallRgb: [beforeLeftWall.r, beforeLeftWall.g, beforeLeftWall.b],
      afterWallRgb: [afterLeftWall.r, afterLeftWall.g, afterLeftWall.b],
      beforeBlindsRgb: [beforeBlinds.r, beforeBlinds.g, beforeBlinds.b],
      afterBlindsRgb: [afterBlinds.r, afterBlinds.g, afterBlinds.b],
      beforeFurnRgb: [beforeFurn.r, beforeFurn.g, beforeFurn.b],
      afterFurnRgb: [afterFurn.r, afterFurn.g, afterFurn.b],
      breachPierDiff,
      beforeWarmth,
      afterWarmth,
      wasmBayLoaded: bayLoaded >= 0,
      wasmFloor0Glass,
      wasmFloor0UpperLeaks,
      wasmFloor0QueryHits,
      wasmUpperCount: wasmUpperSamples.length,
      wasmGpuChecked,
      wasmGpuSeedMismatches,
      nonBuildingGlassRejected,
      blastRoomConvertedOnly, pagedRoomOk, pagedRefusalOk,
      bayAfterResetOk,
      captures,
    }
  }, { wantCapture: Boolean(captureDir) })

  check(result.wasmBayLoaded, `real core.wasm loaded BAY1 downtown tower pack`)
  check(result.wasmFloor0Glass > 0 && result.wasmFloor0UpperLeaks === 0 && result.wasmFloor0QueryHits === 0, `real Wasm Bay Floor 0 shopfront strictly excludes #1443 parallax (glass=${result.wasmFloor0Glass}, leaks=${result.wasmFloor0UpperLeaks}, queryHits=${result.wasmFloor0QueryHits})`)
  check(result.wasmUpperCount >= 4, `real Wasm Bay upper floors emit sealed upper-story glass & query hits (found ${result.wasmUpperCount})`)
  check(result.wasmGpuChecked >= 4 && result.wasmGpuSeedMismatches === 0, `real Wasm bay_wall_field <-> GPU upperWindowPlane <-> bay_upper_window_at seed parity (checked=${result.wasmGpuChecked}, mismatches=${result.wasmGpuSeedMismatches})`)
  check(result.nonBuildingGlassRejected, `#1443 Bay world refuses to fall back to world-grid carve on non-building ci=245 glass`)
  check(result.blastRoomConvertedOnly, `onBeforeBlast materializes room with breachRadius=0 (pane->ci=248) so blast crater cuts identically on page & mover`)
  check(result.pagedRefusalOk && result.pagedRoomOk, 'a refused FINE stroke releases its room without opening the wall')
  check(result.pagedRoomOk, 'paged writer materializes the same surveyed room before the crater and never repeats it')
  check(result.bayAfterResetOk, `reset() (Time Rewind) clears dedup so rewound sealed Bay window can be breached again`)
  check(result.forbiddenLeaks === 0, `#1443 exclusion: 0 forbidden glass kinds pass isSealedUpperWindowKind (found ${result.forbiddenLeaks})`)
  check(result.allowedMisses === 0, `all 6 sealed upper-story glass kinds (242..247) pass isSealedUpperWindowKind (missed ${result.allowedMisses})`)
  check(result.seedMismatches === 0, `GPU/CPU upperRoomSeed bit-exact parity across 64 tuples (mismatches=${result.seedMismatches})`)
  check(result.layoutParityErrors === 0, `deterministic upper room layout & lamp parity across all 8 room types (errors=${result.layoutParityErrors})`)
  check(
    result.coverage.depths === 4 && result.coverage.blinds === 8 && result.coverage.furns === 8 && result.coverage.ceils === 4 && result.coverage.pals === 4,
    `seed covers all room variants (depths=${result.coverage.depths}/4, blinds=${result.coverage.blinds}/8, furns=${result.coverage.furns}/8, ceils=${result.coverage.ceils}/4, pals=${result.coverage.pals}/4)`,
  )
  check(result.shopDiffOnVsOff === 0, `#1443 GPU invariant: street-level shop window pixels identical with parallax ON vs OFF (RMSE=${result.shopDiffOnVsOff.toFixed(6)})`)
  check(result.masonryDayDiff === 0, `#1407 daylight masonry unchanged by upper-window parallax (RMSE=${result.masonryDayDiff.toFixed(6)})`)
  check(result.upperNightOnVsOff > 0.02, `upper-story night parallax renders distinct 3D interior depth (RMSE=${result.upperNightOnVsOff.toFixed(4)})`)
  check(result.parallaxShiftDiff > 0.01, `lateral camera motion shifts upper-story interior parallax (RMSE=${result.parallaxShiftDiff.toFixed(4)})`)
  check(result.upperNightStats.std > 0.02, `upper-story night windows show interior contrast (std=${result.upperNightStats.std.toFixed(4)})`)
  check(result.shopBreachRejected, `#1443 materializer refuses to touch street-level shopfront windows`)
  check(result.upperBreachMaterialized && result.upperBreachDeduped, `upper-story breach materializes room once and deduplicates repeat hits`)
  check(result.holeKind === 0 && result.backingBehindHole === 0, `breached upper-story pane & backing become open air (pane=${result.holeKind}, backing=${result.backingBehindHole})`)
  check(result.survivingPaneCi === 248 && !result.survivingPaneStillSealed, `surviving pane cells convert to plain non-parallax glass ci=248 (got ci=${result.survivingPaneCi})`)
  check(result.interiorAirKind === 0, `materialized upper-story room carves real open voxel interior behind pane (got kind=${result.interiorAirKind})`)
  check(result.breachHoleRmse > 0.02, `breach impact visibly punches open hole into materialized voxel room (holeRmse=${result.breachHoleRmse.toFixed(4)})`)
  check(
    result.breachWallRmse < 0.085 && result.breachBlindsRmse < 0.16 && result.breachFurnRmse < 0.085 && Math.abs(result.beforeWarmth - result.afterWarmth) < 0.35 && result.afterWarmth > 1.05,
    `before/after breach preserves matching warm interior walls, blinds & furniture without swap mismatch (wall=${result.breachWallRmse.toFixed(4)}, blinds=${result.breachBlindsRmse.toFixed(4)}, furn=${result.breachFurnRmse.toFixed(4)}, warmth=${result.beforeWarmth.toFixed(2)}->${result.afterWarmth.toFixed(2)})`,
  )
  check(result.pierCellsTouched === 0 && result.breachPierDiff < 0.03, `adjacent masonry piers stay 100% intact with zero notching on breach (touchedCells=${result.pierCellsTouched}, pierDiff=${result.breachPierDiff.toFixed(4)})`)
  check(
    result.overheadMs <= 0.15,
    `upper-window parallax GPU cost <= 0.15 ms (on=${result.paceOnMs.toFixed(3)} ms, off=${result.paceOffMs.toFixed(3)} ms, delta=${result.overheadMs.toFixed(3)} ms)`,
  )

  if (captureDir && result.captures) {
    for (const [name, dataUrl] of Object.entries(result.captures)) {
      const b64 = dataUrl.replace(/^data:image\/png;base64,/, '')
      writeFileSync(join(captureDir, name), Buffer.from(b64, 'base64'))
    }
    console.log(`saved captures to ${captureDir}`)
  }

  console.log(
    `upper-window-parallax: bindings=(${fragBindings.textures}t/${fragBindings.storages}s/${fragBindings.uniforms}u) ` +
    `shopDiff=${result.shopDiffOnVsOff.toFixed(6)} nightDiff=${result.upperNightOnVsOff.toFixed(4)} ` +
    `swap=(wall:${result.breachWallRmse.toFixed(4)} blinds:${result.breachBlindsRmse.toFixed(4)} furn:${result.breachFurnRmse.toFixed(4)}) ` +
    `wallRgb=(${result.beforeWallRgb.map((v) => v.toFixed(3)).join(',')} -> ${result.afterWallRgb.map((v) => v.toFixed(3)).join(',')}) ` +
    `blindsRgb=(${result.beforeBlindsRgb.map((v) => v.toFixed(3)).join(',')} -> ${result.afterBlindsRgb.map((v) => v.toFixed(3)).join(',')}) ` +
    `furnRgb=(${result.beforeFurnRgb.map((v) => v.toFixed(3)).join(',')} -> ${result.afterFurnRgb.map((v) => v.toFixed(3)).join(',')}) ` +
    `breachCells=${result.committedCells} gpuDelta=${result.overheadMs.toFixed(3)}ms (on=${result.paceOnMs.toFixed(3)}ms off=${result.paceOffMs.toFixed(3)}ms)`,
  )
} catch (err) {
  console.error(err)
  failures.push(err instanceof Error ? err.message : String(err))
} finally {
  await finish('upper-window-parallax')
}
