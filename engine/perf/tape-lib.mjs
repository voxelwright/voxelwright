// A tape is one mover core's lifetime. Offsets are bytes in the companion .bin.
// A room call returns the destination of its upload. Output addresses can be
// literal or zero-argument pointer exports (the call itself uses its return).
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { coreBuildOf } from '../page/core-meta.ts'
import { readStepWork } from '../page/step-stats.ts'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const stemOf = path => path.replace(/\.vwtape(?:\.(?:json|bin))?$/, '') + '.vwtape'
const uint = n => Number.isSafeInteger(n) && n >= 0
const nonnegative = n => Number.isFinite(n) && n >= 0
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const symbol = s => typeof s === 'string' && /^\w+$/.test(s)
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonblank = s => typeof s === 'string' && s.trim().length > 0

// JSON loses signed zero, non-finite numbers and i64. Reserve null for void.
function pack(value) {
  if (value === undefined) return null
  if (typeof value === 'bigint') return value + 'n'
  if (Object.is(value, -0)) return '-0'
  return Number.isFinite(value) ? value : String(value)
}
function unpack(value) {
  if (Number.isFinite(value)) return value
  if (typeof value === 'string' && /^-?\d+n$/.test(value)) return BigInt(value.slice(0, -1))
  if (['NaN', 'Infinity', '-Infinity', '-0'].includes(value)) return Number(value)
  throw Error('invalid Wasm scalar ' + value)
}

function validate({ version, coreBuild, calls, audio, binarySha256 }, bytes) {
  if (version !== 1) throw Error('unsupported tape version')
  if (!digest(binarySha256) || sha256(bytes) !== binarySha256) throw Error('tape payload SHA-256 mismatch')
  if (!/^[a-f0-9]{12}$/.test(coreBuild?.sha256) || !uint(coreBuild.bytes)) throw Error('missing recorded core build')
  if (!Array.isArray(calls) || !calls.length) throw Error('empty tape')
  if (audio !== undefined) audioIndex(audio)
  for (const [i, call] of calls.entries()) {
    if (!isRecord(call)) throw Error('invalid call #' + i)
    const { index, name, args, expectedReturn, uploadRange, recordedMs, simTimeMs, outputChecks = [] } = call
    if (index !== i || !symbol(name) || !Array.isArray(args) || !nonnegative(recordedMs) || !nonnegative(simTimeMs))
      throw Error('invalid call #' + i)
    args.forEach(unpack)
    if (expectedReturn !== null) unpack(expectedReturn)
    if (uploadRange !== undefined && !(Array.isArray(uploadRange) && uploadRange.length === 2 &&
        uploadRange.every(uint) && uploadRange[0] + uploadRange[1] <= bytes.length))
      throw Error('invalid upload range at call #' + i)
    if (!Array.isArray(outputChecks) || !outputChecks.every(check => isRecord(check) &&
      (symbol(check.ptrExportOrAddr) || uint(check.ptrExportOrAddr)) && uint(check.len) && digest(check.sha256)))
      throw Error('invalid output check at call #' + i)
    if (returnsPointer(name, uploadRange, outputChecks) && !Number.isInteger(expectedReturn))
      throw Error('invalid pointer return at call #' + i)
  }
}

export async function writeTape(path, { bytes, ...metadata }) {
  const stem = stemOf(path)
  const header = { ...metadata, version: 1, binarySha256: sha256(bytes) }
  validate(header, bytes)
  await writeFile(stem + '.bin', bytes)
  await writeFile(stem + '.json', JSON.stringify(header) + '\n')
  return stem
}

export async function readTape(path) {
  const stem = stemOf(path)
  const header = JSON.parse(await readFile(stem + '.json', 'utf8'))
  const bytes = await readFile(stem + '.bin')
  validate(header, bytes)
  return { ...header, bytes }
}

function audioIndex(events) {
  const byId = new Map()
  if (!Array.isArray(events)) throw Error('expected audio event array')
  for (const event of events) {
    if (!isRecord(event)) throw Error('invalid audio event')
    const { id, kind, scheduledMs, travelMs, pos } = event
    if (!(nonblank(id) || Number.isSafeInteger(id)) || !nonblank(kind) ||
        !Number.isFinite(scheduledMs) || !nonnegative(travelMs) || !Array.isArray(pos) || pos.length !== 3 ||
        !pos.every(Number.isFinite)) throw Error('invalid audio event ' + id)
    if (byId.has(id)) throw Error('duplicate audio event ' + id)
    byId.set(id, event)
  }
  return byId
}

