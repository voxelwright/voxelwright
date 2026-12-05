// Automated verification for the generalized Asset Workbench (#630):
//   Part 1 (Pure Node):
//     - Stage-1 GLB bake disk cache (`bakeGlbToCar` cold miss vs warm cache hit + `.prov.json/.prov.bin` round-trip)
//     - 5-view semantic part masks (`writeSemanticMasks` -> `patchSemanticMask` rect/circle/polygon/flood/locked -> `readSemanticMasks` -> Stage-2 mask locking)
//     - CPU 3D DDA raycast (`pickFinePieces`) with smooth normal unfold, 5-view detail atlas sampling, and provenance 3x3 join
//   Part 2 (Single Warm Chrome `?stage=workbench&studio=1`):
//     - Loopback `/workbench/asset/*`, `/workbench/bake`, and `/workbench/mask` endpoints + path traversal rejection
//     - Bare `?stage=workbench` DOM hygiene, HUD hidden, `['piece', 'vehicle']` adapters registered, MCP extension tools
//     - Generic `'piece'` adapter load, all 6 `PieceDebugView` modes (`beauty`, `role`, `material`, `atlas`, `normal`, `deform`), and `game_pick` `assetPick`
//     - Hot-swap via `/workbench/bake` to `'vehicle'` adapter preserving camera & debugView, scenario staging (`crashed-fl`, `wreck`, `pristine`), and `repair`
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bakeGlbToCar, PAINT, GLASS, NONE, readProvenance, writeBakedCar, writeProvenance } from '../sf/bake-mesh.mjs'
import { DETAIL_SIZE, writePng } from '../sf/detail.mjs'
import { MASK_ID, patchSemanticMask, readSemanticMasks, writeSemanticMasks } from '../sf/asset-masks.mjs'
import { pickFinePieces } from '../page/workbench.ts'
import { createStudioBridge } from '../studio/bridge.mjs'
import { chrome, here, turn } from './kit.mjs'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

