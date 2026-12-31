// Offline join of play-gate and damage captures (#2883). Internally use signed µs on the page clock.
// Only at export do we subtract one origin from every track, including flow endpoints.
import { accessSync, constants, createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { GPU_PASS_KEYS } from '../page/gpu-frame-cost.ts'
import { STEP_STATS_FIELDS } from '../page/step-stats.ts'
import { ANOMALY_RECORD_FIELDS } from '../page/anomalies.ts'
import { causeName, eventName } from './causes.ts'
import { alignClocks, DEFAULTS } from './autopsy-lib.mjs'
import { MARK_NAME } from '../test/play-trace.mjs'

type Row = Record<string, unknown>
type Numbers = Record<string, number>
function isRow(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function row(value: unknown, field: string): Row {
  if (!isRow(value)) throw Error(`expected an object for ${field}`)
  return value
}
function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw Error(`expected an array for ${field}`)
  return value
}
function number(value: unknown, field: string, signed = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || (!signed && value < 0)
    || Math.abs(value) > Number.MAX_SAFE_INTEGER / 4) throw Error(`invalid ${field}`)
  return value
}
function us(value: unknown, field: string): number {
  return Math.round(number(number(value, field) * 1000, field))
}
function label(value: unknown, field: string): string {
  if (typeof value !== 'string') throw Error(`invalid ${field}`)
  return value.slice(0, 256)
}
function fields(source: Row, keys: readonly string[]): Numbers {
  const result: Numbers = {}
  for (const key of keys) if (source[key] != null) result[key] = number(source[key], key)
  return result
}

const tracks = {
  1: 'Main', 2: 'MoverWorker', 3: 'PagedWorker', 4: 'CrGpuMain', 5: 'WebGPU',
  6: 'Compositor', 7: 'ChromeRenderer', 8: 'ImpactPipeline',
}
type Tid = keyof typeof tracks
type TrackNames = Readonly<Record<number, string>>
type Event = { pid: 1, tid: number, ts: number, cat: string, name: string, args: Row } & (
  | { ph: 'M' | 'C' }
  | { ph: 'i', s: 't' }
  | { ph: 'X', dur: number }
  | { ph: 's', id: number }
  | { ph: 'f', id: number, bp: 'e' }
)
function untimed(event: Event) {
  return event.cat === 'mean' || (event.cat === 'bodies::anomalies' && !event.args.timed)
}

const metadata = (tid: number, name: string, title: string): Event =>
  ({ pid: 1, tid, ts: 0, ph: 'M', cat: '__metadata', name, args: { name: title } })

class Timeline {
  readonly events: Event[] = [metadata(1, 'process_name', 'Voxelwright')]
  readonly present = new Set<number>()
  readonly names: Record<number, string> = { ...tracks }
  private nextTid = Math.max(...Object.keys(tracks).map(Number)) + 1
  readonly notes = new Set<string>()
  readonly limit: number
  truncated = false
  first = Infinity
  last = -Infinity
  profileOffsetUs?: number
  chromeOffsetUs?: number

  constructor(limit: number) { this.limit = limit }

  // Several renderer processes can each own a compositor. Preserve their separate
  // slice stacks while grouping the union of their time under one role in the summary.
  chromeTid(role: Tid) {
    if (!this.present.has(role)) return role
    const tid = this.nextTid++
    this.names[tid] = tracks[role]
    return tid
  }

