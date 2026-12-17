// Regression checks for WebKit/Safari WebGPU cold-compile, fragment-target validation, and timestamp-readback lifecycle (#431, #1267):
//   1. broadway-wgsl.ts: bwSurface() stays single-exit (<= 1 return) and bwGlyphBits/bwPortalWord avoid
//      local `var array<...>` dynamic indexing, preventing the 29–73 s Metal AGX compile cliff in WebKit.
//   2. probe/gpu.ts `readMappedTimestampBuffer`: guards synchronous `getMappedRange()` throws (WebKit
//      IPC timeout / device loss) without unhandled rejections, always resetting `busy` on live devices.
//   3. page/march.ts: paces cold `march-shade` pipeline first-draws to one per `onSubmittedWorkDone()`
//      drain (keeping color attachment count matched) and never overwrites a cached pipeline from an
//      older async warm.
//   4. page/far.ts & engine WGSL scan (#1267): WebKit rejects a fragment entry point returning a bare
//      `@builtin(frag_depth)` when `fragment.targets` is non-empty (even with `writeMask: 0`), throwing
//      GPUPipelineError on `far fsSeed` / `far fsSeedPortal`. Verify every non-empty-target pipeline in
//      `far.ts` declares matching `@location(0..N-1)` outputs and no shader pairs bare `frag_depth` with targets.
//   The generated march and sky-egg WGSL is also scanned for two compile errors a mock device cannot see (#1181):
//   a call to an entry point, and a member a uniform's struct does not declare.
//
//   node engine/test/webkit-gpu-lifecycle.mjs
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSource } from './lib/page-source.mjs'

Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 0, userAgent: 'Safari' },
  configurable: true,
})
globalThis.screen = { width: 1728, height: 924 }
// Section 4 boots the marcher with no URL switches. They are read once per process (march/config.ts, #1603), so
// that section runs in a child process of this script (`--phase2b`), which runs nothing else.
const PHASE2B = process.argv.includes('--phase2b')
globalThis.location = { search: PHASE2B ? '' : '?gtao=0&sun_compute=0&gi=0' }
globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUMapMode = { READ: 1, WRITE: 2 }
globalThis.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

const { BROADWAY_WGSL } = await import('../page/broadway-wgsl.ts')
const { readMappedTimestampBuffer } = await import('../probe/gpu.ts')
const { MIRRORS, SHADOWS, marcher } = await import('../page/march.ts')

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

if (PHASE2B) {
  await phase2b()
  process.exit(failures.length ? 1 : 0)
}

function extractFn(wgsl, name) {
  const re = new RegExp(`fn\\s+${name}\\s*\\(`)
  const m = re.exec(wgsl)
  assert(m, `missing WGSL function ${name}`)
  let i = wgsl.indexOf('{', m.index)
  assert(i >= 0, `missing body for ${name}`)
  let depth = 0
  const start = i
  for (; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}') {
      depth--
      if (depth === 0) return wgsl.slice(start, i + 1)
    }
  }
  throw new Error(`unclosed body for ${name}`)
}

// ── 1. broadway-wgsl.ts single-exit & zero dynamic local arrays ──────────────────────────────────────────────────────
console.log('\n1. broadway-wgsl.ts single-exit & zero-alloca guard')
{
  const bwSurfaceBody = extractFn(BROADWAY_WGSL, 'bwSurface')
  const surfaceReturns = (bwSurfaceBody.match(/\breturn\b/g) || []).length
  check(surfaceReturns === 1, `bwSurface() is single-exit (returns=${surfaceReturns}, expected 1; 19 early returns caused 63 s Metal AGX compile cliff)`)

  const glyphBody = extractFn(BROADWAY_WGSL, 'bwGlyphBits')
  const wordBody = extractFn(BROADWAY_WGSL, 'bwPortalWord')
  const localArrays = ((glyphBody + wordBody).match(/\bvar\s+\w+\s*=\s*array</g) || []).length
  check(localArrays === 0, `bwGlyphBits/bwPortalWord use zero dynamically-indexed local var arrays (found ${localArrays})`)

  // Verify bit-packed BROADWAY / TUNNEL nibbles decode to the exact expected glyph indices.
  const decodeNibbles = (hex, len) => Array.from({ length: len }, (_, ci) => (hex >>> (ci * 4)) & 15)
  const broadwayIdx = decodeNibbles(0x63543210, 8)
  const tunnelIdx = decodeNibbles(0x00ba9987, 6)
  check(JSON.stringify(broadwayIdx) === JSON.stringify([0, 1, 2, 3, 4, 5, 3, 6]), `BROADWAY nibble packing matches [B,R,O,A,D,W,A,Y] (${JSON.stringify(broadwayIdx)})`)
  check(JSON.stringify(tunnelIdx) === JSON.stringify([7, 8, 9, 9, 10, 11]), `TUNNEL nibble packing matches [T,U,N,N,E,L] (${JSON.stringify(tunnelIdx)})`)
}

// ── 2. probe/gpu.ts readMappedTimestampBuffer ────────────────────────────────────────────────────────────────────────
console.log('\n2. probe/gpu.ts readMappedTimestampBuffer lifecycle & error handling')
{
  const neverLost = { lost: new Promise(() => {}) }

  // 2a: Normal live read
  {
    const raw = new BigUint64Array([1000n, 2500n, 0n, 0n])
    let unmapped = 0, done = 0, got = null
    const faults = []
    await readMappedTimestampBuffer({
      buffer: {
        mapAsync: async () => {},
        getMappedRange: () => raw.buffer,
        unmap: () => { unmapped++ },
      },
      device: neverLost,
      isLost: () => false,
      faults,
      onDone: () => { done++ },
      onWords: (w) => { got = w },
      lostGraceMs: 20,
    })
    check(done === 1 && unmapped === 1 && faults.length === 0 && got?.[0] === 1000n && got?.[1] === 2500n,
      `normal live read copies timestamps, unmaps, clears busy, and records 0 faults (done=${done}, unmapped=${unmapped}, faults=${faults.length})`)
  }

  // 2b: getMappedRange() throws on live device (WebKit 15 s IPC timeout) — must not reject, must reset busy & log fault
  {
    let unmapped = 0, done = 0, wordsCalled = 0
    const faults = []
    let threw = false
    try {
      await readMappedTimestampBuffer({
        buffer: {
          mapAsync: async () => {},
          getMappedRange: () => { throw new Error('InvalidStateError: getMappedRange failed') },
          unmap: () => { unmapped++; throw new Error('already unmapped') },
        },
        device: neverLost,
        isLost: () => false,
        faults,
        onDone: () => { done++ },
        onWords: () => { wordsCalled++ },
        lostGraceMs: 20,
      })
      await new Promise((r) => setTimeout(r, 45))
    } catch {
      threw = true
    }
    check(!threw && done === 1 && unmapped === 1 && wordsCalled === 0 && faults.length === 1 && faults[0].includes('clock getMappedRange:'),
      `live-device getMappedRange throw does not reject, clears busy, and records fault (threw=${threw}, done=${done}, faults=${JSON.stringify(faults)})`)
  }

  // 2c: getMappedRange() throws when device.lost resolves within grace window — suppresses duplicate fault
  {
    let resolveLost
    const losingDevice = { lost: new Promise((r) => { resolveLost = r }) }
    let done = 0
    const faults = []
    await readMappedTimestampBuffer({
      buffer: {
        mapAsync: async () => {},
        getMappedRange: () => { throw new Error('Device lost') },
        unmap: () => {},
      },
      device: losingDevice,
      isLost: () => false,
      faults,
      onDone: () => { done++ },
      onWords: () => {},
      lostGraceMs: 50,
    })
    resolveLost({ reason: 'destroyed', message: '' })
    await new Promise((r) => setTimeout(r, 70))
    check(done === 0 && faults.length === 0,
      `device-loss getMappedRange throw suppresses duplicate fault and keeps busy latched (done=${done}, faults=${JSON.stringify(faults)})`)
  }

  // 2d: isLost() already true when mapAsync resolves — unmaps without calling getMappedRange
  {
    let getRangeCalled = 0, unmapped = 0, done = 0
    const faults = []
    await readMappedTimestampBuffer({
      buffer: {
        mapAsync: async () => {},
        getMappedRange: () => { getRangeCalled++; return new ArrayBuffer(32) },
        unmap: () => { unmapped++ },
      },
      device: neverLost,
      isLost: () => true,
      faults,
      onDone: () => { done++ },
      onWords: () => {},
      lostGraceMs: 20,
    })
    check(getRangeCalled === 0 && unmapped === 1 && done === 0 && faults.length === 0,
      `already-lost mapAsync resolution skips getMappedRange and unmaps cleanly (getRange=${getRangeCalled}, unmapped=${unmapped})`)
  }

  // 2e: mapAsync rejects on live device — clears busy and records fault
  {
    let done = 0
    const faults = []
    await readMappedTimestampBuffer({
      buffer: {
        mapAsync: async () => { throw new Error('AbortError') },
        getMappedRange: () => new ArrayBuffer(32),
        unmap: () => {},
      },
      device: neverLost,
      isLost: () => false,
      faults,
      onDone: () => { done++ },
      onWords: () => {},
      lostGraceMs: 20,
    })
    await new Promise((r) => setTimeout(r, 45))
    check(done === 1 && faults.length === 1 && faults[0].includes('clock mapAsync:'),
      `live-device mapAsync rejection clears busy and records fault (done=${done}, faults=${JSON.stringify(faults)})`)
  }
}

