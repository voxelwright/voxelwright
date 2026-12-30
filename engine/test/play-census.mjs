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

// Read by play-gate even without --census. The map can put hundreds of
// characters of unrelated labels before the loader's failure message.
export function bootFailure(doc = document) {
  const { failed, failReason } = doc.documentElement.dataset
  if (failed !== '1') return null
  return (failReason || doc.body.innerText).trim().replace(/\s+/g, ' ').slice(0, 300)
}

// Report linear memory separately from the GPU reservation. The world
// worker is also a tile consumer, so never add it twice to a worker sum.
export function worldStorage() {
  const w = globalThis.engine?.world
  if (!w?.poolBuffer || !Number.isFinite(w.stats?.poolUsed)) return null
  const { poolUsed, ready, wanted, full, crashed } = w.stats
  return {
    usedBytes: poolUsed * 4, capacityBytes: w.poolBuffer.size,
    mainWasmBytes: globalThis.engine.coreMem?.()?.wasmBytes ?? 0,
    receiverWasmBytes: w.paged?.stats?.shadowWasmBytes ?? 0,
    worldWorkerWasmBytes: w.paged?.stats?.workerWasmBytes ?? 0,
    ready, wanted, full, crashed,
  }
}

/** Through the end of drawing. The separate present measurement is nested in draw. */
export function frameLapTotals(names, laps) {
  const out = []
  for (let at = 0; at < laps.length; at += names.length) {
    let total = 0
    for (let i = 0; i < names.length; i++) if (names[i] !== 'present') total += laps[at + i]
    out.push(total)
  }
  return out
}

/**
 * Runs in the page before its own code (`context.addInitScript`). Counts while the gate's window is open (`__play.on`);
 * with `{ count: false }` it only holds the probes, so a pass keeps the descriptor the page gave it (no timestamps).
 */