  // Keep flow pairs atomic, even when a thread header would take the last slot.
  add(...batch: Event[]) {
    const missing = new Set(batch.map(e => e.tid).filter(id => !this.present.has(id)))
    if (this.events.length + missing.size + batch.length > this.limit) {
      this.truncated = true
      return
    }
    for (const id of missing) {
      this.present.add(id)
      this.events.push(metadata(id, 'thread_name', this.names[id]))
    }
    for (const e of batch) {
      const end = e.ts + (e.ph === 'X' ? e.dur : 0)
      if (!Number.isSafeInteger(e.ts) || !Number.isSafeInteger(end) || end < e.ts || Math.abs(e.ts) > Number.MAX_SAFE_INTEGER / 2 || Math.abs(end) > Number.MAX_SAFE_INTEGER / 2) throw Error(`bad time for ${e.name}`)
      if (!untimed(e)) {
        this.first = Math.min(this.first, e.ts)
        this.last = Math.max(this.last, end)
      }
      this.events.push(e)
    }
  }
  span(tid: number, cat: string, name: string, ts: number, end: number, args: Row = {}) {
    this.add({ pid: 1, tid, ts, cat, name, args, ph: 'X', dur: end - ts })
  }
  marker(tid: Tid, cat: string, name: string, ts: number, args: Row) {
    this.add({ pid: 1, tid, ts, cat, name, args, ph: 'i', s: 't' })
  }
  counter(tid: Tid, name: string, ts: number, args: Numbers) {
    if (Object.keys(args).length) this.add({ pid: 1, tid, ts, cat: 'counters', name, args, ph: 'C' })
  }
  flow(name: string, id: number, from: Tid, to: Tid, ts: number, end: number, impact: number) {
    const common = { pid: 1, cat: 'impact', name, id, args: { impact } } as const
    this.add({ ...common, ph: 's', tid: from, ts }, { ...common, ph: 'f', tid: to, ts: end, bp: 'e' })
  }
  finish(top: number) {
    const originUs = Number.isFinite(this.first) ? this.first : 0
    const spanMs = Number.isFinite(this.last) ? (this.last - originUs) / 1000 : 0
    for (const event of this.events) {
      event.ts = event.ph === 'M' || untimed(event) ? 0 : event.ts - originUs
    }
    const traceEvents = this.events.sort((a, b) => a.ts - b.ts || Number(b.ph === 'M') - Number(a.ph === 'M'))
    const metadata = {
      originUs, spanMs, profileOffsetUs: this.profileOffsetUs, chromeOffsetUs: this.chromeOffsetUs,
      tracks: [...new Set([...this.present].sort((a, b) => a - b).map(id => this.names[id]))],
      events: traceEvents.length,
      truncated: this.truncated, notes: [...this.notes],
    }
    return {
      trace: { displayTimeUnit: 'ms', metadata, traceEvents },
      summary: { ...metadata, ...summarize(traceEvents, top, this.names) },
    }
  }
}

function profileEvents(t: Timeline, profile: Row, frames: Row) {
  const ticks = list(frames.ticks, 'ticks').map(v => us(v, 'frame tick'))
  const marks = list(frames.marks, 'marks').map(value => {
    const [start, end] = list(value, 'mark')
    return [number(start, 'mark start'), number(end, 'mark end')]
  })
  if (!ticks.length || !marks.length) throw Error('expected frame ticks and clock marks')
  const names = new Map<number, string>()
  for (const item of list(profile.nodes, 'nodes')) {
    const node = row(item, 'node')
    names.set(number(node.id, 'node id'), label(row(node.callFrame, 'callFrame').functionName, 'functionName'))
  }
  const ids = list(profile.samples, 'samples'), deltas = list(profile.timeDeltas, 'timeDeltas')
  if (ids.length !== deltas.length) throw Error('samples and timeDeltas must have the same length')
  let clock = number(profile.startTime ?? 0, 'startTime')
  const samples = ids.map((id, i) => {
    const name = names.get(number(id, 'sample id'))
    if (name === undefined) throw Error(`unknown profile node ${id}`)
    clock += number(deltas[i], 'timeDelta', true)
    return { at: number(clock, 'sample time'), name }
  }).sort((a, b) => a.at - b.at)
  const isMark = (i: number) => samples[i].name === MARK_NAME
  const sync = alignClocks({ marks, at: samples.map(s => s.at / 1000), isMark })
  if (!sync.ok || sync.offset === undefined) throw Error(sync.why)
  if (sync.warning) t.notes.add(sync.warning)
  const offset = t.profileOffsetUs = Math.round(sync.offset * 1000)
  for (const [a, b] of marks) t.span(1, 'clock', MARK_NAME, us(a, 'mark'), us(b, 'mark'))
  const gaps = frames.gaps == null ? null : list(frames.gaps, 'gaps')
  if (gaps && gaps.length !== ticks.length) throw Error('expected one gap per tick')
  let smooth = 0
  for (let i = 1; i < ticks.length; i++) {
    const gap = gaps ? us(gaps[i], 'gap') : ticks[i] - ticks[i - 1]
    const late = gap > DEFAULTS.thresholdMs * 1000
    const onset = late && smooth >= DEFAULTS.onTimeFrames && i < ticks.length - 1
    t.span(1, 'frame', late ? 'late frame' : 'frame', ticks[i - 1], ticks[i], { frame: i, late, onset })
    if (onset) t.marker(1, 'frame', 'late frame onset', ticks[i - 1], { frame: i })
    smooth = late ? 0 : smooth + 1
  }
  // A large hole in sampling is blind time (same threshold as autopsy). Coalesce consecutive
  // self samples to keep the event budget for the other tracks.
  const steps = samples.slice(1).map((s, i) => s.at - samples[i].at).filter(n => n > 0).sort((a, b) => a - b)
  const blind = Math.max(1500, 6 * (steps[steps.length >> 1] ?? 0))
  let start = 0
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i], next = samples[i + 1]
    const end = next?.at ?? number(profile.endTime ?? sample.at, 'endTime')
    const hole = end - sample.at > blind
    if (next?.name === sample.name && !hole) continue
    const from = Math.round(samples[start].at - offset), to = Math.round((hole ? sample.at : end) - offset)
    if (!isMark(i) && to > from) t.span(1, 'cpu', sample.name || '(anonymous)', from, to)
    start = i + 1
  }
}

