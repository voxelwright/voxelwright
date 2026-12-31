// Why frames came late (#2862): the analysis, with no files and no console (autopsy.mjs has those).
//
// Chrome's samples of the page's thread are laid over the frames of a run, and the frames just before a late one are
// compared with those of a smooth stretch near it. test/play-trace.mjs says what ran in the late frames; this says
// what ran there that does not usually run, and also looks where a late frame's cause mostly is: before it.
//
// The frame model. A stamp is the page's clock as a frame's callback ran; frame N's gap ENDS at stamp N, so what can
// have made frame N late is what ran between stamp N-1 and stamp N:
//
//   stamp N-1                                      stamp N
//      | frame N-1's callback | tasks, GC, waiting   | frame N's callback |
//        `prevFrame`            `between`              `onset`
//
// A stamp read as the callback starts (the play gate's) leaves frame N's own work after the gap it is blamed for. A
// stamp read as the work ends has it inside. `stampPhase` (0 start .. 1 end) is measured from the profile, and frame
// N's own work counts toward the score by that much.
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { MARK_NAME } from '../test/play-trace.mjs'
import { WASM_FRAME } from './wasm-symbols.mjs'

export const REPORT_FORMAT = 'voxelwright-autopsy'
export const REPORT_VERSION = 1
export const DIAGNOSES = ['cpu-on-frame', 'cpu-prev-carryover', 'off-tick-async', 'gc-stall', 'gpu-bound', 'unattributed', 'no-misses']
export const DEFAULTS = { thresholdMs: 25, onTimeFrames: 4, controlWindow: 40, top: 15, frameRoot: null }
/** How many characters of a bundle's line a snippet shows, and the least and most that can be asked for. */
export const DEFAULT_SNIPPET_CHARS = 240
export const SNIPPET_CHARS_RANGE = [40, 2000]

// A difference below this is not called a cause: about four samples of the profiler.
const CAUSE_MS = 1
// Longer than this between two samples, the profiler itself was held, and nobody knows what ran.
const BLIND_MS = 1.5
const NO_SAMPLE = '(no sample)'

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[xs.length >> 1] : 0)
const round = (x) => Math.round(x * 1000) / 1000

// ── The clocks ──

/**
 * The profiler's clock less the page's, from the marks `startTrace` made (the method of test/play-trace.mjs): each
 * mark's samples lie inside the stretch the page timed, so each bounds the offset from both sides.
 * `{ ok, offset, syncMs, warning }`, or `{ ok: false, why }` when the marks do not agree.
 */
export function alignClocks({ at, isMark, marks }) {
  const runs = []
  let run = null
  for (let i = 0; i < at.length; i++) {
    if (!isMark(i)) continue
    const mark = marks[runs.length - 1]
    // (A mark the page did not report has no length to go by: it is one run while its samples come close together.)
    if (run && (mark ? at[i] - run.first <= mark[1] - mark[0] + 0.5 : at[i] - run.last < 5)) run.last = at[i]
    else runs.push((run = { first: at[i], last: at[i] }))
  }
  if (!runs.length || runs.length !== marks.length) return { ok: false, why: `the profile holds ${runs.length} clock marks and the page made ${marks.length}: the clocks cannot be laid together. Is this profile from the same run as the frames?` }
  const lo = Math.max(...runs.map((r, k) => r.last - marks[k][1])), hi = Math.min(...runs.map((r, k) => r.first - marks[k][0]))
  const syncMs = Math.abs(hi - lo)
  if (hi < lo - 0.5 || syncMs > 2) return { ok: false, why: `the clock marks diverge by ${syncMs.toFixed(1)} ms (at most ${hi < lo ? '0.5' : '2'}): the blame would be a guess. Record the run again` }
  return { ok: true, offset: (lo + hi) / 2, syncMs, warning: syncMs > 0.5 ? `the clock marks agree only to ${syncMs.toFixed(2)} ms: work within that of a frame's edge may be laid to its neighbour` : null }
}

// ── The names ──

const ENGINE_FRAMES = { '(idle)': 'idle', '(garbage collector)': 'gc', '(program)': 'browser', [NO_SAMPLE]: 'unknown' }
const wasmWrapper = (name) => /^(js-to-wasm|wasm-to-js|wasm-to-capi)\b/.test(name)
const rustWrapper = (name) => /^<?core::ops::function::|^<.* as core::ops::function::|__rust_begin_short_backtrace/.test(name)

function lineOf(cf) {
  const given = cf.location // a profile laid over its source maps
  if (given?.src) return `${given.src}:${given.line}`
  if (!cf.url) return ''
  let path = cf.url
  try { path = new URL(cf.url).pathname.replace(/^\/+/, '') } catch { /* said as it is */ }
  // A bundle is a few long lines: the column is what tells its functions apart.
  return `${path}:${cf.lineNumber + 1}${/-[0-9a-f]{8}\.js$/.test(path) ? `:${cf.columnNumber + 1}` : ''}`
}

