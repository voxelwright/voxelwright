// Shared Node / page functions are installed by value in a fresh browser context.
import { crc32, deflateSync } from 'node:zlib'

export function abba(pairs) {
  if (!Number.isInteger(pairs) || pairs < 2 || pairs % 2) throw Error('iters must be an even number of pairs >= 2')
  return Array.from({ length: pairs * 2 }, (_, i) => ['base', 'cand', 'cand', 'base'][i % 4])
}

export function pairedStats(ms) {
  const order = abba(ms.length / 2)
  const base = [], cand = []
  ms.forEach((value, i) => {
    if (!Number.isFinite(value) || value < 0) throw Error('Invalid GPU timestamp interval')
    if (order[i] === 'base') base.push(value)
    else cand.push(value)
  })
  const saved = base.map((v, i) => v - cand[i])
  const median = values => {
    const sorted = values.toSorted((a, b) => a - b), mid = sorted.length / 2
    return (sorted[mid - 1] + sorted[mid]) / 2
  }
  return { pairs: saved.length, baseMs: median(base), candMs: median(cand), medianSavedMs: median(saved),
    minSavedMs: Math.min(...saved), maxSavedMs: Math.max(...saved), samplesMs: ms }
}

export function replaceWGSL(source, edits) {
  for (const edit of edits) {
    if (!Array.isArray(edit) || edit.length !== 2 || !edit.every(s => typeof s === 'string') || !edit[0]) throw Error('Expected [nonempty WGSL, replacement]')
    const [from, to] = edit
    if (!source.includes(from)) throw Error('Missing WGSL text: ' + from.slice(0, 100))
    if (from === to) throw Error('Unchanged WGSL replacement')
    source = source.replaceAll(from, () => to)
  }
  return source
}

export function matrixFor(preset, passes) {
  const keys = {
    'vis-lobes': ['FAR_MODEL', 'MIRRORS', 'USE_FOLIAGE_WARP', 'PANES_LATER', 'FAR_LATER'],
    'shade-flags': ['USE_GI', 'USE_GTAO', 'USE_CLUSTER_LIGHTS', 'USE_BRICK_SURFACE', 'USE_LAYERED_ASPHALT', 'USE_VOL_CLOUDS'],
  }[preset]
  if (!Array.isArray(keys)) throw Error('Unknown preset ' + preset)
  const enabled = keys.filter(k => passes.some(p => p.pipelines.some(pipe => pipe.constants[k])))
  if (!enabled.length) throw Error('No enabled flags for ' + preset + ' on the selected passes')
  return [{ name: 'unchanged' }, ...enabled.map(k => ({ name: 'no-' + k, constants: { [k]: 0 } }))]
}

export function validateMatrix(variants) {
  if (!Array.isArray(variants) || !variants.length) throw Error('Expected a nonempty variant array')
  const names = new Set()
  for (const v of variants) {
    if (typeof v?.name !== 'string' || !v.name.trim() || names.has(v.name)) throw Error('Expected unique variant names')
    names.add(v.name)
    for (const k of Object.keys(v)) if (!['name', 'replace', 'wgsl', 'constants'].includes(k)) throw Error('Unknown edit ' + k)
    if (v.wgsl !== undefined && typeof v.wgsl !== 'string') throw Error('Expected WGSL text')
    if (v.replace !== undefined && !Array.isArray(v.replace)) throw Error('Expected replacement pairs')
    if (v.constants !== undefined && (!v.constants || typeof v.constants !== 'object' || Array.isArray(v.constants) ||
      !Object.values(v.constants).every(Number.isFinite))) throw Error('Expected numeric constants')
  }
  return variants
}

// One frozen frame owns the handles. Mutations run serially so that snapshots,
// timestamps and validation scopes can never overlap another variant.
export async function runMatrix(variants, measure) {
  const rows = []
  for (const variant of validateMatrix(variants)) {
    try { rows.push(await measure(variant)) }
    catch (err) { throw Error(variant.name + ' — ' + err.message, { cause: err }) }
  }
  return rows.sort((a, b) => b.medianSavedMs - a.medianSavedMs)
}