// Match damage-latency's tolerance for separately rounded page and worker clocks.
const crossClockSlackMs = 0.201
const hops = [
  ['impactMs', 'workerPostMs', 1, 'impactToWorkerPost'],
  ['workerPostMs', 'workerStartMs', 3, 'workerQueueWait'],
  ['workerStartMs', 'workerDoneMs', 3, 'workerTurn'],
  ['workerDoneMs', 'replyMs', 1, 'returnToPage'],
  ['replyMs', 'appliedMs', 1, 'pageApply'],
  ['appliedMs', 'confirmedSubmitMs', 1, 'applyToSubmit'],
  ['confirmedSubmitMs', 'confirmedPresentedMs', 1, 'submitToPresent'],
] as const

function impactEvents(t: Timeline, hit: Row, impact: number) {
  const start = us(hit.impactMs, 'impactMs')
  t.marker(1, 'impact', 'impact', start, { impact })
  if (hit.confirmedPresentedMs != null) {
    const end = us(hit.confirmedPresentedMs, 'confirmedPresentedMs')
    t.span(8, 'impact', 'confirmed impact', start, end, { impact })
    t.marker(1, 'impact', 'confirmedPresented', end, { impact })
  }
  for (const [from, to, tid, name] of hops) {
    if (hit[from] == null || hit[to] == null) continue // Incomplete or older capture.
    const fromMs = number(hit[from], from), toMs = number(hit[to], to)
    const handoff = name === 'workerQueueWait' || name === 'returnToPage'
    if (toMs < fromMs - (handoff ? crossClockSlackMs : 0)) throw Error(`impact ${impact}: ${to} precedes ${from}`)
    const a = us(fromMs, from), b = us(toMs, to)
    t.span(tid, 'stage', name, a, Math.max(a, b), { impact })
    if (name === 'workerQueueWait') t.flow(name, 2 * impact, 1, 3, a, Math.max(a, b), impact)
    if (name === 'returnToPage') t.flow(name, 2 * impact + 1, 3, 1, a, Math.max(a, b), impact)
    if (name !== 'workerTurn') continue
    const work = hit.work ?? (hit.reaction == null ? null : row(hit.reaction, 'reaction').work)
    if (work == null) continue
    // Earlier captures only have the three work durations. When present,
    // advance past waits without counting them as active worker spans.
    let cursor = a
    const phases = row(work, 'work')
    for (const phase of ['priorTurns', 'beforeImpact', 'survey', 'prepare', 'retry', 'mutation', 'effects']) {
      if (phases[phase] == null) continue
      const duration = us(phases[phase], phase), end = Math.min(cursor + duration, b)
      if (phase === 'prepare' || phase === 'mutation' || phase === 'effects') {
        t.span(3, 'work', phase, cursor, end, { impact, measuredMs: duration / 1000, estimatedStart: true })
      }
      cursor = end
    }
  }
}

