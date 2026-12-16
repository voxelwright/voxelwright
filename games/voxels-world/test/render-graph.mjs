// Headless unit tests for the declarative WebGPU Render Graph (#1495):
//   1. Topological ordering (out-of-order declarations, WAW/WAR chains, tie-breaking, cycle detection).
//   2. Dead-pass culling (unread transient passes culled; sink & sideEffect passes preserved).
//   3. Transient VRAM texture aliasing & reuse (simulating full half-res HDR chain: 9 virtual -> 3 physical,
//      zero overlapping-lifetime collisions, 0 steady-state createTexture calls, trim() & destroy()).
//   4. Adjacent render-pass auto-merging (runOverlayAux 3->1, post-overlay 3->1, and non-merge guards).
//   5. Podium mid-frame queue.submit() elimination (tubeLights slots, wheels dynamic offsets, pieces ring).
//   6. Unified device.lost recovery state machine (in-place recovery, rebind, retry cap -> fallback).
//
//   node games/voxels-world/test/render-graph.mjs [--gpu]
import { readFileSync } from 'node:fs'

globalThis.location ??= { href: 'http://127.0.0.1/', search: '' }
globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }

import { createRenderGraph, estimateTextureBytes, RG_TRANSIENT_RGBA16F_USAGE } from '../../../engine/page/render-graph.ts'
import { attachDeviceLoss } from '../places/sf/main/fail-card.ts'
import { createTubeLights } from '../../../engine/page/tube-lights.ts'
import { wheels } from '../../../engine/page/wheels.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

function createMockDevice() {
  let texSeq = 0
  const textures = []
  const buffers = []
  let createTextureCalls = 0
  let submitCalls = 0

  const makeView = (tex, vd) => ({ __view: true, tex, label: `${tex.label}:${vd?.baseMipLevel ?? 0}` })
  const makeTexture = (desc) => {
    createTextureCalls++
    const size = Array.isArray(desc.size)
      ? [desc.size[0], desc.size[1] ?? 1, desc.size[2] ?? 1]
      : [desc.size.width, desc.size.height ?? 1, desc.size.depthOrArrayLayers ?? 1]
    const tex = {
      id: ++texSeq,
      label: desc.label ?? `tex-${texSeq}`,
      width: size[0],
      height: size[1],
      depthOrArrayLayers: size[2],
      format: desc.format,
      usage: desc.usage,
      destroyed: false,
      createView(vd) { return makeView(tex, vd) },
      destroy() { tex.destroyed = true },
    }
    textures.push(tex)
    return tex
  }
  const makeBuffer = (desc) => {
    const buf = {
      label: desc.label ?? '',
      size: desc.size ?? 0,
      usage: desc.usage ?? 0,
      destroyed: false,
      destroy() { buf.destroyed = true },
    }
    buffers.push(buf)
    return buf
  }
  const makeEncoder = () => {
    const renderPasses = []
    const computePasses = []
    return {
      renderPasses,
      computePasses,
      beginRenderPass(desc) {
        const rec = {
          label: desc.label ?? '',
          colors: desc.colorAttachments ?? [],
          depth: desc.depthStencilAttachment ?? null,
          viewports: [],
          scissors: [],
          draws: [],
          ended: false,
        }
        renderPasses.push(rec)
        return {
          setViewport(...a) { rec.viewports.push(a) },
          setScissorRect(...a) { rec.scissors.push(a) },
          setPipeline() {},
          setBindGroup(_idx, _bg, dynOffsets) { if (dynOffsets) rec.draws.push({ dynOffsets: [...dynOffsets] }) },
          setVertexBuffer() {},
          setIndexBuffer() {},
          draw(...a) { rec.draws.push(['draw', ...a]) },
          drawIndexed(...a) { rec.draws.push(['drawIndexed', ...a]) },
          end() { rec.ended = true },
        }
      },
      beginComputePass(desc) {
        const rec = { label: desc?.label ?? '', dispatches: [], ended: false }
        computePasses.push(rec)
        return {
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups(...a) { rec.dispatches.push(a) },
          end() { rec.ended = true },
        }
      },
      finish() { return {} },
    }
  }
  return {
    features: new Set(),
    limits: { maxBufferSize: 256 * 1024 * 1024, maxStorageBufferBindingSize: 128 * 1024 * 1024, minUniformBufferOffsetAlignment: 256 },
    createShaderModule(d) { return { label: d?.label ?? '', getCompilationInfo: async () => ({ messages: [] }) } },
    createBindGroupLayout(d) { return { label: d?.label ?? '', entries: d?.entries ?? [] } },
    createPipelineLayout(d) { return { bindGroupLayouts: d?.bindGroupLayouts ?? [] } },
    createBuffer: makeBuffer,
    createTexture: makeTexture,
    createSampler(d) { return { label: d?.label ?? '' } },
    createBindGroup(d) { return { label: d?.label ?? '', entries: d?.entries ?? [] } },
    createRenderPipeline(d) { return { label: d?.label ?? '', desc: d } },
    async createRenderPipelineAsync(d) { return { label: d?.label ?? '', desc: d } },
    createComputePipeline(d) { return { label: d?.label ?? '', desc: d } },
    async createComputePipelineAsync(d) { return { label: d?.label ?? '', desc: d } },
    createCommandEncoder: makeEncoder,
    queue: { writeBuffer() {}, writeTexture() {}, submit() { submitCalls++ }, onSubmittedWorkDone: async () => {} },
    get createTextureCalls() { return createTextureCalls },
    resetCreateTextureCalls() { createTextureCalls = 0 },
    get submitCalls() { return submitCalls },
    textures,
    buffers,
    makeEncoder,
  }
}