// Both tracks use the same simulation clock. scheduledMs is emission time,
// travelMs is the propagation delay to the listener.
export function compareAudio(base, cand, { maxShiftMs = 10, maxP99Ms = 10 } = {}) {
  if (![maxShiftMs, maxP99Ms].every(nonnegative)) throw Error('invalid audio bounds')
  const remaining = audioIndex(cand), shifts = [], dropped = []
  for (const [id, a] of audioIndex(base)) {
    const b = remaining.get(id)
    if (b?.kind !== a.kind) { dropped.push(id); continue }
    remaining.delete(id)
    shifts.push(Math.abs((b.scheduledMs + b.travelMs) - (a.scheduledMs + a.travelMs)))
  }
  const timing = stats(shifts)
  return {
    ok: !dropped.length && !remaining.size && timing.maxMs <= maxShiftMs && timing.p99Ms <= maxP99Ms,
    matched: shifts.length, droppedEvents: dropped.length, dropped, added: [...remaining.keys()],
    maxShiftMs: timing.maxMs, p99Ms: timing.p99Ms,
    shiftedOver10ms: shifts.filter(x => x > 10).length, shiftedOver25ms: shifts.filter(x => x > 25).length,
    bounds: { maxShiftMs, maxP99Ms },
  }
}

// Nearest-rank quantiles, with zero for an empty sample (e.g. all audio dropped).
export function stats(values) {
  const sorted = values.toSorted((a, b) => a - b), count = sorted.length
  const totalMs = values.reduce((a, b) => a + b, 0)
  const at = p => sorted[Math.ceil(p * count) - 1] ?? 0
  return { count, totalMs, meanMs: count ? totalMs / count : 0, p50Ms: at(.5), p95Ms: at(.95), p99Ms: at(.99), maxMs: at(1) }
}

export function pairedStats(base, cand) {
  if (!base.length || base.length !== cand.length) throw Error('need equal non-empty sets of paired samples')
  const deltaMs = base.map((ms, i) => cand[i] - ms)
  return { base: stats(base), cand: stats(cand), delta: stats(deltaMs), deltaMs, faster: deltaMs.filter(x => x < 0).length }
}

const counted = ['bodies_advance', 'bodies_blast', 'bodies_release', 'bodies_cleave', 'bodies_throw',
  'bodies_carve_sphere', 'bodies_carve_capsule', 'bodies_carve_plane', 'bodies_replay_display_blast']

// A core rebuild can relocate all these streams. Only nullity and the
// referenced bytes are observable. acoustics_probe_room returns a count.
const pointerExports = new Set(['bodies_words', 'bodies_draw_moves', 'bodies_step_stats', 'bay_furniture_told', 'rotorcraft_telemetry'])
const returnsPointer = (name, upload, checks) => Boolean(upload) || checks?.some(c => c.ptrExportOrAddr === name) ||
  (name.endsWith('_room') && name !== 'acoustics_probe_room') || name.endsWith('_ptr') || pointerExports.has(name)

// The timed interval of a call excludes verification, copies and stats. Report
// the process CPU cost of the entire replay separately (includes V8 workers).
async function replay(module, tape, measured = true) {
  const { exports: core } = await WebAssembly.instantiate(module, {})
  const times = [], steps = []
  let peak = core.memory.buffer.byteLength, mismatches = 0, firstDivergence = null, checks = 0
  const cpu = measured && process.cpuUsage(), start = measured && performance.now()
  for (const { index, name, args, expectedReturn, uploadRange, outputChecks } of tape.calls) {
    const mismatch = (field, expected, actual) => {
      mismatches++
      firstDivergence ??= { index, name, field, expected, actual }
    }
    let field = 'call'
    try {
      const fn = core[name], params = args.map(unpack)
      if (typeof fn !== 'function') throw Error('missing export ' + name)
      const before = measured && performance.now()
      const result = fn(...params)
      if (measured) times.push(performance.now() - before)
      const actual = pack(result)
      if (returnsPointer(name, uploadRange, outputChecks)) {
        if (!Number.isInteger(result) || (result === 0) !== (expectedReturn === 0))
          mismatch('return', expectedReturn === 0 ? 0 : 'non-zero ptr', actual)
      } else if (actual !== expectedReturn) mismatch('return', expectedReturn, actual)
      if (uploadRange) {
        field = 'uploadRange'
        const [offset, len] = uploadRange
        if (!Number.isInteger(result) || (!result && len)) throw Error('invalid upload pointer')
        new Uint8Array(core.memory.buffer, result >>> 0, len).set(tape.bytes.subarray(offset, offset + len))
      }
      for (const { ptrExportOrAddr: ptr, len, sha256: expected } of outputChecks ?? []) {
        field = 'output[' + ptr + '].sha256'
        const at = typeof ptr === 'number' ? ptr : ptr === name ? result : core[ptr]()
        if (!Number.isInteger(at) || (typeof ptr !== 'number' && !at && len)) throw Error('invalid output pointer')
        const hash = sha256(new Uint8Array(core.memory.buffer, typeof ptr === 'number' ? at : at >>> 0, len))
        checks++
        if (hash !== expected) mismatch(field, expected, hash)
      }
      if (counted.includes(name) && core.bodies_step_stats && (name !== 'bodies_advance' || params[0] > 0)) {
        field = 'stepWork'
        const work = readStepWork(core.memory, core.bodies_step_stats() >>> 0)
        if (work) steps.push({ index, work })
      }
    } catch (error) {
      mismatch(field, 'success', error.message)
      break
    } finally {
      peak = Math.max(peak, core.memory.buffer.byteLength)
    }
  }
  if (!measured) return firstDivergence
  const elapsedMs = performance.now() - start, { user, system } = process.cpuUsage(cpu)
  return { elapsedMs, cpuMs: (user + system) / 1000, peakMiB: peak / 1048576, times, steps, checks, mismatches, firstDivergence }
}