function damageEvents(t: Timeline, raw: Row) {
  if (raw.impacts == null && raw.samples == null && raw.causalAnomalies == null) throw Error('expected raw damage data')
  list(raw.impacts ?? [], 'impacts').forEach((v, i) => impactEvents(t, row(v, 'impact'), i))
  for (const item of list(raw.samples ?? [], 'damage samples')) {
    const sample = row(item, 'sample'), at = us(sample.atMs, 'atMs')
    const counters = fields(sample, ['supportDepth', 'forcedFlushes', 'bodies', 'burning', 'owedSimMs'])
    const stats = fields(row(sample.stepStats ?? {}, 'stepStats'), STEP_STATS_FIELDS)
    if (sample.postedMs != null) {
      t.span(2, 'mover', 'step round trip', us(sample.postedMs, 'postedMs'), at, { ...counters, stepStats: stats })
    } else t.marker(2, 'mover', label(sample.action ?? 'step', 'action'), at, counters)
    t.counter(2, 'Mover', at, counters)
    t.counter(2, 'StepStats', at, stats)
  }
  for (const item of list(raw.causalAnomalies ?? [], 'causalAnomalies')) {
    const record = row(item, 'anomaly'), args = fields(record, ANOMALY_RECORD_FIELDS)
    if (!ANOMALY_RECORD_FIELDS.every(k => Number.isSafeInteger(args[k]))) throw Error('invalid anomaly record')
    const name = `${eventName(args.eventKind)} / ${causeName(args.causeTag)}`
    const timed = record.atMs != null
    if (!timed) t.notes.add('Tick-only anomalies are pinned to the capture start and excluded from timed paths.')
    t.marker(2, 'bodies::anomalies', name, timed ? us(record.atMs, 'atMs') : 0, { ...args, timed })
  }
  if (raw.causalAnomaliesDropped) t.notes.add(`${number(raw.causalAnomaliesDropped, 'dropped')} anomalies dropped by capture.`)
}

// Read arbitrarily long Chrome recordings one object at a time. Split only at the
// event array's own commas. JSON.parse validates each element and the remaining
// envelope (including trailing metadata) even after the output budget is spent.
async function scanChrome(path: string, visit: (event: Row) => void) {
  let prefix = '', pending = '', depth = 0, arrayDepth = 0, quoted = false, escaped = false, count = 0
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    if (typeof chunk !== 'string') throw Error('expected UTF-8 Chrome trace')
    let begin = 0
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') quoted = false
        continue
      }
      if (ch === '"') quoted = true
      if (!prefix && ch === '[' && depth <= 1) {
        const header = pending + chunk.slice(begin, i + 1)
        if (depth === 0 || /"traceEvents"\s*:\s*\[$/.test(header)) {
          prefix = header
          arrayDepth = depth + 1
          pending = ''
          begin = i + 1
        }
      }
      if (arrayDepth && depth === arrayDepth && (ch === ',' || ch === ']')) {
        const value = pending + chunk.slice(begin, i)
        if (value.trim() || count || ch === ',') {
          visit(row(JSON.parse(value), 'Chrome event'))
          count++
        }
        pending = ''
        begin = i + 1
        if (ch === ']') { arrayDepth = 0; begin = i }
      }
      if (ch === '[' || ch === '{') depth++
      if (ch === ']' || ch === '}') depth--
    }
    pending += chunk.slice(begin)
    if (pending.length > 16 * 1024 * 1024) throw Error('oversized Chrome event or metadata')
  }
  if (!prefix || arrayDepth) throw Error('missing or incomplete traceEvents')
  const envelope: unknown = JSON.parse(prefix + pending)
  return Array.isArray(envelope) ? {} : row(envelope, 'Chrome trace')
}

// Only a thread name identifies its role. A Renderer process also hosts unrelated workers.
function chromeTrack(name: string) {
  switch (name) {
    case 'CrGpuMain': case 'GpuMain': return 4
    case 'Compositor': case 'VizCompositorThread': return 6
    case 'CrRendererMain': case 'Renderer': return 7
    default: return undefined
  }
}