// ── 1. Topological ordering & cycle detection ───────────────────────────────────────────────────────────────────
console.log('1. topological ordering, WAW/WAR chains, and cycle detection')
{
  const dev = createMockDevice()
  const rg = createRenderGraph(dev, { cullUnused: true, mergePasses: false })
  const ran = []

  // Declare consumer BEFORE producer to prove topological sort reorders RAW edges cleanly.
  rg.beginFrame()
  const texA = rg.createTransient({ label: 'a', size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const texB = rg.createTransient({ label: 'b', size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const outTex = dev.createTexture({ label: 'swap', size: [64, 64, 1], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const outH = rg.importTexture('swap', outTex, outTex.createView())

  rg.addPass({ name: 'shade', kind: 'compute', reads: [texB], writes: [outH], execute: () => { ran.push('shade') } })
  rg.addPass({ name: 'denoise', kind: 'compute', reads: [texA], writes: [texB], execute: () => { ran.push('denoise') } })
  rg.addPass({ name: 'trace', kind: 'compute', writes: [texA], execute: () => { ran.push('trace') } })
  const plan = rg.compile()
  rg.execute(dev.makeEncoder())
  check(plan.names.join(' -> ') === 'trace -> denoise -> shade', `topological order reorders out-of-order RAW chain (${plan.names.join(' -> ')})`)
  check(ran.join(' -> ') === 'trace -> denoise -> shade', `execution matches topological order (${ran.join(' -> ')})`)

  // Cycle detection: pass-1 writes X reads Y, pass-2 writes Y reads X.
  rg.beginFrame()
  const cycX = rg.createTransient({ label: 'x', size: [32, 32], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const cycY = rg.createTransient({ label: 'y', size: [32, 32], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  rg.addPass({ name: 'pass-1', kind: 'compute', reads: [cycY], writes: [cycX], sideEffect: true, execute: () => {} })
  rg.addPass({ name: 'pass-2', kind: 'compute', reads: [cycX], writes: [cycY], sideEffect: true, execute: () => {} })
  let threwCycle = false
  try { rg.compile() } catch (e) { threwCycle = /cycle/i.test(String(e)) }
  check(threwCycle, 'cycle detection rejects cyclic pass dependency graph')

  // Imported buffer WAR order: [consume, replace] must NOT invert to [replace, consume].
  rg.beginFrame()
  const impBuf = dev.createBuffer({ label: 'prev-frame-buf', size: 64, usage: GPUBufferUsage.STORAGE })
  const bufH = rg.importBuffer('prev-frame-buf', impBuf)
  const bufOrder = []
  rg.addPass({ name: 'consume', kind: 'compute', readBuffers: [bufH], sideEffect: true, execute: () => { bufOrder.push('consume') } })
  rg.addPass({ name: 'replace', kind: 'compute', writeBuffers: [bufH], sideEffect: true, execute: () => { bufOrder.push('replace') } })
  const bufPlan = rg.compile()
  rg.execute(dev.makeEncoder())
  check(bufPlan.names.join(' -> ') === 'consume -> replace' && bufOrder.join(' -> ') === 'consume -> replace',
    `imported buffer WAR order preserves [consume -> replace] (${bufPlan.names.join(' -> ')})`)

  // 1d. Forward transient read with later overwrite: [reader(A->B), init(A), overwrite(B->A)] -> init -> reader -> overwrite.
  rg.beginFrame()
  const tA = rg.createTransient({ label: 'fwd-A', size: [128, 128], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const tB = rg.createTransient({ label: 'fwd-B', size: [128, 128], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  rg.addPass({ name: 'reader', kind: 'compute', reads: [tA], writes: [tB], execute: () => {} })
  rg.addPass({ name: 'init', kind: 'compute', writes: [tA], execute: () => {} })
  rg.addPass({ name: 'overwrite', kind: 'compute', reads: [tB], writes: [tA], sideEffect: true, execute: () => {} })
  const fwdPlan = rg.compile()
  check(fwdPlan.names.join(' -> ') === 'init -> reader -> overwrite',
    `forward transient read binds to initializer and orders overwrite after reader (${fwdPlan.names.join(' -> ')})`)

  // #1651: only the texture dependency can stop an independent overwrite while a reader waits for B.
  const transient = label => rg.createTransient({ label, size: [1, 1], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const write = (name, texture, value) => ({
    name, kind: 'custom', sideEffect: true, writes: [texture],
    execute: ctx => { ctx.resolveTexture(texture).value = value },
  })
  for (const position of [2, 1, 0]) {
    rg.beginFrame()
    const a = transient('A'), b = transient('B')
    let seen
    rg.addPass({ name: 'read A and B', kind: 'custom', sideEffect: true, reads: [a, b],
      execute: ctx => { seen = [ctx.resolveTexture(a).value, ctx.resolveTexture(b).value] } })
    const writers = [write('init A', a, 1), write('overwrite A', a, 2)]
    writers.splice(position, 0, write('init B', b, 7))
    for (const writer of writers) rg.addPass(writer)
    rg.execute(dev.makeEncoder())
    check(seen?.[0] === 1 && seen[1] === 7 && rg.resolveTexture(a).value === 2,
      `early reader sees A=1 and B=7 before overwrite (saw ${seen}, order ${rg.compile().order})`)
  }

  // Each reader has a different late input. The third reader belongs to the second version.
  for (const reverse of [false, true]) {
    rg.beginFrame()
    const a = transient('A'), b = transient('B'), c = transient('C'), d = transient('D')
    const versions = []
    const read = (index, input) => rg.addPass({
      name: `reader ${index}`, kind: 'custom', sideEffect: true, reads: [a, input],
      execute: ctx => { versions[index] = ctx.resolveTexture(a).value },
    })
    read(0, reverse ? c : b)
    read(1, reverse ? b : c)
    rg.addPass(write('init A', a, 1))
    rg.addPass(write('overwrite A', a, 2))
    read(2, d)
    rg.addPass(write('overwrite A again', a, 3))
    rg.addPass(write('init B', b, 4))
    rg.addPass(write('init C', c, 5))
    rg.addPass(write('init D', d, 6))
    rg.execute(dev.makeEncoder())
    check(versions.join() === '1,1,2' && rg.resolveTexture(a).value === 3,
      `each overwrite waits for every reader of the preceding version (saw ${versions}, order ${rg.compile().order})`)
  }

  // Imports already have contents. Delay the reader so declaration-order tie breaking cannot save it.
  rg.beginFrame()
  const history = rg.importTexture('history', outTex, outTex.createView())
  const buffer = rg.importBuffer('history', impBuf)
  const input = transient('input')
  outTex.value = impBuf.value = 1
  let previous
  rg.addPass({ name: 'read history', kind: 'custom', sideEffect: true, reads: [history, input], readBuffers: [buffer],
    execute: ctx => { previous = [ctx.resolveTexture(history).value, impBuf.value] } })
  rg.addPass(write('replace texture', history, 2))
  rg.addPass({ name: 'replace buffer', kind: 'custom', writeBuffers: [buffer], execute: () => { impBuf.value = 2 } })
  rg.addPass(write('init input', input, 3))
  rg.execute(dev.makeEncoder())
  check(previous?.join() === '1,1' && outTex.value === 2 && impBuf.value === 2,
    `delayed reader consumes the imported texture and buffer before either is replaced (saw ${previous})`)

  // The producer of B also overwrites A. No schedule can give the reader both B and the old A.
  for (const kind of ['transient', 'imported texture', 'imported buffer']) {
    rg.beginFrame()
    const other = transient('B')
    const textures = [], buffers = []
    if (kind === 'transient') textures.push(transient('A'))
    if (kind === 'imported texture') textures.push(rg.importTexture('A', outTex, outTex.createView()))
    if (kind === 'imported buffer') buffers.push(rg.importBuffer('A', impBuf))
    rg.addPass({ name: 'needs both', kind: 'custom', sideEffect: true, reads: [...textures, other], readBuffers: buffers, execute() {} })
    if (kind === 'transient') rg.addPass(write('init A', textures[0], 1))
    rg.addPass({ name: 'replace A and init B', kind: 'custom', sideEffect: true, writes: [...textures, other], writeBuffers: buffers, execute() {} })
    let overwriteCycle = false
    try { rg.compile() } catch (e) { overwriteCycle = /dependency cycle/.test(String(e)) }
    check(overwriteCycle, `graph rejects a cycle between reading and overwriting A (${kind})`)
  }

  // 1e. Recompiling an unexecuted plan resets prior reservations instead of double-allocating pool slots.
  rg.beginFrame()
  const rT = rg.createTransient({ label: 'recomp-tex', size: [128, 128], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  rg.addPass({ name: 'prod', kind: 'compute', writes: [rT], sideEffect: true, execute: () => {} })
  rg.compile()
  rg.addPass({ name: 'extra', kind: 'compute', sideEffect: true, execute: () => {} })
  const recompStats = rg.execute(dev.makeEncoder())
  check(recompStats.virtualCount === 1 && recompStats.physicalCount === 1,
    `recompiling unexecuted plan resets pool reservations (virtual=${recompStats.virtualCount}, physical=${recompStats.physicalCount})`)

  rg.destroy()
}

// ── 2. Dead-pass culling ────────────────────────────────────────────────────────────────────────────────────────
console.log('2. dead-pass culling')
{
  const dev = createMockDevice()
  const rg = createRenderGraph(dev, { cullUnused: true, mergePasses: false })
  const executed = []
  rg.beginFrame()
  const liveT = rg.createTransient({ label: 'live', size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const deadT = rg.createTransient({ label: 'dead', size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const outTex = dev.createTexture({ label: 'out', size: [64, 64, 1], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const outH = rg.importTexture('out', outTex, outTex.createView())

  rg.addPass({ name: 'unused-producer', kind: 'compute', writes: [deadT], execute: () => { executed.push('unused-producer') } })
  rg.addPass({ name: 'live-producer', kind: 'compute', writes: [liveT], execute: () => { executed.push('live-producer') } })
  rg.addPass({ name: 'side-effect-only', kind: 'compute', sideEffect: true, execute: () => { executed.push('side-effect-only') } })
  rg.addPass({ name: 'sink', kind: 'compute', reads: [liveT], writes: [outH], execute: () => { executed.push('sink') } })
  const plan = rg.compile()
  rg.execute(dev.makeEncoder())
  check(!plan.names.includes('unused-producer') && plan.stats.culledPassCount === 1,
    `unread transient pass is culled (culled=${plan.stats.culledPassCount}, order=${plan.names.join(',')})`)
  check(executed.includes('live-producer') && executed.includes('side-effect-only') && executed.includes('sink'),
    'sink, its transitive producer, and sideEffect passes execute')
  // A reader orders the next overwrite only if something consumes the reader's output.
  for (const early of [true, false]) {
    rg.beginFrame()
    const transient = label => rg.createTransient({ label, size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
    const a = transient('A'), unused = transient('unused')
    const reader = () => rg.addPass({ name: 'dead-reader', kind: 'compute', reads: [a], writes: [unused], execute: () => { throw new Error('dead reader ran') } })
    if (early) reader()
    rg.addPass({ name: 'init', kind: 'compute', writes: [a], execute: () => {} })
    if (!early) reader()
    rg.addPass({ name: 'overwrite', kind: 'compute', writes: [a], execute: () => {} })
    rg.addPass({ name: 'sink', kind: 'compute', reads: [a], sideEffect: true, execute: () => {} })
    const { names } = rg.compile()
    rg.execute(dev.makeEncoder())
    check(names.join() === 'overwrite,sink',
      `unused ${early ? 'early' : 'ordinary'} reader does not keep itself live through an overwrite`)
  }
  // WAW and WAR constrain live work only. A load is also RAW, so it must preserve both writers.
  for (const loadOp of ['load', 'clear']) {
    rg.beginFrame()
    const a = rg.createTransient({ label: 'A', size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
    const attachment = loadOp => [{ texture: a, loadOp, storeOp: 'store' }]
    rg.addPass({ name: 'base', kind: 'render', colorAttachments: attachment('clear'), execute() {} })
    rg.addPass({ name: 'paint', kind: 'render', colorAttachments: attachment(loadOp), execute() {} })
    rg.addPass({ name: 'present', kind: 'custom', reads: [a], sideEffect: true, execute() {} })
    check(rg.compile().names.join() === (loadOp === 'load' ? 'base,paint,present' : 'paint,present'),
      `${loadOp} keeps exactly the contributing writers (${rg.compile().names})`)
  }
  // Removing a writer in the middle must not let the last writer overtake a delayed reader.
  rg.beginFrame()
  const create = label => rg.createTransient({ label, size: [1, 1], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const value = create('value'), late = create('late')
  rg.addPass({ name: 'first', kind: 'custom', writes: [value], execute() {} })
  rg.addPass({ name: 'read', kind: 'custom', reads: [value, late], sideEffect: true, execute() {} })
  rg.addPass({ name: 'dead', kind: 'custom', writes: [value], execute() {} })
  rg.addPass({ name: 'last', kind: 'custom', writes: [value], sideEffect: true, execute() {} })
  rg.addPass({ name: 'late', kind: 'custom', writes: [late], execute() {} })
  check(rg.compile().names.join() === 'first,late,read,last', 'live overwrite waits for reader across a culled writer')

  rg.beginFrame()
  rg.addPass({ name: 'invalid', kind: 'custom', dependsOn: [0], sideEffect: true, execute() {} })
  let rejected = false
  try { rg.compile() } catch (e) { rejected = /earlier pass/.test(String(e)) }
  check(rejected, 'self-dependency on a private result is rejected')
  rg.destroy()
}

{
  const { addOverlayCulling } = await import('../places/sf/main/frame-overlays.ts')
  for (const cullUnused of [false, 'explicit']) {
    const dev = createMockDevice()
    const graph = createRenderGraph(dev, { cullUnused })
    const to = { depth: {}, size: [64, 64] }
    const history = dev.createTexture({ label: 'history', size: [64, 64], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const copy = dev.createBuffer({ label: 'readback', size: 64, usage: GPUBufferUsage.COPY_DST })
    for (const reset of [false, true]) {
      graph.beginFrame()
      const h = graph.importOutput('history', history, history.createView())
      const b = graph.importBuffer('readback', copy)
      const scratch = label => graph.createTransient({ label, size: to.size, format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
      const a = scratch('old'), unused = scratch('unused')
      const ran = []
      const add = (name, io) => graph.addPass({ name, kind: 'custom', ...io, execute() { ran.push(name) } })
      add('old', { writes: [a] })
      add('dead-reader', { reads: [a, h], readBuffers: [b], writes: [unused] })
      add('replace', { writes: [a] })
      add('history', { reads: reset ? [a] : [a, h], writes: [h] })
      add('copy', { reads: [h], writeBuffers: [b] })
      const expected = cullUnused ? 'replace,history,copy' : 'old,dead-reader,replace,history,copy'
      const stats = graph.execute(dev.makeEncoder())
      check(ran.join() === expected && graph.compile().names.join() === expected && stats.physicalBytes === (cullUnused ? 1 : 2) * 32768,
        `cull=${cullUnused} reset=${reset} ${ran} peak=${stats.physicalBytes} B`)
    }
    // Reusing handle zero in another frame must not turn private imports into outputs.
    graph.beginFrame()
    const privateView = graph.importTexture('private', history, history.createView())
    graph.addPass({ name: 'private', kind: 'custom', writes: [privateView], execute() {} })
    const col = graph.importOutput('colour', null, {})
    for (const [name, loadOp] of [['discarded', 'clear'], ['scene', 'clear'], ['blend', 'load']]) {
      graph.addPass({ name, kind: 'render', colorAttachments: [{ texture: col, loadOp, storeOp: 'store' }], execute() {} })
    }
    graph.execute(dev.makeEncoder())
    check(graph.compile().names.join() === (cullUnused ? 'scene,blend' : 'private,discarded,scene,blend'),
      `only final stored colour and contributing loads escape the frame [${graph.compile().names}]`)
    for (const [hiZ, pieces, husk] of [[true, true, true], [false, true, false], [true, false, true], [true, false, false]]) {
      const result = {}
      const ran = []
      const pyramid = { build() { ran.push('hiz-build'); return result } }
      const draw = name => ({ dispatchCull(_, snapshot) {
        if (snapshot !== (hiZ ? result : null)) throw new Error('missing or stale pyramid')
        ran.push(name)
      } })
      addOverlayCulling(graph, to, hiZ ? pyramid : null, pieces ? draw('pieces-gpu-cull') : null, husk ? draw('husk-gpu-cull') : null)
      const expected = [hiZ && (pieces || husk || !cullUnused) && 'hiz-build', pieces && 'pieces-gpu-cull', husk && 'husk-gpu-cull'].filter(Boolean)
      const stats = graph.execute(dev.makeEncoder())
      check(ran.join() === expected.join() && graph.compile().names.join() === expected.join() && stats.physicalBytes === 0,
        `SF cull=${cullUnused} hiZ=${hiZ} pieces=${pieces} husk=${husk} [${ran}] peak=0 B`)
    }
    graph.destroy()
  }
}

// Compile the actual lighting declarations without a shade sink. History alone must retain
// both producers and the private G-buffer, while an unused shade-only result can expire.
{
  const { addGiPasses, addRestirPasses } = await import('../../../engine/page/march/draw-lighting.ts')
  for (const cullUnused of [false, 'explicit']) {
    const graph = createRenderGraph(createMockDevice(), { cullUnused })
    const st = { marchGraph: graph, halfAllocW: 64, halfAllocH: 64 }
    for (const shade of [false, true]) {
      graph.beginFrame()
      const normal = graph.createTransient({ label: 'normal', size: [64, 64], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
      const half = { normal }
      for (const key of ['depth', 'velocity', 'material', 'albedo']) half[key] = graph.importTexture(key, null, {})
      graph.addPass({ name: 'march-half-gbuf', kind: 'custom', writes: Object.values(half), execute() {} })
      const inputs = []
      const gi = addGiPasses(st, half, inputs, 2)
      addRestirPasses(st, half, inputs)
      if (shade) graph.addPass({ name: 'march-shade', kind: 'custom', reads: [normal, gi], dependsOn: inputs,
        writes: [graph.importOutput('colour', null, {})], execute() {} })
      const { names, stats, lifetimes } = graph.compile()
      check(names.join() === 'march-half-gbuf,march-gi,march-restir' + (shade ? ',march-shade' : '') &&
        inputs.join() === '1,2' && lifetimes.get(gi)[1] === (shade ? 3 : 1) && stats.physicalBytes === (shade ? 4 : 3) * 32768,
        `lighting cull=${cullUnused} [${names}] peak=${stats.physicalBytes} B`)
    }
    graph.destroy()
  }
}

// ── 3. Transient VRAM texture aliasing & reuse (full half-res HDR chain) ───────────────────────────────────────
console.log('3. transient VRAM texture aliasing, steady-state reuse, trim & destroy')
{
  const dev = createMockDevice()
  const rg = createRenderGraph(dev, { cullUnused: false, mergePasses: true })
  const W = 960, H = 540 // 1920x1080 half-res
  const halfDesc = (label) => ({ label, size: [W, H], format: 'rgba16float', usage: RG_TRANSIENT_RGBA16F_USAGE })
  const colorTex = dev.createTexture({ label: 'color', size: [1920, 1080, 1], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const colorView = colorTex.createView()

  const runHalfResFrame = () => {
    const resolved = {}
    rg.beginFrame()
    const colorH = rg.importTexture('color', colorTex, colorView)
    const gtaoRaw = rg.createTransient(halfDesc('gtao-raw'))
    const halfGeom = rg.createTransient(halfDesc('half-geom'))
    const giRaw = rg.createTransient(halfDesc('gi-raw'))
    const giAtrous1 = rg.createTransient(halfDesc('gi-atrous-1'))
    const restirOut = rg.createTransient(halfDesc('restir-out'))
    const restirTmp = rg.createTransient(halfDesc('restir-tmp'))
    const restirSpecOut = rg.createTransient(halfDesc('restir-spec-out'))
    const restirSpecTmp = rg.createTransient(halfDesc('restir-spec-tmp'))
    const reflRaw = rg.createTransient(halfDesc('refl-raw'))

    rg.addPass({
      name: 'gtao', kind: 'compute', writes: [gtaoRaw], sideEffect: true,
      execute: ({ resolveTexture }) => { resolved.gtaoRaw = resolveTexture(gtaoRaw) },
    })
    rg.addPass({
      name: 'half-gbuf', kind: 'compute', writes: [halfGeom], sideEffect: true,
      execute: ({ resolveTexture }) => { resolved.halfGeom = resolveTexture(halfGeom) },
    })
    rg.addPass({
      name: 'gi', kind: 'compute', reads: [halfGeom], writes: [giRaw, giAtrous1], sideEffect: true,
      execute: ({ resolveTexture }) => { resolved.giRaw = resolveTexture(giRaw); resolved.giAtrous1 = resolveTexture(giAtrous1) },
    })
    rg.addPass({
      name: 'restir-diff', kind: 'compute', reads: [halfGeom], writes: [restirOut, restirTmp], sideEffect: true,
      execute: ({ resolveTexture }) => { resolved.restirOut = resolveTexture(restirOut); resolved.restirTmp = resolveTexture(restirTmp) },
    })
    rg.addPass({
      name: 'restir-spec', kind: 'compute', reads: [halfGeom], writes: [restirSpecOut, restirSpecTmp], sideEffect: true,
      execute: ({ resolveTexture }) => { resolved.restirSpecOut = resolveTexture(restirSpecOut); resolved.restirSpecTmp = resolveTexture(restirSpecTmp) },
    })
    rg.addPass({
      name: 'refl', kind: 'compute', reads: [halfGeom], writes: [reflRaw], sideEffect: true,
      execute: ({ resolveTexture }) => { resolved.reflRaw = resolveTexture(reflRaw) },
    })
    rg.addPass({
      name: 'shade', kind: 'render',
      reads: [halfGeom, reflRaw],
      colorAttachments: [{ texture: colorH, loadOp: 'clear', storeOp: 'store' }],
      execute: ({ resolveTexture }) => { resolved.shadeHalfGeom = resolveTexture(halfGeom); resolved.shadeReflRaw = resolveTexture(reflRaw) },
    })

    const stats = rg.execute(dev.makeEncoder())
    return { stats, resolved }
  }

  const f1 = runHalfResFrame()
  const stats1 = f1.stats
  const oneTexBytes = estimateTextureBytes({ size: [W, H], format: 'rgba16float' })
  check(stats1.virtualCount === 9, `9 virtual half-res textures declared (${stats1.virtualCount})`)
  check(stats1.physicalCount === 3, `9 virtual half-res textures alias onto 3 physical textures (${stats1.physicalCount})`)
  check(stats1.virtualBytes === 9 * oneTexBytes && stats1.physicalBytes === 3 * oneTexBytes && stats1.savedBytes === 6 * oneTexBytes,
    `VRAM drops from ${(stats1.virtualBytes / 1048576).toFixed(1)} MB -> ${(stats1.physicalBytes / 1048576).toFixed(1)} MB (saved ${(stats1.savedBytes / 1048576).toFixed(1)} MB)`)

  // Verify zero overlapping-lifetime collisions!
  const r = f1.resolved
  check(r.halfGeom === r.shadeHalfGeom, 'half-geom stays on the same physical texture from half-gbuf through shade')
  check(r.halfGeom !== r.giRaw && r.halfGeom !== r.giAtrous1 && r.giRaw !== r.giAtrous1, 'half-geom, gi-raw, and gi-atrous-1 are 3 distinct textures during gi')
  check(r.halfGeom !== r.restirOut && r.halfGeom !== r.restirTmp && r.restirOut !== r.restirTmp, 'half-geom, restir-out, and restir-tmp are 3 distinct textures during restir-diff')
  check(r.halfGeom !== r.restirSpecOut && r.halfGeom !== r.restirSpecTmp && r.restirSpecOut !== r.restirSpecTmp, 'half-geom, restir-spec-out, and restir-spec-tmp are 3 distinct textures during restir-spec')
  check(r.halfGeom !== r.reflRaw && r.reflRaw === r.shadeReflRaw, 'refl-raw is distinct from half-geom and persists cleanly to shade')

  // Steady-state frame 2+: ZERO new createTexture calls!
  dev.resetCreateTextureCalls()
  runHalfResFrame()
  runHalfResFrame()
  check(dev.createTextureCalls === 0, `steady-state frames allocate 0 new GPU textures (calls=${dev.createTextureCalls})`)

  // trim() reclaims textures idle past maxIdleFrames, and destroy() destroys all physical textures.
  rg.beginFrame()
  rg.execute(dev.makeEncoder())
  const trimmed = rg.trim(0)
  check(trimmed === 3 && rg.stats().poolTextureCount === 0, `trim(0) reclaims idle pooled textures (trimmed=${trimmed})`)

  // Re-allocate and verify destroy() destroys every physical texture.
  runHalfResFrame()
  const aliveBefore = dev.textures.filter((t) => t !== colorTex && !t.destroyed).length
  rg.destroy()
  const aliveAfter = dev.textures.filter((t) => t !== colorTex && !t.destroyed).length
  check(aliveBefore === 3 && aliveAfter === 0, `destroy() releases every pooled physical texture (${aliveBefore} -> ${aliveAfter})`)
}

// ── 4. Adjacent render-pass auto-merging & safety guards ────────────────────────────────────────────────────────
console.log('4. adjacent render-pass auto-merging (runOverlayAux, post-overlay, and safety guards)')
{
  const dev = createMockDevice()
  const rg = createRenderGraph(dev, { cullUnused: false, mergePasses: true })
  const auxTex = dev.createTexture({ label: 'aux', size: [640, 360, 1], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const depTex = dev.createTexture({ label: 'dep', size: [640, 360, 1], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
  const auxView = auxTex.createView(), depView = depTex.createView()

  // 4a. runOverlayAux: 3 adjacent passes sharing (aux, depthReadOnly: true) -> 1 GPURenderPassEncoder.
  rg.beginFrame()
  const auxH = rg.importTexture('aux', auxTex, auxView)
  const depH = rg.importTexture('dep', depTex, depView)
  const auxOrder = []
  for (const name of ['hero-aux', 'husk-aux', 'people-aux']) {
    rg.addPass({
      name, kind: 'render',
      colorAttachments: [{ texture: auxH, loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { texture: depH, depthReadOnly: true },
      viewport: [640, 360],
      scissor: [0, 0, 640, 360],
      execute: ({ pass }) => { auxOrder.push(name); pass.draw(3) },
    })
  }
  const encAux = dev.makeEncoder()
  const statsAux = rg.execute(encAux)
  check(encAux.renderPasses.length === 1 && statsAux.mergedRenderPassCount === 2 && auxOrder.join(',') === 'hero-aux,husk-aux,people-aux',
    `runOverlayAux merges 3 passes into 1 GPU render pass (passes=${encAux.renderPasses.length}, merged=${statsAux.mergedRenderPassCount})`)
  check(encAux.renderPasses[0].depth?.depthReadOnly === true, 'merged aux render pass preserves depthReadOnly: true')

  // 4b. Independent 2-pass non-merge guard fixtures (plus positive merge baseline).
  {
    // Positive baseline: identical loadOp:'load' attachments merge into 1 pass.
    rg.beginFrame()
    const c = rg.importTexture('aux', auxTex, auxView)
    rg.addPass({ name: 'a', kind: 'render', colorAttachments: [{ texture: c, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    rg.addPass({ name: 'b', kind: 'render', colorAttachments: [{ texture: c, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    const enc = dev.makeEncoder()
    const st = rg.execute(enc)
    check(enc.renderPasses.length === 1 && st.mergedRenderPassCount === 1,
      `positive baseline merges compatible 2-pass pair (passes=${enc.renderPasses.length}, merged=${st.mergedRenderPassCount})`)

    rg.beginFrame()
    const shared = rg.importTexture('aux', auxTex, auxView)
    const colorAttachments = [{ texture: shared, loadOp: 'load', storeOp: 'store' }]
    const source = rg.addPass({ name: 'source', kind: 'render', colorAttachments, execute() {} })
    rg.addPass({ name: 'consumer', kind: 'render', colorAttachments, dependsOn: [source], execute() {} })
    check(rg.execute(dev.makeEncoder()).openedRenderPassCount === 2, 'a private input preserves the GPU pass boundary')

    // Guard 1: loadOp:'clear' prevents merging.
    rg.beginFrame()
    const cClear = rg.importTexture('aux', auxTex, auxView)
    rg.addPass({ name: 'a', kind: 'render', colorAttachments: [{ texture: cClear, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    rg.addPass({ name: 'b-clear', kind: 'render', colorAttachments: [{ texture: cClear, loadOp: 'clear', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    const encClear = dev.makeEncoder()
    const stClear = rg.execute(encClear)
    check(encClear.renderPasses.length === 2 && stClear.mergedRenderPassCount === 0,
      `loadOp:clear guard prevents merge (passes=${encClear.renderPasses.length})`)

    // Guard 2: allowMerge:false prevents merging.
    rg.beginFrame()
    const cNo = rg.importTexture('aux', auxTex, auxView)
    rg.addPass({ name: 'a', kind: 'render', colorAttachments: [{ texture: cNo, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    rg.addPass({ name: 'b-no', kind: 'render', allowMerge: false, colorAttachments: [{ texture: cNo, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    const encNo = dev.makeEncoder()
    const stNo = rg.execute(encNo)
    check(encNo.renderPasses.length === 2 && stNo.mergedRenderPassCount === 0,
      `allowMerge:false guard prevents merge (passes=${encNo.renderPasses.length})`)

    // Guard 3: RAW attachment read (`reads: [cRaw]`) prevents merging independently of allowMerge.
    rg.beginFrame()
    const cRaw = rg.importTexture('aux', auxTex, auxView)
    rg.addPass({ name: 'a-writes', kind: 'render', colorAttachments: [{ texture: cRaw, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    rg.addPass({ name: 'b-reads', kind: 'render', reads: [cRaw], colorAttachments: [{ texture: cRaw, loadOp: 'load', storeOp: 'store' }], execute: ({ pass }) => pass.draw(3) })
    const encRaw = dev.makeEncoder()
    const stRaw = rg.execute(encRaw)
    check(encRaw.renderPasses.length === 2 && stRaw.mergedRenderPassCount === 0,
      `RAW attachment read guard prevents merge independently (passes=${encRaw.renderPasses.length})`)
  }

  // 4c. Group-wide storage buffer hazard, mixed timestamp querySets, and viewport/scissor inheritance guards.
  rg.beginFrame()
  const c2 = rg.importTexture('aux', auxTex, auxView)
  const sb = rg.importBuffer('storage', dev.createBuffer({ label: 'sb', size: 64, usage: GPUBufferUsage.STORAGE }))
  const qsA = { label: 'qs-a' }
  const qsB = { label: 'qs-b' }
  rg.addPass({
    name: 'sb-write', kind: 'render',
    writeBuffers: [sb],
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  rg.addPass({
    name: 'sb-read', kind: 'render',
    readBuffers: [sb],
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  rg.addPass({
    name: 'ts-begin', kind: 'render',
    timestampWrites: { querySet: qsA, beginningOfPassWriteIndex: 0 },
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  rg.addPass({
    name: 'ts-mid', kind: 'render',
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  rg.addPass({
    name: 'ts-end-other-qs', kind: 'render',
    timestampWrites: { querySet: qsB, endOfPassWriteIndex: 1 },
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  rg.addPass({
    name: 'vp-narrow', kind: 'render',
    viewport: [100, 100],
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  rg.addPass({
    name: 'vp-default', kind: 'render',
    colorAttachments: [{ texture: c2, loadOp: 'load', storeOp: 'store' }],
    execute: ({ pass }) => pass.draw(3),
  })
  const encAdv = dev.makeEncoder()
  const statsAdv = rg.execute(encAdv)
  // Expected groups: [sb-write], [sb-read], [ts-begin, ts-mid], [ts-end-other-qs], [vp-narrow], [vp-default] -> 6 passes, 1 merge
  check(encAdv.renderPasses.length === 6 && statsAdv.mergedRenderPassCount === 1,
    `group-wide storage-buffer, mixed-querySet timestamp, and viewport inheritance guards isolate hazards (passes=${encAdv.renderPasses.length}, merged=${statsAdv.mergedRenderPassCount})`)
  rg.destroy()
}

// ── 5. Podium mid-frame queue.submit() elimination (ring / dynamic offsets) ────────────────────────────────────
console.log('5. podium mid-frame queue.submit() elimination (tubeLights slots + wheels dynamic offsets)')
{
  const overlaysCode = ['frame-overlays', 'frame-post-fx', 'frame-froxel'].map((f) => readFileSync(new URL(`../places/sf/main/${f}.ts`, import.meta.url), 'utf8')).join('\n').replace(/\/\/.*/g, '')
  check(!/createCommandEncoder/.test(overlaysCode) && !/queue\.submit/.test(overlaysCode),
    'frame-overlays.ts has zero secondary command encoders and zero mid-frame queue.submit() calls')

  const dev = createMockDevice()
  const tl = createTubeLights(dev, 'rgba16float')
  const mainBuf = tl.bufferFor(0)
  const reflBuf = tl.bufferFor(1)
  check(mainBuf === tl.buffer && reflBuf !== mainBuf, 'tubeLights provides distinct slot 0 (main) and slot 1 (reflection) uniform buffers')
  tl.destroy()
  check(mainBuf.destroyed && reflBuf.destroyed, 'tubeLights.destroy() destroys both main and reflection buffers')

  const lightsBuf = dev.createBuffer({ label: 'lights', size: 256, usage: GPUBufferUsage.UNIFORM })
  const tl2 = createTubeLights(dev, 'rgba16float')
  const w = await wheels(dev, 'rgba16float', lightsBuf, tl2.buffer, { defer: false })
  const dummyView = { eye: [0, 10, 50], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
  const dummyTo = { size: [640, 360], color: {}, depth: {} }
  const vehicles = [{
    id: 1,
    pos: [0, 5, 0],
    rot: [0, 0, 0, 1],
    size: [20, 14, 44],
    low: [-10, 0, -22],
    bornLow: [-10, 0, -22],
    bornCom: [0, 6, 0],
    front: 2,
    steerLimit: 0.5,
    topSpeed: 500,
    feet: [
      { at: [-9, 3, 14], reach: 3.2, steers: true },
      { at: [9, 3, 14], reach: 3.2, steers: true },
      { at: [-9, 3, -14], reach: 3.2, drives: true },
      { at: [9, 3, -14], reach: 3.2, drives: true },
    ],
  }]
  w.step(0.016, vehicles, () => 0)
  const enc = dev.makeEncoder()
  const pass = enc.beginRenderPass({ colorAttachments: [] })
  const ok0 = w.prepare(dummyTo, dummyView, undefined, true, 0, tl2.bufferFor(0))
  w.record(pass)
  const ok1 = w.prepare(dummyTo, dummyView, undefined, false, 1, tl2.bufferFor(1))
  w.record(pass)
  pass.end()
  const dynCalls = enc.renderPasses[0].draws.filter((d) => d && d.dynOffsets)
  check(ok0 && ok1 && dynCalls.length === 2 && dynCalls[0].dynOffsets[0] === 0 && dynCalls[1].dynOffsets[0] >= 256,
    `wheels.prepare/record(slot 0/1) binds distinct aligned dynamic uniform offsets (${dynCalls.map((d) => d.dynOffsets[0]).join(', ')})`)
  w.destroy()
  tl2.destroy()
  lightsBuf.destroy()
}

// ── 6. Unified device.lost recovery state machine ──────────────────────────────────────────────────────────────
console.log('6. attachDeviceLoss in-place recovery & retry cap fallback')
{
  const makeFakeGpu = () => {
    let cb = null
    return {
      onLost(fn) { cb = fn },
      trigger(reason = 'destroyed', message = 'simulated loss') { cb?.({ reason, message }) },
    }
  }
  let gpu = makeFakeGpu()
  const notes = []
  let recoverCalls = 0
  let modalPushed = false
  const loss = attachDeviceLoss({
    gpu,
    report: { notes },
    controls: { push: () => { modalPushed = true } },
    over: { status: () => {} },
    maxRecoveries: 2,
    onRecover: async () => {
      recoverCalls++
      gpu = makeFakeGpu()
      loss.rebind(gpu)
      return true
    },
  })

  gpu.trigger('destroyed', 'first loss')
  await new Promise((r) => setTimeout(r, 10))
  check(!loss.isLost() && loss.recoveryCount() === 1 && !modalPushed, `first device.lost recovers cleanly without modal (count=${loss.recoveryCount()})`)

  gpu.trigger('unknown', 'second loss')
  await new Promise((r) => setTimeout(r, 10))
  check(!loss.isLost() && loss.recoveryCount() === 2 && !modalPushed, `second device.lost recovers cleanly after rebind (count=${loss.recoveryCount()})`)

  gpu.trigger('unknown', 'third loss exceeds cap')
  await new Promise((r) => setTimeout(r, 10))
  check(loss.isLost() && recoverCalls === 2 && modalPushed, `third device.lost hits maxRecoveries cap and falls back to modal card (recoverCalls=${recoverCalls}, modal=${modalPushed})`)

  // 6b. Replacement device already lost during rebind() must NOT be silently ignored.
  let nestedModal = false
  let nestedAttempts = 0
  const alreadyLostGpu = {
    onLost(fn) { fn({ reason: 'destroyed', message: 'replacement died during init' }) },
  }
  let initialCb = null
  const loss2 = attachDeviceLoss({
    gpu: { onLost(fn) { initialCb = fn } },
    report: { notes: [] },
    controls: { push: () => { nestedModal = true } },
    over: { status: () => {} },
    maxRecoveries: 1,
    onRecover: async () => {
      nestedAttempts++
      loss2.rebind(alreadyLostGpu)
      return true
    },
  })
  initialCb({ reason: 'unknown', message: 'initial loss' })
  await new Promise((r) => setTimeout(r, 10))
  check(loss2.isLost() && nestedModal && nestedAttempts === 1 && loss2.recoveryCount() === 0,
    `replacement device lost synchronously during rebind() is preserved and triggers fallback (attempts=${nestedAttempts}, modal=${nestedModal}, count=${loss2.recoveryCount()})`)

  // 6c. Replacement device lost synchronously during rebind() retries when budget allows and succeeds on attempt 2.
  let retryModal = false
  let retryAttempts = 0
  let initialCb3 = null
  const healthyGpu = makeFakeGpu()
  const loss3 = attachDeviceLoss({
    gpu: { onLost(fn) { initialCb3 = fn } },
    report: { notes: [] },
    controls: { push: () => { retryModal = true } },
    over: { status: () => {} },
    maxRecoveries: 2,
    onRecover: async () => {
      retryAttempts++
      loss3.rebind(retryAttempts === 1 ? alreadyLostGpu : healthyGpu)
      return true
    },
  })
  initialCb3({ reason: 'unknown', message: 'initial loss' })
  await new Promise((r) => setTimeout(r, 10))
  check(!loss3.isLost() && !retryModal && retryAttempts === 2 && loss3.recoveryCount() === 1,
    `replacement device lost during rebind() retries under budget and recovers cleanly (attempts=${retryAttempts}, modal=${retryModal}, count=${loss3.recoveryCount()})`)

  // 6d. Hung recovery attempt hits deadline, opens modal fallback, and ignores late completion.
  let timeoutModal = false
  let resolveHung = null
  let initialCb4 = null
  const loss4 = attachDeviceLoss({
    gpu: { onLost(fn) { initialCb4 = fn } },
    report: { notes: [] },
    controls: { push: () => { timeoutModal = true } },
    over: { status: () => {} },
    maxRecoveries: 2,
    recoveryTimeoutMs: 20,
    onRecover: () => new Promise((resolve) => { resolveHung = resolve }),
  })
  initialCb4({ reason: 'unknown', message: 'hung recovery' })
  await new Promise((r) => setTimeout(r, 45))
  resolveHung?.(true)
  await new Promise((r) => setTimeout(r, 10))
  check(loss4.isLost() && timeoutModal && loss4.recoveryCount() === 0 && !loss4.isRecovering(),
    `hung recovery times out to reload fallback and ignores late resolution (modal=${timeoutModal}, count=${loss4.recoveryCount()}, recovering=${loss4.isRecovering()})`)
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nrender-graph: ok')

// Opt in on a GPU host. Interpose only at graph creation so both passes through the renderer
// use the shipped declarations, with no production toggle or test-only branches on the draw path.
if (process.argv.includes('--gpu')) {
  const { start } = await import('../../../engine/test/kit.mjs')
  const kit = await start()
  try {
    const page = await kit.page()
    await page.route('**/graph-probe', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    await page.route('**/page/render-graph.ts', route => route.fulfill({ contentType: 'text/javascript', body: `
      export * from './render-graph.ts?impl'
      import { createRenderGraph as create } from './render-graph.ts?impl'
      export function createRenderGraph(device, options) {
        const graph = create(device, globalThis.unculled ? { ...options, cullUnused: false } : options)
        const execute = graph.execute
        graph.execute = encoder => {
          const stats = execute(encoder)
          globalThis.plans?.push([graph.compile().names, stats.physicalBytes])
          return stats
        }
        return graph
      }
    ` }))
    await page.goto(kit.url + '/graph-probe')
    const results = await page.evaluate(async () => {
      const { openGpu, offscreen, passTime, pace } = await import('/probe/gpu.ts')
      const { World } = await import('/page/world.ts')
      const { marcher, SHADOWS } = await import('/page/march.ts')
      const { puffs } = await import('/page/puffs.ts')
      const { createRenderGraph } = await import('/page/render-graph.ts')
      const { createHiZPyramid } = await import('/page/hiz-cull.ts')
      const { addOverlayCulling } = await import('/games/voxels-world/places/sf/main/frame-overlays.ts')
      const { createPostOverlayFx } = await import('/games/voxels-world/places/sf/main/frame-post-fx.ts')
      const size = [256, 128], format = 'rgba16float'
      const view = { eye: [8, 32, 32], forward: [1, 0, 0], up: [0, 1, 0], right: [0, 0, 1], tanHalf: 0.6 }
      const run = async (gpu, unculled) => {
        globalThis.unculled = unculled
        const { device } = gpu
        device.pushErrorScope('validation')
        const world = new World(device, { grid: [8, 4, 4], levels: 1, poolWords: 4096, workers: 0 })
        world.update(view.eye)
        const level = world.levels[0]
        level.state.fill(3)
        level.show(level.slot(1, 0, 0), 0x80000008, 64)
        world.update(view.eye)
        const march = await marcher(device, format, world, false, true, size,
          { gtao: true, taaMeta: true, gi: false, sparseVis: false, splitRefl: false })
        march.maps = false
        march.light([0.45, 0.72, -0.52], 1, 0, 1)
        const to = offscreen(gpu, size, format)
        const smoke = await puffs(device, format)
        const random = Math.random
        try {
          Math.random = () => 0.5
          smoke.glint([28, 32, 32], 3)
        } finally { Math.random = random }
        smoke.step(1 / 60)
        const mask = device.createTexture({ size, format: 'r8unorm', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const reactive = mask.createView()
        let written = false
        const taa = { reactiveTarget: () => reactive, setFrameReactive: value => { written = value } }
        const overlay = createRenderGraph(device, { cullUnused: 'explicit' })
        const pyramid = createHiZPyramid(device)
        await pyramid.warm()
        const none = () => null
        const fx = createPostOverlayFx({
          device, sceneFormat: format, march, phone: false, query: new URLSearchParams('contact=0'), off: new Set(),
          getFalling: none, getSmoke: () => smoke, getCombat: none, getFroxelFog: none, getRacing: none,
          getPlayHooks: none, getClock: none, getTaaPass: () => taa,
        }, overlay, () => {})
        const drawOverlay = encoder => {
          // Controlled dead work. SF normally skips declaration when neither indirect draw is active.
          addOverlayCulling(overlay, to, pyramid, null, null)
          overlay.execute(encoder)
          fx.record({ encoder, to, view, taaActive: true, qualityTier: 'min', seconds: 1, dt: 1 / 60 }, {})
        }
        const pixels = size[0] * size[1]
        const buffer = device.createBuffer({ size: pixels * 17, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const frames = []
        globalThis.plans = []
        for (const [index, resetHistory] of [true, false, true].entries()) {
          const encoder = device.createCommandEncoder()
          march.draw(encoder, to, view, SHADOWS, 1, undefined, undefined, undefined, { resetHistory, gtaoFrame: index })
          encoder.copyTextureToBuffer({ texture: to.texture }, { buffer, bytesPerRow: size[0] * 8 }, size)
          drawOverlay(encoder)
          encoder.copyTextureToBuffer({ texture: to.texture }, { buffer, offset: pixels * 8, bytesPerRow: size[0] * 8 }, size)
          encoder.copyTextureToBuffer({ texture: mask }, { buffer, offset: pixels * 16, bytesPerRow: size[0] }, size)
          device.queue.submit([encoder.finish()])
          await buffer.mapAsync(GPUMapMode.READ)
          const bytes = new Uint8Array(buffer.getMappedRange().slice(0))
          buffer.unmap()
          if (!written || !bytes.subarray(pixels * 16).some(Boolean) ||
              !bytes.subarray(0, pixels * 8).some((v, i) => v !== bytes[pixels * 8 + i])) throw new Error('empty overlay')
          const digest = await crypto.subtle.digest('SHA-256', bytes)
          frames.push(new Uint8Array(digest).toHex())
        }
        const pick = await march.pick(view)
        const plans = globalThis.plans
        globalThis.plans = null
        const dispatches = pyramid.lastDispatchCount
        const paced = await pace(gpu, to, encoder => {
          march.draw(encoder, to, view, SHADOWS, 1)
          drawOverlay(encoder)
        }, 40)
        const marchMs = await passTime(gpu, to, (enc, target, timing) => march.draw(enc, target, view, SHADOWS, 1, timing))
        const validation = await device.popErrorScope()
        if (validation || gpu.faults.length) throw new Error(validation?.message ?? gpu.faults.join())
        pyramid.destroy(); buffer.destroy(); mask.destroy()
        fx.destroy(); overlay.destroy(); smoke.destroy()
        march.destroy(); to.destroy(); world.destroy()
        return { frames, pick, plans, marchMs, paced, dispatches }
      }
      const gpu = await openGpu()
      const before = await run(gpu, true)
      const after = await run(gpu, false)
      gpu.device.destroy()
      const loss = await gpu.device.lost
      const replacement = await openGpu()
      const recovered = await run(replacement, false)
      replacement.device.destroy()
      return { before, after, recovered, loss: loss.reason, adapter: gpu.adapter.info.architecture }
    })
    console.log(JSON.stringify(results))
    for (const key of ['before', 'after', 'recovered']) {
      const { frames, pick, plans } = results[key]
      kit.check(frames.length === 3 && frames.join() === results.before.frames.join() && pick?.material === 8 && pick.t === 56,
        `${key} matches HDR scene + SF overlay + reactive mask SHA-256 across initial, history and reset frames, pick hit material 8`)
      const before = key === 'before'
      const frame = [[['march-gtao', 'march-shade'], 65536], [before ? ['hiz-build'] : [], 0], [['post-puffs'], 0]]
      // A pick traces outside the graph and draws no shading pass (#1877).
      const expected = [...frame, ...frame, ...frame]
      kit.check(JSON.stringify(plans) === JSON.stringify(expected) && (before ? results[key].dispatches > 0 : results[key].dispatches === 0),
        `${key} expected pass lists and transient peaks, unused Hi-Z dispatches=${results[key].dispatches}`)
    }
    kit.check(results.loss === 'destroyed', 'replacement rendered after confirmed device loss')
    await kit.finish('render-graph GPU')
  } catch (e) {
    console.error(e)
    await kit.finish('render-graph GPU', 1, 'failed')
  }
}
