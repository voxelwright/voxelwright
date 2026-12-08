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
  for (const [kind, name] of [['render', 'beginRenderPass'], ['compute', 'beginComputePass']]) {
    wrap(g.GPUCommandEncoder?.prototype, name, (self, args, made) => {
      const pass = made.apply(self, args)
      if (on()) {
        const row = (C.passes[`${kind} ${fold(args[0]?.label)}`] ??= { n: 0, draws: 0, indirect: 0, verts: 0, binds: 0, pipelines: 0, buffers: 0, other: 0 })
        row.n++
        passOf.set(pass, row)
      }
      return pass
    })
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
  wrap(g.GPUQueue?.prototype, 'submit', (self, args, made) => { if (on()) C.submits++; return made.apply(self, args) })
  // Things made while frames pass (a bind group or a buffer a frame is a command and a driver object a frame).
  for (const name of ['createBindGroup', 'createBuffer', 'createTexture']) {
    wrap(g.GPUDevice?.prototype, name, (self, args, made) => {
      if (on()) { const key = `${name} ${fold(args[0]?.label)}`; C.made[key] = (C.made[key] ?? 0) + 1 }
      return made.apply(self, args)
    })
  }
  for (const name of ['copyBufferToBuffer', 'copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer', 'resolveQuerySet']) {
    wrap(g.GPUCommandEncoder?.prototype, name, (self, args, made) => { if (on()) C.copies++; return made.apply(self, args) })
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
  })).sort((a, b) => b.commands - a.commands)
  const writes = Object.entries(census?.writes ?? {}).map(([name, w]) => ({ name, aFrame: r1(w.n / f), bytes: Math.round(w.bytes / f) })).sort((a, b) => b.aFrame - a.aFrame)
  const made = Object.entries(census?.made ?? {}).map(([name, n]) => ({ name, aFrame: r1(n / f) })).filter((m) => m.aFrame >= 0.1).sort((a, b) => b.aFrame - a.aFrame)
  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0)
  const totals = {
    passes: r1(sum(passes, 'aFrame')), draws: r1(sum(passes, 'draws')), verts: Math.round(sum(passes, 'verts')), binds: r1(sum(passes, 'binds')),
    writes: r1(sum(writes, 'aFrame')), writeBytes: Math.round(sum(writes, 'bytes')), made: r1(sum(made, 'aFrame')),
    submits: r1((census?.submits ?? 0) / f), copies: r1((census?.copies ?? 0) / f),
  }
  totals.commands = Math.round(sum(passes, 'commands') + totals.writes + totals.made + totals.submits + totals.copies)
  return { frames, totals, passes, writes, made }
}

/** The census in lines: the totals, then the passes and the writes that are most of them. */
export function sayCensus(s, { top = 14 } = {}) {
  const t = s.totals
  const lines = [`  what a frame asks of the GPU (over ${s.frames} frames): ${t.commands} commands · ${t.passes} passes · ${t.draws} draws · ${t.verts.toLocaleString('en-US')} vertices · ${t.binds} bind-group sets · ${t.writes} buffer and texture writes (${t.writeBytes.toLocaleString('en-US')} bytes) · ${t.made} things made · ${t.submits} submits`]
  lines.push('    passes, by commands a frame:')
  for (const p of s.passes.slice(0, top)) lines.push(`      ${p.name}: ${p.commands} commands (${p.aFrame} a frame · ${p.draws} draws${p.indirect ? `, ${p.indirect} indirect` : ''} · ${p.verts.toLocaleString('en-US')} vertices · ${p.binds} bind groups · ${p.pipelines} pipelines · ${p.buffers} vertex/index buffers)`)
  if (s.passes.length > top) lines.push(`      and ${s.passes.length - top} more passes, ${r1(s.passes.slice(top).reduce((n, p) => n + p.commands, 0))} commands`)
  lines.push('    writes, by calls a frame:')
  for (const w of s.writes.slice(0, top)) lines.push(`      ${w.name}: ${w.aFrame} calls, ${w.bytes.toLocaleString('en-US')} bytes`)
  if (s.writes.length > top) lines.push(`      and ${s.writes.length - top} more, ${r1(s.writes.slice(top).reduce((n, w) => n + w.aFrame, 0))} calls`)
  if (s.made.length) lines.push(`    made while frames pass: ${s.made.slice(0, 8).map((m) => `${m.name} ${m.aFrame}`).join(' · ')}`)
  return lines.join('\n')
}