function isSlice(event: Row) {
  return event.ph === 'X' || event.ph === 'B' || event.ph === 'E'
}

async function chromeEvents(t: Timeline, path: string, minMs: number, offsetMs: number) {
  const threads = new Map<string, { name: string, role: Tid, tid?: number }>()
  const firstSlice = new Map<string, number>()
  const key = (event: Row) => `${event.pid}/${event.tid}`
  // Metadata may come last. Defer picking the clock anchor until every slice's thread is known.
  const trace: Row = await scanChrome(path, event => {
    if (event.ph === 'M' && event.name === 'thread_name') {
      const name = label(row(event.args, 'thread_name').name, 'thread'), role = chromeTrack(name)
      if (role) threads.set(key(event), { name, role })
      else threads.delete(key(event))
    } else if (isSlice(event)) {
      const id = key(event)
      firstSlice.set(id, Math.min(firstSlice.get(id) ?? Infinity, number(event.ts, 'Chrome ts')))
    }
    if (threads.size > 100000 || firstSlice.size > 100000) throw Error('too many Chrome threads')
  })
  let earliest = Infinity
  for (const id of threads.keys()) earliest = Math.min(earliest, firstSlice.get(id) ?? Infinity)
  if (!Number.isFinite(earliest)) return
  const captureStart = t.first, captureEnd = t.last
  let chromeStart = Infinity, chromeEnd = -Infinity
  const origin = trace.originUs ?? row(trace.metadata ?? {}, 'Chrome metadata').originUs ?? t.profileOffsetUs
  const shift = origin == null ? (Number.isFinite(captureStart) ? captureStart : 0) - earliest : -number(origin, 'originUs', true)
  if (origin == null) t.notes.add('Chrome aligned by earliest timestamp. Overlap is approximate.')
  const correction = t.chromeOffsetUs = Math.round(shift + offsetMs * 1000)
  const open = new Map<string, { name: string, at: number }[]>()
  let depth = 0
  await scanChrome(path, event => {
    if (!isSlice(event)) return
    const thread = threads.get(key(event))
    if (!thread) return
    const at = number(event.ts, 'Chrome ts')
    if (event.ph === 'B') {
      const stack = open.get(key(event)) ?? []
      if (++depth > 100000) throw Error('too many open Chrome spans')
      stack.push({ name: label(event.name, 'Chrome name'), at })
      open.set(key(event), stack)
      return
    }
    const begin = event.ph === 'E' ? open.get(key(event))?.pop() : null
    if (event.ph === 'E' && !begin) return // Recording started inside this slice.
    if (begin) {
      depth--
      if (!open.get(key(event))?.length) open.delete(key(event))
    }
    const duration = begin ? at - begin.at : number(event.dur ?? 0, 'Chrome dur')
    if (duration < minMs * 1000) return
    const start = Math.round((begin?.at ?? at) + correction)
    const end = start + Math.round(duration)
    chromeStart = Math.min(chromeStart, start)
    chromeEnd = Math.max(chromeEnd, end)
    thread.tid ??= t.chromeTid(thread.role)
    t.span(thread.tid, 'chrome', begin?.name ?? label(event.name, 'Chrome name'), start, end,
      { thread: thread.name, sourcePid: event.pid, sourceTid: event.tid })
  })
  if (Number.isFinite(captureStart) && Number.isFinite(chromeStart) && (chromeEnd < captureStart || chromeStart > captureEnd)) {
    t.notes.add('Chrome time range does not overlap the timed capture. Check clock domains and --offset-ms.')
  }
}

