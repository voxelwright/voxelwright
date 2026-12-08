// What a frame asks of the GPU, counted (#957): `play-gate.mjs --census`.
//
// The gate's verdict says a frame is late and `--ablate` says what leaving a part out saves, but neither says how much
// work a part hands the GPU's process: how many passes, draw calls, vertices, bind-group and buffer changes, and how
// many separate `queue.writeBuffer` calls with how many bytes. Each of those is a command the browser carries to its
// GPU process and that process turns into the driver's own, one at a time on one thread, whatever the picture's size:
// a frame of thousands of them costs the same at half the resolution. This counts them where the page makes them, by
// the pass's label and the buffer's label (their numbers folded to `#`, so `far 104_136/1` and `far 105_133/1` are one
// row), over the same frames the gate judges.
//
// Counting only: one map lookup and an add per call, no clock. It is still a wrapper on every draw call, so a claim
// that play is smooth cites a run without it.

/** Runs in the page before its own code (`context.addInitScript`). Counts while the gate's window is open (`__play.on`). */
export function censusScript() {
  const g = globalThis
  const C = (g.__census = { passes: {}, writes: {}, made: {}, submits: 0, copies: 0 })
  const on = () => g.__play?.on === true
  const fold = (label) => String(label || '(no label)').replace(/\d+/g, '#').slice(0, 64)
  const passOf = new WeakMap()
  const wrap = (proto, name, around) => {
    const made = proto?.[name]
    if (typeof made !== 'function') return
    proto[name] = function () { return around(this, arguments, made) }
  }
  // The GPU's own time in each pass, where the device times passes (`timestamp-query`): a pass the page does not time
  // itself is given a query at its start and its end, resolved when its encoder finishes and read back after the
  // submit. On a tile-based GPU (Apple's) a pass's vertex work and the next pass's may run together, so these are a
  // pass's share of the GPU and need not add up to the frame; they say which pass to look at.
  // (A page makes more than one device: its boot probe's and its own. A query set is its device's, so each encoder
  // is timed with its own device's.)
  wrap(g.GPUAdapter?.prototype, 'requestDevice', (self, args, made) => {
    const asked = args[0] ?? {}
    const features = [...(asked.requiredFeatures ?? [])]
    if (self.features?.has('timestamp-query') && !features.includes('timestamp-query')) features.push('timestamp-query')
    return made.call(self, { ...asked, requiredFeatures: features })
  })
  const PASSES = 96, deviceOf = new WeakMap(), pools = new WeakMap(), timedOf = new WeakMap()
  wrap(g.GPUDevice?.prototype, 'createCommandEncoder', (self, args, made) => {
    const encoder = made.apply(self, args)
    if (self.features?.has('timestamp-query')) deviceOf.set(encoder, self)
    return encoder
  })
  const timerOf = (encoder) => {
    let t = timedOf.get(encoder)
    const device = deviceOf.get(encoder)
    if (t || !device) return t
    let pool = pools.get(device)
    if (!pool) pools.set(device, pool = [])
    t = pool.pop() ?? {
      pool,
      set: device.createQuerySet({ label: 'census', type: 'timestamp', count: PASSES * 2 }),
      resolve: device.createBuffer({ label: 'census-resolve', size: PASSES * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
      read: device.createBuffer({ label: 'census-read', size: PASSES * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
      rows: [],
    }
    t.rows.length = 0
    timedOf.set(encoder, t)
    return t
  }
  for (const [kind, name] of [['render', 'beginRenderPass'], ['compute', 'beginComputePass']]) {
    wrap(g.GPUCommandEncoder?.prototype, name, (self, args, made) => {
      if (!on()) return made.apply(self, args)
      const row = (C.passes[`${kind} ${fold(args[0]?.label)}`] ??= { n: 0, draws: 0, indirect: 0, verts: 0, binds: 0, pipelines: 0, buffers: 0, other: 0, gpuNs: 0, timed: 0, own: 0 })
      row.n++
      let descriptor = args[0]
      if (descriptor?.timestampWrites) row.own++
      else {
        const t = timerOf(self)
        if (t && t.rows.length < PASSES) {
          const i = t.rows.length
          t.rows.push(row)
          descriptor = { ...descriptor, timestampWrites: { querySet: t.set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } }
        }
      }
      const pass = made.call(self, descriptor)
      passOf.set(pass, row)
      return pass
    })
  }
  wrap(g.GPUCommandEncoder?.prototype, 'finish', (self, args, made) => {
    const t = timedOf.get(self)
    if (t?.rows.length) {
      self.resolveQuerySet(t.set, 0, t.rows.length * 2, t.resolve, 0)
      self.copyBufferToBuffer(t.resolve, 0, t.read, 0, t.rows.length * 16)
    }
    const buffer = made.apply(self, args)
    if (t) { timedOf.delete(self); if (t.rows.length) timedOf.set(buffer, t); else t.pool.push(t) }
    return buffer
  })
  const readTimes = (t) => {
    const rows = t.rows.slice()
    t.read.mapAsync(GPUMapMode.READ, 0, rows.length * 16).then(() => {
      const ns = new BigInt64Array(t.read.getMappedRange(0, rows.length * 16))
      for (let i = 0; i < rows.length; i++) {
        const took = Number(ns[i * 2 + 1] - ns[i * 2])
        // (A pass the GPU ran nothing in reads zero or backwards: left out.)
        if (took > 0 && took < 1e9) { rows[i].gpuNs += took; rows[i].timed++ }
      }
      t.read.unmap()
      t.pool.push(t)
    }).catch(() => {})
  }
  const counted = (proto, names, field, also) => {
    for (const name of names) {
      wrap(proto, name, (self, args, made) => {
        const row = passOf.get(self)
        if (row) { row[field]++; if (also) also(row, args) }
        return made.apply(self, args)
      })
    }
  }
  const R = g.GPURenderPassEncoder?.prototype, K = g.GPUComputePassEncoder?.prototype
  // Vertices run: a draw's count times its instances (an indirect draw's are on the GPU and are counted as a draw only).
  counted(R, ['draw', 'drawIndexed'], 'draws', (row, args) => { row.verts += (args[0] ?? 0) * (args[1] ?? 1) })
  counted(R, ['drawIndirect', 'drawIndexedIndirect'], 'draws', (row) => { row.indirect++ })
  counted(K, ['dispatchWorkgroups', 'dispatchWorkgroupsIndirect'], 'draws')
  for (const proto of [R, K]) {
    counted(proto, ['setBindGroup'], 'binds')
    counted(proto, ['setPipeline'], 'pipelines')
  }
  counted(R, ['setVertexBuffer', 'setIndexBuffer'], 'buffers')
  counted(R, ['setViewport', 'setScissorRect', 'setStencilReference', 'setBlendConstant', 'executeBundles'], 'other')
  // A separate write to a buffer or a texture: how many a frame and how many bytes, by what is written.
  const bytesOf = (data, dataOffset, size) => {
    const each = data?.BYTES_PER_ELEMENT ?? 1
    return size !== undefined ? size * each : Math.max(0, (data?.byteLength ?? 0) - (dataOffset ?? 0) * each)
  }
  wrap(g.GPUQueue?.prototype, 'writeBuffer', (self, args, made) => {
    if (on()) { const row = (C.writes[fold(args[0]?.label)] ??= { n: 0, bytes: 0 }); row.n++; row.bytes += bytesOf(args[2], args[3], args[4]) }
    return made.apply(self, args)
  })
  wrap(g.GPUQueue?.prototype, 'writeTexture', (self, args, made) => {
    if (on()) { const row = (C.writes[`texture ${fold(args[0]?.texture?.label)}`] ??= { n: 0, bytes: 0 }); row.n++; row.bytes += args[1]?.byteLength ?? 0 }
    return made.apply(self, args)
  })
  wrap(g.GPUQueue?.prototype, 'submit', (self, args, made) => {
    if (on()) C.submits++
    const out = made.apply(self, args)
    for (const buffer of args[0] ?? []) { const t = timedOf.get(buffer); if (t) { timedOf.delete(buffer); readTimes(t) } }
    return out
  })
  // Things made while frames pass (a bind group or a buffer a frame is a command and a driver object a frame).
  for (const name of ['createBindGroup', 'createBuffer', 'createTexture']) {
    wrap(g.GPUDevice?.prototype, name, (self, args, made) => {
      if (on() && !String(args[0]?.label).startsWith('census')) { const key = `${name} ${fold(args[0]?.label)}`; C.made[key] = (C.made[key] ?? 0) + 1 }
      return made.apply(self, args)
    })
  }
  for (const name of ['copyBufferToBuffer', 'copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer', 'resolveQuerySet']) {
    // (The census's own resolve and read-back copy are not the page's.)
    wrap(g.GPUCommandEncoder?.prototype, name, (self, args, made) => { if (on() && args[0]?.label !== 'census' && args[0]?.label !== 'census-resolve') C.copies++; return made.apply(self, args) })
  }
}

const r1 = (n) => Math.round(n * 10) / 10

/**
 * The census as a frame's averages. `commands` is every call counted (a pass's begin and end, its draws and state
 * changes, the writes, the copies, the things made): what the GPU's process works through a frame.
 */
export function summarizeCensus(census, frames) {
  const f = Math.max(1, frames)
  const passes = Object.entries(census?.passes ?? {}).map(([name, p]) => ({
    name, aFrame: r1(p.n / f), draws: r1(p.draws / f), indirect: r1(p.indirect / f), verts: Math.round(p.verts / f),
    binds: r1(p.binds / f), pipelines: r1(p.pipelines / f), buffers: r1(p.buffers / f),
    commands: r1((p.n * 2 + p.draws + p.binds + p.pipelines + p.buffers + p.other) / f),
    // The GPU's time in it a frame: its mean where timed, times how often it runs a frame. null: the page times it itself, or nothing does.
    gpuMs: p.timed ? Math.round((p.gpuNs / p.timed / 1e6) * (p.n / f) * 100) / 100 : null, own: (p.own ?? 0) > 0,
  })).sort((a, b) => b.commands - a.commands)
  const writes = Object.entries(census?.writes ?? {}).map(([name, w]) => ({ name, aFrame: r1(w.n / f), bytes: Math.round(w.bytes / f) })).sort((a, b) => b.aFrame - a.aFrame)
  const made = Object.entries(census?.made ?? {}).map(([name, n]) => ({ name, aFrame: r1(n / f) })).filter((m) => m.aFrame >= 0.1).sort((a, b) => b.aFrame - a.aFrame)
  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0)
  const totals = {
    passes: r1(sum(passes, 'aFrame')), draws: r1(sum(passes, 'draws')), verts: Math.round(sum(passes, 'verts')), binds: r1(sum(passes, 'binds')),
    writes: r1(sum(writes, 'aFrame')), writeBytes: Math.round(sum(writes, 'bytes')), made: r1(sum(made, 'aFrame')),
    submits: r1((census?.submits ?? 0) / f), copies: r1((census?.copies ?? 0) / f),
  }
  totals.gpuMs = Math.round(passes.reduce((n, p) => n + (p.gpuMs ?? 0), 0) * 100) / 100
  totals.commands = Math.round(sum(passes, 'commands') + totals.writes + totals.made + totals.submits + totals.copies)
  return { frames, totals, passes, writes, made }
}

/** The census in lines: the totals, then the passes and the writes that are most of them. */
export function sayCensus(s, { top = 14 } = {}) {
  const t = s.totals
  const lines = [`  what a frame asks of the GPU (over ${s.frames} frames): ${t.commands} commands · ${t.passes} passes · ${t.draws} draws · ${t.verts.toLocaleString('en-US')} vertices · ${t.binds} bind-group sets · ${t.writes} buffer and texture writes (${t.writeBytes.toLocaleString('en-US')} bytes) · ${t.made} things made · ${t.submits} submits`]
  const timed = s.passes.filter((p) => p.gpuMs !== null).sort((a, b) => b.gpuMs - a.gpuMs)
  if (timed.length) {
    lines.push(`    the GPU's time in the passes the page does not time itself, ms a frame (${t.gpuMs} in all; passes may overlap on a tile-based GPU):`)
    lines.push(`      ${timed.slice(0, 24).map((p) => `${p.name} ${p.gpuMs}`).join(' · ')}`)
    const own = s.passes.filter((p) => p.own).map((p) => p.name)
    if (own.length) lines.push(`      timed by the page itself (its GPU clock): ${own.join(', ')}`)
  }
  lines.push('    passes, by commands a frame:')
  for (const p of s.passes.slice(0, top)) lines.push(`      ${p.name}: ${p.commands} commands (${p.aFrame} a frame · ${p.draws} draws${p.indirect ? `, ${p.indirect} indirect` : ''} · ${p.verts.toLocaleString('en-US')} vertices · ${p.binds} bind groups · ${p.pipelines} pipelines · ${p.buffers} vertex/index buffers)`)
  if (s.passes.length > top) lines.push(`      and ${s.passes.length - top} more passes, ${r1(s.passes.slice(top).reduce((n, p) => n + p.commands, 0))} commands`)
  lines.push('    writes, by calls a frame:')
  for (const w of s.writes.slice(0, top)) lines.push(`      ${w.name}: ${w.aFrame} calls, ${w.bytes.toLocaleString('en-US')} bytes`)
  if (s.writes.length > top) lines.push(`      and ${s.writes.length - top} more, ${r1(s.writes.slice(top).reduce((n, w) => n + w.aFrame, 0))} calls`)
  if (s.made.length) lines.push(`    made while frames pass: ${s.made.slice(0, 8).map((m) => `${m.name} ${m.aFrame}`).join(' · ')}`)
  return lines.join('\n')
}

// Run alone, it checks itself: stand-in GPU classes counted through the same wrappers the page gets.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let failed = 0
  const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }
  const g = globalThis
  class Pass { draw() {} drawIndexed() {} drawIndirect() {} setBindGroup() {} setPipeline() {} setVertexBuffer() {} setIndexBuffer() {} setViewport() {} end() {} }
  class Compute { dispatchWorkgroups() {} setBindGroup() {} setPipeline() {} end() {} }
  g.GPURenderPassEncoder = Pass; g.GPUComputePassEncoder = Compute
  g.GPUCommandEncoder = class { beginRenderPass() { return new Pass() } beginComputePass() { return new Compute() } copyTextureToTexture() {} }
  g.GPUQueue = class { writeBuffer() {} writeTexture() {} submit() {} }
  g.GPUDevice = class { createBindGroup() { return {} } createBuffer() { return {} } createTexture() { return {} } }
  g.__play = { on: false }
  censusScript()
  const enc = new g.GPUCommandEncoder(), queue = new g.GPUQueue(), device = new g.GPUDevice()
  const frame = () => {
    const far = enc.beginRenderPass({ label: 'far' })
    far.setPipeline(); far.setBindGroup(0)
    for (let i = 0; i < 3; i++) { far.setBindGroup(1); far.setVertexBuffer(0); far.draw(4, 1000) }
    far.drawIndirect()
    far.end()
    const beam = enc.beginComputePass({ label: 'march-beam' })
    beam.setPipeline(); beam.setBindGroup(0); beam.dispatchWorkgroups(8, 8); beam.end()
    enc.copyTextureToTexture()
    queue.writeBuffer({ label: 'far 104_136/1' }, 0, new Uint32Array(100), 0, 50)
    queue.writeBuffer({ label: 'far 105_133/1' }, 0, new Uint8Array(64))
    queue.writeTexture({ texture: { label: 'sheet' } }, new Uint8Array(400))
    device.createBindGroup({ label: 'tile 7' })
    queue.submit([])
  }
  frame() // before the window: not counted
  g.__play.on = true
  frame(); frame()
  g.__play.on = false
  frame()
  const s = summarizeCensus(g.__census, 2)
  const far = s.passes.find((p) => p.name === 'render far'), beam = s.passes.find((p) => p.name === 'compute march-beam')
  check(far?.aFrame === 1 && far.draws === 4 && far.indirect === 1 && far.verts === 12000, `a pass's draws and vertices a frame, an indirect draw counted as a draw only (${JSON.stringify(far)})`)
  check(far?.binds === 4 && far.pipelines === 1 && far.buffers === 3 && far.commands === 14, `its state changes, and its commands with its begin and end (${far?.commands})`)
  check(beam?.draws === 1 && beam.commands === 5, `a compute pass's dispatches (${JSON.stringify(beam)})`)
  const tiles = s.writes.find((w) => w.name === 'far #_#/#')
  check(tiles?.aFrame === 2 && tiles.bytes === 264, `writes by label with the numbers folded, and their bytes: 50 elements of 4 and 64 of 1 (${JSON.stringify(tiles)})`)
  check(s.writes.find((w) => w.name === 'texture sheet')?.bytes === 400, 'a texture write is a write')
  check(s.made[0]?.name === 'createBindGroup tile #' && s.made[0].aFrame === 1, 'a thing made a frame is said')
  check(s.totals.commands === 14 + 5 + 3 + 1 + 1 + 1 && s.totals.submits === 1 && s.totals.copies === 1, `the frame's commands are all of them (${s.totals.commands})`)
  check(/2 frames/.test(sayCensus(s)) && /render far: 14 commands/.test(sayCensus(s)), 'and it is said in words')
  console.log(failed ? `play-census: ${failed} FAILED` : 'play-census: ok')
  process.exit(failed ? 1 : 0)
}