function summarize(tape, { build, runs, warmupFailure }) {
  const times = runs.flatMap(r => r.times), groups = new Map()
  const perCall = tape.calls.map(({ index, name }) => {
    const samples = runs.map(r => r.times[index]).filter(Number.isFinite)
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(...samples)
    return { index, name, ...stats(samples) }
  })
  const perExport = Object.fromEntries([...groups].map(([name, ms]) => [name, stats(ms)]))
  const overMs = Object.fromEntries([8.33, 16.67, 25].map(limit => [limit, times.filter(x => x > limit).length]))
  const first = [warmupFailure, ...runs.map(r => r.firstDivergence)].filter(Boolean).sort((a, b) => a.index - b.index)[0] ?? null
  return {
    ok: !first, build, firstDivergence: first, warmupFailure, mismatches: runs.reduce((n, r) => n + r.mismatches, 0),
    peakMiB: Math.max(...runs.map(r => r.peakMiB)), totalCpuMs: runs.reduce((n, r) => n + r.cpuMs, 0),
    calls: stats(times), overMs, perExport, perCall,
    runs: runs.map(({ times, ...rest }) => ({ ...rest, calls: times.length, wasmMs: stats(times).totalMs })),
  }
}

// Compile once per side. Every repetition gets fresh memory, even on the
// second half of a BA pair. Each side must independently match the gold.
export async function runTape(tape, { wasm, compare, reps = compare ? 2 : 1, warmup = compare ? 1 : 0, audioBase = tape.audio, audioCand, bounds }) {
  if (compare && compare.length !== 2) throw Error('need two Wasm binaries')
  if (!uint(reps) || !reps) throw Error('reps must be a positive integer')
  if (!uint(warmup)) throw Error('warmup must be a non-negative integer')
  const audio = audioCand === undefined ? null : compareAudio(audioBase, audioCand, bounds)
  const targets = await Promise.all((compare ?? [wasm]).map(async path => {
    const bytes = await readFile(path)
    return { build: await coreBuildOf(bytes), module: await WebAssembly.compile(bytes), runs: [] }
  }))
  for (let i = 0; i < warmup; i++) {
    for (const target of targets) {
      const failure = await replay(target.module, tape, false)
      if (failure) target.warmupFailure ??= failure
    }
  }
  const order = []
  for (let i = 0; i < reps; i++) {
    const sides = compare ? (i % 2 ? [1, 0] : [0, 1]) : [0]
    for (const side of sides) {
      const target = targets[side]
      order.push(compare ? ['base', 'cand'][side] : 'wasm')
      target.runs.push(await replay(target.module, tape))
    }
  }
  const [base, cand] = targets.map(t => summarize(tape, t))
  const result = { ok: base.ok && (cand?.ok ?? true) && (audio?.ok ?? true), recordedBuild: tape.coreBuild, reps, warmup, order, audio }
  if (!compare) return { ...result, wasm: base }
  const totals = side => side.runs.map(r => r.wasmMs)
  return { ...result, base, cand, paired: base.ok && cand.ok ? pairedStats(totals(base), totals(cand)) : null }
}