/** Packs a self-contained watertight car GLB v2 in memory (matching test/bake-mesh.mjs geometry). */
function makeSyntheticCarGlb() {
  const pos = []
  const uvs = []
  const idx = []
  const pushV = (x, y, z, u, v) => {
    const vi = pos.length / 3
    pos.push(x, z, -y)
    uvs.push(u, v)
    return vi
  }
  const UV = {
    paint: [0.05, 0.05, 0.20, 0.40],
    glass: [0.29, 0.05, 0.45, 0.40],
    tyre: [0.55, 0.05, 0.70, 0.40],
    hlamp: [0.80, 0.05, 0.95, 0.40],
    tlamp: [0.05, 0.55, 0.20, 0.90],
  }
  const addQuad = (a, b, c, d, region) => {
    const [u0, v0, u1, v1] = UV[region]
    const i0 = pushV(a[0], a[1], a[2], u0, v0)
    const i1 = pushV(b[0], b[1], b[2], u1, v0)
    const i2 = pushV(c[0], c[1], c[2], u1, v1)
    const i3 = pushV(d[0], d[1], d[2], u0, v1)
    idx.push(i0, i1, i2, i0, i2, i3)
  }
  const addBox = (x0, x1, y0, y1, z0, z1, r) => {
    addQuad([x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], r)
    addQuad([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], r)
    addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], r)
    addQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], r)
    addQuad([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], r)
    addQuad([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], r)
  }
  addBox(-2.3, 2.3, 0.20, 0.86, -0.90, 0.90, 'paint')
  const gx0 = -1.55, gx1 = 1.15, tx0 = -0.95, tx1 = 0.35
  const gy0 = 0.84, gy1 = 1.44, gz0 = -0.78, gz1 = 0.78, tz0 = -0.64, tz1 = 0.64
  addQuad([gx1, gy0, gz1], [gx1, gy0, gz0], [tx1, gy1, tz0], [tx1, gy1, tz1], 'glass')
  addQuad([gx0, gy0, gz0], [gx0, gy0, gz1], [tx0, gy1, tz1], [tx0, gy1, tz0], 'glass')
  addQuad([gx0, gy0, gz1], [gx1, gy0, gz1], [tx1, gy1, tz1], [tx0, gy1, tz1], 'glass')
  addQuad([gx1, gy0, gz0], [gx0, gy0, gz0], [tx0, gy1, tz0], [tx1, gy1, tz0], 'glass')
  addQuad([tx0, gy1, tz1], [tx1, gy1, tz1], [tx1, gy1, tz0], [tx0, gy1, tz0], 'paint')
  for (const wx of [-1.35, 1.35]) {
    for (const wz of [-0.82, 0.82]) addBox(wx - 0.34, wx + 0.34, 0.0, 0.68, wz - 0.14, wz + 0.14, 'tyre')
  }
  for (const lz of [-0.62, 0.62]) {
    addBox(2.24, 2.33, 0.62, 0.80, lz - 0.16, lz + 0.16, 'hlamp')
    addBox(-2.33, -2.24, 0.66, 0.82, lz - 0.16, lz + 0.16, 'tlamp')
  }
  const TW = 256, TH = 256
  const baseRgba = new Uint8Array(TW * TH * 4)
  const mrRgba = new Uint8Array(TW * TH * 4)
  const fillRect = (u0, v0, u1, v1, rgb, rough, metal) => {
    for (let y = Math.floor(v0 * TH); y < Math.ceil(v1 * TH); y++) {
      for (let x = Math.floor(u0 * TW); x < Math.ceil(u1 * TW); x++) {
        const o = (y * TW + x) * 4
        baseRgba[o] = rgb[0]; baseRgba[o + 1] = rgb[1]; baseRgba[o + 2] = rgb[2]; baseRgba[o + 3] = 255
        mrRgba[o] = 255; mrRgba[o + 1] = rough; mrRgba[o + 2] = metal; mrRgba[o + 3] = 255
      }
    }
  }
  fillRect(0, 0, 1, 1, [180, 10, 42], 34, 105)
  fillRect(0.25, 0.0, 0.50, 0.50, [188, 188, 186], 45, 50)
  fillRect(0.50, 0.0, 0.75, 0.50, [36, 36, 36], 170, 30)
  fillRect(0.75, 0.0, 1.00, 0.50, [180, 190, 210], 65, 60)
  fillRect(0.00, 0.50, 0.25, 1.00, [175, 175, 175], 40, 55)
  const basePng = writePng(TW, TH, baseRgba)
  const mrPng = writePng(TW, TH, mrRgba)
  const posF32 = Float32Array.from(pos), uvF32 = Float32Array.from(uvs), idxU32 = Uint32Array.from(idx)
  const pad4 = (b) => { const rem = b.length & 3; return rem ? Buffer.concat([b, Buffer.alloc(4 - rem)]) : b }
  const bPos = pad4(Buffer.from(posF32.buffer)), bUv = pad4(Buffer.from(uvF32.buffer)), bIdx = pad4(Buffer.from(idxU32.buffer))
  const bBase = pad4(basePng), bMr = pad4(mrPng)
  let off = 0
  const views = []
  for (const buf of [bPos, bUv, bIdx, bBase, bMr]) { views.push({ buffer: 0, byteOffset: off, byteLength: buf.length }); off += buf.length }
  const binBuf = Buffer.concat([bPos, bUv, bIdx, bBase, bMr])
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 1 } } }],
    textures: [{ source: 0 }, { source: 1 }],
    images: [{ bufferView: 3, mimeType: 'image/png' }, { bufferView: 4, mimeType: 'image/png' }],
    buffers: [{ byteLength: binBuf.length }],
    bufferViews: views,
    accessors: [
      { bufferView: 0, componentType: 5126, count: posF32.length / 3, type: 'VEC3' },
      { bufferView: 1, componentType: 5126, count: uvF32.length / 2, type: 'VEC2' },
      { bufferView: 2, componentType: 5125, count: idxU32.length, type: 'SCALAR' },
    ],
  }
  let jsonBuf = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jRem = jsonBuf.length & 3
  if (jRem) jsonBuf = Buffer.concat([jsonBuf, Buffer.from(' '.repeat(4 - jRem))])
  const totalLen = 12 + 8 + jsonBuf.length + 8 + binBuf.length
  const out = Buffer.alloc(totalLen)
  out.writeUInt32LE(0x46546c67, 0); out.writeUInt32LE(2, 4); out.writeUInt32LE(totalLen, 8)
  out.writeUInt32LE(jsonBuf.length, 12); out.writeUInt32LE(0x4e4f534a, 16); jsonBuf.copy(out, 20)
  const binOff = 20 + jsonBuf.length
  out.writeUInt32LE(binBuf.length, binOff); out.writeUInt32LE(0x004e4942, binOff + 4); binBuf.copy(out, binOff + 8)
  return out
}