function censusEvents(t: Timeline, data: Row) {
  const census = row(data.census ?? data, 'census')
  if (census.passes == null && data.samples == null) throw Error('expected census.passes or samples')
  for (const item of list(data.samples ?? [], 'census samples')) {
    const sample = row(item, 'GPU sample'), at = us(sample.at, 'sample.at')
    const passes = row(sample.passes ?? {}, 'sample.passes')
    const buckets = fields(passes, GPU_PASS_KEYS)
    const counters = fields(passes, ['totalGpuMs', 'marchMs', 'spanMs', 'stampedPasses', 'queueWaitMs', 'gpuInFlight'])
    t.counter(5, 'GPU', at, { ...fields(sample, ['gpuMs']), ...counters })
    t.counter(5, 'GPU passes (ms)', at, buckets)
    // Only bucket durations survive readback. Show them ending at the sample, without
    // treating totals, nested march spans or fence waits as additional passes.
    const costs = Object.entries(buckets).map(([name, ms]) => ({ name, duration: us(ms, name) }))
    let cursor = at - costs.reduce((sum, pass) => sum + pass.duration, 0)
    for (const { name, duration } of costs) {
      if (!duration) continue
      t.notes.add('WebGPU sample positions are estimates ending at readback, in bucket order.')
      t.span(5, 'gpu', name, cursor, cursor + duration, { sampleAtMs: sample.at, estimated: true })
      cursor += duration
    }
  }
  for (const item of list(census.passes ?? [], 'census.passes')) {
    const pass = row(item, 'pass'), name = label(pass.name, 'pass name')
    if (pass.gpuMs == null) continue
    const duration = us(pass.gpuMs, 'pass.gpuMs')
    t.notes.add('Census means are pinned to the capture start and excluded from timed paths.')
    t.span(5, 'mean', name, 0, duration, { meanMs: pass.gpuMs })
    t.add({ pid: 1, tid: 5, ts: 0, cat: 'mean', name: 'Mean ' + name, ph: 'C', args: { gpuMs: duration / 1000 } })
  }
}

// Within a wall window, count the union of a track's slices. In particular Chrome tasks
// nest and several impacts can share one turn. Never add a parent and its children.
function pathFor(window: Event & { ph: 'X' }, events: Event[], names: TrackNames) {
  const until = window.ts + window.dur, impact = window.args.impact
  const totals = new Map<string, number>(), ends = new Map<string, number>()
  const stats = new Map<string, number>(), anomalies = new Map<string, number>()
  const add = (key: string, start: number, end: number) => {
    const previous = ends.get(key) ?? start
    totals.set(key, (totals.get(key) ?? 0) + Math.max(0, end - Math.max(start, previous)))
    ends.set(key, Math.max(previous, end))
  }
  for (const e of events) {
    if (e.ts > until) break
    if (e.ts >= window.ts && e.ts <= until) {
      if (e.cat === 'bodies::anomalies' && e.args.timed) anomalies.set(e.name, (anomalies.get(e.name) ?? 0) + 1)
      if (e.ph === 'C' && e.name === 'StepStats') {
        for (const [k, v] of Object.entries(e.args)) if (typeof v === 'number') stats.set(k, Math.max(stats.get(k) ?? 0, v))
      }
    }
    if (e.ph !== 'X' || e.ts + e.dur <= window.ts || e.ts >= until) continue
    if (!['cpu', 'mover', 'stage', 'work', 'chrome', 'gpu'].includes(e.cat)) continue
    if (impact !== undefined && e.args.impact !== undefined && impact !== e.args.impact) continue
    if (e.cat === 'cpu' && ['(idle)', '(program)', '(root)'].includes(e.name)) continue
    const start = Math.max(window.ts, e.ts), end = Math.min(until, e.ts + e.dur)
    const track = names[e.tid]
    add(track + '.' + e.name, start, end)
    if (e.cat !== 'work' && !(e.cat === 'stage' && ['returnToPage', 'applyToSubmit', 'submitToPresent', 'workerQueueWait'].includes(e.name))) {
      add(track, start, end)
    }
  }
  const ranked = [...totals].sort((a, b) => b[1] - a[1])
  const [winner, duration] = ranked[0] ?? ['unattributed', 0]
  // A track can win through several shorter slices. Keep its total separate from its hottest stage.
  const stage = ranked.find(([key]) => key.startsWith(winner + '.') && key !== 'PagedWorker.workerQueueWait'
    && !['Main.returnToPage', 'Main.applyToSubmit', 'Main.submitToPresent'].includes(key))
  return {
    name: window.name, impact, frame: window.args.frame, onset: window.args.onset,
    startMs: window.ts / 1000, wallMs: window.dur / 1000,
    dominant: stage?.[0] ?? winner, dominantMs: (stage?.[1] ?? duration) / 1000,
    overlapMs: Object.fromEntries(ranked.map(([key, value]) => [key, value / 1000])),
    peakStepStats: Object.fromEntries(stats), anomalies: Object.fromEntries(anomalies),
  }
}