// ── 3. march.ts cold-pipeline pacing & non-overwrite of cached pipelines ─────────────────────────────────────────────
console.log('\n3. march.ts cold-pipeline pacing and non-overwrite cache guard')
{
  let nextPipeId = 1
  let workDoneResolvers = []
  const asyncShadeResolvers = []
  let holdAllAsyncShade = false
  const drainGpu = async () => {
    await new Promise((r) => setTimeout(r, 10))
    for (const r of workDoneResolvers.splice(0)) r()
    await new Promise((r) => setTimeout(r, 10))
  }
  const createdSync = []
  const shaderSources = new Map()
  const shadeConstants = []
  const noteShade = (desc) => { if (desc?.fragment?.constants && 'USE_VOL_CLOUDS' in desc.fragment.constants) shadeConstants.push(desc.fragment.constants) }

  const makeMockTexture = () => ({
    createView: () => ({ __view: true }),
    destroy() {},
  })
  const makeMockBuffer = (size = 64) => ({
    size,
    destroy() {},
    mapAsync: async () => {},
    getMappedRange: () => new ArrayBuffer(size),
    unmap() {},
  })

  const mockDevice = {
    features: new Set(['shader-f16']),
    createShaderModule({ label, code }) {
      if (code) shaderSources.set(label, code)
      return { label, async getCompilationInfo() { return { messages: [] } } }
    },
    createBuffer(desc) { return makeMockBuffer(desc?.size ?? 64) },
    createTexture() { return makeMockTexture() },
    createSampler() { return {} },
    createBindGroupLayout() { return {} },
    createPipelineLayout() { return {} },
    createBindGroup() { return {} },
    createComputePipeline(desc) { return { __id: nextPipeId++, label: desc?.label ?? 'compute', sync: true, getBindGroupLayout: () => ({}) } },
    async createComputePipelineAsync(desc) { return { __id: nextPipeId++, label: desc?.label ?? 'compute', sync: false, getBindGroupLayout: () => ({}) } },
    createRenderPipeline(desc) {
      noteShade(desc)
      const p = { __id: nextPipeId++, label: desc?.label ?? 'render', sync: true, targets: desc?.fragment?.targets?.length ?? 1 }
      createdSync.push(p)
      return p
    },
    createRenderPipelineAsync(desc) {
      noteShade(desc)
      const p = { __id: nextPipeId++, label: desc?.label ?? 'render', sync: false, targets: desc?.fragment?.targets?.length ?? 1 }
      if (holdAllAsyncShade && desc?.fragment?.entryPoint === 'fs') {
        return new Promise((resolve) => asyncShadeResolvers.push(() => resolve(p)))
      }
      return Promise.resolve(p)
    },
    createCommandEncoder() {
      return {
        beginRenderPass() {
          return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }
        },
        copyBufferToBuffer() {},
        beginComputePass() {
          return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }
        },
        finish() { return {} },
      }
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone() {
        return new Promise((resolve) => workDoneResolvers.push(resolve))
      },
    },
  }

  const fakeWorld = {
    options: { grid: [8, 8, 8], surveyedWalls: true, bricks: true, fineSun: false, fine: 0 },
    levels: Array.from({ length: 8 }, (_, i) => ({
      index: i,
      grid: [8, 8, 8],
      origin: [0, 0, 0],
      whole: { low: [0, 0, 0], high: [8, 8, 8] },
      roof: 1000,
      roofs: [1000, 1000, 1000, 1000],
    })),
    stride: 1024,
    poolBuffer: makeMockBuffer(4096),
    topBuffer: makeMockBuffer(4096),
    flush() {},
    wholeFrom() { return 0 },
    info() { return { origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] } },
  }

  // deferMirrors = true matches San Francisco release boot.
  const m = await marcher(mockDevice, 'rg11b10ufloat', fakeWorld, false, true, [440, 755])

  const drawFrame = (flags) => {
    const shadePasses = []
    const enc = {
      copyBufferToBuffer() {},
      beginComputePass() {
        return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }
      },
      beginRenderPass(desc) {
        let pipe = null
        return {
          setViewport() {},
          setScissorRect() {},
          setPipeline(p) { pipe = p },
          setBindGroup() {},
          draw() {
            if (pipe && pipe.label?.startsWith('march')) {
              shadePasses.push({ pipe, attachments: desc.colorAttachments.length })
            }
          },
          end() {},
        }
      },
    }
    const target = { color: { __view: true }, depth: { __view: true }, size: [440, 755], allocSize: [440, 755], format: 'rg11b10ufloat' }
    const view = { eye: [100, 50, 100], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5 }
    m.draw(enc, target, view, flags, 0)
    return shadePasses
  }

  // Frame 1: draws plain (MIRRORS=0) and kicks off async warm for MIRRORS=1.
  // Because onSubmittedWorkDone() has NOT resolved yet, coldShadePending is true after microtasks!
  const f1 = drawFrame(SHADOWS | MIRRORS)
  await new Promise((r) => setTimeout(r, 10)) // flush async warmShade for MIRRORS=1 & queueMicrotask(onSubmittedWorkDone)
  check(f1.length === 1 && f1[0].attachments === 3 && !m.glassReady,
    `Frame 1 draws initial plain pipeline (3 attachments, label="${f1[0]?.pipe.label}", glassReady=${m.glassReady})`)

  // Frame 2 (while Frame 1's onSubmittedWorkDone is STILL pending): MIRRORS=1 is ready in shadePipelines,
  // but cold-pipeline pacing must keep reusing Frame 1's pipeline (3 attachments) instead of stacking a 2nd cold compile!
  const f2 = drawFrame(SHADOWS | MIRRORS)
  check(f2.length === 1 && f2[0].pipe === f1[0].pipe && f2[0].attachments === 3 && !m.glassReady,
    `Frame 2 paces cold switch while Frame 1 GPU drain is pending (samePipe=${f2[0]?.pipe === f1[0]?.pipe}, attachments=${f2[0]?.attachments}, glassReady=${m.glassReady})`)

  // Drain Frame 1's onSubmittedWorkDone(): Frame 3 must now switch immediately to MIRRORS=1 (4 attachments)!
  await drainGpu()
  const f3 = drawFrame(SHADOWS | MIRRORS)
  check(f3.length === 1 && f3[0].pipe !== f1[0].pipe && f3[0].attachments === 4 && m.glassReady,
    `Frame 3 switches immediately to MIRRORS=1 once Frame 1 drains (label="${f3[0]?.pipe.label}", attachments=${f3[0]?.attachments}, glassReady=${m.glassReady})`)

  // Drain Frame 3's GPU work, then verify that when `warmShade` is in flight for key K
  // (`mirrors=false, night=true`), `draw()` reuses `lastDrawnShade` with 0 synchronous compiles
  // instead of stalling the main thread on `device.createRenderPipeline()`.
  await drainGpu()
  holdAllAsyncShade = true
  m.light([0, 1, 0], 0, 1) // sets day=0 -> lightsNow()=1 -> queues active mirrors-only warmShade(true,false,true,...) (#1796)
  holdAllAsyncShade = false
  check(asyncShadeResolvers.length === 1, `m.light(night) queued 1 held active-mirrors async warm (held=${asyncShadeResolvers.length})`)
  // Draw night with MIRRORS=0 while async warm is STILL pending -> reuses lastDrawnShade (0 sync compiles).
  const fNight0 = drawFrame(SHADOWS)
  check(fNight0[0].pipe === f3[0].pipe && fNight0[0].pipe.sync !== true,
    `draw() reuses lastDrawnShade while night async warm is pending with zero sync compiles (samePipe=${fNight0[0].pipe === f3[0].pipe}, sync=${fNight0[0].pipe.sync})`)
  // Resolve all held async warms (including `mirrors=false, night=true` and `mirrors=true, night=true`) and redraw!
  for (const r of asyncShadeResolvers.splice(0)) r()
  await new Promise((r) => setTimeout(r, 10))
  const fNight0After = drawFrame(SHADOWS)
  const nightPlainPipe = fNight0After[0].pipe
  check(nightPlainPipe.sync === false && nightPlainPipe.label.includes('night') && fNight0After[0].attachments === 3,
    `async-warmed night pipeline activates once ready (sync=${nightPlainPipe.sync}, label="${nightPlainPipe.label}", attachments=${fNight0After[0].attachments})`)
  // Switching to night+mirrors after GPU drain draws the async-warmed 4-attachment pipeline and paces a subsequent fog variant.
  await drainGpu()
  const fNight1 = drawFrame(SHADOWS | MIRRORS)
  const fNight2 = drawFrame(SHADOWS | MIRRORS)
  check(fNight1[0].pipe === fNight2[0].pipe && fNight1[0].pipe !== nightPlainPipe && fNight1[0].attachments === 4,
    `night+mirrors pipeline identity stays stable with 4 attachments ("${fNight1[0].pipe.label}")`)
  // While fNight1's GPU drain is still pending, turning on fog must warm fog async and keep pacing fNight1 until drain completes.
  m.fog = 0.5
  const fFogPaced = drawFrame(SHADOWS | MIRRORS)
  await new Promise((r) => setTimeout(r, 10))
  const fFogStillPaced = drawFrame(SHADOWS | MIRRORS)
  check(fFogPaced[0].pipe === fNight1[0].pipe && fFogStillPaced[0].pipe === fNight1[0].pipe,
    `cold fog variant stays paced behind pending night+mirrors GPU drain (same=${fFogStillPaced[0].pipe === fNight1[0].pipe})`)
  await drainGpu()
  const fFogReady = drawFrame(SHADOWS | MIRRORS)
  check(fFogReady[0].pipe.label.includes('in fog') && fFogReady[0].attachments === 4,
    `fog+mirrors pipeline activates cleanly once GPU drain completes ("${fFogReady[0].pipe.label}", attachments=${fFogReady[0].attachments})`)

  // Any cloud, rain or fog by day picks the NIGHT variant, so that variant must composite the clouds too (#1182).
  const nightAbove = shadeConstants.filter((c) => c.NIGHT === 1 && c.UNDERWATER === 0)
  check(nightAbove.length > 0 && nightAbove.every((c) => c.USE_VOL_CLOUDS === 1),
    `all ${nightAbove.length} above-water NIGHT shade pipelines composite volumetric clouds`)

  const { eggSky } = await import('../page/eggs-sky.ts')
  await eggSky(mockDevice, 'rg11b10ufloat', m)
  check(shaderSources.has('march-shade') && shaderSources.has('egg-sky'), `captured WGSL of ${shaderSources.size} modules, march-shade and egg-sky among them`)
  for (const [label, source] of shaderSources) {
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    const entries = [...code.matchAll(/@(?:vertex|fragment|compute)\b[^{;]*?\bfn\s+(\w+)/g)].map((x) => x[1])
    const called = entries.filter((name) => new RegExp(`(?<!\\bfn\\s+)\\b${name}\\s*\\(`).test(code))
    if (called.length) check(false, `${label}: WGSL forbids calling an entry point (${called.join(', ')})`)
    for (const [, name, type] of code.matchAll(/var<uniform>\s+(\w+)\s*:\s*(\w+)\s*;/g)) {
      const body = code.match(new RegExp(`\\bstruct\\s+${type}\\s*\\{([^}]*)\\}`))?.[1]
      // A name also bound locally may mean something else there.
      if (!body || new RegExp(`\\b(?:let|var|const)\\s+${name}\\b|[(,]\\s*${name}\\s*:`).test(code)) continue
      const members = new Set([...body.matchAll(/(\w+)\s*:/g)].map((x) => x[1]))
      const unknown = [...new Set([...code.matchAll(new RegExp(`(?<![.\\w])${name}\\.(\\w+)`, 'g'))].map((x) => x[1]))].filter((x) => !members.has(x))
      if (unknown.length) check(false, `${label}: struct ${type} has no member ${unknown.join(', ')} (read through ${name})`)
    }
  }
}