export function censusScript(options) {
  const g = globalThis
  const C = (g.__census = { passes: {}, writes: {}, made: {}, submits: 0, copies: 0, frameNs: 0, framesTimed: 0, incomplete: 0, overlapped: 0, reordered: 0 })
  const counting = options?.count !== false
  const on = () => counting && g.__play?.on === true
  const fold = (label) => String(label || '(no label)').replace(/\d+/g, '#').slice(0, 64)
  const wrap = (proto, name, around) => {
    const made = proto?.[name]
    if (typeof made !== 'function') return
    proto[name] = function () { return around(this, arguments, made) }
  }
  // A pass with no label is named by where the page begins it (`at glow.js:1348`), so twelve of them are twelve rows.
  const begunAt = () => {
    // (The first line of the stack that is the page's own file: the wrappers above it are this script's.)
    for (const line of String(new Error().stack).split('\n')) {
      const m = /https?:\/\/[^/]+\/(?:[^\s)]*\/)?([\w.-]+\.(?:js|ts|mjs)):(\d+):\d+\)?\s*$/.exec(line)
      if (m) return `at ${m[1]}:${m[2]}`
    }
    return '(no label)'
  }
  const nameOf = (descriptor) => (descriptor?.label ? fold(descriptor.label) : begunAt())
  const passOf = new WeakMap()
  // What a view is a view of: its size in pixels (at its mip level) and a number that tells one view from another.
  const viewOf = new WeakMap()
  let views = 0
  wrap(g.GPUTexture?.prototype, 'createView', (self, args, made) => {
    const view = made.apply(self, args)
    const mip = args[0]?.baseMipLevel ?? 0
    viewOf.set(view, { id: ++views, w: Math.max(1, self.width >> mip), h: Math.max(1, self.height >> mip) })
    return view
  })
  // The probes (`engine.off` names the gate's `--ablate` sets, read here so that any pass can be probed with no code of
  // its own in the page): `frag:<pass>` cuts the pass's drawing to one pixel (its vertices and commands stay, its
  // fragments go), `nodraw:<pass>` leaves its draws and dispatches out (its targets are still loaded and stored),
  // `clear:<pass>` clears what it would load and `nostore:<pass>` discards what it would store. The last two break the
  // picture: they are for timing a load or a store, never for looking at.
  const scissored = new WeakSet(), muted = new WeakSet(), againOf = new WeakMap()
  wrap(g.GPURenderPassEncoder?.prototype, 'end', (self, args, made) => {
    const out = made.apply(self, args)
    const again = againOf.get(self)
    if (again) for (let i = 0; i < again.n; i++) again.begin.call(again.encoder, again.descriptor).end()
    return out
  })
  const probed = (descriptor, name, off) => {
    if (!off.has(`clear:${name}`) && !off.has(`nostore:${name}`)) return descriptor
    const clear = off.has(`clear:${name}`), nostore = off.has(`nostore:${name}`)
    const d = { ...descriptor }
    d.colorAttachments = Array.from(descriptor.colorAttachments ?? [], (a) => a && { ...a, ...(clear ? { loadOp: 'clear' } : {}), ...(nostore ? { storeOp: 'discard' } : {}) })
    const z = descriptor.depthStencilAttachment
    if (z) d.depthStencilAttachment = { ...z, ...(clear && z.depthLoadOp ? { depthLoadOp: 'clear', depthClearValue: z.depthClearValue ?? 1 } : {}), ...(nostore && z.depthStoreOp ? { depthStoreOp: 'discard' } : {}) }
    return d
  }
  let lastTargets = ''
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
  const PASSES = options?.capacity ?? 192, deviceOf = new WeakMap(), pools = new WeakMap(), timedOf = new WeakMap()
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
  // The page has already spent queries on whole frames. Follow its slots through the
  // separate resolve encoder to the mapped buffer. Other clocks may span nested passes,
  // so never use their pairs here. No extra readback or waiting on the page thread.
  const frameRows = new WeakMap()
  const recordTimes = (rows, buffer, whole = false) => {
    const ns = new BigUint64Array(buffer)
    let last = 0n, sum = 0, valid = 0, ordered = true
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i], start = ns[i * 2], end = ns[i * 2 + 1]
      if (!row || !start || !end) continue
      const took = Number(end - start)
      // Rounding can give short passes identical start and end. Discarding them biases the mean.
      if (took >= 0 && took < 1e9) {
        row.gpuNs += took; row.timed++
        if (start < last) ordered = false
        last = end; sum += took; valid++
      }
    }
    if (!whole) return
    if (valid !== rows.length) { C.incomplete++; return }
    // Query slots follow encoding order. A predicted blast can be submitted before
    // previously encoded ground trails. Only sort on inversion, then check every pair.
    if (!ordered) {
      const order = rows.map((_, i) => 2 * i).sort((a, b) => Number(ns[a] - ns[b]) || Number(ns[a + 1] - ns[b + 1]))
      if (order.some((at, i) => i > 0 && ns[at] < ns[order[i - 1] + 1])) { C.overlapped++; return }
      C.reordered++
    }
    C.frameNs += sum; C.framesTimed++
  }
  wrap(g.GPUCommandEncoder?.prototype, 'resolveQuerySet', (self, args, made) => {
    const rows = frameRows.get(args[0])
    if (rows) {
      frameRows.delete(args[0])
      frameRows.set(args[3], rows)
    }
    return made.apply(self, args)
  })
  wrap(g.GPUCommandEncoder?.prototype, 'copyBufferToBuffer', (self, args, made) => {
    const rows = frameRows.get(args[0])
    if (rows) {
      frameRows.delete(args[0])
      frameRows.set(args[2], rows)
    }
    return made.apply(self, args)
  })
  wrap(g.GPUBuffer?.prototype, 'getMappedRange', (self, args, made) => {
    const bytes = made.apply(self, args), rows = frameRows.get(self)
    if (rows) {
      frameRows.delete(self)
      recordTimes(rows, bytes, true)
    }
    return bytes
  })
  for (const [kind, name] of [['render', 'beginRenderPass'], ['compute', 'beginComputePass']]) {
    wrap(g.GPUCommandEncoder?.prototype, name, (self, args, made) => {
      const off = g.engine?.off
      let probing = false
      if (off && off.size > 0) for (const name of off) if (name.includes(':')) { probing = true; break }
      if (!on() && !probing) return made.apply(self, args)
      let descriptor = args[0]
      const label = nameOf(descriptor)
      if (probing && kind === 'render') descriptor = probed(descriptor, label, off)
      let row = null
      if (on()) {
        row = (C.passes[`${kind} ${label}`] ??= { n: 0, draws: 0, indirect: 0, verts: 0, binds: 0, pipelines: 0, buffers: 0, other: 0, gpuNs: 0, timed: 0, own: 0, attach: 0, loads: 0, loadPx: 0, clears: 0, clearPx: 0, stores: 0, storePx: 0, w: 0, h: 0, viewPx: 0, viewN: 0, follows: 0, groups: 0 })
        row.n++
        if (kind === 'render') {
          // Its targets: how many it loads, clears and stores, and how many pixels each of those is (the whole
          // attachment: a load or a store has no viewport). `follows`: the pass before it drew into the very same ones.
          let targets = ''
          const count = (view, load, store) => {
            const t = viewOf.get(view)
            const px = t ? t.w * t.h : 0
            targets += `${t?.id ?? '?'},`
            row.attach++
            if (load === 'load') { row.loads++; row.loadPx += px } else if (load) { row.clears++; row.clearPx += px }
            if (store === 'store') { row.stores++; row.storePx += px }
            if (t && px >= row.w * row.h) { row.w = t.w; row.h = t.h }
          }
          for (const a of descriptor?.colorAttachments ?? []) if (a) count(a.view, a.loadOp, a.storeOp)
          const z = descriptor?.depthStencilAttachment
          if (z) count(z.view, z.depthLoadOp ?? z.stencilLoadOp, z.depthStoreOp ?? z.stencilStoreOp)
          if (targets && targets === lastTargets) row.follows++
          lastTargets = targets
        } else lastTargets = ''
        const stamps = descriptor?.timestampWrites
        if (stamps?.querySet?.label === 'frame-cost') {
          const slot = stamps.beginningOfPassWriteIndex / 2
          let rows = frameRows.get(stamps.querySet)
          if (!rows || slot === 0) frameRows.set(stamps.querySet, (rows = []))
          rows[slot] = row
        } else if (stamps) row.own++
        else {
          const t = timerOf(self)
          if (t && t.rows.length >= PASSES) row.overflow = (row.overflow ?? 0) + 1
          else if (t) {
            const i = t.rows.length
            t.rows.push(row)
            descriptor = { ...descriptor, timestampWrites: { querySet: t.set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } }
          }
        }
      }
      const pass = made.call(self, descriptor)
      if (row) passOf.set(pass, row)
      if (probing) {
        if (off.has(`nodraw:${label}`)) muted.add(pass)
        if (kind === 'render' && off.has(`frag:${label}`)) { pass.setScissorRect(0, 0, 1, 1); scissored.add(pass) }
        // `again8:<pass>`: after it ends, eight more passes on its attachments that load them, draw nothing and store
        // them: what a pass costs for being a pass (a split of one pass in two is one of these).
        if (kind === 'render') for (const name of off) {
          const m = /^again(\d+):(.*)$/.exec(name)
          if (m && m[2] === label) {
            const d = { colorAttachments: Array.from(descriptor.colorAttachments ?? [], (a) => a && { view: a.view, loadOp: 'load', storeOp: 'store' }) }
            const z = descriptor.depthStencilAttachment
            if (z && !z.depthReadOnly) d.depthStencilAttachment = { view: z.view, depthLoadOp: 'load', depthStoreOp: 'store' }
            againOf.set(pass, { encoder: self, descriptor: d, n: Number(m[1]), begin: made })
          }
        }
      }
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
      recordTimes(rows, t.read.getMappedRange(0, rows.length * 16))
      t.read.unmap()
      t.pool.push(t)
    }).catch(() => {})
  }
  const counted = (proto, names, field, also, held) => {
    for (const name of names) {
      wrap(proto, name, (self, args, made) => {
        const row = passOf.get(self)
        if (row) { row[field]++; if (also) also(row, args) }
        if (held?.has(self)) return undefined
        return made.apply(self, args)
      })
    }
  }
  const R = g.GPURenderPassEncoder?.prototype, K = g.GPUComputePassEncoder?.prototype
  // Vertices run: a draw's count times its instances (an indirect draw's are on the GPU and are counted as a draw only).
  counted(R, ['draw', 'drawIndexed'], 'draws', (row, args) => { row.verts += (args[0] ?? 0) * (args[1] ?? 1) }, muted)
  counted(R, ['drawIndirect', 'drawIndexedIndirect'], 'draws', (row) => { row.indirect++ }, muted)
  counted(K, ['dispatchWorkgroups'], 'draws', (row, args) => { row.groups += (args[0] ?? 0) * (args[1] ?? 1) * (args[2] ?? 1) }, muted)
  counted(K, ['dispatchWorkgroupsIndirect'], 'draws', (row) => { row.indirect++ }, muted)
  for (const proto of [R, K]) {
    counted(proto, ['setBindGroup'], 'binds')
    counted(proto, ['setPipeline'], 'pipelines')
  }
  counted(R, ['setVertexBuffer', 'setIndexBuffer'], 'buffers')
  // (The pixels a pass is set to draw into: its viewport, where it sets one.)
  counted(R, ['setViewport'], 'other', (row, args) => { row.viewPx += (args[2] ?? 0) * (args[3] ?? 0); row.viewN++ })
  counted(R, ['setScissorRect'], 'other', undefined, scissored)
  counted(R, ['setStencilReference', 'setBlendConstant', 'executeBundles'], 'other')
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