function summarize(events: Event[], top: number, names: TrackNames) {
  const waits = { workerQueueWait: 0, returnToPage: 0, applyToSubmit: 0 }
  const anomalies = new Map<string, number>()
  const windows: (Event & { ph: 'X' })[] = []
  let gpuStalls = 0
  for (const event of events) {
    if (event.cat === 'bodies::anomalies') anomalies.set(event.name, (anomalies.get(event.name) ?? 0) + 1)
    if (event.ph !== 'X') continue
    if (event.cat === 'impact' || (event.cat === 'frame' && event.args.late)) windows.push(event)
    if (event.cat === 'chrome' && names[event.tid] === 'CrGpuMain' && event.dur > 4000) gpuStalls++
    if (event.cat === 'stage') {
      for (const key of ['workerQueueWait', 'returnToPage', 'applyToSubmit'] as const) {
        if (event.name === key) waits[key] += event.dur
      }
    }
  }
  const paths = windows.sort((a, b) => b.dur - a.dur).slice(0, top).map(w => pathFor(w, events, names))
  return {
    paths, waitsMs: Object.fromEntries(Object.entries(waits).map(([k, v]) => [k, v / 1000])),
    gpuStalls, anomalies: Object.fromEntries(anomalies),
  }
}

function pairs(values: Numbers, limit = Infinity) {
  return Object.entries(values).slice(0, limit).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'
}

export function formatTimelineSummary(summary: ReturnType<Timeline['finish']>['summary']): string {
  const lines = [
    `${summary.tracks.join(', ') || 'No tracks'} | ${summary.spanMs} ms | ${summary.events} events${summary.truncated ? ' (truncated, summary covers retained events)' : ''}`,
    'Top cross-thread critical paths / stalls (overlapping ms)',
  ]
  for (const p of summary.paths) {
    lines.push(`  ${p.name} #${p.impact ?? p.frame}${p.onset ? ' onset' : ''} at ${p.startMs} ms, ${p.wallMs} ms wall — ${p.dominant}`,
      '    ' + pairs(p.overlapMs, 14))
    if (Object.keys(p.peakStepStats).length) lines.push('    peak StepStats ' + pairs(p.peakStepStats))
    if (Object.keys(p.anomalies).length) lines.push('    bodies::anomalies ' + pairs(p.anomalies))
  }
  if (!summary.paths.length) lines.push('  none')
  lines.push('Handoffs (ms) ' + pairs(summary.waitsMs), `CrGpuMain stalls > 4 ms: ${summary.gpuStalls}`,
    'bodies::anomalies ' + pairs(summary.anomalies), ...summary.notes)
  return lines.join('\n')
}

const usage = `node engine/perf/timeline.ts [inputs] [options]
Supply at least one capture. Combine only recordings of the same run.
  --autopsy DIR|FILE                play-gate trace directory or capture JSON
  --cpuprofile FILE --frames FILE   explicit play.cpuprofile and frames.json
  --damage FILE                     damage-latency raw JSON
  --chrome-trace FILE               Chrome traceEvents or array
  --census FILE                     play-gate --census JSON
  --offset-ms N                     shift Chrome after clock alignment (signed ms)
  --min-ms N                        minimum Chrome duration (default 1)
  --top N                           worst paths (default 10)
  --max-events N                    includes metadata (default 250000)
  --json                            print machine-readable summary
  --out FILE                        save Chrome Trace JSON after printing
  --help, -h                        this help`