// ── 4. march.ts Phase 2B deferred Frame-1 critical set & USE_GTAO=1 guard (#840) ────────────────────────────────────
console.log('\n4. march.ts Phase 2B deferred Frame-1 pipelines and USE_GTAO=1 guard')
{
  const child = spawnSync(process.execPath, ['--no-warnings', fileURLToPath(import.meta.url), '--phase2b'], { encoding: 'utf8' })
  process.stdout.write(child.stdout)
  if (child.stderr) process.stderr.write(child.stderr)
  for (const line of child.stdout.split('\n')) if (line.startsWith('  FAIL ')) failures.push(line.slice(7))
  check(child.status === 0 || /^  FAIL /m.test(child.stdout), `phase 2B child process ran (status ${child.status})`)
  // A `march.ts?x` or `glow.ts?x` re-import shares the split modules (and the URL switches they read once), so it
  // cannot boot a pass under other switches (#1603); no check may rely on one.
  const testRoot = fileURLToPath(new URL('..', import.meta.url))
  const testDirs = [join(testRoot, 'test'), join(testRoot, '..', 'kits', 'test'), join(testRoot, '..', 'games', 'voxels-world', 'test')]
  const reimports = testDirs.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.mjs')).flatMap((f) =>
    [...readFileSync(join(dir, f), 'utf8').matchAll(/import\(\s*['"`][^'"`]*\/(?:march|glow|march-trace|march-shade|gi|pieces)\.ts\?/g)].map(() => f)))
  check(reimports.length === 0, `no check re-imports a split renderer file with a ?query (found in: ${reimports.join(', ') || 'none'})`)
}

async function phase2b() {
  const { MIRRORS: M2, SHADOWS: S2, marcher: marcher2 } = await import('../page/march.ts')
  const createdMods = []
  const asyncRender = []
  const asyncCompute = []
  const syncPipes = []
  let pipeId = 1
  const mockTex = () => ({ createView: () => ({ __view: true }), destroy() {} })
  const mockBuf = (size = 64) => ({ size, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(size), unmap() {} })
  const dev2 = {
    features: new Set(['shader-f16']),
    limits: { maxStorageBufferBindingSize: 1 << 28, maxBufferSize: 1 << 28 },
    createShaderModule({ label }) {
      createdMods.push(label)
      return { label, async getCompilationInfo() { return { messages: [] } } }
    },
    createBuffer(d) { return mockBuf(d?.size ?? 64) },
    createTexture() { return mockTex() },
    createSampler() { return {} },
    createBindGroupLayout() { return {} },
    createPipelineLayout() { return {} },
    createBindGroup() { return {} },
    createComputePipeline(d) {
      const p = { __id: pipeId++, label: d?.label ?? 'compute', sync: true, getBindGroupLayout: () => ({}) }
      syncPipes.push(p)
      return p
    },
    async createComputePipelineAsync(d) {
      asyncCompute.push({ label: d?.label ?? 'compute', constants: d?.compute?.constants })
      return { __id: pipeId++, label: d?.label ?? 'compute', sync: false, getBindGroupLayout: () => ({}) }
    },
    createRenderPipeline(d) {
      const p = { __id: pipeId++, label: d?.label ?? 'render', sync: true, constants: d?.fragment?.constants, targets: d?.fragment?.targets?.length ?? 1 }
      syncPipes.push(p)
      return p
    },
    async createRenderPipelineAsync(d) {
      asyncRender.push({ label: d?.label ?? 'render', constants: d?.fragment?.constants })
      return { __id: pipeId++, label: d?.label ?? 'render', sync: false, targets: d?.fragment?.targets?.length ?? 1 }
    },
    createCommandEncoder() {
      return {
        beginRenderPass() { return { setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} } },
        copyBufferToBuffer() {},
        beginComputePass() { return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} } },
        finish() { return {} },
      }
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: () => Promise.resolve() },
  }
  const fakeWorld2 = {
    options: { grid: [8, 8, 8], surveyedWalls: true, bricks: true, fineSun: false, fine: 0 },
    levels: Array.from({ length: 8 }, (_, i) => ({
      index: i, grid: [8, 8, 8], origin: [0, 0, 0], whole: { low: [0, 0, 0], high: [8, 8, 8] }, roof: 1000, roofs: [1000, 1000, 1000, 1000],
    })),
    stride: 1024,
    poolBuffer: mockBuf(4096),
    topBuffer: mockBuf(4096),
    flush() {},
    wholeFrom() { return 0 },
    info() { return { origin: [0, 0, 0], wrap: [0, 0, 0], roof: 1000, roofs: [1000, 1000, 1000, 1000] } },
  }

  const m2 = await marcher2(dev2, 'rg11b10ufloat', fakeWorld2, false, true, [1280, 720], {
    deferNonCritical: true,
    fastShade: false,
    gtao: true,
    gi: true,
    sparseVis: true,
    splitRefl: true,
    podium: false,
  })
  const sortedBootMods = [...createdMods].sort()
  check(
    JSON.stringify(sortedBootMods) === JSON.stringify(['march-shade', 'march-sun-compute', 'march-vis']),
    `deferred boot creates only critical Frame-1 shader modules (got ${JSON.stringify(sortedBootMods)})`,
  )
  const initShade = asyncRender.find((p) => p.label.startsWith('march'))
  check(
    initShade?.constants?.USE_GTAO === 1,
    `deferred boot with gtao:true keeps USE_GTAO=1 to dead-code-eliminate openness() (constants.USE_GTAO=${initShade?.constants?.USE_GTAO})`,
  )
  check(syncPipes.length === 0, `deferred boot performs zero sync pipeline compiles (sync=${syncPipes.length})`)

  // Re-applying same quality flags or toggling before warmSecondary() must not kick off secondary module compiles.
  const modsBeforeSetters = createdMods.length
  m2.sparseVis = true
  m2.gtao = false
  m2.gtao = true
  m2.splitRefl = false
  m2.splitRefl = true
  check(
    createdMods.length === modsBeforeSetters,
    `quality setters before warmSecondary() spawn zero secondary shader modules (before=${modsBeforeSetters}, after=${createdMods.length})`,
  )

  // Drawing Frame 1 in daylight with a transient local light + MIRRORS must not trigger sync pipeline compiles or secondary modules.
  const view2 = { eye: [100, 50, 100], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.5 }
  m2.localLights.beginFrame(view2, 0, 0, 0, 'medium', 0, 0)
  m2.localLights.addPoint(102, 50, 100, 6.5, 2.2, 0.35, 28, 6.5, 0.85, 130, 0)
  m2.localLights.finishFrame()
  const enc2 = dev2.createCommandEncoder()
  const tgt2 = { color: { __view: true }, depth: { __view: true }, size: [1280, 720], allocSize: [1280, 720], format: 'rg11b10ufloat' }
  m2.draw(enc2, tgt2, view2, S2 | M2, 0)
  check(syncPipes.length === 0, `daytime Frame 1 with local light does zero sync compiles (sync=${syncPipes.length})`)
  check(createdMods.length === modsBeforeSetters, `Frame 1 before warmSecondary() spawns zero extra shader modules (got ${createdMods.length - modsBeforeSetters})`)

  // warmSecondarySteps() splits secondary warmup into individual paced steps rather than one burst.
  const secSteps = m2.warmSecondarySteps()
  check(
    Array.isArray(secSteps) && secSteps.length >= 4,
    `warmSecondarySteps() exposes multiple individual paced steps (got ${secSteps.length})`,
  )
  for (const step of secSteps) await step()
  await new Promise((r) => setTimeout(r, 20))
  check(syncPipes.length === 0, `warmSecondarySteps() performs zero sync pipeline compiles (sync=${syncPipes.length})`)
  check(
    !createdMods.includes('march-vis-depth') && createdMods.includes('gtao-prefilter-vis') && createdMods.includes('march-refl'),
    `warmSecondarySteps() warms vis-direct GTAO (no march-vis-depth) and daytime reflection modules`,
  )
  check(
    !asyncCompute.some((p) => p.label.includes('podium')),
    `warmSecondarySteps() skips podium vis pipeline when podium:false`,
  )
  check(
    !asyncCompute.some((p) => p.label.toLowerCase().includes('night')),
    `warmSecondarySteps() skips night reflection/env-probe pipelines in daylight`,
  )

  // Transitioning to night triggers async night reflection / env-probe pipelines.
  const nightStart = asyncRender.length, syncNightStart = syncPipes.length
  m2.light([0, 1, 0], 0, 1)
  // The reflection compute pipeline is unresolved for this frame. Compiling
  // another complete night march with inline reflections can take tens of
  // seconds and compete with the split one already requested by light().
  m2.draw(enc2, tgt2, view2, S2 | M2, 0)
  await new Promise((r) => setTimeout(r, 20))
  check(
    asyncCompute.some((p) => p.label.toLowerCase().includes('night')),
    `m.light(night) after warmSecondarySteps() warms night reflection/env-probe pipelines asynchronously`,
  )

  m2.draw(enc2, tgt2, view2, S2 | M2, 0)
  const transient = [...asyncRender.slice(nightStart), ...syncPipes.slice(syncNightStart)].filter(({ constants: c }) => c?.NIGHT && c.MIRRORS && !c.SPLIT_REFL)
  check(!transient.length, `night transition avoids throwaway inline reflections (got ${transient.length})`)
  check(asyncRender.some(({ constants: c }) => c?.NIGHT && c.MIRRORS && c.SPLIT_REFL),
    'night reflection shading still warms on split-capable streets')

  // At a rainy street spawn the secondary queue may still be busy with
  // other passes. Both reflection dependencies must be requested together.
  const wet = await marcher2(dev2, 'rg11b10ufloat', fakeWorld2, false, true, [1280, 720],
    { deferNonCritical: true, fastShade: false, gtao: true, sparseVis: true, splitRefl: true, podium: false })
  wet.rain = 0.42
  wet.light([0, 1, 0], 0, 1)
  const wetStart = asyncCompute.length
  wet.warmSecondarySteps()
  wet.draw(enc2, tgt2, view2, S2 | M2, 0)
  await wet.whenWarm()
  const requested = new Set(asyncCompute.slice(wetStart).map((p) => p.label))
  check(['march-refl-classify', 'march-refl-denoise', 'march-refl-trace night'].every((k) => requested.has(k)),
    'wet night starts both the reflection trace and its denoiser before background work')

  // Live fastShade tier switch AND lighting permutation switches (night/GI/ReSTIR/cluster) reuse lastDrawnShade with 0 sync compiles.
  const syncBeforeTier = syncPipes.length
  m2.fastShade = true
  m2.draw(dev2.createCommandEncoder(), tgt2, view2, S2 | M2, 0)
  check(syncPipes.length === syncBeforeTier, `live fastShade switch during draw() performs zero sync compiles (sync=${syncPipes.length - syncBeforeTier})`)
  await m2.whenWarm()
  check(syncPipes.length === syncBeforeTier, `whenWarm() drains async tier switch with zero sync compiles (sync=${syncPipes.length - syncBeforeTier})`)

  // Switch back to full shade at night (changes both night + fastShade permutation): must reuse lastDrawnShade and warm async with 0 sync compiles.
  const syncBeforeNight = syncPipes.length
  m2.fastShade = false
  m2.light([0, -1, 0], 0, 1)
  m2.draw(dev2.createCommandEncoder(), tgt2, view2, S2 | M2, 0)
  check(syncPipes.length === syncBeforeNight, `night/full-shade permutation switch during draw() performs zero sync compiles (sync=${syncPipes.length - syncBeforeNight})`)
  await m2.whenWarm()
  check(syncPipes.length === syncBeforeNight, `whenWarm() drains async night shade compile with zero sync compiles (sync=${syncPipes.length - syncBeforeNight})`)
}

// ── 5. WebKit fragment output / color-target compatibility (#1267) ────────────────────────────────────────────────────
console.log('\n5. WebKit fragment output / color-target compatibility (#1267)')
{
  const extractFragmentReturn = (wgsl, entryPoint) => {
    const re = new RegExp(`@fragment\\s+fn\\s+${entryPoint}\\s*\\(`)
    const m = re.exec(wgsl)
    if (!m) return null
    let i = m.index + m[0].length
    let depth = 1
    while (i < wgsl.length && depth > 0) {
      if (wgsl[i] === '(') depth++
      else if (wgsl[i] === ')') depth--
      i++
    }
    const brace = wgsl.indexOf('{', i)
    if (brace < 0) return null
    const arrow = wgsl.slice(i, brace).trim()
    return arrow.startsWith('->') ? arrow.slice(2).trim() : ''
  }

  const fragmentOutputLocations = (wgsl, retType) => {
    const locs = new Set()
    if (!retType) return { locs, bareBuiltin: false }
    if (/^@builtin\s*\(\s*frag_depth\s*\)/.test(retType)) return { locs, bareBuiltin: true }
    const direct = /@location\s*\(\s*(\d+)\s*\)/.exec(retType)
    if (direct) { locs.add(Number(direct[1])); return { locs, bareBuiltin: false } }
    const structName = retType.replace(/\s+/g, '')
    const sm = new RegExp(`struct\\s+${structName}\\s*\\{([\\s\\S]*?)\\}`).exec(wgsl)
    if (sm) {
      for (const lm of sm[1].matchAll(/@location\s*\(\s*(\d+)\s*\)/g)) locs.add(Number(lm[1]))
    }
    return { locs, bareBuiltin: false }
  }

  // 4a: Runtime mock-device validation of far() + warmSecondary() (checks far fsSeed & far fsSeedPortal).
  const { far } = await import('../page/far.ts')
  const farPipelines = []
  const farErrors = []
  const validateWebKitFragment = (desc) => {
    if (!desc?.fragment) return
    const label = desc.label ?? desc.fragment.entryPoint ?? 'unnamed'
    const targets = desc.fragment.targets ?? []
    const code = desc.fragment.module?.__code ?? ''
    const entry = desc.fragment.entryPoint
    const ret = extractFragmentReturn(code, entry)
    farPipelines.push({ label, entry, targetCount: targets.length, ret })
    if (targets.length === 0) return
    const { locs, bareBuiltin } = fragmentOutputLocations(code, ret)
    if (bareBuiltin) {
      const msg = `${label} (${entry}): bare @builtin(frag_depth) return with ${targets.length} color target(s) fails WebKit pipeline validation`
      farErrors.push(msg)
      throw new Error(`GPUPipelineError: ${msg}`)
    }
    for (let i = 0; i < targets.length; i++) {
      if (!targets[i]) continue
      if (!locs.has(i)) {
        const msg = `${label} (${entry}): color target[${i}] (${targets[i].format}) has no matching @location(${i}) in return type "${ret}"`
        farErrors.push(msg)
        throw new Error(`GPUPipelineError: ${msg}`)
      }
    }
  }
  const farDev = {
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024, minUniformBufferOffsetAlignment: 256 },
    createShaderModule: (d) => ({
      __code: d.code,
      label: d.label,
      getCompilationInfo: async () => ({ messages: [] }),
    }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBuffer: (d) => ({ size: d?.size ?? 0, destroy() {} }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createRenderPipeline: (d) => { validateWebKitFragment(d); return { label: d.label, getBindGroupLayout: () => ({}) } },
    createRenderPipelineAsync: async (d) => { validateWebKitFragment(d); return { label: d.label, getBindGroupLayout: () => ({}) } },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
  }
  const fakeMarch = {
    globals: {},
    lights: 0,
    neonLights: [],
    screen: { portal: false, up: 0 },
  }
  const fakeListing = {
    size: 5000,
    bands: [1000],
    lods: [0],
    tiles: { '100_130': [{ path: '0/100_130.far', bytes: 100 }] },
  }
  let farInitErr = null
  try {
    const f = await far(farDev, 'rg11b10ufloat', () => fakeMarch, 'http://127.0.0.1/releases/test/manifest.json', fakeListing)
    f.warmSecondary?.()
    await new Promise((r) => setTimeout(r, 25))
  } catch (e) {
    farInitErr = e instanceof Error ? e.message : String(e)
  }
  // The smoke's own (#1878): its shrink pass gives a depth and no colour, and its small picture has three targets.
  const farCount = farPipelines.length
  let smokeErr = null
  try {
    const { puffs } = await import('../page/puffs.ts')
    await puffs(farDev, 'rg11b10ufloat')
  } catch (e) { smokeErr = e instanceof Error ? e.message : String(e) }
  const smokePipes = farPipelines.splice(farCount), smokeErrors = farErrors.splice(0).filter((m) => /puffs|billows|tongues/.test(m) || !farErrors.push(m))
  check(!smokeErr && !smokeErrors.length && ['puffs-shrink', 'puffs-half', 'puffs-spread-react', 'billows-small'].every((l) => smokePipes.some((p) => p.label === l)),
    `every smoke pipeline's shader gives each colour target it has (${smokePipes.length} pipelines${smokeErr || smokeErrors.length ? `: ${smokeErr ?? smokeErrors[0]}` : ''})`)
  check(!farInitErr && farErrors.length === 0,
    `far() + warmSecondary() pass WebKit fragment-target validation (${farPipelines.length} pipelines checked${farInitErr ? `; err=${farInitErr}` : farErrors.length ? `; ${farErrors.join('; ')}` : ''})`)
  check(farPipelines.some((p) => p.label === 'far fsSeed' && p.targetCount === 1),
    `far() compiled far fsSeed (1 target, writeMask: 0)`)
  check(farPipelines.some((p) => p.label === 'far fsSeedVel' && p.targetCount === 2),
    `far() compiled far fsSeedVel (2 targets, writeMask: 0)`)
  check(farPipelines.some((p) => p.label === 'far fsBoundaryDepth' && p.targetCount === 1),
    `far() compiled far fsBoundaryDepth (1 target, writeMask: 0)`)
  check(farPipelines.some((p) => p.label === 'far fsBoundaryDepthVel' && p.targetCount === 2),
    `far() compiled far fsBoundaryDepthVel (2 targets, writeMask: 0)`)
  check(farPipelines.some((p) => p.label === 'far fsSeedPortal' && p.targetCount === 2),
    `warmSecondary() compiled far fsSeedPortal (2 targets, writeMask: 0)`)
  check(farPipelines.some((p) => p.label === 'far fsBoundaryDepthPortalVel' && p.targetCount === 3),
    `warmSecondary() compiled far fsBoundaryDepthPortalVel (3 targets, writeMask: 0)`)

  // 4b: Static tree scan: no WGSL shader in engine/page, engine/blocks, or engine/probe may return bare @builtin(frag_depth)
  // outside depth-only (targets: []) shaders (only far.ts MERGE `fs` is allowed).
  const engineRoot = fileURLToPath(new URL('..', import.meta.url))
  const walkTs = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walkTs(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])
  const bareDepthSites = []
  for (const sub of ['page', 'blocks', 'probe']) {
    for (const file of walkTs(join(engineRoot, sub))) {
      const src = readFileSync(file, 'utf8')
      const re = /@fragment\s+fn\s+(\w+)\s*\(/g
      let m
      while ((m = re.exec(src))) {
        let i = m.index + m[0].length, depth = 1
        while (i < src.length && depth > 0) { if (src[i] === '(') depth++; else if (src[i] === ')') depth--; i++ }
        const tail = src.slice(i, src.indexOf('{', i)).trim()
        if (/^->\s*@builtin\s*\(\s*frag_depth\s*\)/.test(tail)) {
          const rel = relative(engineRoot, file).replace(/\\/g, '/')
          bareDepthSites.push(`${rel}:${m[1]}`)
        }
      }
    }
  }
  // Only depth-only `far.ts` MERGE `fs` (`targets: []`) may return bare `@builtin(frag_depth)`.
  const unexpectedBareDepth = bareDepthSites.filter((s) => s !== 'page/far.ts:fs')
  check(unexpectedBareDepth.length === 0,
    `no non-depth-only fragment shader returns bare @builtin(frag_depth) (unexpected: ${unexpectedBareDepth.join(', ') || 'none'})`)
}

// ── 6. WebKit #1573 Metal compile-queue stall & boot-probe guards ───────────────────────────────────────────────────
console.log('\n6. WebKit #1573 Metal compile-queue stall & boot-probe guards')
{
  // 6a: createHeroRenderer with WebKit active-mode HeroWarmOptions compiles <= 16 pipelines (not 69),
  // keeps maxInFlight === 1, includes active-mode damage/cap/clipped-glass variants (no cold sync stall on first crash),
  // skips unused mirrored/detailAtlas/inactive velocityMode/background secondary storm, and upgrades cleanly via warmMode().
  const { createHeroRenderer } = await import('../page/hero-mesh.ts')
  let inFlight = 0
  let maxInFlight = 0
  const compiledDescs = []
  const heroDev = {
    lost: new Promise(() => {}),
    limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256 },
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: (d) => ({ ...d, destroy() {} }),
    createTexture: (d) => ({ ...d, createView: () => ({}), destroy() {} }),
    createRenderPipeline: () => { throw new Error('sync createRenderPipeline forbidden in hero warmup') },
    createRenderPipelineAsync: async (desc) => {
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      compiledDescs.push(desc)
      await new Promise((r) => setTimeout(r, 1))
      inFlight--
      return { label: desc.label }
    },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
  }
  const fetchStub = async () => new Response(new Uint8Array(0), { status: 404 })
  // Parse `hero-${kind}/${format}/${mirrored}/${cap}/${debug}/${sceneLighting}/${side}/${detailAtlas}...`
  const parseHeroLabel = (label) => {
    const parts = String(label ?? '').replace(/^hero-/, '').split('/')
    return {
      kind: parts[0],
      format: parts[1],
      mirrored: parts[2] === 'true',
      cap: parts[3] === 'true',
      side: Number(parts[6] ?? 0),
      detailAtlas: parts[7] === 'true',
    }
  }
  const hero = await createHeroRenderer(heroDev, fetchStub, 'rg11b10ufloat', {
    velocityMode: 'colour',
    aux: false,
    mirrored: false,
    detailAtlas: false,
    damageEager: true,
    backgroundSecondary: false,
  })
  await new Promise((r) => setTimeout(r, 60))
  const bootParsed = compiledDescs.map((d) => parseHeroLabel(d.label))
  check(compiledDescs.length === 12,
    `WebKit min-tier hero-mesh warmup compiles exact 12 active+damage pipelines (got ${compiledDescs.length}, down from 69)`)
  check(maxInFlight === 1, `WebKit hero-mesh compiles strictly 1 pipeline at a time (maxInFlight=${maxInFlight})`)
  check(bootParsed.every((p) => p.format === 'rg11b10ufloat'),
    'WebKit warmup binds real rg11b10ufloat format in pipeline keys')
  check(bootParsed.some((p) => p.kind === 'colour' && p.cap === true),
    'WebKit warmup includes cut-surface cap:true variant (no sync stall on first car cut)')
  check(bootParsed.some((p) => p.kind === 'colour' && p.side === 1) && bootParsed.some((p) => p.kind === 'colour' && p.side === 2),
    'WebKit warmup includes clipped-glass side 1 & 2 variants (no sync stall on first broken pane)')
  check(bootParsed.every((p) => !p.mirrored),
    'WebKit street warmup compiles 0 podium mirrored:true pipelines')
  check(bootParsed.every((p) => !p.detailAtlas),
    'WebKit phone warmup compiles 0 detailAtlas:true pipelines when disabled')
  check(bootParsed.every((p) => p.kind !== 'colourVel'),
    'WebKit min-tier warmup compiles 0 colourVel pipelines')
  check(bootParsed.every((p) => p.kind !== 'aux'),
    'WebKit fastShade warmup compiles 0 aux pipelines')

  const beforeUpgrade = compiledDescs.length
  await hero.warmMode({ velocityMode: 'colourVel', aux: true, mirrored: true, detailAtlas: true })
  const upgradedParsed = compiledDescs.slice(beforeUpgrade).map((d) => parseHeroLabel(d.label))
  check(upgradedParsed.some((p) => p.kind === 'colourVel' && p.cap === true),
    'hero.warmMode() warms upgraded colourVel damage cap:true variant')
  check(upgradedParsed.some((p) => p.kind === 'aux' && p.cap === true),
    'hero.warmMode() warms upgraded aux intact + cap:true variants')
  check(upgradedParsed.some((p) => p.mirrored === true && p.cap === true),
    'hero.warmMode() warms full Podium mirrored variants including mirrored cap')
  check(upgradedParsed.some((p) => p.kind === 'colourVel' && p.detailAtlas === true),
    'hero.warmMode() warms detailAtlas:true variants when enabled')

  // Verify Mac/iPad Safari with detailAtlas:true still warms active detailAtlas variants even when backgroundSecondary:false.
  const detailBefore = compiledDescs.length
  const heroDetail = await createHeroRenderer(heroDev, fetchStub, 'rg11b10ufloat', {
    velocityMode: 'colourVel',
    aux: false,
    mirrored: false,
    detailAtlas: true,
    damageEager: true,
    backgroundSecondary: false,
  })
  await new Promise((r) => setTimeout(r, 80))
  const detailParsed = compiledDescs.slice(detailBefore).map((d) => parseHeroLabel(d.label))
  check(detailParsed.some((p) => p.kind === 'colourVel' && p.detailAtlas === true),
    'WebKit with detailAtlas:true prewarms active surface-mask variants even when backgroundSecondary:false')
  hero.destroy()
  heroDetail.destroy()

  // 6b-6d: Structural source guards for pipelines.ts, tier2.ts, and pieces.ts WebKit pacing (#1573).
  const engineRoot = fileURLToPath(new URL('..', import.meta.url))
  const pipelinesSrc = readFileSync(join(engineRoot, '../games/voxels-world/places/sf/main/pipelines.ts'), 'utf8')
  check(/createHeroRenderer\([\s\S]{0,600}backgroundSecondary:\s*(?:!isWebKitUa|false)/.test(pipelinesSrc),
    'main/pipelines.ts disables hero-mesh 41-variant background secondary storm')
  check(/createHeroRenderer\([\s\S]{0,600}damageEager:\s*true/.test(pipelinesSrc),
    'main/pipelines.ts keeps active-mode damageEager:true so first crash/broken pane never sync-compiles')
  check(/velocityMode:\s*(?:isWebKitUa\s*\?|tsrOn\s*\?)/.test(pipelinesSrc),
    'main/pipelines.ts restricts hero-mesh warmup to active velocityMode')
  check(/const tsrOn\s*=\s*\(.*?\)\s*===\s*'tsr'/.test(pipelinesSrc),
    'main/pipelines.ts selects colourVel only for TSR (not EASU, #1796)')
  const lazySrc = readFileSync(join(engineRoot, '../games/voxels-world/places/sf/main/lazy-passes.ts'), 'utf8')
  check(/const ensureTaa[\s\S]{0,400}warmHeroVelocity\(want\s*===\s*'tsr'\s*\?\s*'colourVel'\s*:\s*'colour'\)/.test(lazySrc)
    && /const warmHeroVelocity[\s\S]{0,300}heroRenderer\.warmMode/.test(lazySrc)
    && !/const warmHeroVelocity[\s\S]{0,120}isWebKitUa/.test(lazySrc),
    'main/lazy-passes.ts warms hero velocityMode for TSR-only on all browsers (not WebKit-only, #1796)')
  const gfxWiringSrc = readFileSync(join(engineRoot, '../games/voxels-world/places/sf/main/graphics-wiring.ts'), 'utf8')
  check(/onUpscaleModeChanged:\s*\(mode\)\s*=>[\s\S]{0,300}mode\s*===\s*'tsr'\s*\?\s*'colourVel'\s*:\s*'colour'/.test(gfxWiringSrc),
    'main/graphics-wiring.ts warms hero velocityMode on runtime upscaleMode transitions (#1796)')

  const tier2Src = readFileSync(join(engineRoot, '../games/voxels-world/places/sf/main/tier2.ts'), 'utf8')
  const overlayIdx = tier2Src.indexOf('const overlaySlices')
  check(overlayIdx > 0 && /runPacedSlices\(overlaySlices/.test(tier2Src.slice(overlayIdx, overlayIdx + 1200)),
    'main/tier2.ts paces overlay module loads through runPacedSlices instead of Promise.allSettled stampedes')
  check(!/Promise\.allSettled\(\[\s*import\('\.\.\/pieces\.ts'\)/.test(tier2Src),
    'main/tier2.ts contains no simultaneous Promise.allSettled overlay burst')
  check(/setPodiumActive[\s\S]{0,300}heroRenderer\?\.warmMode/.test(tier2Src),
    'main/tier2.ts warms mirrored hero variants when entering Podium')

  const piecesSrc = readSource(join(engineRoot, 'page/pieces.ts'), 'utf8')
  check(/if\s*\(isWebKitBrowser\)\s*\{[\s\S]{0,400}await compile\(/.test(piecesSrc),
    'pieces.ts compiles direct piece pipelines sequentially on WebKit')
  check(/if\s*\(isWebKitBrowser\)\s*\{[\s\S]{0,1200}alphaPipes = ap/.test(piecesSrc),
    'pieces.ts prewarms the 4 rgba16float alpha reflection pipelines sequentially on WebKit')
  check(piecesSrc.includes('const skipIndirect = isWebKitBrowser') && piecesSrc.includes('if (skipIndirect) return directP'),
    'pieces.ts skips duplicate eager pieces-indirect shader compilation on WebKit')

  // 6e: gpu-probe.ts stays accurate under WebKit's 1 ms performance.now() quantization + render-pass IPC overhead + warmup spike.
  const { probeGpuCapacity } = await import('../page/gpu-probe.ts')
  {
    let t = 0
    let busyUntil = 0
    let marchWarmIdx = 0
    const TRUE_MARCH = 1.8 // ms/MP
    const TRUE_BW = 0.25 // ms/MP
    const PASS_OVERHEAD = 1.4 // WebKit Metal render/compute pass + IPC overhead (bare copyTextureToBuffer is 0.2 ms!)
    const obj = (extra = {}) => ({ destroy() {}, createView: () => ({}), getBindGroupLayout: () => ({}), ...extra })
    const wkDev = {
      lost: new Promise(() => {}),
      createShaderModule: () => ({}),
      createComputePipelineAsync: async (d) => obj({ label: d.label }),
      createRenderPipelineAsync: async (d) => obj({ label: d.label }),
      createBuffer: () => obj({
        async mapAsync() { t = Math.max(t, busyUntil) },
        getMappedRange: () => new ArrayBuffer(4),
        unmap() {},
      }),
      createTexture: () => obj(),
      createBindGroup: () => ({}),
      createCommandEncoder: () => {
        const work = []
        let kind = 'copy', n = 0
        const pass = () => ({
          setPipeline(p) {
            const lbl = String(p?.label ?? '')
            kind = lbl.includes('march') ? 'march' : lbl.includes('probe-bw') && !lbl.includes('init') ? 'bw' : 'init'
          },
          setBindGroup() {}, setViewport() {},
          draw() { n++ }, dispatchWorkgroups() { n++ },
          end() { work.push({ kind, n }); n = 0 },
        })
        return { beginRenderPass: pass, beginComputePass: pass, copyTextureToBuffer() {}, finish: () => work }
      },
      queue: {
        writeBuffer() {},
        submit(lists) {
          for (const work of lists) {
            if (!work.length) {
              // Bare copyTextureToBuffer fast-paths in 0.2 ms (quantizes to 0 ms on WebKit!).
              busyUntil = Math.max(busyUntil, t) + 0.2
              continue
            }
            for (const w of work) {
              if (w.kind === 'init') { busyUntil = Math.max(busyUntil, t) + 0.8; continue }
              if (w.kind === 'march' && w.n === 0) {
                // 0-draw render pass pays the real Metal pass + IPC floor!
                busyUntil = Math.max(busyUntil, t) + PASS_OVERHEAD
                continue
              }
              const per = w.kind === 'march' ? TRUE_MARCH * 0.147456 : TRUE_BW * 0.2304
              // Inject a 12 ms OS/Metal spike during warmup batch #3!
              const spike = w.kind === 'march' && ++marchWarmIdx === 3 ? 12.0 : 0
              busyUntil = Math.max(busyUntil, t) + PASS_OVERHEAD + w.n * per + spike
            }
          }
        },
      },
    }
    const probeRes = await probeGpuCapacity(
      { device: wkDev, sceneFormat: 'rgba16float', canF16: false },
      { budgetMs: 180, batches: 5, now: () => Math.floor(t) }, // 1 ms WebKit timer quantization!
    )
    check(Boolean(probeRes) && probeRes.fenceMs >= 1,
      `gpu-probe 0-draw render pass captures WebKit pass/IPC fence floor (fenceMs=${probeRes?.fenceMs})`)
    check(Boolean(probeRes) && probeRes.marchReps >= 12,
      `gpu-probe warmup spike does not collapse marchReps into 1 ms floor (marchReps=${probeRes?.marchReps})`)
    check(Boolean(probeRes) && Math.abs(probeRes.rawMarchMpMs - TRUE_MARCH) <= TRUE_MARCH * 0.25,
      `gpu-probe rawMarchMpMs stays within 25% of true ${TRUE_MARCH} under 1 ms quantization (got ${probeRes?.rawMarchMpMs?.toFixed(2)})`)
  }
}

// ── 7. #1796 Paged bootMirrorsOnly, clustered night prewarm, async paged/env-probe, and zero sync tier-switch stalls ──
console.log('\n7. #1796 paged bootMirrorsOnly, clustered night prewarm, async paged/env-probe, and tier transitions')
{
  const { marcher, SHADOWS, MIRRORS } = await import('../page/march.ts')
  const { GpuBrickPredictor } = await import('../page/paged-predict.ts')
  const { GpuCascadeMips } = await import('../page/paged-cascade-mips.ts')
  const { createEnvProbe } = await import('../page/env-probe.ts')
  const { markLoaderDismissed, getPipelineRegistrySnapshot, initPipelineRegistry } = await import('../page/pipeline-registry.ts')

  const syncCalls = []
  const asyncRenderDescs = []
  const asyncComputeDescs = []
  const dummyTex = () => ({ createView: () => ({}), destroy() {}, width: 1, height: 1 })
  const dev1796 = {
    lost: new Promise(() => {}),
    features: new Set(),
    limits: { maxTextureDimension3D: 2048, minUniformBufferOffsetAlignment: 256, maxStorageBufferBindingSize: 256 << 20 },
    createShaderModule: (d) => ({ label: d?.label ?? '', getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createBuffer: (d) => ({ ...d, destroy() {}, mapAsync: async () => {}, getMappedRange: () => new ArrayBuffer(16), unmap() {} }),
    createTexture: (d) => ({ ...dummyTex(), width: d?.size?.[0] ?? 1, height: d?.size?.[1] ?? 1 }),
    createRenderPipeline: (desc) => {
      syncCalls.push({ kind: 'render', label: desc?.label ?? '(unlabeled)' })
      return { label: desc?.label ?? '(unlabeled)', sync: true }
    },
    createComputePipeline: (desc) => {
      syncCalls.push({ kind: 'compute', label: desc?.label ?? '(unlabeled)' })
      return { label: desc?.label ?? '(unlabeled)', sync: true }
    },
    createRenderPipelineAsync: async (desc) => {
      asyncRenderDescs.push({ label: desc?.label ?? '(unlabeled)', constants: { ...(desc?.fragment?.constants ?? {}) } })
      await new Promise((r) => setTimeout(r, 1))
      return { label: desc?.label ?? '(unlabeled)', sync: false, constants: { ...(desc?.fragment?.constants ?? {}) } }
    },
    createComputePipelineAsync: async (desc) => {
      asyncComputeDescs.push({ label: desc?.label ?? '(unlabeled)' })
      await new Promise((r) => setTimeout(r, 1))
      return { label: desc?.label ?? '(unlabeled)', sync: false }
    },
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {} }),
      beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
      copyBufferToBuffer() {},
      copyTextureToBuffer() {},
      copyTextureToTexture() {},
      finish: () => ({}),
    }),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
  }
  initPipelineRegistry(dev1796, { activeTier: 'med', mode: 'play' })

  // 7a. Async GpuBrickPredictor & GpuCascadeMips do zero sync compute pipeline compiles at boot.
  const predictor = new GpuBrickPredictor(dev1796, { async: true })
  const cascadeMips = new GpuCascadeMips(dev1796, 0, 16, { async: true })
  check(syncCalls.length === 0, `async paged predictor + cascadeMips perform 0 sync compiles (got ${syncCalls.length})`)
  check(!predictor.ready && !cascadeMips.ready, 'async paged compute helpers start not-ready before whenWarm()')
  await Promise.all([predictor.whenWarm(), cascadeMips.whenWarm()])
  check(predictor.ready && cascadeMips.ready, 'async paged compute helpers become ready after whenWarm()')
  predictor.destroy()
  cascadeMips.destroy()

  // 7b. Paged bootMirrors + clusterExpected boot skips throwaway mirrors=false and non-clustered night variants.
  const pagedWorld = {
    levels: [{ grid: [64, 64, 64], top: new Uint32Array(64), whole: { low: [0, 0, 0], high: [64, 64, 64] }, roofs: [64, 64, 64, 64], origin: [0, 0, 0], offset: 0 }],
    options: { paged: true, bricks: true, surveyedWalls: false },
    poolBuffer: dev1796.createBuffer({ size: 256 }),
    topBuffer: dev1796.createBuffer({ size: 256 }),
    paged: { cascadeMipLayout: { mipBase: 0, slotMask: 0, slotCount: 0, stageEpoch: 0 } },
    flush() {},
    update() {},
  }
  const mPaged = await marcher(dev1796, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
    deferNonCritical: true,
    bootMirrors: true,
    clusterExpected: true,
    gtao: true,
    gi: false,
    sparseVis: true,
    splitRefl: false,
    fastShade: false,
    phone: true,
  })
  const bootShadeDescs = asyncRenderDescs.filter((d) => d.label.startsWith('march'))
  check(bootShadeDescs.length === 1 && bootShadeDescs[0].constants.MIRRORS === 1,
    `bootMirrorsOnly compiles 1 mirrors=true boot shade pipeline and 0 throwaway mirrors=false (got ${bootShadeDescs.map((d) => d.label).join(', ')})`)

  // Initialize real clustered lights backend (like SF boot prewarm does) and finish warmSecondary + warmClusterShade before dismissing loader.
  const dummyTexView = dummyTex().createView()
  await mPaged.localLights.initClustered()
  mPaged.warmSecondary()
  await mPaged.whenWarm()
  await mPaged.warmClusterShade()

  const preDismissShade = asyncRenderDescs.filter((d) => d.label.startsWith('march'))
  const hasNonClusterNight = preDismissShade.some((d) => d.constants.NIGHT === 1 && d.constants.USE_CLUSTER_LIGHTS === 0)
  const hasPlainMirrorsFalse = preDismissShade.some((d) => d.constants.MIRRORS === 0)
  const hasLocalOcc = preDismissShade.some((d) => d.constants.LOCAL_OCCLUDE === 1)
  check(!hasNonClusterNight, `prewarm compiles 0 brute-force non-clustered NIGHT=1, USE_CLUSTER_LIGHTS=0 variants (saw: ${preDismissShade.map((d) => d.label).join(', ')})`)
  check(!hasPlainMirrorsFalse, 'prewarm compiles 0 throwaway mirrors=false variants when bootMirrors is active')
  check(!hasLocalOcc, 'non-GI med tier prewarm compiles 0 LOCAL_OCCLUDE=1 variants before beginFrame')

  // Dismiss loader and verify day -> night -> day has 0 late compiles and 0 sync compiles.
  const target = { color: dummyTexView, depth: dummyTexView, size: [320, 180], allocSize: [320, 180], format: 'rg11b10ufloat' }
  const view = { eye: [100, 50, 100], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  const drawOnce = () => {
    const enc = dev1796.createCommandEncoder()
    mPaged.draw(enc, target, view, SHADOWS | MIRRORS, 0, undefined, undefined, undefined, { clusterActive: true })
  }
  drawOnce()
  await new Promise((r) => setTimeout(r, 10))
  markLoaderDismissed(dev1796)

  const lateBeforeNight = getPipelineRegistrySnapshot(dev1796).latePipelineCompiles
  mPaged.localLights.beginFrame(view, 0, 0, 0, 'medium', 1.0, 0.0)
  mPaged.localLights.addPoint(100, 52, 120, 1, 0.9, 0.7, 60, 20, 1, 100)
  mPaged.localLights.finishFrame()
  mPaged.light([0, -0.3, 0.95], 0, 1)
  drawOnce()
  await mPaged.whenWarm()
  drawOnce()
  mPaged.localLights.clear()
  mPaged.localLights.beginFrame(view, 0, 0, 0, 'medium', 0.0, 0.0)
  mPaged.localLights.finishFrame()
  mPaged.light([0.5, 0.7, 0.5], 1, 0)
  drawOnce()
  await mPaged.whenWarm()
  check(mPaged.shadeDrawn.localLights === false && mPaged.shadeDrawn.wanted === true,
    `paged night -> day actually returns to daytime shader (got key=${mPaged.shadeDrawn.key}, wanted=${mPaged.shadeDrawn.wanted})`)
  check(getPipelineRegistrySnapshot(dev1796).latePipelineCompiles === lateBeforeNight,
    `paged day -> night -> day triggers 0 latePipelineCompiles (got ${getPipelineRegistrySnapshot(dev1796).latePipelineCompiles - lateBeforeNight})`)
  check(syncCalls.length === 0, `paged day -> night -> day triggers 0 sync compiles (got ${syncCalls.length})`)

  // 7c. Tier switch high/med -> min via applyQualityFlags warms day + clustered-night async with 0 sync compiles,
  //     0 throwaway intermediate variants, and 0 late compiles on subsequent min day <-> night transitions.
  const beforeTierIdx = asyncRenderDescs.length
  mPaged.applyQualityFlags({ gtao: false, autotile: false, splitRefl: false, fastShade: true })
  drawOnce() // mid-switch draw MUST reuse lastDrawnShade with 0 sync compiles
  await mPaged.whenWarm()
  const tierSwitchDescs = asyncRenderDescs.slice(beforeTierIdx).filter((d) => d.label.startsWith('march'))
  check(syncCalls.length === 0, `tier switch to min performs 0 sync compiles even with mid-switch draw (got ${syncCalls.length})`)
  check(tierSwitchDescs.every((d) => d.constants.FAST_SHADE === 1),
    `tier switch compiles 0 throwaway intermediate FAST_SHADE=0 variants (got ${tierSwitchDescs.map((d) => `${d.label}[FS=${d.constants.FAST_SHADE}]`).join(', ')})`)
  check(tierSwitchDescs.every((d) => d.constants.MIRRORS === 1),
    'tier switch compiles 0 throwaway mirrors=false variants')
  check(!tierSwitchDescs.some((d) => d.constants.NIGHT === 1 && d.constants.USE_CLUSTER_LIGHTS === 0),
    'tier switch compiles 0 non-clustered night variants')
  check(tierSwitchDescs.some((d) => d.constants.NIGHT === 1 && d.constants.USE_CLUSTER_LIGHTS === 1),
    'tier switch prewarms clustered night FAST_SHADE=1 variant up front')

  // Switching day <-> night on min after applyQualityFlags settled must trigger 0 additional compiles.
  const lateBeforeMinNight = getPipelineRegistrySnapshot(dev1796).latePipelineCompiles
  drawOnce()
  mPaged.light([0, -0.3, 0.95], 0, 1)
  drawOnce()
  await mPaged.whenWarm()
  drawOnce()
  mPaged.light([0.5, 0.7, 0.5], 1, 0)
  drawOnce()
  check(getPipelineRegistrySnapshot(dev1796).latePipelineCompiles === lateBeforeMinNight,
    `min-tier day <-> night after tier switch triggers 0 latePipelineCompiles (got ${getPipelineRegistrySnapshot(dev1796).latePipelineCompiles - lateBeforeMinNight})`)
  check(syncCalls.length === 0, `min-tier day <-> night triggers 0 sync compiles (got ${syncCalls.length})`)

  // 7d. A blast, a grab and a click ask `march.pick()` what is ahead. It used to draw a readback variant no frame uses, so
  // the first one in play compiled `march-vis plain far` (a 3.3 s hold on a ROG Ally) and, synchronously, `march without
  // mirrors readback (rgba8unorm)` (#1877). The device here compiles nothing: it proves which pipelines are asked for.
  {
    const asked = [], copied = []
    let words = [0, 0, 0, 0], hitT = -1
    const pickDev = {
      ...dev1796,
      createBuffer: (d) => ({ ...d, destroy() {}, mapAsync: async () => {}, unmap() {}, getMappedRange: () => {
        const raw = new ArrayBuffer(Math.max(32, d.size))
        new Uint32Array(raw).set(words)
        new Float32Array(raw)[4] = hitT
        return raw
      } }),
      createTexture: (d) => ({ ...dev1796.createTexture(d), label: d.label }),
      createCommandEncoder() {
        const enc = dev1796.createCommandEncoder()
        return { ...enc, copyTextureToBuffer: (from) => copied.push(from.texture.label), beginComputePass: (d) => ({ ...enc.beginComputePass(), setPipeline(pipe) { if (d?.label === 'march-pick') asked.push(pipe?.label) } }) }
      },
    }
    initPipelineRegistry(pickDev, { activeTier: 'high', mode: 'play' })
    const picker = await marcher(pickDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true, bootMirrors: true, clusterExpected: true, gtao: true, splitRefl: false, fastShade: false,
    })
    const held = new Uint32Array(128)
    picker.warmSecondary()
    picker.farCover([0, 0], 64, 32, held)
    await picker.whenWarm()
    const frame = () => picker.draw(pickDev.createCommandEncoder(), target, view, SHADOWS | MIRRORS, 0)
    frame()
    await picker.whenWarm()
    markLoaderDismissed(pickDev)

    const compiled = () => {
      const snap = getPipelineRegistrySnapshot(pickDev)
      return { late: snap.latePipelineCompiles, play: snap.playCompilesStarted, sync: syncCalls.length, vis: asyncComputeDescs.length, shade: asyncRenderDescs.length }
    }
    const quiet = async (what, ask) => {
      const before = compiled()
      await ask()
      await new Promise((r) => setTimeout(r, 5))
      const after = compiled()
      const fresh = [...asyncComputeDescs.slice(before.vis), ...asyncRenderDescs.slice(before.shade), ...syncCalls.slice(before.sync)].map((d) => d.label)
      check(JSON.stringify(after) === JSON.stringify(before), `${what} compiles nothing (got ${fresh.join(', ') || 'none'})`)
    }
    words = [7, 8, 9, (0x1234 | (1 << 23)) >>> 0]
    hitT = 10.3
    let hit = null
    await quiet('the first pick in play, with a far model', async () => { hit = await picker.pick(view) })
    check(asked.at(-1) === 'march-vis far', `a pick traces with the pipeline the frames use (got ${asked.at(-1)})`)
    check(hit?.t === 10.25 && hit.material === 4 && hit.colour === 0x12,
      `a pick answers distance to an eighth of a cell, material and colour (got ${JSON.stringify(hit)})`)
    check(copied.join() === 'march-pick-vis0,march-pick-vis1',
      `a pick traces into its own texel, not the drawn frame's visibility (copied ${copied.join()})`)
    await quiet('a plain pick', () => picker.pick(view, true))
    words = [0, 0, 0, 0]; hitT = -1
    check(await picker.pick(view) === null, 'a pick into the sky answers null')

    // The same after the switches that replace what the frames draw with.
    picker.applyQualityFlags({ gtao: false, fastShade: true })
    await picker.whenWarm()
    await quiet('a pick after a graphics change', () => picker.pick(view))
    picker.farCover([0, 0], 64, 0, held)
    await quiet('a pick with no far model', () => picker.pick(view))
    check(asked.at(-1) === 'march-vis', `a pick without a far model never traces a stale one (got ${asked.at(-1)})`)
    const traced = asked.length
    const queued = picker.pick(view)
    picker.destroy()
    check(await queued === null && asked.length === traced, 'a pick queued behind destroy answers null and asks the device for nothing')

    // A far model that arrives while its variant still compiles: the pick takes the cells alone, as a frame does.
    const early = await marcher(pickDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true, bootMirrors: true, gtao: true, splitRefl: false, fastShade: false,
    })
    early.farCover([0, 0], 64, 32, held)
    await quiet('a pick before the far variant is warm', () => early.pick(view))
    check(asked.at(-1) === 'march-vis', `a pick before the far variant is warm traces the cells alone (got ${asked.at(-1)})`)
    early.destroy()
  }

  // A first draw can specialize on the GPU even after create*Async. Both
  // passes must actually run before the first playable frame (#1820).
  const underUses = [], underCompiles = []
  let submitted = false, drained = false
  let bedShader = ''
  const diveDev = {
    ...dev1796,
    createShaderModule(desc) {
      if (desc.code.includes('fn litReflect(')) bedShader = desc.code.split('fn litReflect(')[1].split('fn net(')[0]
      return dev1796.createShaderModule(desc)
    },
    queue: {
      ...dev1796.queue,
      submit() { submitted = underUses.length === 2 },
      async onSubmittedWorkDone() {
        if (!submitted) return
        await new Promise(resolve => setTimeout(resolve, 1))
        drained = true
      },
    },
    createCommandEncoder() {
      const enc = dev1796.createCommandEncoder()
      for (const key of ['beginComputePass', 'beginRenderPass']) {
        const begin = enc[key]
        enc[key] = () => {
          const pass = begin()
          let active
          pass.setPipeline = pipe => { active = pipe }
          pass.draw = pass.dispatchWorkgroups = () => {
            if (active?.label.includes(' under')) underUses.push(active)
          }
          return pass
        }
      }
      return enc
    },
  }
  for (const key of ['createComputePipeline', 'createComputePipelineAsync', 'createRenderPipeline', 'createRenderPipelineAsync']) {
    diveDev[key] = desc => {
      if (desc.label.includes(' under')) underCompiles.push(key)
      return dev1796[key](desc)
    }
  }
  const dive = await marcher(diveDev, target.format, pagedWorld, false, false, target.size, {
    warmUnderwater: true, deferNonCritical: true, bootMirrors: true, gtao: true, fastShade: false,
  })
  check(underUses.length === 2 && underCompiles.length === 2 && underCompiles.every(k => k.endsWith('Async')),
    'underwater visibility and shading were compiled asynchronously and exercised before play')
  check(drained && underUses[1]?.constants?.FAST_SHADE === 1,
    'the lean underwater draw was submitted and its queue fence resolved before handoff')
  check(underUses[1]?.constants?.NIGHT === 1 && bedShader.includes('evalLocalLights('),
    'the shared underwater shader keeps local illumination on submerged surfaces')
  markLoaderDismissed(diveDev)
  underCompiles.length = 0
  for (const fastShade of [true, false]) {
    dive.applyQualityFlags({ fastShade, autotile: !fastShade, gtao: !fastShade, splitRefl: !fastShade })
    for (const day of [1, 0]) {
      dive.under = true
      dive.light([0, 1, 0], day, 1 - day)
      dive.draw(diveDev.createCommandEncoder(), target, view, SHADOWS | MIRRORS, 0)
      dive.under = false
    }
  }
  await dive.whenWarm()
  check(!underCompiles.length && underUses.length === 10 && underUses.every((pipe, i) => pipe === underUses[i % 2]),
    'day and night dives across graphics changes reuse both exercised pipelines with no late compiles')
  dive.destroy()

  // A world that didn't prewarm, or lost the optional compile, still
  // prepares both passes asynchronously as the camera reaches the water.
  for (const failures of [0, 1, 2]) {
    let attempts = 0
    const fallbackDev = {
      ...diveDev,
      async createRenderPipelineAsync(desc) {
        if (desc.label.includes(' under') && ++attempts <= failures) throw new Error('test dive rejection')
        return diveDev.createRenderPipelineAsync(desc)
      },
    }
    underCompiles.length = 0
    const fallback = await marcher(fallbackDev, target.format, pagedWorld, false, false, target.size, {
      warmUnderwater: failures > 0, deferNonCritical: true,
    })
    fallback.warmSecondary()
    await fallback.whenWarm()
    fallback.draw(fallbackDev.createCommandEncoder(), target, { ...view, eye: [100, 5, 100] }, SHADOWS, 0)
    await fallback.whenWarm()
    if (failures === 2) {
      fallback.draw(fallbackDev.createCommandEncoder(), target, { ...view, eye: [100, 5, 100] }, SHADOWS, 0)
      await fallback.whenWarm()
      check(attempts === 2, 'a repeatedly rejected optional compile does not retry every frame')
      fallback.destroy()
      continue
    }
    check(underCompiles.includes('createComputePipelineAsync') && underCompiles.includes('createRenderPipelineAsync'),
      'both dive pipelines ready on approach after ' + (failures ? 'a rejected warmup' : 'a boot without warmup'))
    underCompiles.length = 0
    fallback.under = true
    fallback.draw(fallbackDev.createCommandEncoder(), target, view, SHADOWS, 0)
    check(!underCompiles.length, 'crossing reuses the fallback pipelines')
    fallback.destroy()
  }

  // 7d. createEnvProbe caches prefilter pipeline per GPUDevice across tier resizes (128 -> 64 -> 128).
  const envDev = { ...dev1796 }
  initPipelineRegistry(envDev, { activeTier: 'high', mode: 'play' })
  const beforeEnvCompiles = asyncComputeDescs.length
  const ep1 = await createEnvProbe(envDev, { size: 128 })
  markLoaderDismissed(envDev)
  const ep2 = await createEnvProbe(envDev, { size: 64 })
  const ep3 = await createEnvProbe(envDev, { size: 128 })
  const envCompiles = asyncComputeDescs.slice(beforeEnvCompiles).filter((d) => d.label === 'env-probe-prefilter').length
  check(envCompiles === 1, `createEnvProbe compiles env-probe-prefilter once across 128->64->128 resizes (got ${envCompiles})`)
  check(getPipelineRegistrySnapshot(envDev).latePipelineCompiles === 0,
    `createEnvProbe resize after loader dismiss triggers 0 latePipelineCompiles (got ${getPipelineRegistrySnapshot(envDev).latePipelineCompiles})`)
  ep1.destroy(); ep2.destroy(); ep3.destroy()
  // Attached clustered lights can be explicitly disabled after loader handoff.
  mPaged.light([0, -0.3, 0.95], 0, 1)
  drawOnce()
  const beforeOff = asyncRenderDescs.length
  const drawUnclustered = () => mPaged.draw(dev1796.createCommandEncoder(), target, view, SHADOWS | MIRRORS, 0,
    undefined, undefined, undefined, { clusterActive: false })
  drawUnclustered()
  await mPaged.whenWarm()
  drawUnclustered()
  check(asyncRenderDescs.slice(beforeOff).some(d => d.constants.NIGHT === 1 && d.constants.USE_CLUSTER_LIGHTS === 0)
    && mPaged.shadeDrawn.wanted && mPaged.shadeDrawn.localLights && mPaged.shadeDrawn.mirrors,
    '#1850 disabling clustered lights after handoff selects the non-clustered night variant')
  mPaged.destroy()

  // 7e. Review Finding #1: failed initClustered() clears clusterExpected so non-clustered night fallback still compiles & draws.
  {
    const failDev = {
      ...dev1796,
      createComputePipelineAsync: async (desc) => {
        if (String(desc?.label ?? '').includes('cluster')) throw new Error('simulated cluster init failure')
        return dev1796.createComputePipelineAsync(desc)
      },
    }
    initPipelineRegistry(failDev, { activeTier: 'med', mode: 'play' })
    const mFail = await marcher(failDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true,
      bootMirrors: true,
      clusterExpected: true,
      gtao: true,
      gi: false,
      sparseVis: true,
      splitRefl: false,
      fastShade: false,
      phone: true,
    })
    let clusterThrew = false
    try { await mFail.localLights.initClustered() } catch { clusterThrew = true }
    check(clusterThrew && mFail.localLights.clustered === null, 'simulated initClustered failure leaves clustered backend null')
    mFail.warmSecondary()
    await mFail.whenWarm()
    mFail.localLights.beginFrame(view, 0, 0, 0, 'medium', 1.0, 0.0)
    mFail.localLights.addPoint(100, 52, 120, 1, 0.9, 0.7, 60, 20, 1, 100)
    mFail.localLights.finishFrame()
    mFail.light([0, -0.3, 0.95], 0, 1)
    for (let i = 0; i < 3; i++) {
      const enc = failDev.createCommandEncoder()
      mFail.draw(enc, target, view, SHADOWS | MIRRORS, i, undefined, undefined, undefined, { clusterActive: false })
      await mFail.whenWarm()
    }
    check(mFail.shadeDrawn.localLights === true && mFail.shadeDrawn.wanted === true,
      `failed initClustered falls back to non-clustered night shading (localLights=${mFail.shadeDrawn.localLights}, wanted=${mFail.shadeDrawn.wanted}, key=${mFail.shadeDrawn.key})`)
    mFail.destroy()
  }

  // 7f. Review Finding #2: split-reflection fallback uploads 1x1 dimensions in shadeExtra.jitter.zw (never halfW x halfH).
  {
    let lastShadeExtra = null
    const reflDev = {
      ...dev1796,
      queue: {
        ...dev1796.queue,
        writeBuffer(buf, offset, data) {
          if (buf?.label === 'march-shade-extra' && offset === 0) {
            if (data instanceof Float32Array) lastShadeExtra = new Float32Array(data)
            else if (data instanceof ArrayBuffer) lastShadeExtra = new Float32Array(data.slice(0))
            else if (ArrayBuffer.isView(data)) lastShadeExtra = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
          }
        },
      },
    }
    initPipelineRegistry(reflDev, { activeTier: 'high', mode: 'play' })
    const mSplit = await marcher(reflDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true,
      bootMirrors: true,
      clusterExpected: true,
      gtao: true,
      gi: false,
      sparseVis: true,
      splitRefl: true,
      fastShade: false,
      phone: false,
    })
    const enc = reflDev.createCommandEncoder()
    mSplit.draw(enc, target, view, SHADOWS | MIRRORS, 0, undefined, undefined, undefined, { clusterActive: false })
    check(lastShadeExtra !== null && lastShadeExtra[22] === 1 && lastShadeExtra[23] === 1,
      `split-refl fallback uploads 1x1 dimensions while refl pipes are inactive (got ${lastShadeExtra?.[22]}x${lastShadeExtra?.[23]})`)
    mSplit.destroy()
  }

  // 7g. Review Finding #4: ?mirrors=0, high-tier 0-local-light GI night, and high -> min GI/ReSTIR shutdown.
  {
    // (a) ?mirrors=0 warms plain (MIRRORS=0) clustered night with 0 MIRRORS=1 compiles and 0 late compiles.
    const noMirRender = []
    const noMirDev = {
      ...dev1796,
      createRenderPipelineAsync: async (desc) => {
        noMirRender.push({ label: desc?.label ?? '(unlabeled)', constants: { ...(desc?.fragment?.constants ?? {}) } })
        return dev1796.createRenderPipelineAsync(desc)
      },
    }
    initPipelineRegistry(noMirDev, { activeTier: 'med', mode: 'play' })
    const mNoMir = await marcher(noMirDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true,
      bootMirrors: false,
      mirrors: false,
      clusterExpected: true,
      gtao: true,
      gi: false,
      sparseVis: true,
      splitRefl: true,
      fastShade: false,
      phone: false,
    })
    await mNoMir.localLights.initClustered()
    mNoMir.warmSecondary()
    await mNoMir.whenWarm()
    await mNoMir.warmClusterShade()
    const drawNoMir = () => {
      const enc = noMirDev.createCommandEncoder()
      mNoMir.draw(enc, target, view, SHADOWS, 0, undefined, undefined, undefined, { clusterActive: true })
    }
    drawNoMir()
    markLoaderDismissed(noMirDev)
    const lateBeforeNoMirNight = getPipelineRegistrySnapshot(noMirDev).latePipelineCompiles
    mNoMir.localLights.beginFrame(view, 0, 0, 0, 'medium', 1.0, 0.0)
    mNoMir.localLights.addPoint(100, 52, 120, 1, 0.9, 0.7, 60, 20, 1, 100)
    mNoMir.localLights.finishFrame()
    mNoMir.light([0, -0.3, 0.95], 0, 1)
    drawNoMir()
    await mNoMir.whenWarm()
    const noMirShade = noMirRender.filter((d) => d.label.startsWith('march'))
    check(!noMirShade.some((d) => d.constants.MIRRORS === 1),
      `mirrors:false compiles 0 MIRRORS=1 shade variants (got ${noMirShade.map((d) => d.label).join(', ')})`)
    check(getPipelineRegistrySnapshot(noMirDev).latePipelineCompiles === lateBeforeNoMirNight,
      `mirrors:false day -> night triggers 0 latePipelineCompiles (got ${getPipelineRegistrySnapshot(noMirDev).latePipelineCompiles - lateBeforeNoMirNight})`)
    mNoMir.destroy()

    // (b) High-tier (gi:true, restirExpected:true) night with 0 local lights triggers 0 late compiles;
    // (c) High -> min via applyQualityFlags({ gi:false, restir:false, fastShade:true }) compiles 0 GI and 0 ReSTIR variants.
    const hiRender = []
    const hiDev = {
      ...dev1796,
      createRenderPipelineAsync: async (desc) => {
        hiRender.push({ label: desc?.label ?? '(unlabeled)', constants: { ...(desc?.fragment?.constants ?? {}) } })
        return dev1796.createRenderPipelineAsync(desc)
      },
    }
    initPipelineRegistry(hiDev, { activeTier: 'high', mode: 'play' })
    const mHi = await marcher(hiDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true,
      bootMirrors: true,
      mirrors: true,
      clusterExpected: true,
      restirExpected: true,
      gtao: true,
      gi: true,
      sparseVis: true,
      splitRefl: false,
      fastShade: false,
      phone: false,
    })
    await mHi.localLights.initClustered()
    mHi.warmSecondary()
    await mHi.whenWarm()
    mHi.setExternalPasses({
      gi: { giView: dummyTexView, inject() {}, traceAndDenoise: () => dummyTexView, reset() {}, destroy() {} },
      restir: { traceAndDenoise: () => dummyTexView, reset() {}, destroy() {} },
    })
    await mHi.whenWarm()
    await mHi.warmClusterShade()
    const drawHi = (extra) => {
      const enc = hiDev.createCommandEncoder()
      mHi.draw(enc, target, view, SHADOWS | MIRRORS, 0, undefined, undefined, undefined, { clusterActive: true, giActive: true, restirActive: true, ...extra })
    }
    drawHi()
    markLoaderDismissed(hiDev)
    const lateBeforeHiNight0 = getPipelineRegistrySnapshot(hiDev).latePipelineCompiles
    mHi.localLights.clear()
    mHi.localLights.beginFrame(view, 0, 0, 0, 'high', 1.0, 0.0)
    mHi.localLights.finishFrame()
    mHi.light([0, -0.3, 0.95], 0, 1)
    drawHi()
    await mHi.whenWarm()
    check(getPipelineRegistrySnapshot(hiDev).latePipelineCompiles === lateBeforeHiNight0,
      `high-tier GI+ReSTIR night with 0 local lights triggers 0 latePipelineCompiles (got ${getPipelineRegistrySnapshot(hiDev).latePipelineCompiles - lateBeforeHiNight0})`)
    const beforeMinIdx = hiRender.length
    mHi.applyQualityFlags({ gtao: false, autotile: false, splitRefl: false, gi: false, restir: false, mirrors: true, fastShade: true })
    await mHi.whenWarm()
    const hiToMinShade = hiRender.slice(beforeMinIdx).filter((d) => d.label.startsWith('march'))
    check(!hiToMinShade.some((d) => d.constants.USE_GI === 1 || d.constants.USE_RESTIR === 1),
      `high -> min applyQualityFlags compiles 0 GI/ReSTIR variants (got ${hiToMinShade.map((d) => d.label).join(', ')})`)
    mHi.destroy()
  }

  // 7h. Review Finding #5: rejected async paged compute init enters terminal failed state and drops pending queues.
  {
    const rejDev = {
      ...dev1796,
      createComputePipelineAsync: async () => { throw new Error('simulated compute compile rejection') },
    }
    initPipelineRegistry(rejDev, { activeTier: 'med', mode: 'play' })
    const rejMips = new GpuCascadeMips(rejDev, 0, 16, { async: true })
    const rejPred = new GpuBrickPredictor(rejDev, { async: true })
    rejMips.markSector(1, 0, 0, 0, 12345)
    await Promise.all([rejMips.whenWarm(), rejPred.whenWarm()])
    check(rejMips.isFailed && !rejMips.ready && rejMips.stats.pending === 0 && rejMips.stats.pendingInvalidations === 0,
      'rejected GpuCascadeMips enters terminal failed state and clears pre-existing pending work')
    for (let i = 0; i < 64; i++) rejMips.markSector(1, i, 0, 0, 12345)
    rejMips.invalidateSector(1, 0, 0, 0)
    check(rejMips.stats.pending === 0 && rejMips.stats.pendingInvalidations === 0,
      `rejected GpuCascadeMips rejects subsequent mark/invalidate calls (pending=${rejMips.stats.pending}, inval=${rejMips.stats.pendingInvalidations})`)
    check(rejPred.isFailed && !rejPred.ready,
      'rejected GpuBrickPredictor enters terminal failed state')
    rejMips.destroy()
    rejPred.destroy()
  }

  // 7i. Review Finding #6: husk-view async completion never overwrites sync fallback or resurrects destroyed shadows;
  //     tier2.ts awaits hs.warm() before setHuskStreet(hs).
  {
    const { createHuskGpu } = await import('../page/husk-view.ts')
    const held = []
    const huskDev = {
      ...dev1796,
      createRenderPipeline: (desc) => ({ label: desc?.label ?? 'sync', isSync: true }),
      createRenderPipelineAsync: (desc) => new Promise((resolve) => {
        held.push({ label: desc?.label ?? 'async', resolve: () => resolve({ label: desc?.label ?? 'async', isAsync: true }) })
      }),
    }
    initPipelineRegistry(huskDev, { activeTier: 'med', mode: 'play' })
    const hg = createHuskGpu(huskDev)
    const warmP = hg.warmPipelineFor('rg11b10ufloat', false)
    const syncPipe = hg.pipelineFor('rg11b10ufloat', false)
    const warmShadowP = hg.warmShadowPipelineFor()
    hg.destroyShadow()
    for (const h of held) h.resolve()
    await Promise.all([warmP, warmShadowP])
    check(hg.pipelineFor('rg11b10ufloat', false) === syncPipe,
      'husk-view async warmPipelineFor does not overwrite synchronous fallback pipeline')
    check(hg.shadowPipelineIfReady(false) === null && hg.shadowPipelineIfReady(true) === null,
      'husk-view async warmShadowPipelineFor does not resurrect pipelines after destroyShadow()')
    const tier2Src7 = readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), '../games/voxels-world/places/sf/main/tier2.ts'), 'utf8')
      + '\n' + readFileSync(join(fileURLToPath(new URL('..', import.meta.url)), '../games/voxels-world/places/sf/main/tier2-husk-residency.ts'), 'utf8')
    const warmIdx = tier2Src7.indexOf('await hs.warm(sceneFormat)')
    const preloadIdx = tier2Src7.indexOf('hs.preloadFleetLod2()')
    const pubIdx = tier2Src7.indexOf('setHuskStreet(hs)')
    check(warmIdx > 0 && preloadIdx > warmIdx && pubIdx > preloadIdx && /catch\s*\(warmErr\)\s*\{\s*hs\.unload\(\)/.test(tier2Src7),
      'main/tier2.ts awaits hs.warm() with unload-on-error before preloadFleetLod2() and setHuskStreet(hs) (#1796)')
  }

  // 7j. Review Finding #7: march.whenWarm() waits for secondary reflNightLoading before resolving.
  {
    let releaseReflNight = null
    const heldReflDev = {
      ...dev1796,
      createComputePipelineAsync: (desc) => {
        if (String(desc?.label ?? '') === 'march-refl-trace night') {
          return new Promise((resolve) => {
            releaseReflNight = () => resolve({ label: desc.label, sync: false })
          })
        }
        return dev1796.createComputePipelineAsync(desc)
      },
    }
    initPipelineRegistry(heldReflDev, { activeTier: 'high', mode: 'play' })
    const mHeld = await marcher(heldReflDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true,
      bootMirrors: true,
      clusterExpected: true,
      gtao: true,
      gi: false,
      sparseVis: true,
      splitRefl: true,
      fastShade: false,
      phone: false,
    })
    mHeld.warmSecondary()
    let warmDone = false
    const warmP = mHeld.whenWarm().then(() => { warmDone = true })
    await new Promise((r) => setTimeout(r, 30))
    check(!warmDone && typeof releaseReflNight === 'function',
      'march.whenWarm() stays pending while march-refl-trace night is still compiling')
    releaseReflNight?.()
    await warmP
    check(warmDone, 'march.whenWarm() resolves once march-refl-trace night finishes')
    mHeld.destroy()
  }

  // 7k. Review Finding #8: boot fallback reports wanted=false + actual fallback key; countAsDrawn preserves MIRRORS in vis.
  {
    const drawnVis = []
    let holdNight = true
    let releaseNightShade = null
    const diagDev = {
      ...dev1796,
      createRenderPipelineAsync: (desc) => {
        if (holdNight && String(desc?.label ?? '').includes('night')) {
          return new Promise((resolve) => {
            releaseNightShade = () => resolve({ label: desc.label, sync: false })
          })
        }
        return dev1796.createRenderPipelineAsync(desc)
      },
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline(p) { if (String(p?.label ?? '').startsWith('march-vis')) drawnVis.push(p.label) },
          setBindGroup() {}, dispatchWorkgroups() {}, dispatchWorkgroupsIndirect() {}, end() {},
        }),
        beginRenderPass: () => ({ setViewport() {}, setScissorRect() {}, setPipeline() {}, setBindGroup() {}, draw() {}, end() {} }),
        copyBufferToBuffer() {}, copyTextureToBuffer() {}, copyTextureToTexture() {}, finish: () => ({}),
      }),
    }
    initPipelineRegistry(diagDev, { activeTier: 'med', mode: 'play' })
    const mDiag = await marcher(diagDev, 'rg11b10ufloat', pagedWorld, false, true, [640, 360], {
      deferNonCritical: true,
      bootMirrors: true,
      clusterExpected: false,
      gtao: true,
      gi: false,
      sparseVis: false,
      splitRefl: false,
      fastShade: false,
      phone: false,
    })
    // First interactive frame requests night after switching to fastShade while night is held -> falls back to boot daytime pipeline.
    // Reported shadeDrawn.key must preserve the actual boot pipeline's key (not reconstruct from mutated fastShade/autotile flags).
    mDiag.fastShade = true
    mDiag.light([0, -0.3, 0.95], 0, 1)
    {
      const enc = diagDev.createCommandEncoder()
      mDiag.draw(enc, target, view, SHADOWS | MIRRORS, 0)
    }
    check(mDiag.shadeDrawn.wanted === false && mDiag.shadeDrawn.key.endsWith(':8225:tc31'),
      `boot fallback reports wanted=false and preserved boot key even after fastShade switch (got wanted=${mDiag.shadeDrawn.wanted}, key=${mDiag.shadeDrawn.key})`)
    mDiag.fastShade = false
    holdNight = false
    releaseNightShade?.()
    // Verify countAsDrawn respects MIRRORS bit when choosing visibility pipeline for the first COUNT readback.
    mDiag.farCover([0, 0], 64, 512, new Uint32Array(128))
    mDiag.warmSecondary()
    await mDiag.whenWarm()
    mDiag.countAsDrawn = true
    const beforeCountIdx = drawnVis.length
    {
      const enc = diagDev.createCommandEncoder()
      const COUNT = 8
      mDiag.draw(enc, target, view, COUNT | MIRRORS, 0)
    }
    const countVis = drawnVis.slice(beforeCountIdx)
    check(countVis.some((l) => l === 'march-vis far'),
      `countAsDrawn COUNT|MIRRORS readback uses mirrors+far vis pipeline on first call (saw: ${countVis.join(', ')})`)
    mDiag.destroy()
  }
  // Production pipeline checks also construct just the state needed by shading().
  {
    const { MarchState } = await import('../page/march/state.ts')
    const { shadeConstants, shadeVariant } = await import('../page/march/pipelines.ts')
    const st = new MarchState()
    st.isPhone = false
    const constants = shadeConstants(st, shadeVariant(st, { mirrors: true, useGtao: true }))
    check(Object.values(constants).every(Number.isFinite),
      '#1850 standalone shader construction has finite WebGPU override constants')
    // The inline ray to the sun is a pipeline of its own, for a page without sun maps and, on a desk, for a sun that
    // follows the real sky or for shadows finer than a map's cells.
    const { shadeKeyOf } = await import('../page/march/pipelines.ts')
    const { selectShade } = await import('../page/march/select-shade.ts')
    const ask = (over) => { Object.assign(st, { maps: true, liveSun: false, world: { options: {} } }, over); return shadeVariant(st, { mirrors: true, night: true, useCluster: true }) }
    for (const phone of [false, true]) for (const fast of [false, true]) {
      st.isPhone = phone
      st.fastShadeOn = fast
      const traced = (over) => shadeConstants(st, ask(over)).SUN_SHADOW_TRACE
      const saw = [traced({}), traced({ maps: false }), traced({ liveSun: true }), traced({ world: { options: { fineSun: true } } })]
      check(saw.join() === (phone ? '0,1,0,0' : '0,1,1,1') && shadeKeyOf(ask({})) !== shadeKeyOf(ask({ maps: false })),
        `#1880 the inline sun trace is compiled only where the sun maps leave it work (${phone ? 'phone' : 'desktop'}${fast ? ', fast shade' : ''}: ${saw})`)
    }
    // Which compiled variant draws while another is asked for: with the maps off, never one that cannot cast a shadow.
    const select = (over, have, mirrors = false) => {
      const s = Object.assign(new MarchState(), { isPhone: false, format: 'f', maps: true, world: { options: {} }, device: { queue: {}, createRenderPipeline: () => ({ name: 'compiled' }) }, shadeModNow: {}, shadePipelines: new Map(),
        drawnShadePipelines: new Set(), visPipelines: new Map(), coldShadeDraws: 0, coldShadeToken: 0, coldShadePending: false, initMirrors: null, initPlain: null, lastDrawnShade: null }, over)
      const made = (traceSun, name) => { const v = { ...shadeVariant(s, { mirrors }), traceSun }; return { ...v, key: shadeKeyOf(v), pipeline: { name } } }
      const { last, init, cached, pending } = have(made)
      s.lastDrawnShade = last ?? null; s[mirrors ? 'initMirrors' : 'initPlain'] = init ?? null; s.coldShadePending = !!pending
      if (last) s.drawnShadePipelines.add(last.pipeline)
      for (const c of cached ?? []) s.shadePipelines.set(c.key, c)
      return selectShade(s, shadeVariant(s, { mirrors }), false, false, true, false).pipeline.name
    }
    check(select({ maps: false }, (m) => ({ last: m(false, 'mapped') })) === 'compiled', '#1880 with the sun maps off, the last frame\'s shader without the ray does not stand in')
    check(select({ maps: false }, (m) => ({ init: m(false, 'mapped') })) === 'compiled', '#1880 nor does the boot shader')
    check(select({ maps: false }, (m) => ({ init: m(false, 'mapped') }), true) === 'compiled', '#1880 nor does the boot shader with mirrors')
    check(select({ maps: false }, (m) => ({ last: m(false, 'mapped'), cached: [m(true, 'traced')], pending: true })) === 'traced', '#1880 nor does pacing put it before the shader asked for')
    check(select({ maps: true }, (m) => ({ last: m(true, 'traced') })) === 'traced', '#1880 with the maps on, a shader with the ray stands in')
    check(select({ maps: true, liveSun: true }, (m) => ({ last: m(false, 'mapped') })) === 'mapped', '#1880 and the live sky draws without the ray until its own shader is ready, with no wait')
    // Who says the sun follows the real sky: the live sky, and nobody who sets the hour by hand.
    const { createAtmosphere } = await import('../page/main/atmosphere.ts')
    const march = { light: () => {}, liveSun: false, moon: null, rain: 0 }
    const sky = (local) => createAtmosphere({ march, core: {}, query: new URLSearchParams(), resetTaa: () => {}, stageWorkbench: false, local, bayOn: false })
    const atmos = sky(null), placed = sky({ air: { sun: [0.5, 0.6, 0.6] } }), now = { sun: [0.5, 0.6, 0.6], moon: [0, -1, 0], lit: 0.5 }
    const said = [() => atmos.setHour(14), () => atmos.setSky(14, now), () => atmos.setSunAngles(200, 40), () => atmos.setSky(14, now), () => atmos.ownLight(), () => placed.setSky(14, now), () => placed.ownLight()]
      .map((set) => { set(); return march.liveSun })
    check(said.join() === 'false,true,false,true,false,true,false', `#1880 only the live sky asks for the ray (${said})`)
  }

  // Changing just the trace mode must not put a speculative night compile
  // between the daytime glass request and its first draw.
  {
    const m = await marcher(dev1796, target.format, pagedWorld, false, false, target.size, {
      gi: false, gtao: true, splitRefl: true, fastShade: false,
    })
    m.cloud = 0
    m.rain = 0
    m.fog = 0
    m.light([0.35, 0.80, 0.48], 1, 0, 1)
    await m.whenWarm()
    const first = asyncRenderDescs.length
    m.splitRefl = false
    await m.whenWarm()
    const inline = asyncRenderDescs.slice(first).filter(d => d.constants.MIRRORS && !d.constants.SPLIT_REFL)
    check(inline.length === 1 && !inline[0].constants.NIGHT,
      `#1850 a daytime reflection change only requests daytime glass (got ${inline.length})`)
    m.light([0, -0.3, 0.95], 0, 1)
    await m.whenWarm()
    m.draw(dev1796.createCommandEncoder(), target, view, MIRRORS, 0)
    check(m.shadeDrawn.localLights && m.shadeDrawn.mirrors && m.shadeDrawn.wanted && !m.reflRan,
      '#1850 a later night transition still draws inline reflections')
    m.destroy()
  }

  // A caller can defer glass independently of the other secondary passes.
  {
    const m = await marcher(dev1796, target.format, pagedWorld, false, true, target.size, {
      gi: false, gtao: false, sparseVis: false, splitRefl: false,
    })
    const first = asyncRenderDescs.length
    m.localLights.beginFrame(view, 0, 0, 0, 'medium', 1.0, 0.0)
    m.localLights.addPoint(100, 52, 120, 1, 0.9, 0.7, 60, 20, 1, 100)
    m.localLights.finishFrame()
    m.light([0, -0.3, 0.95], 0, 1)
    await m.whenWarm()
    const night = asyncRenderDescs.slice(first).filter(d => d.constants.NIGHT === 1)
    check(night.some(d => d.constants.MIRRORS === 0) && !night.some(d => d.constants.MIRRORS),
      '#1850 a night light warms plain shading while glass alone is deferred')
    m.draw(dev1796.createCommandEncoder(), target, view, MIRRORS, 0)
    await m.whenWarm()
    m.draw(dev1796.createCommandEncoder(), target, view, MIRRORS, 0)
    check(m.shadeDrawn.mirrors && m.shadeDrawn.wanted && m.shadeDrawn.localLights,
      '#1850 the first glass request brings up the mirrored night variant')
    m.destroy()
  }

  // Queue slices on High, then switch before the first slice runs.
  {
    const m = await marcher(dev1796, target.format, pagedWorld, false, true, target.size, {
      deferNonCritical: true, bootMirrors: true, qualityTier: 'high', gi: true, gtao: true,
      sparseVis: false, splitRefl: false, fastShade: false,
    })
    const slices = m.warmSecondarySteps()
    m.applyQualityFlags({ qualityTier: 'min', fastShade: true, mirrors: false, gi: false, gtao: false })
    await m.whenWarm()
    const first = asyncRenderDescs.length
    for (const slice of slices) await slice()
    const obsolete = asyncRenderDescs.slice(first).filter(d => d.constants.MIRRORS || d.constants.USE_GI || d.constants.USE_GTAO)
    check(!obsolete.length, `#1850 paced warmup skips superseded High variants (got ${obsolete.length})`)
    m.destroy()
  }

  // #1850. Inspect the uniforms and actual bound pipeline, independent of diagnostics.
  {
    const { SHADE_EXTRA_BYTES, SHADE_EXTRA_PAGED_MIP_F32, SHADE_EXTRA_DEFERRED_PARAMS_F32 } = await import('../page/march/config.ts')
    const { packDeferredSurfaceWords } = await import('../page/deferred-surface-material.ts')
    const world = { ...pagedWorld, options: { ...pagedWorld.options, pagedCore: true } }
    let words, drawn, hold, epoch = 0, fogAttempts = 0
    const rejected = new Error('simulated fog compile rejection')
    const dev = {
      ...dev1796,
      queue: { ...dev1796.queue, writeBuffer(_buffer, _offset, data) {
        if (data instanceof ArrayBuffer && data.byteLength === SHADE_EXTRA_BYTES) words = data.slice(0)
      } },
      createRenderPipelineAsync: async (desc) => {
        const pipe = { label: desc.label, constants: desc.fragment.constants, epoch }
        if (pipe.constants?.FOGGY && ++fogAttempts === 1) throw rejected
        if (hold && desc.fragment.constants?.MIRRORS === 1) {
          hold.started.resolve()
          await hold.done.promise
        }
        return pipe
      },
    }
    const draw = (m) => {
      const enc = dev.createCommandEncoder()
      const render = enc.beginRenderPass
      enc.beginRenderPass = (desc) => ({
        ...render(), setPipeline(p) { if (desc.label === 'march-shade') drawn = p },
      })
      m.draw(enc, target, view, MIRRORS | SHADOWS, 0)
    }
    const opts = { deferNonCritical: true, bootMirrors: true, qualityTier: 'ultra', gi: false, gtao: false,
      sparseVis: false, splitRefl: false, fastShade: false, brickSurface: false, detailedRain: false }
    const bay = await import('../page/bay.ts')
    const { TIER_NAMES } = await import('../page/perf-mode.ts')
    const before = TIER_NAMES.find(tier => bay.BUDGETS[tier] === bay.BUDGET)
    try {
      bay.setBudgetTier('ultra')
      const standalone = await marcher(dev, target.format, world, false, true, target.size, { ...opts, qualityTier: undefined, fastShade: true })
      draw(standalone)
      check(new Uint32Array(words)[SHADE_EXTRA_PAGED_MIP_F32 + 2] === 3,
        '#1850 standalone marcher follows the Ultra hardware budget even with fast shading')
      standalone.destroy()
    } finally { bay.setBudgetTier(before) }
    for (const phone of [false, true]) {
      const m = await marcher(dev, target.format, world, false, true, target.size, { ...opts, phone })
      const verify = (tier, mode, step) => {
        draw(m)
        const params = new Float32Array(words, SHADE_EXTRA_DEFERRED_PARAMS_F32 * 4, 12)
        const mip = new Uint32Array(words)[SHADE_EXTRA_PAGED_MIP_F32 + 2]
        const expected = packDeferredSurfaceWords(tier, phone)
        check(mip === mode && params.every((v, i) => v === expected[i]),
          `#1850 ${step} ${tier} phone=${phone} uploads selected surface parameters and mip mode ${mode} (got ${mip})`)
      }
      verify('ultra', phone ? 1 : 3, 'boot without brick or clouds')
      for (const [tier, mode] of [['min', 0], ['high', 2], ['med', 1], ['ultra', 3]]) {
        m.applyQualityFlags({ qualityTier: tier })
        verify(tier, phone ? Math.min(1, mode) : mode, 'tier change')
      }
      m.applyQualityFlags({ qualityTier: 'high', brickSurface: true })
      m.setExternalPasses({ volClouds: { view: dummyTexView, compositeParams: new Float32Array(12) } })
      verify('high', phone ? 1 : 2, 'cloud and brick toggles')
      await m.whenWarm()
      m.destroy()
    }

    const m = await marcher(dev, target.format, world, false, true, target.size, opts)
    draw(m)
    const boot = drawn
    hold = { started: Promise.withResolvers(), done: Promise.withResolvers() }
    epoch++
    const replace = m.reshade((s) => s)
    await hold.started.promise
    m.applyQualityFlags({ brickSurface: true })
    hold.done.resolve()
    hold = null
    await replace
    draw(m)
    check(drawn !== boot && drawn.epoch === epoch && drawn.constants.USE_BRICK_SURFACE === 0 && !m.shadeDrawn.wanted,
      '#1850 a tier change during reshade keeps the new module and reports the compiled fallback')
    m.warmSecondary()
    await m.whenWarm()
    draw(m)
    check(drawn.epoch === epoch && drawn.constants.USE_BRICK_SURFACE === 1 && m.shadeDrawn.wanted,
      '#1850 the replacement warms the current brick setting under its own key')
    await m.whenWarm()
    const { mock } = await import('node:test')
    let now = performance.now()
    const clock = mock.method(performance, 'now', () => now)
    const errors = mock.method(console, 'error', () => {})
    try {
      m.fog = 0.5
      draw(m)
      check(!m.shadeDrawn.wanted && !drawn.constants.FOGGY && m.shadeDrawn.requestedState === 'warming',
        '#1850 cached clear weather is a fallback during fog warmup')
      await m.whenWarm()
      for (let i = 0; i < 10; i++) { draw(m); await m.whenWarm() }
      check(m.shadeDrawn.requestedState === 'failed' && !m.shadeDrawn.wanted && !drawn.constants.FOGGY
        && fogAttempts === 1 && errors.mock.callCount() === 1 && errors.mock.calls[0].arguments[1] === rejected,
        '#1850 a rejected shade keeps the fallback and reports one failure without retrying every frame')
      now += 1000
      draw(m)
      draw(m)
      await m.whenWarm()
      check(fogAttempts === 2 && m.shadeDrawn.requestedState === 'ready' && !m.shadeDrawn.wanted,
        '#1850 a single retry becomes ready without changing the last draw')
      draw(m)
      check(m.shadeDrawn.wanted && drawn.constants.FOGGY && m.shadeDrawn.key === m.shadeDrawn.requestedKey,
        '#1850 requested fog replaces fallback after recovery')
    } finally {
      errors.mock.restore()
      clock.mock.restore()
    }
    m.destroy()
  }

}

console.log(failures.length ? `\n${failures.length} failed` : '\nall passed')
process.exit(failures.length ? 1 : 0)