/** Every node as `{ kind, name, fileLine }`, wrappers as null; a wasm function by its name when `symbols` has it. */
function decodeNodes(profile, symbols) {
  const names = new Map((symbols?.functions ?? []).map((f) => [f.index, f.name]))
  const out = new Map()
  for (const { id, callFrame: cf } of profile.nodes) {
    const raw = cf.functionName, special = ENGINE_FRAMES[raw]
    if (raw === '(root)' || wasmWrapper(raw)) { out.set(id, null); continue }
    if (special) { out.set(id, { kind: special, name: raw, fileLine: '' }); continue }
    const wasm = WASM_FRAME.exec(raw)
    if (wasm || /\.wasm$|^wasm:/.test(cf.url)) {
      const name = (wasm && names.get(Number(wasm[1]))) || raw
      out.set(id, rustWrapper(name) ? null : { kind: 'wasm', name, fileLine: `${(cf.url.split('/').pop() || 'wasm')}${wasm ? `#${wasm[1]}` : ''}` })
      continue
    }
    out.set(id, { kind: 'js', name: raw || '(anonymous)', fileLine: lineOf(cf), url: cf.url || '', lineNumber: cf.lineNumber, columnNumber: cf.columnNumber })
  }
  return out
}

const VLQ_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const VLQ_VAL = new Int8Array(128).fill(-1)
for (let i = 0; i < VLQ_CHARS.length; i++) VLQ_VAL[VLQ_CHARS.charCodeAt(i)] = i

/** Minimal V3 sourcemap lookup for 0-based `(line, col)`: returns `{ source, line }` (1-based line) or null. */
function lookupSourceMap(map, targetLine, targetCol) {
  if (!map || !Array.isArray(map.sources) || !map.sources.length) return null
  if (typeof map.mappings === 'string' && map.mappings.length) {
    const groups = map.mappings.split(';')
    if (targetLine < groups.length) {
      let srcIdx = 0, srcLine = 0
      let best = null
      for (let ln = 0; ln <= targetLine; ln++) {
        let genCol = 0
        const group = groups[ln]
        if (!group) continue
        let i = 0
        while (i < group.length) {
          if (group[i] === ',') { i++; continue }
          const fields = []
          while (i < group.length && group[i] !== ',') {
            let value = 0, shift = 0, cont = true
            while (cont) {
              const code = group.charCodeAt(i++)
              const digit = code < 128 ? VLQ_VAL[code] : -1
              if (digit < 0) return null
              cont = (digit & 32) !== 0
              value += (digit & 31) << shift
              shift += 5
            }
            fields.push((value & 1) ? -(value >> 1) : (value >> 1))
          }
          if (fields.length < 1) continue
          genCol += fields[0]
          if (fields.length >= 4) {
            srcIdx += fields[1]
            srcLine += fields[2]
            if (ln === targetLine && genCol <= targetCol && typeof map.sources[srcIdx] === 'string') {
              best = { source: map.sources[srcIdx], line: srcLine + 1 }
            }
          }
        }
      }
      if (best) return best
    }
  }
  if (map.sources.length === 1 && typeof map.sources[0] === 'string') return { source: map.sources[0], line: null }
  return null
}

function loadSourceMap(realTarget, realRoot) {
  const mapPath = `${realTarget}.map`
  try {
    if (!existsSync(mapPath) || !statSync(mapPath).isFile()) return null
    const realMap = realpathSync(mapPath)
    const rel = relative(realRoot, realMap)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
    const parsed = JSON.parse(readFileSync(realMap, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch { return null }
}

function assertSnippetChars(width) {
  const [least, most] = SNIPPET_CHARS_RANGE
  if (!Number.isInteger(width) || width < least || width > most) throw new Error(`snippetChars should be a whole number from ${least} to ${most}, not ${width}`)
}

// The dist-relative script path for a snippet, before any filesystem checks.
export function bundleScriptPath(url, line) {
  if (!url || typeof url !== 'string') return null
  if (!Number.isInteger(line) || line < 0) return null
  if (url.includes('\0')) return null

  let rawPath
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase()
  if (scheme) {
    if (scheme !== 'http' && scheme !== 'https') return null
    const rest = url.slice(scheme.length + 1).replace(/^\/\//, '')
    const slash = rest.indexOf('/')
    if (slash < 0) return null
    rawPath = rest.slice(slash).split(/[?#]/)[0]
  } else {
    rawPath = url.split(/[?#]/)[0]
  }

  let decoded
  try { decoded = decodeURIComponent(rawPath) } catch { return null }
  if (decoded.includes('\0') || decoded.split(/[/\\]/).includes('..')) return null
  const rel = decoded.replace(/^[/\\]+/, '')
  if (!rel || !/\.(?:m?js|cjs)$/i.test(rel)) return null
  return rel
}

/**
 * Extracts a compact single-line snippet of `width` characters at V8 0-based `(line, col)` from a JS bundle inside `distDir`.
 * V8 gives where a function starts, so a quarter of it is before `col` and the rest, the function's own body, after.
 * Refuses path traversal outside `distDir`, ignores non-JS/Wasm/missing files cleanly, and returns null if unavailable.
 * Throws when `width` is not a whole number in `SNIPPET_CHARS_RANGE`.
 */
export function resolveBundleSnippet(distDir, url, line, col, cache = null, width = DEFAULT_SNIPPET_CHARS) {
  assertSnippetChars(width)
  if (!distDir || typeof distDir !== 'string') return null
  const rel = bundleScriptPath(url, line)
  if (!rel) return null

  const root = resolve(distDir)
  const target = resolve(root, rel)
  const relFromRoot = relative(root, target)
  if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) return null

  let entry = cache?.get(target)
  if (entry === undefined) {
    try {
      if (!existsSync(target) || !statSync(target).isFile()) {
        cache?.set(target, null)
        return null
      }
      const realRoot = realpathSync(root)
      const realTarget = realpathSync(target)
      const realRel = relative(realRoot, realTarget)
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
        cache?.set(target, null)
        return null
      }
      const text = readFileSync(realTarget, 'utf8')
      entry = { lines: text.split(/\r?\n/), map: loadSourceMap(realTarget, realRoot) }
      cache?.set(target, entry)
    } catch {
      cache?.set(target, null)
      return null
    }
  }
  if (!entry || line >= entry.lines.length) return null

  const rawLine = entry.lines[line]
  const c = Number.isInteger(col) && col >= 0 ? Math.min(col, rawLine.length) : 0
  const beforeLen = Math.floor(width * 0.25)
  let start = Math.max(0, c - beforeLen)
  const end = Math.min(rawLine.length, start + width)
  if (end - start < width && start > 0) start = Math.max(0, end - width)
  const clean = (s) => s.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ')
  const before = clean(rawLine.slice(start, c))
  const after = clean(rawLine.slice(c, end))
  let out = `${start > 0 ? '…' : ''}${before}▸${after}${end < rawLine.length ? '…' : ''}`.trim()
  if (entry.map) {
    const mapped = lookupSourceMap(entry.map, line, c)
    if (mapped) out += ` [${mapped.source}${mapped.line != null ? `:${mapped.line}` : ''}]`
  }
  return out
}

const fileOf = (f) => f.fileLine.replace(/(:\d+)+$/, '')

/** The page's own bindings: functions that do nothing but enter wasm, in a file with many such. A call site is above them. */
function findGlue(profile, decoded) {
  const entries = new Map(), only = new Map(), byId = new Map(profile.nodes.map((n) => [n.id, n]))
  // What a node calls, past the wrappers V8 puts at the border.
  const calls = (n) => (n?.children ?? []).flatMap((c) => (decoded.get(c) ? [decoded.get(c)] : calls(byId.get(c))))
  for (const n of profile.nodes) {
    const f = decoded.get(n.id)
    if (f?.kind !== 'js') continue
    const called = calls(n), k = keyOf(f), wasm = called.filter((c) => c.kind === 'wasm')
    if (called.length) only.set(k, (only.get(k)?.yes ?? true) && wasm.length === called.length ? { yes: true, f } : { yes: false, f })
    for (const c of wasm) entries.set(fileOf(f), (entries.get(fileOf(f)) ?? new Set()).add(c.name))
  }
  return new Set([...only].filter(([, { yes, f }]) => yes && entries.get(fileOf(f))?.size >= 8).map(([k]) => k))
}

const keyOf = (f) => `${f.name}\u0000${f.fileLine}`

// ── The GPU ──

const NOT_A_PASS = new Set(['totalGpuMs', 'marchMs', 'spanMs', 'marchSpan', 'queueWaitMs', 'gpuInFlight', 'stampedPasses'])
const passesOf = (o) => Object.entries(o ?? {}).filter(([k, v]) => typeof v === 'number' && !NOT_A_PASS.has(k))
const passSum = (o) => (typeof o === 'number' ? o : typeof o?.totalGpuMs === 'number' ? o.totalGpuMs : passesOf(o).reduce((a, [, v]) => a + v, 0))

// ── The samples ──

const BLIND_FRAME = { kind: 'unknown', name: NO_SAMPLE, fileLine: '' }

/** Every sample in the order of its time (V8 now and then writes one early), in ms on the profiler's clock. */
function orderSamples(profile) {
  const rawAt = new Float64Array(profile.samples.length)
  let t = profile.startTime ?? 0
  for (let i = 0; i < rawAt.length; i++) { t += profile.timeDeltas[i]; rawAt[i] = t / 1000 }
  const order = Uint32Array.from(rawAt, (_, i) => i).sort((a, b) => rawAt[a] - rawAt[b] || a - b)
  const at = Float64Array.from(order, (i) => rawAt[i]), ids = Array.from(order, (i) => profile.samples[i])
  const byId = new Map(profile.nodes.map((n) => [n.id, n]))
  for (const id of new Set(ids)) if (!byId.has(id)) throw new Error(`the profile has samples of node ${id}, which it does not hold: the file is damaged`)
  return { at, ids, byId }
}

/** Each sampled stack once by its node, outermost first, without wrappers. */
function sampledStacks(profile, ids, decoded) {
  const parent = new Map(), stacks = new Map()
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id)
  for (const id of new Set(ids)) {
    const frames = []
    for (let n = id; n !== undefined; n = parent.get(n)) { const f = decoded.get(n); if (f) frames.push(f) }
    frames.reverse()
    stacks.set(id, frames.length ? frames : [BLIND_FRAME])
  }
  return stacks
}

// ── The whole run (#2883): what every frame pays, which a late frame less a smooth one cancels out ──

const DRILL = { targets: 5, callers: 8, children: 12 }
// The caller of a function nothing called: the browser entered it.
const ROOT_FRAME = { kind: 'root', name: '(root)', fileLine: '' }
// Two functions on one line of a file that is no bundle have one `fileLine`: here the column tells them apart too.
const exactKey = (f) => `${keyOf(f)}\u0000${f.kind}\u0000${f.columnNumber ?? ''}`

/**
 * The profile as `{ totalMs, activeMs, idleMs, stacks: [{ frames, keys, ms }], rows }`, idle stacks left out, with a row
 * a function: `{ frame, inclusiveMs, selfMs }`. A sample lasts until the next one, as in `autopsy`. The clock marks are
 * the recorder's own work, not the page's, and count nowhere.
 */
function weighStacks(profile, symbols) {
  assertProfile(profile)
  const { at, ids } = orderSamples(profile), byStack = new Map()
  let idleMs = 0, activeMs = 0
  for (let i = 0; i < ids.length; i++) {
    // (The last sample lasts until the profiler stopped, when the profile says when that was.)
    const ms = i + 1 < at.length ? at[i + 1] - at[i] : Math.max(0, (profile.endTime ?? 0) / 1000 - at[i])
    byStack.set(ids[i], (byStack.get(ids[i]) ?? 0) + ms)
  }
  const decoded = sampledStacks(profile, byStack.keys(), decodeNodes(profile, symbols)), stacks = [], rows = new Map()
  for (const [id, ms] of byStack) {
    const frames = decoded.get(id)
    // (A mark reads the clock as it waits, so much of its time is in what it calls.)
    if (frames.some((f) => f.name === MARK_NAME)) continue
    if (frames.at(-1).kind === 'idle') { idleMs += ms; continue }
    activeMs += ms
    const keys = frames.map(exactKey)
    stacks.push({ frames, keys, ms })
    frames.forEach((frame, i) => {
      let row = rows.get(keys[i])
      if (!row) rows.set(keys[i], (row = { frame, inclusiveMs: 0, selfMs: 0 }))
      // A function that calls itself is in the stack more than once, and the sample's time is one.
      if (keys.indexOf(keys[i]) === i) row.inclusiveMs += ms
    })
    rows.get(keys.at(-1)).selfMs += ms
  }
  return { totalMs: activeMs + idleMs, activeMs, idleMs, stacks, rows }
}

/** `(frame) => snippet or null` from the built bundle in `dist`. */
function snippetsOf(dist, snippetChars = DEFAULT_SNIPPET_CHARS) {
  assertSnippetChars(snippetChars)
  const cache = new Map()
  return (frame) => (dist && frame?.kind === 'js' ? resolveBundleSnippet(dist, frame.url, frame.lineNumber, frame.columnNumber, cache, snippetChars) : null)
}

function sayFrame(frame, snippetFor) {
  const snippet = snippetFor(frame)
  // (`col` counts from 1, as in `fileLine`; wasm and the browser's own functions have none.)
  return { name: frame.name, kind: frame.kind, file: fileOf(frame).replace(/#\d+$/, ''), fileLine: frame.fileLine, col: frame.columnNumber >= 0 ? frame.columnNumber + 1 : null, ...(snippet ? { snippet } : {}) }
}
const pctOf = (ms, whole) => (whole > 0 ? round((100 * ms) / whole) : 0)
// (Alike, they keep the order they were met in: a caller before what it calls.)
const byInclusive = (a, b) => b.inclusiveMs - a.inclusiveMs

/**
 * Where the whole run's time went: `{ totalMs, activeMs, idleMs, topInclusive, topSelf }`. `inclusiveMs` is the time a
 * function was anywhere in the stack, `selfMs` the time it was the innermost. Idle is no function's, and `pctActive` is
 * of the time that was not idle.
 */
export function summarizeProfile(profile, { symbols = null, dist = null, top = DEFAULTS.top, snippetChars } = {}) {
  const { totalMs, activeMs, idleMs, rows } = weighStacks(profile, symbols), snippetFor = snippetsOf(dist, snippetChars)
  const say = (r) => ({ ...sayFrame(r.frame, snippetFor), inclusiveMs: round(r.inclusiveMs), selfMs: round(r.selfMs), pctActive: pctOf(r.inclusiveMs, activeMs), pctSelf: pctOf(r.selfMs, activeMs) })
  const all = [...rows.values()]
  return {
    totalMs: round(totalMs), activeMs: round(activeMs), idleMs: round(idleMs),
    topInclusive: [...all].sort(byInclusive).slice(0, top).map(say),
    topSelf: all.filter((r) => r.selfMs > 0).sort((a, b) => b.selfMs - a.selfMs || b.inclusiveMs - a.inclusiveMs).slice(0, top).map(say),
  }
}

function drillPattern(pattern) {
  try { return new RegExp(pattern, 'i') } catch (e) { throw new Error(`--drill ${pattern} is not a regular expression (${e.message}). Escape what should be read as it is, like \\( or \\$`) }
}

/**
 * The functions `pattern` finds (a regular expression, any case, in the name, the file and line, "name file:line", or the
 * snippet), each with who called it and what it called: `{ pattern, activeMs, matched, targets }`.
 *
 * One sample counts once for each different caller and callee of the target in its stack, so none of them exceeds the
 * target. In a mutual recursion (target, X, target, Y) both X and Y are callees, and callees can add up to more than it.
 * The target's calls to itself are neither. A child's `selfMs` is its own time while the target called it, not its self
 * time in the whole run.
 */
export function drillProfile(profile, pattern, { symbols = null, dist = null, top = DRILL.targets, snippetChars } = {}) {
  const wanted = drillPattern(pattern)
  const { activeMs, stacks, rows } = weighStacks(profile, symbols), snippetFor = snippetsOf(dist, snippetChars)
  const matchOf = (f) => {
    if (wanted.test(f.name)) return 'name'
    if ([fileOf(f), f.fileLine, `${f.name} ${f.fileLine}`].some((s) => wanted.test(s))) return 'file'
    return wanted.test(snippetFor(f) ?? '') ? 'snippet' : null
  }
  const found = [...rows].map(([key, row]) => ({ key, ...row, matchedBy: matchOf(row.frame) })).filter((r) => r.matchedBy).sort(byInclusive)
  const targets = found.slice(0, top).map(({ key, frame, inclusiveMs, selfMs, matchedBy }) => {
    const callers = new Map(), children = new Map()
    const add = (table, k, f, ms, self) => {
      let row = table.get(k)
      if (!row) table.set(k, (row = { frame: f, inclusiveMs: 0, selfMs: 0 }))
      row.inclusiveMs += ms
      if (self) row.selfMs += ms
    }
    for (const { frames, keys, ms } of stacks) {
      if (!keys.includes(key)) continue
      const above = new Map(), below = new Map()
      keys.forEach((k, i) => {
        if (k !== key) return
        if (i === 0) above.set('', ROOT_FRAME)
        else if (keys[i - 1] !== key) above.set(keys[i - 1], frames[i - 1])
        if (i + 1 < keys.length && keys[i + 1] !== key) below.set(keys[i + 1], frames[i + 1])
      })
      for (const [k, f] of above) add(callers, k, f, ms, false)
      for (const [k, f] of below) add(children, k, f, ms, k === keys.at(-1))
    }
    const list = (table, most, self) => [...table.values()].sort(byInclusive).slice(0, most).map((r) => ({ ...sayFrame(r.frame, snippetFor), inclusiveMs: round(r.inclusiveMs), ...(self ? { selfMs: round(r.selfMs) } : {}) }))
    return {
      ...sayFrame(frame, snippetFor), matchedBy, inclusiveMs: round(inclusiveMs), selfMs: round(selfMs), pctActive: pctOf(inclusiveMs, activeMs),
      callerCount: callers.size, childCount: children.size, callers: list(callers, DRILL.callers, false), children: list(children, DRILL.children, true),
    }
  })
  return { pattern, activeMs: round(activeMs), matched: found.length, targets }
}

// ── The analysis ──

/** Throws when `profile` is not a `.cpuprofile`. */
export function assertProfile(profile) {
  if (!Array.isArray(profile?.nodes) || !profile.nodes.every((n) => typeof n?.callFrame?.functionName === 'string') || !Array.isArray(profile.samples) || profile.samples.length !== profile.timeDeltas?.length) throw new Error('the profile is not a .cpuprofile (it needs `nodes` with a `callFrame` each, and `samples` and `timeDeltas` of one length)')
}

/**
 *   profile   Chrome's `.cpuprofile`
 *   marks     `[[t0, t1], ...]`: the clock marks on the page's clock (ms)
 *   ticks     the page's clock at each frame (ms)
 *   gaps      optional: each frame's gap by the page's own count, one a tick (the gap that ends at it)
 *   gpuFrames optional: each frame's GPU passes, one a tick: `{ march: 4.1, glow: 0.3 }`, or a total
 *   gpuSamples optional: the capture's readings of the passes through the run (about one a second): a level, not blame
 *   symbols   a table of wasm-symbols.mjs that was verified for this profile
 *   dist      optional: built dist folder for resolving minified JS bundle snippets
 *   options   `DEFAULTS`, and `inclusive: true` to add `profileSummary` (summarizeProfile), `drill: <pattern>` to add
 *             `drill` (drillProfile): both are of the whole profile, not of the late frames
 *   snippetChars optional, here or in `options`: how many characters each snippet from `dist` shows
 * Returns the report (`REPORT_FORMAT`); throws, saying why, when the inputs cannot be trusted.
 */
export function autopsy({ profile, marks, ticks, gaps = null, gpuFrames = null, gpuSamples = null, budgetMs = null, symbols = null, dist = null, options = {}, snippetChars = options.snippetChars }) {
  const opt = { ...DEFAULTS, ...options }
  const distDir = dist ?? opt.dist ?? null, snippetFor = snippetsOf(distDir, snippetChars)
  assertProfile(profile)
  if (opt.drill) drillPattern(opt.drill)
  // The first frame that can be judged has K gaps before it, and the last frame of all is not judged.
  const K = opt.onTimeFrames
  if (!Array.isArray(ticks) || ticks.length < K + 3) throw new Error(`the capture holds ${ticks?.length ?? 'no'} frame ticks: at least ${K + 3} are needed to find a late frame after ${K} on time. Record a longer run, or lower --on-time-frames`)
  for (let i = 1; i < ticks.length; i++) if (!(ticks[i] >= ticks[i - 1])) throw new Error(`the frame ticks go back in time at frame ${i} (${ticks[i - 1]}, then ${ticks[i]})`)
  if (!Array.isArray(marks) || !marks.length) throw new Error('the capture has no clock marks (`marks`): record it with `play-gate.mjs --trace <dir>`')
  for (const [what, list] of [['gaps', gaps], ['gpuFrames', gpuFrames]]) if (list && list.length !== ticks.length) throw new Error(`the capture has ${list.length} \`${what}\` for ${ticks.length} frames: they must be one a frame`)
  const warnings = []
  const count = ticks.length

  const { at, ids, byId } = orderSamples(profile)
  const isMark = (i) => byId.get(ids[i]).callFrame.functionName === MARK_NAME
  const clocks = alignClocks({ at, isMark, marks })
  if (!clocks.ok) throw new Error(clocks.why)
  if (clocks.warning) warnings.push(clocks.warning)
  for (let i = 0; i < at.length; i++) at[i] -= clocks.offset

  const decoded = decodeNodes(profile, symbols)
  const blind = BLIND_FRAME
  const stacks = sampledStacks(profile, ids, decoded)
  const start = ticks[0], end = ticks[count - 1]
  const spans = new Float64Array(at.length)
  for (let i = 0; i + 1 < at.length; i++) spans[i] = at[i + 1] - at[i]
  const step = median([...spans].filter((x) => x > 0))
  const blindOver = Math.max(BLIND_MS, step * 6)
  const inRun = (i) => at[i] >= start && at[i] < end && !isMark(i)

  // The frame's own callback: the outermost function that holds the most time, among those there in most frames.
  const roots = new Map()
  for (let i = 0, f = 0; i < at.length; i++) {
    if (!inRun(i)) continue
    while (f + 1 < count && ticks[f + 1] <= at[i]) f++
    const root = stacks.get(ids[i])[0]
    if (root.kind !== 'js' && root.kind !== 'wasm') continue
    const k = keyOf(root), r = roots.get(k) ?? { ms: 0, frames: 0, last: -1, root }
    r.ms += spans[i]
    if (r.last !== f) { r.last = f; r.frames++ }
    roots.set(k, r)
  }
  let frameRoots
  if (opt.frameRoot) {
    let wanted
    try { wanted = new RegExp(opt.frameRoot) } catch (e) { throw new Error(`--frame-root ${opt.frameRoot} is not a regular expression (${e.message})`) }
    frameRoots = [...roots].filter(([, r]) => wanted.test(`${r.root.name} ${r.root.fileLine}`)).map(([k]) => k)
    if (!frameRoots.length) throw new Error(`no outermost function matches --frame-root ${opt.frameRoot}. The longest are: ${[...roots.values()].sort((a, b) => b.ms - a.ms).slice(0, 5).map((r) => `${r.root.name} ${r.root.fileLine}`).join('; ')}`)
  } else {
    const best = [...roots].filter(([, r]) => r.frames >= (count - 1) * 0.6).sort((a, b) => b[1].ms - a[1].ms)[0]
    if (!best) throw new Error('no function runs in most of the frames, so the frame callback cannot be told from the tasks between frames. Name it: --frame-root <name or file, a regular expression>')
    frameRoots = [best[0]]
  }
  const isFrameRoot = new Set(frameRoots)
  const onFrame = new Map([...stacks].map(([id, s]) => [id, isFrameRoot.has(keyOf(s[0]))]))

  // Bursts: a callback's samples in a row. The collector and the browser work inside one too, so they do not end it.
  // Nor does a stack V8 read without its base (a real run had one in 80 frames, mid-callback): one that starts in wasm,
  // which only a script can enter, or a few samples of some other script with the callback on both sides of them.
  const bursts = []
  let open = null, strayMs = 0
  for (let i = 0; i < at.length; i++) {
    if (at[i] < start - 100 || at[i] > end + 100 || isMark(i)) { open = null; continue }
    if (onFrame.get(ids[i])) {
      if (open) open.last = i
      else bursts.push((open = { first: i, last: i, stamps: [] }))
      strayMs = 0
    } else {
      const kind = stacks.get(ids[i])[0].kind
      if (kind === 'js') strayMs += spans[i]
      if (kind === 'idle' || strayMs > step * 3.5) open = null
    }
  }
  // Each stamp lies in a burst or within a millisecond of one.
  const from = (b) => at[b.first], to = (b) => at[b.last] + Math.min(spans[b.last], blindOver)
  const away = (b, stamp) => Math.max(0, from(b) - stamp, stamp - to(b))
  for (let f = 0, b = 0; f < count; f++) {
    while (b + 1 < bursts.length && away(bursts[b + 1], ticks[f]) < away(bursts[b], ticks[f])) b++
    if (bursts[b] && away(bursts[b], ticks[f]) <= 1) bursts[b].stamps.push(f)
  }
  const single = bursts.filter((b) => b.stamps.length === 1)
  if (single.length < count * 0.3) warnings.push(`only ${single.length} of ${count} frames have a callback of their own in the profile: frame edges are rough`)
  const lead = median(single.map((b) => Math.max(0, ticks[b.stamps[0]] - from(b))))
  const trail = median(single.map((b) => Math.max(0, to(b) - ticks[b.stamps[0]])))
  const phase = median(single.map((b) => Math.min(1, Math.max(0, (ticks[b.stamps[0]] - from(b)) / Math.max(step, to(b) - from(b))))))
  const stampPhase = phase < 0.1 ? 0 : phase > 0.9 ? 1 : phase

  // Where each frame's own work begins and ends. Frames back to back share a burst. It is cut on the side of the
  // stamps where no work is: before the later stamp when they are read as work starts, after the earlier when as it
  // ends (cut before the later there, and its own work would be the earlier frame's). Each frame then keeps to its
  // callback's own samples, so the browser's and the collector's between the two stay between.
  const begins = new Float64Array(count).fill(NaN), ends = new Float64Array(count).fill(NaN)
  for (const b of bursts) for (let k = 0; k < b.stamps.length; k++) {
    const f = b.stamps[k], next = b.stamps[k + 1]
    if (k === 0) begins[f] = from(b)
    if (next === undefined) { ends[f] = Math.max(begins[f], to(b)); continue }
    const cut = stampPhase < 0.5 ? ticks[next] - lead : ticks[f] + trail
    let last = b.last, first = b.first
    while (last > b.first && (at[last] >= cut || !onFrame.get(ids[last]))) last--
    while (first < b.last && (at[first] < cut || !onFrame.get(ids[first]))) first++
    ends[f] = Math.max(begins[f], Math.min(cut, at[last] + spans[last]))
    begins[next] = Math.max(ends[f], at[first])
  }
  for (let f = 0; f < count; f++) if (Number.isNaN(begins[f])) begins[f] = ends[f] = ticks[f]

  // The trunk: functions that hold a quarter of the callback's time only lead to the work. A sample's owner is the
  // first function past them (or the last of them, when there is nothing past).
  const within = new Map()
  let callbackMs = 0
  for (let i = 0; i < at.length; i++) {
    if (!inRun(i) || !onFrame.get(ids[i])) continue
    callbackMs += spans[i]
    for (const k of new Set(stacks.get(ids[i]).map(keyOf))) within.set(k, (within.get(k) ?? 0) + spans[i])
  }
  const trunk = new Set([...within].filter(([, ms]) => ms >= callbackMs * 0.25).map(([k]) => k))
  const glue = findGlue(profile, decoded)
  const labels = new Map()
  for (const [id, stack] of stacks) {
    const leaf = stack.at(-1), plain = leaf.kind !== 'js' && leaf.kind !== 'wasm'
    let owner = stack[0], entry = null
    if (!plain && onFrame.get(id)) owner = stack.find((f) => !trunk.has(keyOf(f))) ?? leaf
    const line = (i) => { for (let k = i; k >= 0; k--) if (stack[k].fileLine) return stack[k].fileLine; return '' }
    // A browser function has no line of its own: it is said at the line of the function that called it.
    const said = (f, i) => {
      if (f.fileLine || plain) return f
      for (let k = i; k >= 0; k--) if (stack[k].fileLine) return { ...f, fileLine: stack[k].fileLine, url: stack[k].url, lineNumber: stack[k].lineNumber, columnNumber: stack[k].columnNumber }
      return f
    }
    const w = stack.findIndex((f) => f.kind === 'wasm')
    if (w >= 0) {
      let c = w - 1
      while (c > 0 && glue.has(keyOf(stack[c]))) c--
      entry = { kind: 'wasm', name: `${c >= 0 ? stack[c].name : '(task)'} → ${stack[w].name}`, fileLine: c >= 0 ? line(c) : stack[w].fileLine }
    }
    labels.set(id, { kind: leaf.kind, owner: said(owner, stack.indexOf(owner)), self: said(leaf, stack.length - 1), caller: entry })
  }

  // Every sample's time to a frame and a side of it. A task belongs to the frame it comes before.
  const frames = Array.from({ length: count }, () => ({ onFrameMs: 0, betweenMs: 0, gcOnMs: 0, gcBetweenMs: 0, wasmMs: 0, idleMs: 0, unknownOnMs: 0, unknownBetweenMs: 0 }))
  const tables = { byOwner: new Map(), byCaller: new Map(), bySelf: new Map(), pairs: new Map() }
  const put = (table, frame, side, ms, extra) => {
    if (!frame) return
    const k = extra ? `${keyOf(frame)}\u0001${keyOf(extra)}` : keyOf(frame)
    let row = table.get(k)
    if (!row) table.set(k, (row = { frame, extra, on: new Float64Array(count), between: new Float64Array(count) }))
    row[side.name][side.frame] += ms
  }
  let firstFrame = 0
  for (let i = 0; i < at.length; i++) {
    if (!inRun(i) || spans[i] <= 0) continue
    // `firstFrame` is the first frame whose work is not over by now: this sample is inside it or before it.
    while (firstFrame < count && ends[firstFrame] <= at[i]) firstFrame++
    if (firstFrame >= count) break
    const inside = at[i] >= begins[firstFrame], ms = spans[i], id = ids[i]
    const side = { name: inside ? 'on' : 'between', frame: firstFrame }
    const row = frames[firstFrame]
    const l = ms > blindOver && labels.get(id).kind !== 'idle' && labels.get(id).kind !== 'gc' ? { kind: 'unknown', owner: blind, self: blind, caller: null } : labels.get(id)
    if (l.kind === 'idle') { row.idleMs += ms; continue }
    if (l.kind === 'gc') row[inside ? 'gcOnMs' : 'gcBetweenMs'] += ms
    else if (l.kind === 'unknown') row[inside ? 'unknownOnMs' : 'unknownBetweenMs'] += ms
    else row[inside ? 'onFrameMs' : 'betweenMs'] += ms
    if (l.kind === 'wasm') row.wasmMs += ms
    put(tables.byOwner, l.owner, side, ms)
    put(tables.bySelf, l.self, side, ms)
    put(tables.byCaller, l.caller, side, ms)
    put(tables.pairs, l.owner, side, ms, l.self)
  }

  // Late frames, the first of each run of them (an onset), and smooth frames near each to hold it against.
  const gap = (n) => (gaps ? gaps[n] : ticks[n] - ticks[n - 1])
  // (The first frames after the profiler starts and the last before it stops are its own doing.)
  const lo = K + 1, hi = count - 2
  const smoothBefore = (n) => { for (let k = 1; k <= K; k++) if (gap(n - k) > opt.thresholdMs) return false; return true }
  const isLate = (n) => gap(n) > opt.thresholdMs
  const late = [], onsets = []
  for (let n = lo; n <= hi; n++) {
    if (!isLate(n)) continue
    late.push(n)
    if (smoothBefore(n)) onsets.push(n)
  }
  const pairs = []
  // (A frame on time whose next is late is no control: its own callback is what made that one late.)
  for (const n of onsets) {
    const controls = []
    for (const dir of [-1, 1]) for (let d = 2; d <= opt.controlWindow; d++) {
      const c = n + dir * d
      if (c >= lo && c <= hi && !isLate(c) && !isLate(c + 1) && smoothBefore(c)) { controls.push(c); break }
    }
    if (controls.length) pairs.push({ n, controls })
  }
  if (onsets.length && !pairs.length) throw new Error(`none of the ${onsets.length} gap onsets has a smooth stretch within ${opt.controlWindow} frames to compare with: raise --control-window or --threshold-ms`)
  if (pairs.length < onsets.length) warnings.push(`${onsets.length - pairs.length} of ${onsets.length} onsets have no smooth stretch within ${opt.controlWindow} frames and are left out`)
  if (pairs.length && pairs.length < 5) warnings.push(`only ${pairs.length} onset${pairs.length > 1 ? 's' : ''}: read the blame as these frames' story, not as a rate`)

  const against = (value) => mean(pairs.map(({ n, controls }) => value(n) - mean(controls.map(value))))
  const score = (d) => stampPhase * Math.max(0, d.onset) + Math.max(0, d.prev) + Math.max(0, d.between)
  const measure = (row) => {
    const total = Array.from(row.on, (v, i) => v + row.between[i]).slice(1, -1), sorted = [...total].sort((a, b) => a - b), m = mean(total)
    const d = { onset: against((n) => row.on[n]), prev: against((n) => row.on[n - 1]), between: against((n) => row.between[n]) }
    return {
      name: row.frame.name, fileLine: row.frame.fileLine, kind: row.frame.kind,
      meanMs: round(m), p95Ms: round(sorted[Math.floor(0.95 * (sorted.length - 1))] ?? 0), worstMs: round(sorted.at(-1) ?? 0),
      onsetDeltaMs: round(d.onset), prevFrameDeltaMs: round(d.prev), betweenDeltaMs: round(d.between), combinedCausalScore: round(score(d)),
      spikeCount: total.filter((v) => v >= Math.max(CAUSE_MS, 3 * m)).length,
    }
  }
  const rank = (table) => [...table.values()].map(measure).sort((a, b) => b.combinedCausalScore - a.combinedCausalScore || b.meanMs - a.meanMs)
  const all = { byOwner: rank(tables.byOwner), byCaller: rank(tables.byCaller), bySelf: rank(tables.bySelf) }

  // ── The diagnosis: which part of the frame grew ──
  // What a kind of time can have added to frame n's gap: the same three places, weighed as in `score`.
  const before = (n, on, between) => stampPhase * frames[n][on] + frames[n - 1][on] + frames[n][between]
  const parts = {
    'cpu-on-frame': (n) => stampPhase * frames[n].onFrameMs,
    'cpu-prev-carryover': (n) => frames[n - 1].onFrameMs,
    'off-tick-async': (n) => frames[n].betweenMs,
    // The collector stops the page wherever it is, in a callback or between two.
    'gc-stall': (n) => before(n, 'gcOnMs', 'gcBetweenMs'),
    ...(gpuFrames ? { 'gpu-bound': (n) => Math.max(passSum(gpuFrames[n]), passSum(gpuFrames[n - 1])) } : {}),
  }
  const largest = (deltas) => { const [name, ms] = Object.entries(deltas).sort((a, b) => b[1] - a[1])[0]; return ms >= CAUSE_MS ? name : 'unattributed' }
  const deltas = Object.fromEntries(Object.entries(parts).map(([k, f]) => [k, round(against(f))]))
  const perOnset = pairs.map(({ n, controls }) => {
    const d = Object.fromEntries(Object.entries(parts).map(([k, f]) => [k, round(f(n) - mean(controls.map(f)))]))
    return { frame: n, atMs: round(ticks[n] - start), gapMs: round(gap(n)), controls, class: largest(d), deltas: d }
  })
  const classCounts = {}
  for (const o of perOnset) classCounts[o.class] = (classCounts[o.class] ?? 0) + 1

  const readings = (gpuSamples ?? []).filter((s) => s && passSum(s) > 0)
  const perFrameGpu = gpuFrames?.map((g) => (g !== null && typeof g === 'object' ? g : { total: g ?? 0 }))
  const gpu = perFrameGpu || readings.length ? (() => {
    const from = perFrameGpu ?? readings, passNames = [...new Set(from.flatMap((p) => passesOf(p).map(([k]) => k)))]
    return {
      source: perFrameGpu ? 'frames' : 'samples', readings: from.length, meanMs: round(mean(from.map(passSum))), worstMs: round(Math.max(...from.map(passSum))),
      // In the order the capture lists them, which is the order they are drawn in.
      passes: passNames.map((name) => ({ name, meanMs: round(mean(from.map((p) => p[name] ?? 0))), worstMs: round(Math.max(...from.map((p) => p[name] ?? 0))), onsetDeltaMs: perFrameGpu ? round(against((n) => Math.max(perFrameGpu[n][name] ?? 0, perFrameGpu[n - 1][name] ?? 0))) : null })),
    }
  })() : null

  let classification = !late.length ? 'no-misses' : pairs.length ? largest(deltas) : 'unattributed'
  // The page's thread did nothing unusual and the GPU's level alone fills the frame.
  if (classification === 'unattributed' && gpu && budgetMs && gpu.meanMs >= 0.9 * budgetMs) classification = 'gpu-bound'
  const frameByKey = new Map()
  for (const row of [...tables.byOwner.values(), ...tables.bySelf.values()]) {
    const k = keyOf(row.frame)
    if (!frameByKey.has(k)) frameByKey.set(k, row.frame)
  }
  const pairRows = [...tables.pairs.values()].map((row) => ({ owner: keyOf(row.frame), ...measure({ ...row, frame: row.extra }) }))
  const culprits = all.byOwner.filter((r) => r.combinedCausalScore > 0).slice(0, 5).map((r) => {
    const spot = pairRows.filter((p) => p.owner === keyOf(r)).sort((a, b) => b.combinedCausalScore - a.combinedCausalScore)[0]
    const where = Object.entries({ 'on-frame': stampPhase * r.onsetDeltaMs, 'prev-frame': r.prevFrameDeltaMs, between: r.betweenDeltaMs }).sort((a, b) => b[1] - a[1])[0][0]
    const snippet = snippetFor(frameByKey.get(keyOf(r)))
    const spotSnippet = spot && keyOf(spot) !== keyOf(r) ? snippetFor(frameByKey.get(keyOf(spot))) : null
    const hotspot = spot && keyOf(spot) !== keyOf(r)
      ? { name: spot.name, fileLine: spot.fileLine, combinedCausalScore: spot.combinedCausalScore, ...(spotSnippet ? { snippet: spotSnippet } : {}) }
      : null
    return { name: r.name, fileLine: r.fileLine, combinedCausalScore: r.combinedCausalScore, where, hotspot, ...(snippet ? { snippet } : {}) }
  })
  const idleDelta = round(against((n) => frames[n].idleMs)), unknownDelta = round(against((n) => before(n, 'unknownOnMs', 'unknownBetweenMs')))
  if (unknownDelta >= CAUSE_MS) warnings.push(`${unknownDelta} ms more of each onset went unsampled than of its controls: the profiler was held too, and what ran then is not known`)
  const said = (k) => `${deltas[k] >= 0 ? '+' : ''}${deltas[k]} ms`
  const summary = {
    'no-misses': `no frame came more than ${opt.thresholdMs} ms after the one before it`,
    unattributed: pairs.length ? `no part of the page's work grew by ${CAUSE_MS} ms before the late frames (waiting ${idleDelta >= 0 ? '+' : ''}${idleDelta} ms): look at the GPU, the compositor or another process` : 'frames were late, but none began a miss after a smooth stretch: the whole run is slow, so read `meanMs`, not the deltas',
    'cpu-on-frame': `the late frame's own callback ran longer than its controls (${said('cpu-on-frame')})`,
    'cpu-prev-carryover': `the callback of the frame before ran long (${said('cpu-prev-carryover')}) and pushed the late frame's back`,
    'off-tick-async': `tasks between the two frames held the page's thread (${said('off-tick-async')})`,
    'gc-stall': `the garbage collector stopped the page (${said('gc-stall')})`,
    'gpu-bound': deltas['gpu-bound'] >= CAUSE_MS ? `the GPU's passes took longer (${said('gpu-bound')})` : `the GPU's passes take ${gpu?.meanMs} ms of a ${round(budgetMs ?? 0)} ms frame, and the page's thread did nothing unusual`,
  }[classification]

  const profileSummary = opt.inclusive ? summarizeProfile(profile, { symbols, dist: distDir, top: opt.top, snippetChars }) : null
  const drill = opt.drill ? drillProfile(profile, opt.drill, { symbols, dist: distDir, top: options.top ?? DRILL.targets, snippetChars }) : null
  if (drill && !drill.matched) warnings.push(`--drill ${opt.drill} matches no function that ran, by name, file${distDir ? ' or snippet' : ' (pass --dist to search the bundle\'s source too)'}: list the largest with --inclusive`)

  const column = (of) => { const xs = frames.slice(1, -1).map(of).sort((a, b) => a - b); return { meanMs: round(mean(xs)), p95Ms: round(xs[Math.floor(0.95 * (xs.length - 1))] ?? 0), worstMs: round(xs.at(-1) ?? 0) } }
  return {
    format: REPORT_FORMAT, version: REPORT_VERSION,
    options: { thresholdMs: opt.thresholdMs, onTimeFrames: K, controlWindow: opt.controlWindow, top: opt.top, frameRoot: opt.frameRoot },
    clock: { syncMs: round(clocks.syncMs), stampPhase: round(stampPhase), sampleMs: round(step) },
    frameRoot: frameRoots.map((k) => k.replace('\u0000', ' ').trim()),
    frames: { count, late: late.length, onsets: onsets.length, compared: pairs.length },
    work: {
      onFrameMs: column((f) => f.onFrameMs), betweenMs: column((f) => f.betweenMs), gcMs: column((f) => f.gcOnMs + f.gcBetweenMs),
      wasmMs: column((f) => f.wasmMs), idleMs: column((f) => f.idleMs), unknownMs: column((f) => f.unknownOnMs + f.unknownBetweenMs),
    },
    diagnosis: { class: classification, summary, deltas, idleDeltaMs: idleDelta, classCounts, culprits },
    byOwner: all.byOwner.slice(0, opt.top), byCaller: all.byCaller.slice(0, opt.top), bySelf: all.bySelf.slice(0, opt.top),
    gpu, onsets: perOnset, ...(profileSummary ? { profileSummary } : {}), ...(drill ? { drill } : {}), warnings,
  }
}

// ── The report's shape, and its words ──

const ROW = { name: 'string', fileLine: 'string', kind: 'string', meanMs: 'number', p95Ms: 'number', worstMs: 'number', onsetDeltaMs: 'number', prevFrameDeltaMs: 'number', betweenDeltaMs: 'number', combinedCausalScore: 'number', spikeCount: 'number' }

/** Throws, naming the field, when `r` is not a report of this version (after `JSON.parse`, too). */
export function assertReport(r) {
  const bad = (path, want, got) => { throw new Error(`autopsy report: ${path} should be ${want}, not ${JSON.stringify(got)}`) }
  const shape = (o, fields, path) => { for (const [k, type] of Object.entries(fields)) if (typeof o?.[k] !== type || (type === 'number' && !Number.isFinite(o[k]))) bad(`${path}.${k}`, `a ${type}`, o?.[k]) }
  if (r?.format !== REPORT_FORMAT) bad('format', REPORT_FORMAT, r?.format)
  if (r.version !== REPORT_VERSION) bad('version', REPORT_VERSION, r.version)
  shape(r.frames, { count: 'number', late: 'number', onsets: 'number', compared: 'number' }, 'frames')
  shape(r.clock, { syncMs: 'number', stampPhase: 'number', sampleMs: 'number' }, 'clock')
  if (!DIAGNOSES.includes(r.diagnosis?.class)) bad('diagnosis.class', `one of ${DIAGNOSES.join(', ')}`, r.diagnosis?.class)
  shape(r.diagnosis, { summary: 'string', idleDeltaMs: 'number' }, 'diagnosis')
  if (!Array.isArray(r.diagnosis.culprits) || r.diagnosis.culprits.length > 5) bad('diagnosis.culprits', 'a list of at most 5', r.diagnosis.culprits)
  r.diagnosis.culprits.forEach((c, i) => {
    shape(c, { name: 'string', fileLine: 'string', combinedCausalScore: 'number', where: 'string' }, `diagnosis.culprits[${i}]`)
    if (c.snippet !== undefined && typeof c.snippet !== 'string') bad(`diagnosis.culprits[${i}].snippet`, 'a string', c.snippet)
    if (c.hotspot?.snippet !== undefined && typeof c.hotspot.snippet !== 'string') bad(`diagnosis.culprits[${i}].hotspot.snippet`, 'a string', c.hotspot.snippet)
  })
  for (const t of ['byOwner', 'byCaller', 'bySelf']) {
    if (!Array.isArray(r[t])) bad(t, 'a list', r[t])
    r[t].forEach((row, i) => {
      shape(row, ROW, `${t}[${i}]`)
      if (i && row.combinedCausalScore > r[t][i - 1].combinedCausalScore) bad(`${t}[${i}].combinedCausalScore`, 'no more than the row above', row.combinedCausalScore)
    })
  }
  const ran = (rows, path, fields) => {
    if (!Array.isArray(rows)) bad(path, 'a list', rows)
    rows.forEach((row, i) => {
      shape(row, { name: 'string', kind: 'string', file: 'string', fileLine: 'string', inclusiveMs: 'number', ...fields }, `${path}[${i}]`)
      if (row.col !== null && !Number.isFinite(row.col)) bad(`${path}[${i}].col`, 'a number or null', row.col)
      if (row.snippet !== undefined && typeof row.snippet !== 'string') bad(`${path}[${i}].snippet`, 'a string', row.snippet)
    })
  }
  if (r.profileSummary !== undefined) {
    shape(r.profileSummary, { totalMs: 'number', activeMs: 'number', idleMs: 'number' }, 'profileSummary')
    for (const t of ['topInclusive', 'topSelf']) ran(r.profileSummary[t], `profileSummary.${t}`, { selfMs: 'number', pctActive: 'number', pctSelf: 'number' })
  }
  if (r.drill !== undefined) {
    shape(r.drill, { pattern: 'string', activeMs: 'number', matched: 'number' }, 'drill')
    ran(r.drill.targets, 'drill.targets', { selfMs: 'number', pctActive: 'number', matchedBy: 'string', callerCount: 'number', childCount: 'number' })
    r.drill.targets.forEach((t, i) => { ran(t.callers, `drill.targets[${i}].callers`, {}); ran(t.children, `drill.targets[${i}].children`, { selfMs: 'number' }) })
  }
  for (const k of ['onsets', 'warnings', 'frameRoot']) if (!Array.isArray(r[k])) bad(k, 'a list', r[k])
  return r
}

const n = (x, w = 7) => x.toFixed(2).padStart(w)
const cut = (s, w) => (s.length > w ? `${s.slice(0, w - 1)}…` : s)
const place = (x) => `${cut(x.name, 90)}${x.fileLine ? `  ${x.fileLine}` : ''}`

function sayDrill(d) {
  const more = (shown, all) => (all > shown ? ` (${shown} of ${all})` : '')
  const lines = [d.matched ? `drill ${d.pattern}: ${d.matched} function${d.matched > 1 ? 's match' : ' matches'}${d.matched > d.targets.length ? `, the largest ${d.targets.length} shown (--top)` : ''}; ms of the whole run` : `drill ${d.pattern}: no function matches`]
  for (const t of d.targets) {
    lines.push('', `${place(t)}${t.matchedBy === 'snippet' ? '  (matched in its snippet)' : ''}`, `  inclusive ${n(t.inclusiveMs, 0)} ms (${t.pctActive.toFixed(1)}% of active), self ${n(t.selfMs, 0)} ms`)
    if (t.snippet) lines.push(`  ${t.snippet}`)
    lines.push(`  Callers${more(t.callers.length, t.callerCount)}, ms:`)
    for (const c of t.callers) {
      lines.push(`    ${n(c.inclusiveMs, 9)}  ${place(c)}`)
      if (c.snippet) lines.push(`${' '.repeat(15)}${c.snippet}`)
    }
    if (!t.children.length) { lines.push('  Direct Children: none'); continue }
    lines.push(`  Direct Children${more(t.children.length, t.childCount)}, ms (inclusive, self):`)
    for (const c of t.children) {
      lines.push(`    ${n(c.inclusiveMs, 9)} ${n(c.selfMs, 9)}  ${place(c)}`)
      if (c.snippet) lines.push(`${' '.repeat(25)}${c.snippet}`)
    }
  }
  return lines
}

function sayOnsets(r) {
  const list = r.onsets ?? []
  if (!list.length) return ['onsets: none (0 late-frame onsets compared)']
  const limit = r.options?.top ?? DEFAULTS.top
  const shown = list.length > limit
    ? [...list].sort((a, b) => b.gapMs - a.gapMs || a.frame - b.frame).slice(0, limit).sort((a, b) => a.frame - b.frame)
    : list
  const hasGpu = shown.some((o) => typeof o.deltas?.['gpu-bound'] === 'number')
  const title = list.length > shown.length
    ? `onsets (worst ${shown.length} of ${list.length}, in frame order; ms, onset less control; raise --top for more):`
    : `onsets (${list.length}; ms, onset less control):`
  const signed = (x, w = 8) => {
    const v = Math.abs(x) < 0.005 ? 0 : x
    return `${v >= 0 ? '+' : ''}${v.toFixed(2)}`.padStart(w)
  }
  const lines = [
    title,
    `  ${'frame'.padStart(6)} ${'atMs'.padStart(9)} ${'gapMs'.padStart(7)}  ${'class'.padEnd(18)} | ${'prev'.padStart(8)} ${'between'.padStart(8)} ${'gc'.padStart(8)} ${'onFrame'.padStart(8)}${hasGpu ? ` ${'gpu'.padStart(8)}` : ''}`,
  ]
  for (const o of shown) {
    const d = o.deltas ?? {}
    const gpuCell = hasGpu ? ` ${typeof d['gpu-bound'] === 'number' ? signed(d['gpu-bound']) : '-'.padStart(8)}` : ''
    lines.push(
      `  ${String(o.frame).padStart(6)} ${n(o.atMs, 9)} ${n(o.gapMs, 7)}  ${o.class.padEnd(18)} | ${signed(d['cpu-prev-carryover'] ?? 0)} ${signed(d['off-tick-async'] ?? 0)} ${signed(d['gc-stall'] ?? 0)} ${signed(d['cpu-on-frame'] ?? 0)}${gpuCell}`,
    )
  }
  return lines
}

/** The report for a console. With `drillOnly`, and a drill in the report, only the drill (plus onsets if asked) and the warnings. */
export function sayAutopsy(r, { drillOnly = false, onsets = false } = {}) {
  const warnings = r.warnings.flatMap((w) => ['', `warning: ${w}`])
  if (drillOnly && r.drill) return [...sayDrill(r.drill), ...(onsets ? ['', ...sayOnsets(r)] : []), ...warnings].join('\n')
  const lines = [
    `autopsy: ${r.frames.count} frames, ${r.frames.late} over ${r.options.thresholdMs} ms, ${r.frames.onsets} onsets (${r.frames.compared} compared with smooth frames within ${r.options.controlWindow}); clocks agree to ${r.clock.syncMs} ms`,
    `frame callback: ${r.frameRoot.join(', ')} (stamped at its ${r.clock.stampPhase === 0 ? 'start' : r.clock.stampPhase === 1 ? 'end' : `${Math.round(r.clock.stampPhase * 100)}%`})`,
    `a frame: callback ${n(r.work.onFrameMs.meanMs, 0)} ms (p95 ${n(r.work.onFrameMs.p95Ms, 0)}), between ${n(r.work.betweenMs.meanMs, 0)} (p95 ${n(r.work.betweenMs.p95Ms, 0)}), collector ${n(r.work.gcMs.meanMs, 0)}, waiting ${n(r.work.idleMs.meanMs, 0)}, unsampled ${n(r.work.unknownMs.meanMs, 0)}; wasm ${n(r.work.wasmMs.meanMs, 0)} of it`,
    '',
    `diagnosis: ${r.diagnosis.class}`,
    `  ${r.diagnosis.summary}`,
  ]
  if (r.frames.compared) {
    lines.push(`  onset less control: ${Object.entries(r.diagnosis.deltas).map(([k, v]) => `${k} ${v}`).join(', ')}, waiting ${r.diagnosis.idleDeltaMs} (ms)`)
    lines.push(`  onsets one by one: ${Object.entries(r.diagnosis.classCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ')}`)
  }
  r.diagnosis.culprits.forEach((c, i) => {
    lines.push(`  ${i + 1}. ${c.name}${c.fileLine ? `  ${c.fileLine}` : ''}  +${n(c.combinedCausalScore, 0)} ms ${c.where}${c.hotspot ? `, most in ${c.hotspot.name}` : ''}`)
    if (c.snippet) lines.push(`       ${c.snippet}`)
    if (c.hotspot?.snippet) lines.push(`       hotspot (${c.hotspot.name}): ${c.hotspot.snippet}`)
  })
  const table = (title, rows) => {
    if (!rows.length) return
    lines.push('', title, `  ${'score'.padStart(7)} ${'onset'.padStart(7)} ${'prev'.padStart(7)} ${'between'.padStart(7)} | ${'mean'.padStart(7)} ${'p95'.padStart(7)} ${'worst'.padStart(7)} ${'spikes'.padStart(6)}  name`)
    for (const x of rows) lines.push(`  ${n(x.combinedCausalScore)} ${n(x.onsetDeltaMs)} ${n(x.prevFrameDeltaMs)} ${n(x.betweenDeltaMs)} | ${n(x.meanMs)} ${n(x.p95Ms)} ${n(x.worstMs)} ${String(x.spikeCount).padStart(6)}  ${cut(x.name, 90)}${x.fileLine ? `  ${x.fileLine}` : ''}`)
  }
  table('by owner (with what it called), ms:', r.byOwner)
  table('by wasm call site, ms:', r.byCaller)
  table('by function alone, ms:', r.bySelf)
  if (r.gpu) {
    lines.push('', `GPU: ${r.gpu.meanMs} ms a frame, worst ${r.gpu.worstMs} (${r.gpu.source === 'frames' ? 'every frame' : `${r.gpu.readings} readings through the run: a level, not tied to the late frames`})`)
    lines.push(`  ${r.gpu.passes.filter((p) => p.meanMs >= 0.01).map((p) => `${p.name} ${p.meanMs}${p.onsetDeltaMs === null ? '' : ` (${p.onsetDeltaMs >= 0 ? '+' : ''}${p.onsetDeltaMs})`}`).join(', ')}`)
  }
  if (r.profileSummary) {
    const p = r.profileSummary
    lines.push('', `whole run: ${n(p.totalMs, 0)} ms sampled, ${n(p.activeMs, 0)} active, ${n(p.idleMs, 0)} idle; % is of active`)
    for (const [title, rows, pct] of [['Top Inclusive (with what it called), ms:', p.topInclusive, 'pctActive'], ['Top Self (the function alone), ms:', p.topSelf, 'pctSelf']]) {
      lines.push('', title, `  ${'incl'.padStart(9)} ${'self'.padStart(9)} ${'%'.padStart(6)}  name`)
      for (const x of rows) {
        lines.push(`  ${n(x.inclusiveMs, 9)} ${n(x.selfMs, 9)} ${x[pct].toFixed(1).padStart(6)}  ${place(x)}`)
        if (x.snippet) lines.push(`${' '.repeat(30)}${x.snippet}`)
      }
    }
  }
  if (r.drill) lines.push('', ...sayDrill(r.drill))
  if (onsets) lines.push('', ...sayOnsets(r))
  lines.push(...warnings)
  return lines.join('\n')
}
