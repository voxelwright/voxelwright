// node engine/perf/audio-track.mjs record --out track.json --demolition drive
// node engine/perf/audio-track.mjs compare --base a.json --cand b.json
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { compareAudio } from './tape-lib.mjs'
import { withSF } from './readiness.mjs'

export function normalizeAudioTrack(rawEvents, meta) {
  if (!Array.isArray(rawEvents)) throw Error('expected audio events')
  // One missing cue shifts later ordinals of that kind. Interpret timing
  // shifts only when droppedEvents === 0 && added.length === 0.
  const ordinals = new Map()
  const events = rawEvents.map(({ id, kind, scheduledMs, travelMs, pos }) => {
    const ordinal = (ordinals.get(kind) ?? 0) + 1
    ordinals.set(kind, ordinal)
    return { id: id ?? kind + ':' + ordinal, kind, scheduledMs, travelMs, pos }
  })
  // Use the tape reader's validation, including duplicate IDs and positions.
  compareAudio(events, events)
  const cleanMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? { ...meta } : undefined
  return cleanMeta ? { version: 1, meta: cleanMeta, events } : { version: 1, events }
}

function eventsOf(track) {
  if (Array.isArray(track)) return track
  if (track?.version !== 1 || !Array.isArray(track.events)) throw Error('expected a version 1 audio track')
  return track.events
}

function metaOf(track) {
  return !Array.isArray(track) && track?.meta && typeof track.meta === 'object' && !Array.isArray(track.meta)
    ? track.meta : undefined
}