export function pixelFormat(format) {
  if (format === 'rg11b10ufloat') return { channels: 3, bytes: 4, color: true }
  if (format === 'rgb10a2unorm') return { channels: 4, bytes: 4, color: true }
  const match = /^(rgba|bgra|rg|r|depth)(8|16|32)(float|uint|sint|unorm)(-srgb)?$/.exec(format)
  if (!match) throw Error('Unsupported readback format ' + format)
  const [, order, bits, type] = match
  const channels = order === 'depth' ? 1 : order.length
  const prefix = type === 'float' ? 'Float' : type === 'sint' ? 'Int' : 'Uint'
  return { channels, bytes: channels * bits / 8, array: globalThis[prefix + bits + 'Array'],
    color: channels === 4 && (type === 'unorm' || format === 'rgba16float'), bgra: order === 'bgra' }
}

// Approximate CIE76 under D65. Treat 8-bit colour as display sRGB, HDR as linear
// with a Reinhard shoulder. Exactness always compares the original bits, including -0.
export function comparePixels(format, before, after, width, preview = false) {
  const { channels, bytes, array, color, bgra } = pixelFormat(format)
  const raw = value => ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value)
  before = raw(before)
  after = raw(after)
  const totalPixels = before.byteLength / bytes, height = totalPixels / width
  if (after.byteLength !== before.byteLength || !Number.isInteger(width) || !Number.isInteger(height) || !(height > 0 && width > 0)) throw Error('Mismatched readback dimensions')
  function values(buf) {
    if (array) return new array(buf.buffer, buf.byteOffset, buf.byteLength / array.BYTES_PER_ELEMENT)
    // Packed scene colour. R/G have a 6-bit mantissa, B has 5. All use 5 exponent bits.
    const words = new Uint32Array(buf.buffer, buf.byteOffset, totalPixels)
    const result = new Float32Array(totalPixels * channels)
    function uf(bits, m) {
      const e = bits >> m, fraction = (bits & ((1 << m) - 1)) / (1 << m)
      if (e === 31) return fraction ? NaN : Infinity
      return e ? (1 + fraction) * 2 ** (e - 15) : fraction * 2 ** -14
    }
    for (let p = 0; p < totalPixels; p++) {
      const w = words[p]
      if (channels === 3) {
        result[3*p] = uf(w & 2047, 6)
        result[3*p+1] = uf((w >>> 11) & 2047, 6)
        result[3*p+2] = uf(w >>> 22, 5)
      } else {
        for (let c = 0; c < 3; c++) result[4*p+c] = (w >>> (10*c) & 1023) / 1023
        result[4*p+3] = (w >>> 30) / 3
      }
    }
    return result
  }
  const a = values(before), b = values(after)
  const deltas = color && new Float32Array(totalPixels)
  const rgb = preview && new Uint8ClampedArray(totalPixels * 9)
  const linear = v => {
    if (!Number.isFinite(v)) return 1
    if (format === 'rgb10a2unorm') return v
    if (format === 'rgba16float' || format === 'rg11b10ufloat') return Math.max(0, v) / (1 + Math.max(0, v))
    v /= 255
    return v < 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  const f = t => t > 216 / 24389 ? Math.cbrt(t) : (841 / 108) * t + 4 / 29
  function lab(data, i) {
    const r = linear(data[i + (bgra ? 2 : 0)]), g = linear(data[i + 1]), blue = linear(data[i + (bgra ? 0 : 2)])
    const x = f((0.4124*r + 0.3576*g + 0.1805*blue) / 0.95047)
    const y = f(0.2126*r + 0.7152*g + 0.0722*blue)
    const z = f((0.0193*r + 0.1192*g + 0.9505*blue) / 1.08883)
    return [116*y - 16, 500*(x-y), 200*(y-z)]
  }
  let differingPixels = 0, maxChannelDiff = 0, sum = 0, nonFiniteDiffs = 0
  for (let p = 0; p < totalPixels; p++) {
    let changed = false
    for (let j = p * bytes; j < (p + 1) * bytes; j++) if (before[j] !== after[j]) { changed = true; break }
    const i = p * channels
    if (changed) {
      differingPixels++
      for (let k = i; k < i + channels; k++) {
        const d = Math.abs(a[k] - b[k])
        if (Number.isFinite(d)) { sum += d; maxChannelDiff = Math.max(maxChannelDiff, d) }
        else if (!Object.is(a[k], b[k])) nonFiniteDiffs++
      }
      if (color) {
        const l = lab(a, i), r = lab(b, i)
        deltas[p] = Math.hypot(l[0]-r[0], l[1]-r[1], l[2]-r[2])
      }
    }
    if (preview) {
      const pos = (Math.floor(p / width) * width * 3 + p % width) * 3
      for (let c = 0; c < 3; c++) {
        const k = i + (bgra ? 2-c : c) % channels
        const display = v => color ? 255 * linear(v) ** (1 / 2.2) : Math.abs(v) % 256
        rgb[pos+c] = display(a[k])
        rgb[pos+width*3+c] = display(b[k])
        rgb[pos+width*6+c] = changed ? (c === 0 ? Math.max(32, (deltas?.[p] ?? 32) * 16) : 0) : 0
      }
    }
  }
  const metrics = { format, width, height, totalPixels, differingPixels, bitExact: !differingPixels,
    maxChannelDiff: nonFiniteDiffs ? null : maxChannelDiff, nonFiniteDiffs }
  if (color) {
    deltas.sort()
    Object.assign(metrics, { meanAbsDiff: nonFiniteDiffs ? null : sum / a.length, p99DeltaE: deltas[Math.ceil(totalPixels * 0.99)-1], maxDeltaE: deltas.at(-1) })
  }
  return { metrics, rgb }
}