const r1 = (n) => Math.round(n * 10) / 10, r2 = (n) => Math.round(n * 100) / 100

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
    samples: p.timed, attempts: p.n, owned: p.own, overflow: p.overflow ?? 0,
    // Its targets (a render pass): the largest one's size, how many attachments a frame it loads, clears and stores and
    // how many megapixels each of those is, the viewport it sets (megapixels, a pass's mean; null: none set, so all of
    // the target), and how often a frame it follows a pass that drew into the very same attachments.
    target: p.w ? [p.w, p.h] : null, loads: r1((p.loads ?? 0) / f), clears: r1((p.clears ?? 0) / f), stores: r1((p.stores ?? 0) / f),
    loadMp: r2((p.loadPx ?? 0) / f / 1e6), clearMp: r2((p.clearPx ?? 0) / f / 1e6), storeMp: r2((p.storePx ?? 0) / f / 1e6),
    viewMp: p.viewN ? r2(p.viewPx / p.viewN / 1e6) : null, follows: r1((p.follows ?? 0) / f),
    // A compute pass: the workgroups it dispatches a frame.
    groups: Math.round((p.groups ?? 0) / f),
  })).sort((a, b) => b.commands - a.commands)
  const writes = Object.entries(census?.writes ?? {}).map(([name, w]) => ({ name, aFrame: r1(w.n / f), bytes: Math.round(w.bytes / f) })).sort((a, b) => b.aFrame - a.aFrame)
  const made = Object.entries(census?.made ?? {}).map(([name, n]) => ({ name, aFrame: r1(n / f) })).filter((m) => m.aFrame >= 0.1).sort((a, b) => b.aFrame - a.aFrame)
  const sum = (rows, key) => rows.reduce((n, r) => n + r[key], 0)
  const totals = {
    passes: r1(sum(passes, 'aFrame')), draws: r1(sum(passes, 'draws')), verts: Math.round(sum(passes, 'verts')), binds: r1(sum(passes, 'binds')),
    writes: r1(sum(writes, 'aFrame')), writeBytes: Math.round(sum(writes, 'bytes')), made: r1(sum(made, 'aFrame')),
    submits: r1((census?.submits ?? 0) / f), copies: r1((census?.copies ?? 0) / f),
  }
  totals.samples = sum(passes, 'samples')
  totals.attempts = sum(passes, 'attempts')
  totals.owned = sum(passes, 'owned')
  totals.overflow = sum(passes, 'overflow')
  // Only the page's complete, ordered query sets supply a total. Per-label means may have different denominators.
  totals.framesTimed = census?.framesTimed ?? 0
  totals.incomplete = census?.incomplete ?? 0
  totals.overlapped = census?.overlapped ?? 0
  totals.reordered = census?.reordered ?? 0
  totals.gpuMs = totals.framesTimed ? r2(census.frameNs / totals.framesTimed / 1e6) : null
  // What the frame's render passes load, clear and store: attachments, and megapixels of them. On a tile-based GPU
  // (Apple's, a phone's) each is a copy between memory and the tiles, paid whatever is drawn.
  totals.loads = r1(sum(passes, 'loads')); totals.clears = r1(sum(passes, 'clears')); totals.stores = r1(sum(passes, 'stores'))
  totals.loadMp = r2(sum(passes, 'loadMp')); totals.clearMp = r2(sum(passes, 'clearMp')); totals.storeMp = r2(sum(passes, 'storeMp'))
  totals.follows = r1(sum(passes, 'follows'))
  totals.commands = Math.round(sum(passes, 'commands') + totals.writes + totals.made + totals.submits + totals.copies)
  const variants = Object.entries(census?.variants ?? {}).map(([json, count]) => ({ count, ...JSON.parse(json) }))
  return { frames, totals, passes, writes, made, variants }
}