function options(argv: string[]) {
  const file = { type: 'string' } as const
  // parseArgs needs the equals form for a negative option value.
  const args = [...argv]
  const offset = args.indexOf('--offset-ms')
  if (offset >= 0 && /^-\d|^-\./.test(args[offset + 1])) args.splice(offset, 2, '--offset-ms=' + args[offset + 1])
  const { values } = parseArgs({ args, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
    autopsy: file, cpuprofile: file, frames: file, damage: file, 'chrome-trace': file, census: file, out: file,
    'offset-ms': file, 'min-ms': file, top: file, 'max-events': file,
  } })
  for (const [key, value] of Object.entries(values)) if (typeof value === 'string' && !value.trim()) throw Error(`missing --${key} value`)
  if (!values.help && !(values.autopsy || values.cpuprofile || values.damage || values['chrome-trace'] || values.census)) {
    throw Error('supply at least one input (see --help)')
  }
  if (!!values.cpuprofile !== !!values.frames || (values.autopsy && values.frames)) {
    throw Error('use --autopsy or the pair --cpuprofile and --frames')
  }
  const positive = (value: string | undefined, fallback: number, flag: string) => {
    const n = Number(value ?? fallback)
    if (!Number.isSafeInteger(n) || n < 1) throw Error(`expected a positive integer for ${flag}`)
    return n
  }
  return {
    ...values, top: positive(values.top, 10, '--top'), limit: positive(values['max-events'], 250000, '--max-events'),
    minMs: number(Number(values['min-ms'] ?? 1), '--min-ms'),
    offsetMs: number(Number(values['offset-ms'] ?? 0) * 1000, '--offset-ms', true) / 1000,
  }
}

async function load(opts: ReturnType<typeof options>) {
  const { out, autopsy, cpuprofile, frames, damage, census } = opts
  const output = out && existsSync(out) ? statSync(out) : null
  if (out) {
    if (out.endsWith('/') || (output && !output.isFile())) throw Error('--out must name a regular file')
    if (!statSync(dirname(out)).isDirectory()) throw Error('invalid --out parent')
    accessSync(output ? out : dirname(out), constants.W_OK)
  }
  function checkInput(path: string) {
    const input = statSync(path)
    if (!input.isFile()) throw Error(`expected a regular file: ${path}`)
    if (output && output.dev === input.dev && output.ino === input.ino) throw Error('--out would overwrite an input')
    return input
  }
  function read(path: string): unknown {
    const input = checkInput(path)
    // An event budget alone cannot bound JSON.parse, which materializes the input first.
    if (input.size > 128 * 1024 * 1024) throw Error(`${path} exceeds the 128 MiB input limit`)
    try { return JSON.parse(readFileSync(path, 'utf8')) }
    catch (e) { throw Error(`cannot read JSON from ${path}: ${e instanceof Error ? e.message : e}`) }
  }
  const t = new Timeline(opts.limit)
  if (autopsy) {
    const dir = statSync(autopsy).isDirectory(), stem = autopsy.replace(/\.json$/, '')
    const path = dir ? join(autopsy, 'play.cpuprofile') :
      [stem + '.cpuprofile', join(stem + '.trace', 'play.cpuprofile'), join(dirname(autopsy), 'play.cpuprofile')].find(existsSync)
    if (!path || !existsSync(path)) throw Error(`no .cpuprofile for ${autopsy}`)
    const capture = dir ? null : row(read(autopsy), 'capture')
    const ticks = capture?.ticks ? capture : row(read(join(dirname(path), 'frames.json')), 'frames')
    profileEvents(t, row(read(path), 'profile'), ticks)
  } else if (cpuprofile && frames) profileEvents(t, row(read(cpuprofile), 'profile'), row(read(frames), 'frames'))
  if (damage) damageEvents(t, row(read(damage), 'damage'))
  if (census) censusEvents(t, row(read(census), 'census'))
  if (opts['chrome-trace']) {
    checkInput(opts['chrome-trace'])
    await chromeEvents(t, opts['chrome-trace'], opts.minMs, opts.offsetMs)
  }
  return t.finish(opts.top)
}

function print(text: string) {
  return new Promise<void>((resolve, reject) => process.stdout.write(text + '\n', err => err ? reject(err) : resolve()))
}

export async function runTimeline(argv: string[], output = print) {
  const opts = options(argv)
  if (opts.help) return output(usage)
  const { summary, trace } = await load(opts)
  const text = opts.json ? JSON.stringify(summary) : formatTimelineSummary(summary)
  await output(text)
  if (opts.out) writeFileSync(opts.out, JSON.stringify(trace))
}

if (import.meta.main) {
  try { await runTimeline(process.argv.slice(2)) }
  catch (e) {
    console.error('timeline: ' + (e instanceof Error ? e.message : e))
    process.exitCode = 2
  }
}