// Inject into the mover worker before it opens the core. Playwright page
// init scripts alone do not run in dedicated workers. Hooking the getter
// covers shared modules, streaming instantiation and raw bytes alike.
function installRecorder(pack, counted) {
  const proto = WebAssembly.Instance.prototype
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'exports')
  const calls = [], chunks = [], hashes = []
  const physical = new Set([...counted, 'bodies_flush', 'living_spawn', 'living_figure', 'bodies_said'])
  let wrapped, instance, pending, error, stopped = false
  let simTimeMs = 0, written = 0, bodies = 0, rubble = 0, damage = 0
  let furniture = 0, wrecker = false

  // JS fills the room between its allocation and the next export.
  function flushUpload() {
    if (!pending) return
    const { call, ptr, len } = pending
    pending = null
    chunks.push(new Uint8Array(wrapped.memory.buffer, ptr >>> 0, len).slice())
    call.uploadRange = [written, len]
    written += len
  }

  function observe(core, call, result) {
    const { name, args } = call
    const check = (ptrExportOrAddr, ptr, len) => {
      if (!len) return
      if (!ptr || len < 0) throw Error('invalid stream at ' + name)
      const entry = { ptrExportOrAddr, len }
      call.outputChecks ??= []
      call.outputChecks.push(entry)
      // Web Crypto copies the input synchronously, before the next call
      // overwrites this stream or grows (and detaches) the memory.
      const bytes = new Uint8Array(core.memory.buffer, ptr >>> 0, len)
      hashes.push(crypto.subtle.digest('SHA-256', bytes).then(hash => {
        entry.sha256 = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
      }))
    }
    if (name.endsWith('_room')) {
      if (!['bay_room', 'bay_marks_room', 'edits_room', 'paged_room'].includes(name)) throw Error('unknown upload ' + name)
      const len = args[0] * (name === 'edits_room' || name === 'paged_room' ? 4 : 1)
      if (result && len) pending = { call, ptr: result, len }
    }
    if (name === 'bodies_advance') simTimeMs += core.bodies_last_dt() * 1000
    if (physical.has(name) && result > 0) check('bodies_words', core.bodies_words(), result * 4)
    if (name === 'bodies_sbv_sync') bodies = result
    if (name === 'bodies_rubble_stamp_drain') rubble = result
    if (name === 'living_damage_get') damage = result
    if (name === 'bay_furniture') furniture = result
    if (name === 'wrecker_rope_anchors_world') wrecker = result === 1
    if (name === 'bodies_draw_moves' && result) check(name, result, (2 + new Uint32Array(core.memory.buffer, result >>> 0, 2)[1]) * 4)
    if (name === 'bodies_sbv_ptr') check(name, result, bodies * 64)
    if (name === 'bodies_sbv_pos_f64_ptr') check(name, result, bodies * 24)
    if (name === 'bodies_rubble_stamp_ptr') check(name, result, rubble * 4)
    if (name === 'living_damage_ptr') check(name, result, damage * 4)
    if (name === 'bay_furniture_told') check(name, result, furniture * 32)
    if (name === 'rotorcraft_telemetry' && result) check(name, result, 20)
    if (name === 'wrecker_rope_anchors_ptr' && wrecker) check(name, result, 24)
  }

  Object.defineProperty(proto, 'exports', { ...descriptor, get() {
    const core = descriptor.get.call(this)
    if (!core.bodies_advance || stopped) return core
    if (this === instance) return wrapped
    if (instance) { error = Error('mover changed core during capture'); return core }
    instance = this
    wrapped = Object.fromEntries(Object.entries(core).map(([name, fn]) => {
      if (typeof fn !== 'function') return [name, fn]
      const record = (...args) => {
        if (stopped || error) return fn(...args)
        try {
          flushUpload()
          const start = performance.now()
          const result = fn(...args)
          const recordedMs = performance.now() - start
          const call = { index: calls.length, name, args: args.map(pack), expectedReturn: pack(result), recordedMs, simTimeMs }
          calls.push(call)
          observe(core, call, result)
          return result
        } catch (e) { error = e; throw e }
      }
      // The mover checks export arity when it negotiates display edits.
      return [name, Object.defineProperty(record, 'length', { value: fn.length })]
    }))
    return wrapped
  } })

  globalThis.__vwTape = {
    async finish() {
      stopped = true
      flushUpload()
      await Promise.all(hashes)
      if (error) throw error
      if (!calls.length) throw Error('no recorded mover calls')
      return { calls, written }
    },
    // Transfer uploads in bounded messages even for large tiled worlds.
    chunks,
  }
}

export function recorderInitScript() {
  return '(' + installRecorder + ')(' + pack + ', ' + JSON.stringify(counted) + ');\n'
}