/** The census in lines: the totals, then the passes and the writes that are most of them. */
export function sayCensus(s, { top = 14 } = {}) {
  const t = s.totals
  const lines = [`  what a frame asks of the GPU (over ${s.frames} frames): ${t.commands} commands · ${t.passes} passes · ${t.draws} draws · ${t.verts.toLocaleString('en-US')} vertices · ${t.binds} bind-group sets · ${t.writes} buffer and texture writes (${t.writeBytes.toLocaleString('en-US')} bytes) · ${t.made} things made · ${t.submits} submits`]
  const timed = s.passes.filter((p) => p.gpuMs !== null).sort((a, b) => b.gpuMs - a.gpuMs)
  if (timed.length) {
    lines.push(`    pass timings in ms per frame (${t.samples}/${t.attempts} samples, ${t.owned} other clock, ${t.overflow} overflow, spans may overlap):`)
    lines.push(`      ${timed.slice(0, 24).map((p) => `${p.name} ${p.gpuMs}`).join(' · ')}`)
    const own = s.passes.filter((p) => p.own).map((p) => p.name)
    if (own.length) lines.push(`      timed by the page itself (its GPU clock): ${own.join(', ')}`)
  }
  const drawn = s.passes.filter((p) => p.target).sort((a, b) => b.loadMp + b.storeMp + b.clearMp - (a.loadMp + a.storeMp + a.clearMp))
  if (drawn.length) {
    lines.push(`    what the render passes load and store, a frame: ${t.loads} attachments loaded (${t.loadMp} megapixels) · ${t.clears} cleared (${t.clearMp}) · ${t.stores} stored (${t.storeMp}) · ${t.follows} passes follow one on the same attachments`)
    for (const p of drawn.slice(0, top + 10)) lines.push(`      ${p.name}: ${p.aFrame} a frame on ${p.target[0]}x${p.target[1]}${p.viewMp === null ? '' : `, drawn at ${p.viewMp} MP`} · loads ${p.loads} (${p.loadMp} MP) · clears ${p.clears} (${p.clearMp} MP) · stores ${p.stores} (${p.storeMp} MP)${p.follows ? ` · follows its like ${p.follows}` : ''}`)
  }
  const dispatched = s.passes.filter((p) => p.groups > 0).sort((a, b) => b.groups - a.groups)
  if (dispatched.length) lines.push(`    compute, by workgroups a frame: ${dispatched.slice(0, 16).map((p) => `${p.name.replace(/^compute /, '')} ${p.groups.toLocaleString('en-US')}`).join(' · ')}`)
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
  check(frameLapTotals(['street', 'draw', 'present'], [2, 7, 1, 3, 10, 4]).join() === '9,13',
    'owner CPU totals count the present interval inside drawing just once')
  const dataset = { failed: '1', failReason: 'boot shaders incomplete (6/32)' }
  const doc = { documentElement: { dataset }, body: { innerText: 'Map labels' } }
  check(bootFailure(doc) === dataset.failReason, 'the boot failure takes precedence over map labels')
  dataset.failed = '0'
  check(bootFailure(doc) === null, 'a completed retry ignores the old failure')
  check(bootFailure({ documentElement: { dataset: { failed: '1' } }, body: { innerText: '  missing\n  tiles ' } }) === 'missing tiles',
    'a loader without a reason still reports its visible message')
  check(worldStorage() === null, 'a page without a world has no pool sample')
  const world = { poolBuffer: { size: 65536 }, stats: { poolUsed: 1024, ready: 7, wanted: 1, full: 0, crashed: 0 } }
  g.engine = { world, coreMem: () => ({ wasmBytes: 262144 }) }
  const standard = worldStorage()
  check(standard.usedBytes === 4096 && standard.capacityBytes === 65536 && standard.receiverWasmBytes === 0,
    'a tree pool counts words in use separately from reserved bytes')
  world.paged = { stats: { shadowWasmBytes: 0, workerWasmBytes: 131072 } }
  const paged = worldStorage()
  check(paged.usedBytes === standard.usedBytes && paged.receiverWasmBytes === 0 && paged.wanted === 1
    && paged.mainWasmBytes === 262144 && paged.worldWorkerWasmBytes === 131072,
    'main and worker Wasm are separate from the GPU pool and missing slots remain visible')
  delete g.engine
  // (The stand-ins keep what they were asked: every pass begun with its descriptor, its draws and its scissors.)
  const begun = []
  class Pass { constructor(d) { this.d = d; this.drawn = 0; this.scissors = []; begun.push(this) } draw() { this.drawn++ } drawIndexed() { this.drawn++ } drawIndirect() { this.drawn++ } setBindGroup() {} setPipeline() {} setVertexBuffer() {} setIndexBuffer() {} setViewport() {} setScissorRect(...r) { this.scissors.push(r) } end() {} }
  class Compute { dispatchWorkgroups() {} setBindGroup() {} setPipeline() {} end() {} }
  g.GPURenderPassEncoder = Pass; g.GPUComputePassEncoder = Compute
  g.GPUCommandEncoder = class { beginRenderPass(d) { return new Pass(d) } beginComputePass() { return new Compute() } copyTextureToTexture() {} resolveQuerySet() {} copyBufferToBuffer() {} }
  g.GPUBuffer = class { getMappedRange() { return this.bytes } }
  g.GPUTexture = class { constructor(width, height) { this.width = width; this.height = height } createView() { return {} } }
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
  // Whole-frame queries span more than one encoder. A 0 ns interval between two
  // valid, rounded timestamps counts, unlike an unwritten pair of zeros.
  const set = { label: 'frame-cost' }, resolved = {}, read = new g.GPUBuffer()
  const readback = new g.GPUCommandEncoder()
  g.__play.on = true
  for (let i = 0; i < 130; i++) enc.beginComputePass({ label: 'smoke', timestampWrites: { querySet: set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } }).end()
  readback.resolveQuerySet(set, 0, 260, resolved, 0)
  readback.copyBufferToBuffer(resolved, 0, read, 0, 2080)
  g.__play.on = false
  const words = BigUint64Array.from({ length: 260 }, (_, i) => 100000n * BigInt(i + 1))
  words[1] = words[0]
  words[2] = words[3] = 0n
  read.bytes = words.buffer
  read.getMappedRange()
  read.getMappedRange()
  const smoke = summarizeCensus(g.__census, 1).passes.find((p) => p.name === 'compute smoke')
  check(smoke?.samples === 129 && smoke.attempts === 130 && smoke.gpuMs === 12.9,
    'the census reads complete frame-cost slots once across encoders, including valid zero durations')
  check(g.__census.incomplete === 1 && !g.__census.framesTimed, 'no frame total from missing pairs')
  for (const stamps of [
    [1n, 1000001n, 5n, 2000001n],
    [1n, 1000001n, 1000001n, 2000001n],
    [1000001n, 2000001n, 1n, 1000001n],
    [5n, 2000001n, 1n, 1000001n],
  ]) {
    g.__play.on = true
    for (let i = 0; i < 2; i++) enc.beginComputePass({ label: 'march', timestampWrites: { querySet: set, beginningOfPassWriteIndex: i * 2, endOfPassWriteIndex: i * 2 + 1 } }).end()
    readback.resolveQuerySet(set, 0, 4, resolved, 0)
    readback.copyBufferToBuffer(resolved, 0, read, 0, 32)
    read.bytes = new BigUint64Array(stamps).buffer
    read.getMappedRange()
    g.__play.on = false
  }
  const whole = summarizeCensus(g.__census, 5).totals
  check(whole.framesTimed === 2 && whole.overlapped === 2 && whole.reordered === 1 && whole.gpuMs === 2,
    'only disjoint complete frames contribute a total, even with query slots in reverse execution order')
  // A render pass's targets: what it loads, clears and stores, in attachments and megapixels of the whole attachment,
  // the viewport it sets, and whether it follows a pass on the very same attachments.
  const colour = new g.GPUTexture(1280, 720).createView(), velocity = new g.GPUTexture(1280, 720).createView(), depth = new g.GPUTexture(1280, 720).createView()
  const small = new g.GPUTexture(320, 180).createView({ baseMipLevel: 1 })
  const scene = () => ({ label: 'overlay', colorAttachments: [{ view: colour, loadOp: 'load', storeOp: 'store' }, { view: velocity, loadOp: 'clear', storeOp: 'store' }], depthStencilAttachment: { view: depth, depthLoadOp: 'load', depthStoreOp: 'discard' } })
  const targets = () => {
    const a = enc.beginRenderPass(scene()); a.setViewport(0, 0, 640, 360, 0, 1); a.setScissorRect(0, 0, 640, 360); a.draw(3); a.end()
    const b = enc.beginRenderPass(scene()); b.draw(3); b.end()
    const c = enc.beginRenderPass({ label: 'bloom', colorAttachments: [{ view: small, loadOp: 'clear', storeOp: 'store' }] }); c.draw(3); c.end()
    return [a, b, c]
  }
  g.__census.passes = {}
  g.__play.on = true
  targets()
  g.__play.on = false
  const t = summarizeCensus(g.__census, 1), overlay = t.passes.find((p) => p.name === 'render overlay'), bloom = t.passes.find((p) => p.name === 'render bloom')
  check(overlay?.loads === 4 && overlay.clears === 2 && overlay.stores === 4 && overlay.loadMp === 3.69 && overlay.storeMp === 3.69 && overlay.clearMp === 1.84, `a pass's loads, clears and stores, and their megapixels (${JSON.stringify({ loads: overlay?.loads, clears: overlay?.clears, stores: overlay?.stores, loadMp: overlay?.loadMp, clearMp: overlay?.clearMp, storeMp: overlay?.storeMp })})`)
  check(overlay?.target?.join('x') === '1280x720' && overlay.viewMp === 0.23 && overlay.follows === 1, `its target's size, the viewport it draws at, and that it follows a pass on the same attachments (${overlay?.target}, ${overlay?.viewMp}, ${overlay?.follows})`)
  check(bloom?.target?.join('x') === '160x90' && bloom.viewMp === null && bloom.follows === 0, `a view of a mip level is that level's size, and no viewport is said as none (${bloom?.target})`)
  check(t.totals.loads === 4 && t.totals.stores === 5 && t.totals.follows === 1 && /4 attachments loaded \(3\.69 megapixels\)/.test(sayCensus(t)), `the frame's loads and stores are totalled and said (${t.totals.loads}, ${t.totals.stores})`)
  // The probes (`engine.off` names): a pass's fragments cut to a pixel, its draws left out, its loads cleared, its
  // stores discarded, and empty passes after it. They work whether or not the census is counting.
  g.engine = { off: new Set(['shade']) }
  let [a] = targets()
  check(a.drawn === 1 && a.scissors.length === 1 && a.d.colorAttachments[0].loadOp === 'load', 'a name that is not a probe changes no pass')
  g.engine.off = new Set(['frag:overlay'])
  ;[a] = targets()
  check(a.scissors.length === 1 && a.scissors[0].join() === '0,0,1,1' && a.drawn === 1, `frag: the pass draws into one pixel and the page's own scissor is held off (${JSON.stringify(a.scissors)})`)
  g.engine.off = new Set(['nodraw:overlay'])
  let c
  ;[a, , c] = targets()
  check(a.drawn === 0 && c.drawn === 1, 'nodraw: its draws are left out, and another pass keeps its own')
  g.engine.off = new Set(['clear:overlay', 'nostore:overlay'])
  ;[a] = targets()
  check(a.d.colorAttachments[0].loadOp === 'clear' && a.d.colorAttachments[0].storeOp === 'discard' && a.d.depthStencilAttachment.depthLoadOp === 'clear' && a.d.depthStencilAttachment.depthClearValue === 1, 'clear and nostore: what it loads is cleared and what it stores is discarded, depth too')
  g.engine.off = new Set(['again3:bloom'])
  const before = begun.length
  targets()
  const extra = begun.slice(before).filter((p) => !p.d.label)
  check(begun.length - before === 6 && extra.length === 3 && extra.every((p) => p.d.colorAttachments[0].view === small && p.d.colorAttachments[0].loadOp === 'load' && p.drawn === 0), `again3: three empty passes on its attachments after it (${begun.length - before} begun)`)
  console.log(failed ? `play-census: ${failed} FAILED` : 'play-census: ok')
  process.exit(failed ? 1 : 0)
}