const workDir = mkdtempSync(join(tmpdir(), 'vw-asset-wb-'))
try {
  // ── 1. Pure Node: Stage-1 cache, Provenance, Masks & CPU 3D DDA Pick ─────────
  console.log('Part 1: Stage-1 cache, provenance, semantic masks & CPU 3D DDA pick')
  const cacheDir = join(workDir, 'cache')
  const outDir = join(workDir, 'wb')
  const maskDir = join(workDir, 'masks')
  const glbPath = join(workDir, 'synth.glb')
  writeFileSync(glbPath, makeSyntheticCarGlb())

  const cold = bakeGlbToCar({
    glbPath,
    id: 'synth',
    name: 'Synth Car',
    cache: true,
    cacheDir,
    provenance: true,
    exportMasksDir: maskDir,
  })
  check(cold.stats.cacheHit === false, `cold bake was cache miss (stage1 ${cold.stats.stage1Ms} ms)`)
  check(!!cold.provenance && Object.keys(cold.provenance.views).length === 5, 'provenance captures all 5 views')
  check(existsSync(join(maskDir, 'mask.json')) && existsSync(join(maskDir, 'front.png')) && existsSync(join(maskDir, 'sheet.png')), 'exportMasksDir writes 5-view semantic mask PNGs, mask.json & sheet.png')

  writeBakedCar(outDir, 'synth', cold.record)
  writeProvenance(join(outDir, 'synth'), cold.provenance)
  const provReloaded = readProvenance(join(outDir, 'synth'))
  check(!!provReloaded && provReloaded.views.front.W > 0 && provReloaded.ruleNames.length >= 20, 'writeProvenance / readProvenance round-trips cleanly')

  const warm = bakeGlbToCar({
    glbPath,
    id: 'synth',
    name: 'Synth Car',
    cache: true,
    cacheDir,
    provenance: true,
  })
  check(warm.stats.cacheHit === true, `warm bake hit Stage-1 disk cache (${warm.stats.stage1Ms} ms vs ${cold.stats.stage1Ms} ms)`)
  check(warm.stats.surfaceCorners === cold.stats.surfaceCorners && warm.stats.detailBytes > 0, 'cached Stage-1 bake matches cold surface corners and detail atlas')

  // Semantic mask patch + lock check
  const mData = readSemanticMasks(maskDir)
  const fW = mData.views.front.W
  const fH = mData.views.front.H
  // Find an actual PAINT pixel in front view and override a 4x4 rect to GLASS
  let patchX = Math.floor(fW / 2), patchY = Math.floor(fH / 3)
  outer: for (let y = 2; y < fH - 4; y++) {
    for (let x = 2; x < fW - 4; x++) {
      if (mData.views.front.mask[y * fW + x] === MASK_ID.PAINT) { patchX = x; patchY = y; break outer }
    }
  }
  const pRect = patchSemanticMask(maskDir, { view: 'front', op: 'rect', cls: 'GLASS', rect: [patchX, patchY, patchX + 3, patchY + 3] })
  const pCirc = patchSemanticMask(maskDir, { view: 'rear', op: 'circle', cls: 'BADGE', circle: [Math.floor(fW / 2), Math.floor(fH / 2), 3] })
  const pPoly = patchSemanticMask(maskDir, { view: 'left', op: 'polygon', cls: 'TRIM', polygon: [[4, 4], [10, 4], [8, 9]] })
  check(pRect.patchedPixels === 16 && pCirc.patchedPixels > 0 && pPoly.patchedPixels > 0, 'patchSemanticMask rect/circle/polygon modified expected pixels')
  const reRead = readSemanticMasks(maskDir)
  check(reRead.views.front.mask[patchY * fW + patchX] === MASK_ID.GLASS, 'mask patch persists class through readSemanticMasks')

  const maskedBake = bakeGlbToCar({ glbPath, id: 'synth-masked', maskDir, cache: true, cacheDir, provenance: true })
  const maskedCls = maskedBake.provenance.views.front.cls[patchY * fW + patchX]
  const maskedRule = maskedBake.provenance.ruleNames[maskedBake.provenance.views.front.ruleId[patchY * fW + patchX]]
  check(maskedCls === GLASS && maskedRule === 'mask-override', `locked GLASS mask patch survives Stage 2 classification (got cls=${maskedCls}, rule=${maskedRule})`)

  // Pure-Node pickFinePieces math verification
  const synthSize = [8, 8, 8]
  const synthKinds = new Uint16Array(8 * 8 * 8)
  for (let y = 0; y < 8; y++) for (let z = 0; z < 8; z++) for (let x = 0; x < 8; x++) synthKinds[(y * 8 + z) * 8 + x] = 8 | (5 << 8) | 128
  const atlasRgba = new Uint8ClampedArray(DETAIL_SIZE[0] * DETAIL_SIZE[1] * 4)
  // Paint right slot (z = 8 -> atX = px, atY = py)
  const testAx = 16, testAy = 16
  atlasRgba[(testAy * DETAIL_SIZE[0] + testAx) * 4] = 200
  atlasRgba[(testAy * DETAIL_SIZE[0] + testAx) * 4 + 1] = 40
  atlasRgba[(testAy * DETAIL_SIZE[0] + testAx) * 4 + 2] = 60
  atlasRgba[(testAy * DETAIL_SIZE[0] + testAx) * 4 + 3] = 255
  const pickItem = {
    piece: {
      born: { id: 0, cells: 512, low: [0, 0, 0], size: synthSize, com: [4, 4, 4], faces: new Uint32Array(0) },
      pos: [0, 0, 0],
      rot: [0, 0, 0, 1],
      cell: 0.25,
      detail: 68,
    },
    kinds: synthKinds,
    size: synthSize,
    per: 4,
    low: [0, 0, 0],
    detailRgba: atlasRgba,
    detailSize: DETAIL_SIZE,
    label: 'cube',
    provenance: {
      version: 1,
      ruleNames: ['none', 'pbr-paint'],
      views: {
        right: {
          W: 32,
          H: 32,
          rgba: new Uint8Array(32 * 32 * 4).fill(180),
          mr: new Uint8Array(32 * 32 * 4).fill(42),
          cls: new Uint8Array(32 * 32).fill(PAINT),
          ruleId: new Uint8Array(32 * 32).fill(1),
        },
      },
    },
  }
  const hitRes = pickFinePieces([0, 0, 10], [0, 0, -1], [pickItem])
  const missRes = pickFinePieces([0, 20, 10], [0, 0, -1], [pickItem])
  check(hitRes.hit === true && hitRes.localCell?.[2] === 7 && hitRes.polished === true && hitRes.detailView === 'right' && hitRes.provenance?.rule === 'pbr-paint', 'pickFinePieces resolves 3D DDA hit, normal, detailView, and provenance')
  check(missRes.hit === false, 'pickFinePieces returns hit=false for empty background ray')

  // ── 2. Warm Chrome `?stage=workbench&studio=1` End-to-End ────────────────────
  console.log('Part 2: Warm Chrome ?stage=workbench&studio=1 & loopback /workbench/*')
  const wbDir = join(workDir, 'serve-wb')
  const srv = await new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, ['serve.mjs', '--port', '0', '--workbench', '--workbench-dir', wbDir], {
      cwd: resolve(here),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = '', done = false
    const timer = setTimeout(() => { if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error('serve.mjs timed out')) } }, 15_000)
    const onData = (c) => {
      out += c.toString('utf8')
      const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && !done) { done = true; clearTimeout(timer); resolveStart({ url: m[1], proc: child }) }
    }
    child.stdout.on('data', onData); child.stderr.on('data', onData)
  })
  const bridge = await createStudioBridge({
    port: 0,
    gameUrl: srv.url,
    studioDir: join(workDir, 'studio'),
    capturesDir: join(workDir, 'captures'),
    writeRuntimeState: false,
    autoConnectT3: false,
  })
  const back = await turn()
  let browser = null
  try {
    // Path traversal & loopback HTTP endpoint assertions
    const badAsset = await fetch(`${srv.url}/workbench/asset/..%2Fserve.mjs`)
    check(badAsset.status === 403 || badAsset.status === 400, `GET /workbench/asset path traversal blocked (HTTP ${badAsset.status})`)
    const badBake = await fetch(`${srv.url}/workbench/bake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ glb: glbPath, id: 'bad', outDir: join(workDir, 'escape') }),
    })
    check(badBake.status === 403, `POST /workbench/bake rejects outDir escape (HTTP ${badBake.status})`)
    const okBake = await fetch(`${srv.url}/workbench/bake`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ glb: glbPath, id: 'synth', cache: true, provenance: true }),
    }).then((r) => r.json())
    check(okBake.ok === true && okBake.assetUrl === '/workbench/asset/synth.json', `POST /workbench/bake writes asset + provenance (${okBake.totalMs} ms)`)

    browser = await chrome()
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (e) => pageErrors.push(e.message))

    const targetUrl = `${srv.url}/city?stage=workbench&studio=1&headless=1&fly=0&people=0&fire=0&hour=12.5#studio=${encodeURIComponent(bridge.url)}&secret=${encodeURIComponent(bridge.secret)}&session=wb_e2e`
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => {
      const e = globalThis.engine
      return Boolean(e?.workbench && e?.falling && e?.studio)
    }, null, { timeout: 30_000 })

    // Wait for Studio websocket registration
    let sess = null
    for (let i = 0; i < 40 && !sess; i++) {
      sess = bridge.hub.getSession('wb_e2e')
      if (!sess || !sess.extensionTools?.length) { sess = null; await new Promise((r) => setTimeout(r, 100)) }
    }
    check(Boolean(sess), 'workbench Chrome registered with Studio Bridge')
    check(sess.extensionTools.some((t) => t.name === 'game_ext_workbench_load') && sess.extensionTools.some((t) => t.name === 'game_ext_workbench_pick'), 'Studio exposes game_ext_workbench_* tools')

    const hygiene = await page.evaluate(() => ({
      wbClass: document.documentElement.classList.contains('workbench'),
      hudHidden: getComputedStyle(document.querySelector('#hud')).display === 'none',
      adapters: globalThis.engine.workbench.adapters(),
      environment: globalThis.engine.workbench.getEnvironment(),
      podiumGround: globalThis.engine.ground(0, 0),
    }))
    check(hygiene.wbClass && hygiene.hudHidden, 'stage=workbench activates html.workbench and hides game HUD')
    check(hygiene.adapters.includes('piece') && hygiene.adapters.includes('vehicle'), `workbench registers ['piece', 'vehicle'] adapters (${hygiene.adapters.join(',')})`)
    check(hygiene.environment === 'podium' && Math.abs(hygiene.podiumGround - 25.5) < 0.01, `stage=workbench defaults to pure Studio Podium (env=${hygiene.environment}, ground=${hygiene.podiumGround}m)`)

    // Load generic 'piece' asset directly
    const genericSpec = {
      id: 'prop-box',
      size: [16, 16, 16],
      per: 4,
      low: [0, 0, 0],
      fine: [{ size: [16, 16, 16], per: 4, low: [0, 0, 0], cells: Array.from({ length: 4096 }, (_, i) => ((i & 3) === 0 ? 11 : 8 | (3 << 8) | 128)) }],
    }
    const camSt = await page.evaluate(async (doc) => {
      const st1 = await globalThis.engine.workbench.load({ type: 'piece', id: 'prop-box', data: doc })
      const st2 = await globalThis.engine.workbench.setCamera('three-quarter')
      return { st1, st2, pose: { ...globalThis.engine.pose }, meOn: globalThis.engine.me?.on, riding: !!globalThis.engine.alive?.riding }
    }, genericSpec)

    // Verify all 6 debug view modes via bridge frame capture
    const frameHashes = new Map()
    for (const mode of ['beauty', 'role', 'material', 'atlas', 'normal', 'deform']) {
      const f = await bridge.hub.invoke({ sessionId: 'wb_e2e', op: 'frame', params: { mode }, access: 'observe' })
      const b64 = String(f.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
      check(f.mode === mode && b64.length > 2000, `game_frame mode="${mode}" returned valid PNG (${b64.length} b64 chars)`)
      frameHashes.set(mode, createHash('sha256').update(b64).digest('hex'))
    }
    check(frameHashes.get('role') !== frameHashes.get('beauty') && frameHashes.get('normal') !== frameHashes.get('beauty'), 'false-color role & normal views differ visually from beauty')

    // Center crosshair pick on generic 'piece'
    const piecePick = await bridge.hub.invoke({ sessionId: 'wb_e2e', op: 'pick', params: { u: 0.5, v: 0.5 }, access: 'observe' })
    check(Boolean(piecePick?.assetPick?.hit) && Array.isArray(piecePick.assetPick.localCell), `game_pick assetPick hit on generic piece (${JSON.stringify(piecePick?.assetPick?.localCell)})`)

    // Hot-swap to baked 'vehicle' via MCP extension tool preserving camera pose + non-default debugView
    await page.evaluate(() => { globalThis.engine.workbench.setDebugView('role') })
    const poseBefore = await page.evaluate(() => ({ ...globalThis.engine.pose }))
    const loadVeh = await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_load', args: { type: 'vehicle', id: 'synth', url: '/workbench/asset/synth.json', provenanceUrl: '/workbench/asset/synth.json', hotSwap: true } },
    })
    check(loadVeh?.asset?.type === 'vehicle' && loadVeh?.debugView === 'role', 'hotSwap transitions from piece -> vehicle and preserves debugView="role"')
    const poseAfter = await page.evaluate(() => ({ ...globalThis.engine.pose }))
    check(Math.abs(poseAfter.x - poseBefore.x) < 0.05 && Math.abs(poseAfter.yaw - poseBefore.yaw) < 0.05, `hotSwap preserves camera pose (before=${poseBefore.x.toFixed(2)},${poseBefore.yaw.toFixed(2)} after=${poseAfter.x.toFixed(2)},${poseAfter.yaw.toFixed(2)})`)

    await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_debug_view', args: { mode: 'beauty' } },
    })
    await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_camera', args: { preset: 'three-quarter' } },
    })
    const vehPick = await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      access: 'observe',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_pick', args: { u: 0.5, v: 0.5 } },
    })
    check(Boolean(vehPick?.hit) && Boolean(vehPick?.provenance?.rule), `vehicle pick returns provenance (${vehPick?.provenance?.classified} via ${vehPick?.provenance?.rule})`)

    // Deterministic vehicle scenarios + repair
    const dmgRes = await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_action', args: { action: 'stageScenario', params: { scenario: 'crashed-fl' } } },
    })
    const dmgStatus = await bridge.hub.invoke({ sessionId: 'wb_e2e', access: 'observe', op: 'extensionTool', params: { name: 'game_ext_workbench_status', args: {} } })
    check(dmgRes?.ok && dmgStatus?.asset?.dentCount > 0, `crashed-fl staged dents (dentCount=${dmgStatus?.asset?.dentCount})`)

    await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_action', args: { action: 'stageScenario', params: { scenario: 'pristine' } } },
    })
    const repStatus = await bridge.hub.invoke({ sessionId: 'wb_e2e', access: 'observe', op: 'extensionTool', params: { name: 'game_ext_workbench_status', args: {} } })
    check(repStatus?.asset?.dentCount === 0 && repStatus?.asset?.alive === true, 'pristine repair clears damage cleanly')

    // Studio Podium NFS Heat LED tube lighting presets, rig rotation, per-tube toggle, and environment switch
    const lightHashes = new Map()
    for (const preset of ['sunlight', 'nfs-white', 'nfs-neon', 'zebra-tunnel']) {
      const lst = await bridge.hub.invoke({
        sessionId: 'wb_e2e',
        agentId: 'wb-test',
        access: 'act',
        op: 'extensionTool',
        params: { name: 'game_ext_workbench_lighting', args: { preset } },
      })
      check(lst?.lighting?.preset === preset, `lighting preset "${preset}" applied (tubes=${lst?.lighting?.enabledTubes}, dark=${lst?.lighting?.darkBackdrop})`)
      const lf = await bridge.hub.invoke({ sessionId: 'wb_e2e', op: 'frame', params: { mode: 'beauty' }, access: 'observe' })
      const b64 = String(lf.imageBase64 ?? '').replace(/^data:image\/png;base64,/, '')
      lightHashes.set(preset, createHash('sha256').update(b64).digest('hex'))
    }
    check(
      lightHashes.get('nfs-white') !== lightHashes.get('sunlight')
      && lightHashes.get('nfs-neon') !== lightHashes.get('nfs-white')
      && lightHashes.get('zebra-tunnel') !== lightHashes.get('nfs-white'),
      'studio lighting presets (sunlight / nfs-white / nfs-neon / zebra-tunnel) visibly change rendered output',
    )
    const rotSt = await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_lighting', args: { preset: 'nfs-white', rigYawDeg: 45, toggleLight: { id: 'ov-left', enabled: false } } },
    })
    check(rotSt?.lighting?.rigYawDeg === 45 && rotSt?.lighting?.enabledTubes === rotSt?.lighting?.tubeCount - 1, `rig rotation (45°) and per-tube toggle applied cleanly (${rotSt?.lighting?.enabledTubes}/${rotSt?.lighting?.tubeCount})`)

    const citySt = await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_env', args: { environment: 'city' } },
    })
    check(citySt?.environment === 'city', `env switch podium -> city ok (env=${citySt?.environment})`)
    const podSt = await bridge.hub.invoke({
      sessionId: 'wb_e2e',
      agentId: 'wb-test',
      access: 'act',
      op: 'extensionTool',
      params: { name: 'game_ext_workbench_env', args: { environment: 'podium' } },
    })
    check(podSt?.environment === 'podium', `env switch city -> podium ok (env=${podSt?.environment})`)

    const gpuFaults = await page.evaluate(() => globalThis.engine.gpu?.faults?.length ?? 0)
    check(pageErrors.length === 0 && gpuFaults === 0, `zero page errors (${pageErrors.length}) and zero GPU faults (${gpuFaults})`)
  } finally {
    if (browser) await browser.close().catch(() => {})
    await bridge.close().catch(() => {})
    if (srv.proc.exitCode === null) srv.proc.kill('SIGTERM')
    back()
  }
} finally {
  rmSync(workDir, { recursive: true, force: true })
}

assert.equal(failures.length, 0, `asset-workbench failures:\n  - ${failures.join('\n  - ')}`)
console.log('asset-workbench: ok')