export function encodePNG(width, height, rgb) {
  if (rgb.length !== width * height * 3) throw Error('Bad RGB dimensions')
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    return Buffer.concat([u32(data.length), body, u32(crc32(body))])
  }
  const stride = width * 3, rows = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) rows.set(rgb.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.concat([u32(width), u32(height), Buffer.from([8, 2, 0, 0, 0])])),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}

// Capture only while armed. Weak maps keep normal streaming and pipeline retirement intact.
// Descriptors are dictionaries containing opaque GPU handles, which structuredClone rejects.
function installLab() {
  if (!globalThis.GPUDevice) return
  const B = GPUBufferUsage, T = GPUTextureUsage
  const descriptors = new WeakMap(), views = new WeakMap(), tapes = new WeakMap()
  const originalSubmit = GPUQueue.prototype.submit, destroy = GPUBuffer.prototype.destroy
  let armed, frozen, device, sequence, selected, outputs, restores
  function copy(value) {
    if (Array.isArray(value)) return value.map(copy)
    if (ArrayBuffer.isView(value)) return value.slice()
    if (value && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copy(v)]))
    return value
  }
  function wrap(proto, key, make) {
    const original = proto[key]
    if (original) proto[key] = make(original)
  }
  wrap(GPUAdapter.prototype, 'requestDevice', original => function (desc = {}) {
    const requiredFeatures = new Set(desc.requiredFeatures)
    if (this.features.has('timestamp-query')) requiredFeatures.add('timestamp-query')
    return original.call(this, { ...desc, requiredFeatures: [...requiredFeatures] })
  })
  const proto = GPUDevice.prototype
  for (const name of ['ShaderModule', 'ComputePipeline', 'RenderPipeline', 'ComputePipelineAsync', 'RenderPipelineAsync', 'BindGroup', 'BindGroupLayout']) {
    wrap(proto, 'create' + name, original => function (desc) {
      const d = copy(desc)
      const remember = obj => { descriptors.set(obj, d); return obj }
      const result = original.call(this, desc)
      return name.endsWith('Async') ? result.then(remember) : remember(result)
    })
  }
  wrap(proto, 'createBuffer', original => function (d) {
    return original.call(this, d.usage & B.STORAGE ? { ...d, usage: d.usage | B.COPY_SRC | B.COPY_DST } : d)
  })
  wrap(proto, 'createTexture', original => function (d) {
    const writable = d.usage & (T.STORAGE_BINDING | T.RENDER_ATTACHMENT) && (d.sampleCount ?? 1) === 1
    return original.call(this, writable ? { ...d, usage: d.usage | T.COPY_SRC | T.COPY_DST } : d)
  })
  wrap(GPUTexture.prototype, 'createView', original => function (...args) {
    const view = original.apply(this, args)
    views.set(view, this)
    return view
  })

  const encoderMethods = ['copyBufferToBuffer', 'copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer', 'resolveQuerySet']
  const passMethods = ['setPipeline', 'setBindGroup', 'setVertexBuffer', 'setIndexBuffer', 'setViewport', 'setScissorRect',
    'setBlendConstant', 'setStencilReference', 'draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect',
    'dispatchWorkgroups', 'dispatchWorkgroupsIndirect', 'executeBundles', 'beginOcclusionQuery', 'endOcclusionQuery']
  function record(object, methods, calls) {
    for (const key of methods) wrap(object, key, original => function (...args) {
      calls.push({ key, args: copy(args) })
      return original.apply(this, args)
    })
  }
  wrap(proto, 'createCommandEncoder', original => function (...args) {
    const enc = original.apply(this, args)
    if (!armed) return enc
    const commands = [], thisDevice = this
    record(enc, encoderMethods, commands)
    for (const key of ['beginComputePass', 'beginRenderPass']) wrap(enc, key, begin => function (desc = {}) {
      const pass = begin.call(this, desc), calls = []
      commands.push({ key, desc: copy(desc), label: desc.label ?? '', calls })
      record(pass, passMethods, calls)
      return pass
    })
    wrap(enc, 'finish', finish => function (...args) {
      const buf = finish.apply(this, args)
      tapes.set(buf, { device: thisDevice, commands })
      return buf
    })
    return enc
  })

  function targets(pass) {
    const result = new Set()
    const add = view => { if (view) result.add(views.get(view) ?? view) }
    for (const a of pass.desc.colorAttachments ?? []) if (a) add(a.resolveTarget ?? a.view)
    add(pass.desc.depthStencilAttachment?.view)
    for (const { key, args } of pass.calls) {
      if (key !== 'setBindGroup' || !args[1]) continue
      const group = descriptors.get(args[1]), layout = descriptors.get(group?.layout)
      for (const b of layout?.entries ?? []) {
        if (b.buffer?.type !== 'storage' && !(b.storageTexture && b.storageTexture.access !== 'read-only')) continue
        const resource = group.entries.find(e => e.binding === b.binding).resource
        add(resource.buffer ?? resource)
      }
    }
    return [...result]
  }
  const pipelineList = pass => [...new Set(pass.calls.filter(c => c.key === 'setPipeline').map(c => c.args[0]))]
  function summary(p) {
    const pipelines = pipelineList(p).map(pipe => {
      const d = descriptors.get(pipe)
      const stages = [d.compute, d.vertex, d.fragment].filter(Boolean)
      return { label: pipe.label, shaders: [...new Set(stages.map(s => s.module.label))], entries: stages.map(s => s.entryPoint),
        constants: Object.assign({}, ...stages.map(s => s.constants)) }
    })
    return { label: p.label, pipelines, draws: p.calls.filter(c => c.key.startsWith('draw')).length,
      dispatches: p.calls.filter(c => c.key.startsWith('dispatch')).length,
      outputs: targets(p).map(t => ({ label: t.label, format: t.format ?? (t instanceof GPUBuffer ? 'buffer' : 'canvas') })) }
  }
  function encode(enc, cmd, swaps, timestampWrites) {
    if (!cmd.calls) return enc[cmd.key](...cmd.args)
    const pass = enc[cmd.key]({ ...cmd.desc, timestampWrites })
    for (const { key, args } of cmd.calls) {
      if (key === 'setPipeline' && swaps?.has(args[0])) pass.setPipeline(swaps.get(args[0]))
      else pass[key](...args)
    }
    pass.end()
  }
  // Preserve every write destination, including indirect argument counters and loadOp:load.
  // Keep the shader's original handles and layouts. Restore copies are outside timestamps.
  function snapshot(enc, resource) {
    if (resource instanceof GPUBuffer) {
      const size = resource.size, saved = device.createBuffer({ size, usage: B.COPY_SRC | B.COPY_DST })
      enc.copyBufferToBuffer(resource, 0, saved, 0, size)
      return e => e.copyBufferToBuffer(saved, 0, resource, 0, size)
    }
    const { width, height, depthOrArrayLayers, format, sampleCount, mipLevelCount, dimension } = resource
    if (sampleCount !== 1 || mipLevelCount !== 1 || depthOrArrayLayers !== 1 || dimension !== '2d') throw Error('Expected single-sample 2D output: ' + resource.label)
    pixelFormat(format)
    const size = [width, height]
    const saved = device.createTexture({ size, format, usage: T.COPY_SRC | T.COPY_DST })
    enc.copyTextureToTexture({ texture: resource }, { texture: saved }, size)
    return e => e.copyTextureToTexture({ texture: saved }, { texture: resource }, size)
  }
  const submit = enc => originalSubmit.call(device.queue, [enc.finish()])
  function freeze(commands, matches) {
    const first = commands.indexOf(matches[0])
    sequence = commands.slice(first, commands.indexOf(matches.at(-1)) + 1)
    // Repeated labels (e.g. march-vis-walls) have intervening producers.
    // Replay those unchanged, without charging them to the measured group.
    selected = new Set(matches)
    const allPasses = sequence.filter(c => c.calls)
    if (sequence.some(c => !c.calls && !['copyBufferToBuffer', 'clearBuffer'].includes(c.key))) throw Error('Unsupported copy between passes, select a narrower group')
    if (!device.features.has('timestamp-query')) throw Error('Adapter lacks timestamp-query')
    for (const p of allPasses) for (const c of p.calls) {
      if (c.key === 'executeBundles' || (c.key === 'setBindGroup' && c.args[1] && !descriptors.has(descriptors.get(c.args[1])?.layout))) {
        throw Error('Replay needs explicit bind group layouts and unbundled draws: ' + p.label)
      }
    }
    outputs = [...new Set(matches.flatMap(targets))]
    if (!outputs.length) throw Error('No writable targets for selected pass')
    const writes = new Set(allPasses.flatMap(targets))
    for (const c of sequence) if (!c.calls) {
      const dest = c.key === 'clearBuffer' ? c.args[0] : c.args[1] instanceof GPUBuffer ? c.args[1] : c.args[2]
      writes.add(dest)
    }
    const enc = device.createCommandEncoder()
    for (const cmd of commands.slice(0, first)) encode(enc, cmd)
    restores = [...writes].map(resource => snapshot(enc, resource))
    submit(enc)
  }

  // Hold the live queue exactly at the target boundary. Suppress late engine uploads,
  // retirement and frame callbacks while Playwright drives the isolated replay.
  for (const key of ['writeBuffer', 'writeTexture', 'copyExternalImageToTexture']) wrap(GPUQueue.prototype, key, original => function (...args) {
    if (!frozen || this !== device.queue) return original.apply(this, args)
  })
  for (const type of [GPUTexture, GPUBuffer]) wrap(type.prototype, 'destroy', original => function () {
    if (!frozen) original.call(this)
  })
  const raf = requestAnimationFrame.bind(window)
  window.requestAnimationFrame = fn => raf(t => { if (!frozen) fn(t) })
  GPUQueue.prototype.submit = function (buffers) {
    if (frozen && this === device.queue) return
    if (!armed) return originalSubmit.call(this, buffers)
    const batch = [...buffers], entries = batch.map(b => tapes.get(b))
    const commands = entries.flatMap(t => t?.commands ?? []), passes = commands.filter(c => c.calls)
    const { label, resolve, reject } = armed
    if (!label) {
      armed.list.push(...passes.map(summary))
      return originalSubmit.call(this, batch)
    }
    const matches = passes.filter(p => label.endsWith('*') ? p.label.startsWith(label.slice(0, -1)) :
      p.label === label || (label === 'march-vis' && p.label.startsWith('march-vis-')))
    if (!matches.length) return originalSubmit.call(this, batch)
    armed = null
    frozen = true
    device = entries.find(Boolean).device
    try {
      if (entries.some(t => !t)) throw Error('Incomplete command buffer capture')
      checked(() => freeze(commands, matches)).then(() => resolve(matches.map(summary)), reject)
    } catch (err) { reject(err) }
  }
  async function checked(work) {
    device.pushErrorScope('validation')
    try { return await work() }
    finally {
      const error = await device.popErrorScope()
      if (error) throw Error(error.message)
    }
  }
  function capture(label) {
    return new Promise((resolve, reject) => {
      const limit = setTimeout(() => reject(Error('No matching submitted pass: ' + label + ' (try list)')), 15000)
      const list = []
      armed = { label, list, resolve: value => { clearTimeout(limit); resolve(value) }, reject }
      if (!label) {
        const finish = () => {
          if (list.some(p => p.label === 'march-shade')) { armed.resolve(list); armed = null }
          else { list.length = 0; raf(finish) }
        }
        raf(finish)
      }
    })
  }

  async function compile({ wgsl, replace = [], constants = {} }) {
    const { createComputePipelineAsync, createRenderPipelineAsync } = await import('/page/pipeline-registry.js')
    const swaps = new Map(), modules = new Map(), used = new Set()
    const pipelines = new Set([...selected].flatMap(pipelineList))
    for (const pipe of pipelines) {
      const d = { ...descriptors.get(pipe) }
      const primary = d.compute ?? d.fragment ?? d.vertex
      let changed = false
      for (const stage of ['compute', 'vertex', 'fragment']) {
        const s = d[stage]
        if (!s) continue
        const src = descriptors.get(s.module)
        const next = { ...s, constants: { ...s.constants } }
        if ((wgsl !== undefined || replace.length) && s.module === primary.module) {
          if (!modules.has(s.module)) {
            const code = replaceWGSL(wgsl ?? src.code, replace)
            const mod = device.createShaderModule({ ...src, code })
            const info = await mod.getCompilationInfo()
            const errors = info.messages.filter(m => m.type === 'error')
            if (errors.length) throw Error(errors.map(m => m.lineNum + ':' + m.linePos + ' ' + m.message).join('\n'))
            modules.set(s.module, mod)
          }
          next.module = modules.get(s.module)
          changed = true
        }
        for (const [k, value] of Object.entries(constants)) {
          if (!/^\w+$/.test(k) || !Number.isFinite(value)) throw Error('Invalid pipeline constant ' + k)
          if (!(k in next.constants) && (s !== primary || !new RegExp('\\boverride\\s+' + k + '\\b').test(descriptors.get(next.module).code))) continue
          used.add(k)
          next.constants[k] = value
          changed = true
        }
        d[stage] = next
      }
      if (changed) {
        const candidate = d.compute ? createComputePipelineAsync(device, d, { warmPhase: 'studio' }) : createRenderPipelineAsync(device, d, { warmPhase: 'studio' })
        swaps.set(pipe, candidate)
      }
    }
    await Promise.all([...swaps].map(async ([pipe, pending]) => swaps.set(pipe, await pending)))
    for (const key of Object.keys(constants)) if (!used.has(key)) throw Error('Unknown WGSL override ' + key)
    return swaps
  }

  function replay(enc, swaps, querySet, index = 0) {
    for (const restore of restores) restore(enc)
    for (const cmd of sequence) {
      const stamps = selected.has(cmd) && querySet ? { querySet, beginningOfPassWriteIndex: index++, endOfPassWriteIndex: index++ } : undefined
      encode(enc, cmd, selected.has(cmd) ? swaps : null, stamps)
    }
  }
  const staging = size => device.createBuffer({ size, usage: B.COPY_DST | B.MAP_READ })
  async function mapped(buf) {
    try {
      await buf.mapAsync(GPUMapMode.READ)
      return new Uint8Array(buf.getMappedRange().slice(0))
    } finally { destroy.call(buf) }
  }
  async function time(order, swaps) {
    const stride = selected.size * 2, ms = []
    const timings = [...selected].map(p => ({ label: p.label, samples: [] }))
    // Keep below WebGPU's 8192-query limit, with bounded command buffers.
    const batchSize = Math.min(32, Math.floor(8192 / stride))
    if (!batchSize) throw Error('Too many passes')
    for (let offset = 0; offset < order.length; offset += batchSize) {
      const batch = order.slice(offset, offset + batchSize), count = stride * batch.length
      const query = device.createQuerySet({ type: 'timestamp', count })
      const size = count * 8, read = staging(size)
      const result = device.createBuffer({ size, usage: B.QUERY_RESOLVE | B.COPY_SRC })
      try {
        const enc = device.createCommandEncoder()
        batch.forEach((side, i) => replay(enc, side === 'cand' ? swaps : null, query, i * stride))
        enc.resolveQuerySet(query, 0, count, result, 0)
        enc.copyBufferToBuffer(result, 0, read, 0, size)
        submit(enc)
        const times = new BigUint64Array((await mapped(read)).buffer)
        for (let i = 0; i < times.length; i += stride) {
          let ns = 0
          for (let j = i; j < i + stride; j += 2) {
            if (!times[j] || times[j+1] < times[j]) throw Error('Invalid timestamp query results')
            const elapsed = Number(times[j+1] - times[j])
            timings[(j - i) / 2].samples.push(elapsed / 1e6)
            ns += elapsed
          }
          ms.push(ns / 1e6)
        }
      } finally { query.destroy(); destroy.call(result) }
    }
    if (!ms.some(Boolean)) throw Error('No measurable timestamp intervals')
    return { ms, timings }
  }

  async function readback(swaps) {
    const enc = device.createCommandEncoder()
    replay(enc, swaps)
    const pending = outputs.map(t => {
      if (t instanceof GPUBuffer) {
        const buf = staging(t.size)
        enc.copyBufferToBuffer(t, 0, buf, 0, t.size)
        return () => mapped(buf)
      }
      const row = t.width * pixelFormat(t.format).bytes, bytesPerRow = Math.ceil(row / 256) * 256
      const buf = staging(bytesPerRow * t.height)
      enc.copyTextureToBuffer({ texture: t }, { buffer: buf, bytesPerRow }, [t.width, t.height])
      return async () => {
        const bytes = await mapped(buf)
        for (let y = 1; y < t.height && row !== bytesPerRow; y++) bytes.copyWithin(y*row, y*bytesPerRow, y*bytesPerRow+row)
        return bytes.subarray(0, t.height * row)
      }
    })
    submit(enc)
    return Promise.all(pending.map(read => read()))
  }
  async function bench({ variant, order, preview }) {
    const swaps = await compile(variant)
    // The GPU can drop to idle clocks during a long compile. Keep both
    // pipelines busy briefly before opening the timestamp window.
    const start = performance.now()
    do {
      const enc = device.createCommandEncoder()
      for (let i = 0; i < 4; i++) { replay(enc, null); replay(enc, swaps) }
      submit(enc)
      await device.queue.onSubmittedWorkDone()
    } while (performance.now() - start < 150)
    const { ms, timings } = await time(order, swaps)
    const a = await readback(null), b = await readback(swaps)
    // Prefer the full-resolution visibility target over its coarse precursor.
    const previewTarget = outputs.find(t => t.label === 'march-vis0') ?? outputs.find(t => t instanceof GPUTexture)
    let image
    const diffs = outputs.map((t, i) => {
      const buffer = t instanceof GPUBuffer
      const { metrics, rgb } = comparePixels(buffer ? 'r32uint' : t.format, a[i], b[i], buffer ? t.size / 4 : t.width, preview && t === previewTarget)
      if (rgb) image = { width: t.width * 3, height: t.height, data: new Uint8Array(rgb.buffer).toBase64() }
      // Atomic work queues are unordered. Expose their raw word differences but
      // don't count them as image pixels in the aggregate visibility oracle.
      const scratch = buffer && /^march-vis-(edge-list|later|again)$/.test(t.label)
      return { label: t.label, scratch, ...metrics }
    })
    if (preview && !image) throw Error('PNG needs a texture target')
    return { ms, timings, diffs, image }
  }
  window.frameLab = { capture, bench: args => checked(() => bench(args)) }
}

export const initScript = '(() => {\n' + [pixelFormat, comparePixels, replaceWGSL, installLab].map(fn => fn.toString()).join('\n') + '\ninstallLab()\n})()'