function countByKind(baseEvents, candEvents) {
  const counts = new Map()
  for (const { kind } of baseEvents) {
    const entry = counts.get(kind) ?? { kind, base: 0, cand: 0 }
    entry.base++
    counts.set(kind, entry)
  }
  for (const { kind } of candEvents) {
    const entry = counts.get(kind) ?? { kind, base: 0, cand: 0 }
    entry.cand++
    counts.set(kind, entry)
  }
  return [...counts.values()]
    .map(entry => ({ ...entry, delta: entry.cand - entry.base }))
    .sort((a, b) =>
      Math.abs(b.delta) - Math.abs(a.delta) ||
      Math.max(b.base, b.cand) - Math.max(a.base, a.cand) ||
      (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
}

export function compareAudioTracks(base, cand, bounds) {
  const a = eventsOf(base), b = eventsOf(cand)
  if (!a.length) throw Error('empty reference audio track')
  const result = compareAudio(a, b, bounds)
  const baseMeta = metaOf(base), candMeta = metaOf(cand)
  return {
    ...result,
    verdict: result.ok ? 'PASS' : 'FAIL',
    baseCount: a.length,
    candCount: b.length,
    byKind: countByKind(a, b),
    ...(baseMeta ? { baseMeta } : {}),
    ...(candMeta ? { candMeta } : {}),
  }
}

function formatMetaValue(key, value) {
  if (value === undefined) return null
  if (value === null) return key === 'demolition' ? 'none' : null
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function formatMeta(label, meta) {
  const known = ['route', 'seconds', 'demolition', 'fired', 'reachedM', 'recordedAt']
  const parts = []
  for (const key of known) {
    const formatted = formatMetaValue(key, meta[key])
    if (formatted !== null) parts.push(`${key}=${formatted}`)
  }
  for (const [key, value] of Object.entries(meta)) {
    if (known.includes(key)) continue
    const formatted = formatMetaValue(key, value)
    if (formatted !== null) parts.push(`${key}=${formatted}`)
  }
  return parts.length ? `${label} meta: ${parts.join(' ')}` : null
}

function metaMismatchWarning(baseMeta, candMeta) {
  if (!baseMeta || !candMeta) return null
  const diffs = []
  for (const key of ['route', 'demolition', 'seconds']) {
    const a = baseMeta[key], b = candMeta[key]
    if (a === undefined && b === undefined) continue
    const av = a ?? (key === 'demolition' ? 'none' : 'unset')
    const bv = b ?? (key === 'demolition' ? 'none' : 'unset')
    if (av !== bv) diffs.push(`${key}: ${av} vs ${bv}`)
  }
  return diffs.length ? `warning: metadata mismatch (${diffs.join(', ')})` : null
}

function formatIds(label, ids, limit = 10) {
  if (!ids?.length) return null
  const head = ids.slice(0, limit).join(', ')
  return ids.length > limit
    ? `${label} (first ${limit} of ${ids.length}): ${head}`
    : `${label} (${ids.length}): ${head}`
}

export function formatAudioCompare(result) {
  const droppedCount = result.droppedEvents ?? result.dropped?.length ?? 0
  const addedCount = result.added?.length ?? 0
  const invalidTiming = droppedCount > 0 || addedCount > 0
  const fmtMs = v => Number.isFinite(v) ? v.toFixed(2) : 'n/a'
  const maxLimit = Number.isFinite(result.bounds?.maxShiftMs) ? ` (limit ${result.bounds.maxShiftMs})` : ''
  const p99Limit = Number.isFinite(result.bounds?.maxP99Ms) ? ` (limit ${result.bounds.maxP99Ms})` : ''
  const overParts = []
  if (Number.isFinite(result.shiftedOver10ms)) overParts.push(`>10ms=${result.shiftedOver10ms}`)
  if (Number.isFinite(result.shiftedOver25ms)) overParts.push(`>25ms=${result.shiftedOver25ms}`)
  const overText = overParts.length ? `, ${overParts.join(', ')}` : ''
  const lines = [
    `audio-track compare: ${result.verdict}  base=${result.baseCount} cand=${result.candCount} matched=${result.matched} dropped=${droppedCount} added=${addedCount}`,
    `timing: maxShift=${fmtMs(result.maxShiftMs)} ms${maxLimit}, p99Shift=${fmtMs(result.p99Ms)} ms${p99Limit}${overText}${invalidTiming ? ' (timing shifts invalid while dropped/added > 0)' : ''}`,
  ]
  const baseLine = result.baseMeta ? formatMeta('base', result.baseMeta) : null
  const candLine = result.candMeta ? formatMeta('cand', result.candMeta) : null
  if (baseLine) lines.push(baseLine)
  if (candLine) lines.push(candLine)
  const mismatch = metaMismatchWarning(result.baseMeta, result.candMeta)
  if (mismatch) lines.push(mismatch)
  const diffs = (result.byKind ?? []).filter(row => row.delta !== 0)
  if (diffs.length) {
    lines.push('By kind (top deltas):')
    const shown = diffs.slice(0, 15)
    const kw = Math.max(4, ...shown.map(r => r.kind.length))
    const bw = Math.max(4, ...shown.map(r => String(r.base).length))
    const cw = Math.max(4, ...shown.map(r => String(r.cand).length))
    const fmtDelta = d => d > 0 ? '+' + d : String(d)
    const dw = Math.max(5, ...shown.map(r => fmtDelta(r.delta).length))
    lines.push(`  ${'kind'.padEnd(kw)}  ${'base'.padStart(bw)}  ${'cand'.padStart(cw)}  ${'delta'.padStart(dw)}`)
    for (const row of shown) {
      lines.push(`  ${row.kind.padEnd(kw)}  ${String(row.base).padStart(bw)}  ${String(row.cand).padStart(cw)}  ${fmtDelta(row.delta).padStart(dw)}`)
    }
    if (diffs.length > 15) lines.push(`  ... and ${diffs.length - 15} more kinds`)
  }
  const droppedLine = formatIds('dropped', result.dropped, 10)
  const addedLine = formatIds('added', result.added, 10)
  if (droppedLine) lines.push(droppedLine)
  if (addedLine) lines.push(addedLine)
  return lines.join('\n')
}

// Runs on the page. Keep the audio clock relative to window open, including
// time to the first event. Re-centering each take at its first sound would
// hide a uniform onset regression. Observe successful starts and the actual
// worklet note packets, never invoke hear/probePath a second time.
function install({ armed = true, originSec = 0 }) {
  const events = [], pending = []
  let current, voice
  function emit(when, meta, fallback) {
    const travel = meta?.travels ? Math.max(0, when - meta.emission) : 0
    events.push({ kind: meta?.kind ?? fallback, scheduledMs: (when - travel - originSec) * 1000,
      travelMs: travel * 1000, pos: meta?.pos ?? [0, 0, 0] })
  }
  const proto = globalThis.AudioBufferSourceNode?.prototype
  if (proto) {
    const start = proto.start
    proto.start = function (when = 0, ...rest) {
      const result = start.call(this, when, ...rest)
      // Outside a voice call the source may be an asynchronously loaded
      // ambience bed or radio track. Only standalone Web Audio uses "buffer".
      if (armed && (!voice || current)) {
        const onset = Math.max(when, this.context?.currentTime ?? 0)
        emit(onset, current, 'buffer')
        if (current) current.sampled = true
      }
      return result
    }
  }
  // sound.ts batches twelve words per synth note. A head cue can flush
  // inside play(), so enqueue its metadata before calling through.
  const port = globalThis.MessagePort?.prototype
  if (port) {
    const post = port.postMessage
    port.postMessage = function (packet, ...args) {
      if (armed && voice && packet?.notes instanceof Float64Array) {
        const notes = packet.notes
        for (let i = 0; i < notes.length; i += 12) {
          emit(notes[i] / voice.context.sampleRate, pending.shift(), 'synth:' + notes[i + 1])
        }
      }
      return post.call(this, packet, ...args)
    }
  }
  function begin() {
    voice = globalThis.engine.ears.voice
    voice.flush()
    originSec = voice.context.currentTime
    events.length = 0
    armed = true
    for (const method of ['play', 'head', 'hold', 'holdSample']) {
      const original = voice[method]
      if (!original) continue
      voice[method] = function (patch, how = {}, ...args) {
        const previous = current
        const meta = current = {
          kind: [patch.how, patch.shape ?? 'custom', patch.pitch].join('/'),
          pos: method !== 'head' && how.at ? Array.from(how.at) : [0, 0, 0],
          travels: method !== 'head' && how.at && how.travels !== false,
          emission: how.when ?? voice.context.currentTime + (how.after ?? 0),
        }
        if (method !== 'holdSample') pending.push(meta)
        let accepted
        try {
          accepted = original.call(this, patch, how, ...args)
          return accepted
        } finally {
          if ((!accepted || meta.sampled) && pending.at(-1) === meta) pending.pop()
          current = previous
        }
      }
    }
    for (const method of ['playSfx', 'holdSfx']) {
      const original = voice.ai?.[method]
      if (!original) continue
      voice.ai[method] = function (cue, ...args) {
        if (current) current.kind = cue
        return original.call(this, cue, ...args)
      }
    }
  }
  globalThis.__audioTrack = { events, begin, finish() {
    voice?.flush()
    armed = false
    if (pending.length) throw Error('unmatched synth note metadata: ' + pending.length)
    return events
  } }
}

export function audioRecorderInitScript(options = {}) {
  return '(' + install + ')(' + JSON.stringify(options) + ')'
}

export async function writeAudioTrack(path, track) {
  // tape.mjs currently passes the parsed JSON directly to compareAudio,
  // which accepts a bare array. Publish it alongside the versioned track.
  const tapePath = path + '.events.json'
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(track) + '\n')
  await writeFile(tapePath, JSON.stringify(track.events) + '\n')
  return { path, tapePath, count: track.events.length }
}

async function record(opts) {
  const seconds = Number(opts.seconds ?? 30)
  if (!opts.out || (opts.demolition !== undefined && opts.demolition !== 'drive') ||
      !Number.isFinite(seconds) || seconds <= 0) throw Error(usage)
  const init = { content: audioRecorderInitScript({ armed: false }) }
  return withSF({ ...opts, init }, async ({ page, drive, fire, errors }) => {
    await page.waitForFunction(() => engine.ears?.voice?.running, null, { timeout: 15_000 })
    await page.evaluate(() => globalThis.__audioTrack.begin())
    if (opts.demolition) await fire()
    const [route] = await Promise.all([drive(seconds), page.waitForTimeout(seconds * 1000)])
    const { events, fired } = await page.evaluate(() => ({
      events: globalThis.__audioTrack.finish(), fired: globalThis.__stopDemolition?.().fired,
    }))
    if (errors.length) throw Error(errors.join('\n'))
    if (!events.length || (opts.demolition && !fired)) throw Error('missing scheduled audio or demolition shots')
    const meta = {
      route: opts.route ?? 'clay',
      demolition: opts.demolition ?? null,
      seconds,
      fired: fired ?? 0,
      reachedM: route.reachedM ?? null,
      recordedAt: new Date().toISOString(),
    }
    return { ...await writeAudioTrack(opts.out, normalizeAudioTrack(events, meta)), meta, fired, reachedM: route.reachedM }
  })
}

const usage = `node engine/perf/audio-track.mjs <command> [--json]
  record --out FILE [--route clay|columbus] [--demolition drive] [--dist DIR] [--seconds 30]
  compare --base FILE --cand FILE [--max-shift-ms 10] [--max-p99-ms 10]
FILE contains {version:1, meta?, events:[{id,kind,scheduledMs,travelMs,pos}]}.
Use FILE.events.json with tape verify --audio-base or --audio-cand.
Times are relative to recording start on the page audio clock. Compare
matching scenes and durations. Added or dropped events always fail and can
shift later ordinals. Interpret timing shifts only when droppedEvents === 0
and added.length === 0. Exit 0 on success, 1 on mismatch, 2 on error.`
async function main() {
  const args = process.argv.slice(2)
  const command = args.splice(args[0] === '--json' ? 1 : 0, 1)[0]
  if ([command, ...args].some(arg => arg === '--help' || arg === '-h')) return console.log(usage)
  const str = { type: 'string' }, json = { type: 'boolean' }
  let result, opts
  if (command === 'record') {
    opts = parseArgs({ args, options: { out: str, dist: str, seconds: str, route: str, demolition: str, json } }).values
    result = await record(opts)
    if (result.errors) throw Error(result.errors.join('\n'))
  } else if (command === 'compare') {
    opts = parseArgs({ args, options: { base: str, cand: str, 'max-shift-ms': str, 'max-p99-ms': str, json } }).values
    if (!opts.base || !opts.cand) throw Error(usage)
    for (const flag of ['max-shift-ms', 'max-p99-ms']) {
      if (opts[flag] !== undefined && !opts[flag].trim()) throw Error('empty --' + flag)
    }
    const read = async path => JSON.parse(await readFile(path, 'utf8'))
    result = compareAudioTracks(await read(opts.base), await read(opts.cand), {
      maxShiftMs: Number(opts['max-shift-ms'] ?? 10), maxP99Ms: Number(opts['max-p99-ms'] ?? 10),
    })
    if (!result.ok) process.exitCode = 1
  } else throw Error(usage)
  if (opts.json) console.log(JSON.stringify(result))
  else if (result.path) console.log('Recorded', result.count, 'events in', result.path, '\nUse with tape verify:', result.tapePath)
  else console.log(formatAudioCompare(result))
}

if (import.meta.main) main().catch(error => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }))
  else console.error(error.message)
  process.exitCode = 2
})
