// The autopsy's own check (#2862): made modules, and made runs whose late frames have a known cause. CPU only.
//   node engine/perf/autopsy.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { MARK_NAME } from '../test/play-trace.mjs'
import { loadCapture, parseArgs, runAutopsy } from './autopsy.mjs'
import { alignClocks, assertReport, autopsy, DEFAULT_SNIPPET_CHARS, drillProfile, resolveBundleSnippet, sayAutopsy, summarizeProfile } from './autopsy-lib.mjs'
import { demangle, extractSymbols, leb128, parseWasm, shortName, verifyAgainstProfile, verifySymbols } from './wasm-symbols.mjs'

const dir = mkdtempSync(join(tmpdir(), 'vw-autopsy-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const run = (script, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], { encoding: 'utf8' })

// ── A made module ──

const leb = (n) => { const out = []; do { const b = n & 127; n >>>= 7; out.push(n ? b | 128 : b) } while (n); return out }
const str = (s) => [...leb(Buffer.byteLength(s)), ...Buffer.from(s)]
const section = (id, body) => [id, ...leb(body.length), ...body]
const vec = (items) => [...leb(items.length), ...items.flat()]
// A body of `size` bytes that is no other's (it is read, never run).
const body = (seed, size) => Array.from({ length: size }, (_, i) => (i === size - 1 ? 0x0b : (seed * 31 + i) & 0x7f))
const IMPORTS = [
  [...str('env'), ...str('now'), 0, 0], [...str('env'), ...str('table'), 1, 0x70, 1, 1, 9],
  [...str('env'), ...str('memory'), 2, 3, ...leb(17), ...leb(16384)], [...str('env'), ...str('base'), 3, 0x7f, 0], [...str('env'), ...str('log'), 0, 1],
]
function makeWasm(bodies, { names = null, imports = IMPORTS, note = 3 } = {}) {
  const imported = imports.filter((i) => i.at(-2) === 0 && i.at(-1) < 2 && i.length === 2 + 4 + i[4] + 1).length
  const code = vec(bodies.map((b) => [...leb(b.length), ...b]))
  const named = names ? section(0, [...str('name'), 0, ...leb(5), ...str('core'), 1, ...(() => { const m = vec(names.map((n, i) => [...leb(i + imported), ...str(n)])); return [...leb(m.length), ...m] })()]) : []
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...section(0, [...str('vw.build'), ...Array(note).fill(7)]), ...(imports.length ? section(2, vec(imports)) : []), ...section(10, code), ...named])
}
const RUST = ['_RNvNtNtCs6qV7sHVCzdK_12village_core3bay5query9heroes_at', '_RNCNvMNtNtCs6qV7sHVCzdK_12village_core7ragdoll3simNtB4_7Ragdoll4steps_0Ba_', 'world_los']
const BODIES = [body(1, 40), body(2, 300), body(3, 20000)]
const stripped = makeWasm(BODIES), unstripped = makeWasm(BODIES, { names: RUST })

test('LEB128 numbers are read, and a cut one is refused', () => {
  assert.deepEqual(leb128(Uint8Array.of(0xe5, 0x8e, 0x26), 0), [624485, 3])
  assert.deepEqual(leb128(Uint8Array.of(9, 0xff, 0xff, 0xff, 0xff, 0x0f), 1), [0xffffffff, 6])
  assert.throws(() => leb128(Uint8Array.of(0x80), 0), /past the end/)
})

test('a module is read: imported functions counted among other imports, bodies placed, names kept', () => {
  const w = parseWasm(unstripped)
  assert.equal(w.importedFunctions, 2)
  assert.deepEqual(w.functions.map((f) => [f.index, f.size]), [[2, 40], [3, 300], [4, 20000]])
  for (const [i, f] of w.functions.entries()) assert.deepEqual([...unstripped.subarray(f.offset, f.offset + f.size)], BODIES[i])
  assert.equal(w.names.get(4), 'world_los')
  assert.throws(() => parseWasm(Buffer.from('<!doctype html>')), /not a WebAssembly file/)
  assert.throws(() => parseWasm(stripped.subarray(0, stripped.length - 50)), /past the end/)
  assert.throws(() => extractSymbols(stripped, { source: 'core.wasm' }), /core\.wasm has no function names.*strip = false/)
})

test('names are verified body by body, and another build is refused', () => {
  const table = extractSymbols(unstripped)
  assert.deepEqual(table.functions.map((f) => f.name), ['village_core::bay::query::heroes_at', 'village_core::ragdoll::sim::Ragdoll::step', 'world_los'])
  const good = verifySymbols(table, stripped)
  assert.ok(good.ok); assert.equal(`${good.matched} / ${good.total}`, '3 / 3')
  // One byte, no change of size: only the hash can tell.
  const edited = BODIES.map((b) => [...b]); edited[1][7] ^= 1
  const bad = verifySymbols(table, makeWasm(edited))
  assert.equal(bad.ok, false); assert.equal(bad.matched, 2); assert.match(bad.why, /only 2 \/ 3 function bodies match .*wasm-function\[3\]/)
  assert.match(verifySymbols(table, makeWasm(BODIES.slice(0, 2))).why, /2 functions, the table has 3/)
  // The same bodies one import later: every index would name its neighbour.
  assert.match(verifySymbols(table, makeWasm(BODIES, { imports: [IMPORTS[0]] })).why, /1 imported functions, the table has 2/)
})

test('names are checked against a profile alone, by where each body starts', () => {
  const table = extractSymbols(unstripped)
  const nodes = (of) => ({ nodes: of.map((f) => ({ callFrame: { functionName: `wasm-function[${f.index}]`, url: 'core.wasm', columnNumber: f.offset } })) })
  assert.ok(verifyAgainstProfile(table, nodes(parseWasm(stripped).functions)).ok)
  const other = verifyAgainstProfile(table, nodes(parseWasm(makeWasm([body(1, 41), BODIES[1], BODIES[2]])).functions))
  assert.equal(other.ok, false); assert.match(other.why, /another build: 1 \/ 3/)
})

test('Rust symbols are said in words', () => {
  const full = {
    _RNCINvCs6qV7sHVCzdK_12village_core7fill_ofINtNtNtCszmZzrkA6DC_4core5slice4iter4IterNtB4_4EditEE0B4_: 'village_core::fill_of::<core::slice::iter::Iter<village_core::Edit>>::{closure#0}',
    _RINvMNtNtCsdbbrUESbhuj_3std4sync9once_lockINtB3_8OnceLockAAfj3_j40_E10initializeNCINvB2_11get_or_initNCNvNtCs6qV7sHVCzdK_12village_core10ballistics19fibonacci_sphere_640E0zEB1H_: '<std::sync::once_lock::OnceLock<[[f32; 3]; 64]>>::initialize::<<std::sync::once_lock::OnceLock<[[f32; 3]; 64]>>::get_or_init<village_core::ballistics::fibonacci_sphere_64::{closure#0}>::{closure#0}, !>',
    _RNvXsZ_NtCsjGPLWqvjYkG_5alloc6stringNtB5_6StringNtNtCszmZzrkA6DC_4core3fmt5Write10write_char_3636: '<alloc::string::String as core::fmt::Write>::write_char',
    _RNCNvMNtNtCs6qV7sHVCzdK_12village_core7ragdoll3simNtB4_7Ragdoll4step0_3636: '<village_core::ragdoll::sim::Ragdoll>::step::{closure#0}',
    _ZN12village_core3bay5query9heroes_at17h0123456789abcdefE: 'village_core::bay::query::heroes_at',
    '_ZN69_$LT$village_core..Kept$LT$T$GT$$u20$as$u20$core..ops..drop..Drop$GT$4drop17h0123456789abcdefE': '<village_core::Kept<T> as core::ops::drop::Drop>::drop',
  }
  for (const [symbol, words] of Object.entries(full)) assert.equal(demangle(symbol), words)
  const short = Object.keys(full).map(shortName)
  assert.deepEqual(short, ['village_core::fill_of', 'std::sync::once_lock::OnceLock::initialize', '<alloc::string::String as core::fmt::Write>::write_char', 'village_core::ragdoll::sim::Ragdoll::step', 'village_core::bay::query::heroes_at', '<village_core::Kept as core::ops::drop::Drop>::drop'])
  for (const plain of ['world_los', '_RNvC', '_ZN3', '_Rubbish', '_RNvB_3foo', '']) assert.equal(demangle(plain), plain)
})

// ── A made run ──

const REFRESH = 1000 / 60, STEP = 0.2, CLOCK = 5000
const SRC = 'http://127.0.0.1/engine/'
/**
 * 200 frames at 60 a second: each callback works `march` 5 ms and `walkers` 1 ms, then the page waits for the refresh.
 * `extra(n)` adds work to frame n: `[[stack, ms], ...]` in its callback (`on`) or after it (`after`). A callback that
 * is not over by the next refresh waits for the one after. `stamp`: when the frame's tick is read.
 */
function makeRun({ extra = () => ({}), stamp = 'start', frames = 200, tail = null } = {}) {
  const nodes = [{ id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 }, children: [] }]
  const FILES = { frame: 'page/loop.ts', march: 'page/march.ts', walkers: 'page/people.ts', compile: 'page/glow.ts', fetchTile: 'bay/fetch.ts', helper: 'page/told.ts' }
  const nodeFor = (stack) => {
    let at = nodes[0]
    for (const name of stack) {
      const wasm = /^wasm-function/.test(name)
      let next = at.children.map((c) => nodes[c - 1]).find((n) => n.callFrame.functionName === name)
      if (!next) {
        const f = wasm && parseWasm(stripped).functions.find((x) => name === `wasm-function[${x.index}]`)
        next = { id: nodes.length + 1, children: [], callFrame: { functionName: name, url: wasm ? 'http://127.0.0.1/core.wasm' : FILES[name] ? SRC + FILES[name] : '', lineNumber: FILES[name] ? 9 : 0, columnNumber: f ? f.offset : 0 } }
        nodes.push(next); at.children.push(next.id)
      }
      at = next
    }
    return at.id
  }
  const work = [], ticks = [], marks = [[20, 44]]
  work.push([[MARK_NAME], 20, 44])
  let t = 100
  for (let n = 0; n < frames; n++) {
    const { on = [], after: later = [] } = extra(n)
    if (stamp === 'start') ticks.push(t)
    let at = t
    for (const [stack, ms] of [[['frame', 'march'], 5], ...on, [['frame', 'walkers'], 1 + (n % 5) * 0.1]]) { work.push([stack, at, at + ms]); at += ms }
    if (stamp === 'end') ticks.push(at)
    for (const [stack, ms] of later) { work.push([stack, at, at + ms]); at += ms }
    t += Math.max(1, Math.ceil((at - t) / REFRESH - 1e-6)) * REFRESH
  }
  const last = t + 50
  marks.push([last, last + 24]); work.push([[MARK_NAME], last, last + 24])
  const samples = [], timeDeltas = [], idle = nodeFor(['(idle)'])
  for (let now = 0, w = 0; now < last + 40; now += STEP) {
    while (w < work.length && work[w][2] <= now) w++
    const id = w < work.length && now >= work[w][1] ? nodeFor(work[w][0]) : idle
    samples.push(id); timeDeltas.push(STEP * 1000)
  }
  tail?.({ samples, nodeFor, ticks })
  return { profile: { nodes, samples, timeDeltas, startTime: (CLOCK - STEP) * 1000, endTime: 0 }, marks, ticks }
}
const SPIKES = new Set([40, 80, 120, 160, 185])

test('the clocks are laid together by the marks, and marks that diverge are refused', () => {
  const made = makeRun()
  const r = autopsy(made)
  assert.ok(r.clock.syncMs < 0.5); assert.equal(r.diagnosis.class, 'no-misses'); assert.deepEqual(r.diagnosis.culprits, [])
  assert.throws(() => autopsy({ ...made, marks: [made.marks[0], made.marks[1].map((x) => x - 10)] }), /marks diverge by 9\.7 ms/)
  assert.throws(() => autopsy({ ...made, marks: [made.marks[0]] }), /2 clock marks and the page made 1/)
  // Agreement good enough to use and not to trust at a frame's edge is said.
  const at = [10, 33, 100, 123], loose = alignClocks({ at, isMark: () => true, marks: [[9, 33], [99, 123]] })
  assert.ok(loose.ok); assert.match(loose.warning, /agree only to 1\.00 ms/)
})

test('a 20 ms spike in frame N-1 is blamed for frame N, through prevFrameDeltaMs', () => {
  const r = autopsy(makeRun({ extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : {}) }))
  assert.equal(r.clock.stampPhase, 0)
  assert.deepEqual(r.onsets.map((o) => o.frame), [...SPIKES].map((n) => n + 1))
  assert.equal(r.diagnosis.class, 'cpu-prev-carryover')
  for (const table of [r.byOwner, r.bySelf]) {
    assert.equal(table[0].name, 'compile'); assert.equal(table[0].fileLine, 'engine/page/glow.ts:10')
    assert.ok(Math.abs(table[0].prevFrameDeltaMs - 20) < 0.5, `${table[0].prevFrameDeltaMs}`)
    assert.ok(Math.abs(table[0].onsetDeltaMs) < 0.1 && Math.abs(table[0].betweenDeltaMs) < 0.1)
    assert.equal(table[0].spikeCount, 5)
  }
  assert.equal(r.diagnosis.culprits[0].name, 'compile'); assert.equal(r.diagnosis.culprits[0].where, 'prev-frame')
  // What every frame does is no cause, however large.
  assert.ok(r.byOwner.find((x) => x.name === 'march').combinedCausalScore < 0.3)
})

test('an 18 ms digest between frames is off-tick-async', () => {
  const r = autopsy(makeRun({ extra: (n) => (SPIKES.has(n) ? { after: [[['fetchTile', 'digest'], 18]] } : {}) }))
  assert.equal(r.diagnosis.class, 'off-tick-async')
  assert.equal(r.bySelf[0].name, 'digest'); assert.equal(r.bySelf[0].fileLine, 'engine/bay/fetch.ts:10')
  assert.ok(Math.abs(r.bySelf[0].betweenDeltaMs - 18) < 0.5)
  const [top] = r.diagnosis.culprits
  assert.equal(top.name, 'fetchTile'); assert.equal(top.where, 'between'); assert.equal(top.hotspot.name, 'digest')
})

test('a stamp read as the work ends puts the spike on the late frame itself', () => {
  const r = autopsy(makeRun({ stamp: 'end', extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : {}) }))
  assert.equal(r.clock.stampPhase, 1)
  assert.equal(r.diagnosis.class, 'cpu-on-frame')
  assert.equal(r.bySelf[0].name, 'compile'); assert.ok(Math.abs(r.bySelf[0].onsetDeltaMs - 20) < 0.5)
  assert.deepEqual(r.onsets.map((o) => o.frame), [...SPIKES])
})

test('back to back, a frame stamped at its end keeps its own spike', () => {
  // The browser fills the frame before up to the refresh, so the two callbacks have no gap between their samples.
  const fill = (n) => REFRESH - 6 - (n % 5) * 0.1
  for (const between of ['(program)', '(garbage collector)']) {
    const r = autopsy(makeRun({ stamp: 'end', extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : SPIKES.has(n + 1) ? { after: [[[between], fill(n)]] } : {}) }))
    assert.equal(r.diagnosis.class, 'cpu-on-frame', between)
    const spike = r.bySelf.find((x) => x.name === 'compile'), gap = r.bySelf.find((x) => x.name === between)
    assert.ok(Math.abs(spike.onsetDeltaMs - 20) < 0.5 && Math.abs(spike.prevFrameDeltaMs) < 0.1, `compile: ${spike.onsetDeltaMs} on, ${spike.prevFrameDeltaMs} before`)
    assert.ok(gap.betweenDeltaMs > 9 && Math.abs(gap.prevFrameDeltaMs) < 0.1 && Math.abs(gap.onsetDeltaMs) < 0.1, `${between}: ${gap.betweenDeltaMs} between, ${gap.prevFrameDeltaMs} before`)
  }
})

test('a frame that made the next one late is no control', () => {
  // Two onsets near each other: the second's cause (frame 46) is itself on time, after four on time.
  const near = new Set([40, 46, 120, 126])
  const r = autopsy(makeRun({ extra: (n) => (near.has(n) ? { on: [[['frame', 'compile'], 20]] } : {}) }))
  assert.deepEqual(r.onsets.map((o) => o.frame), [41, 47, 121, 127])
  for (const o of r.onsets) for (const c of o.controls) assert.ok(!near.has(c), `frame ${c} is a control of ${o.frame} and made ${c + 1} late`)
  assert.equal(r.bySelf[0].name, 'compile'); assert.ok(Math.abs(r.bySelf[0].prevFrameDeltaMs - 20) < 0.5 && Math.abs(r.bySelf[0].onsetDeltaMs) < 0.1)
})

test('the collector is a class of its own, in the callback or out of it', () => {
  for (const where of ['on', 'after']) {
    const r = autopsy(makeRun({ extra: (n) => (SPIKES.has(n) ? { [where]: [[['(garbage collector)'], 20]] } : {}) }))
    assert.equal(r.diagnosis.class, 'gc-stall', where)
    assert.equal(r.bySelf[0].name, '(garbage collector)')
    assert.equal(r.diagnosis.culprits[0].where, where === 'on' ? 'prev-frame' : 'between')
    // The diagnosis and the tables count one collection the same.
    assert.ok(Math.abs(r.diagnosis.deltas['gc-stall'] - r.bySelf[0].combinedCausalScore) < 0.01)
  }
  // A collection inside the late frame's own callback came after its gap, when stamps are read at the start.
  const late = autopsy(makeRun({ extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : SPIKES.has(n - 1) ? { on: [[['(garbage collector)'], 6]] } : {}) }))
  assert.equal(late.diagnosis.deltas['gc-stall'], 0); assert.ok(late.bySelf.find((x) => x.name === '(garbage collector)').onsetDeltaMs > 5.5)
  // And one between two earlier frames is not this one's.
  const early = autopsy(makeRun({ extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : SPIKES.has(n + 1) ? { after: [[['(garbage collector)'], 6]] } : {}) }))
  assert.equal(early.diagnosis.deltas['gc-stall'], 0)
})

test('late frames with an idle page are the GPU\'s when its passes say so, and nobody\'s when nothing does', () => {
  const made = makeRun({ extra: (n) => (SPIKES.has(n) ? { after: [[['(idle)'], 20]] } : {}) })
  const none = autopsy(made)
  assert.equal(none.diagnosis.class, 'unattributed'); assert.match(none.diagnosis.summary, /look at the GPU/); assert.equal(none.gpu, null)
  const gpuFrames = made.ticks.map((_, n) => ({ marchVis: 4, smoke: SPIKES.has(n) ? 22 : 1, totalGpuMs: SPIKES.has(n) ? 26 : 5 }))
  const r = autopsy({ ...made, gpuFrames })
  assert.equal(r.diagnosis.class, 'gpu-bound')
  assert.deepEqual(r.gpu.passes.map((p) => [p.name, p.onsetDeltaMs]), [['marchVis', 0], ['smoke', 21]])
  // Readings a second apart are a level: they blame the GPU only when it fills the frame.
  const passes = { marchVis: 4, glow: 1, totalGpuMs: 5, queueWaitMs: 27 }
  assert.equal(autopsy({ ...made, budgetMs: REFRESH, gpuSamples: [passes] }).diagnosis.class, 'unattributed')
  const full = autopsy({ ...made, budgetMs: REFRESH, gpuSamples: [{ ...passes, marchVis: 15, totalGpuMs: 16 }] })
  assert.equal(full.diagnosis.class, 'gpu-bound'); assert.deepEqual(full.gpu.passes.map((p) => p.name), ['marchVis', 'glow'])
})

test('a run slow from end to end has no onset, and says so', () => {
  const r = autopsy(makeRun({ extra: () => ({ on: [[['frame', 'compile'], 20]] }) }))
  assert.equal(r.frames.onsets, 0); assert.ok(r.frames.late > 190)
  assert.equal(r.diagnosis.class, 'unattributed'); assert.match(r.diagnosis.summary, /the whole run is slow/)
})

test('a callback sampled for a moment without its base is still one callback', () => {
  // V8 now and then reads a stack that begins at the inner function: here in every frame, 1 ms in.
  const r = autopsy(makeRun({
    extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : {}),
    tail: ({ samples, nodeFor, ticks }) => { for (const t of ticks) { const i = Math.round((t + 1) / STEP); samples[i] = nodeFor(['wasm-function[2]']); samples[i + 3] = nodeFor(['helper']) } },
  }))
  assert.equal(r.diagnosis.class, 'cpu-prev-carryover'); assert.equal(r.bySelf[0].name, 'compile')
  assert.ok(r.work.betweenMs.meanMs < 0.01, `${r.work.betweenMs.meanMs} ms of the callback read as between frames`)
})

const wasmSpikes = () => makeRun({ extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'walkers', 'js-to-wasm:iii:i', 'wasm-function[4]', 'wasm-function[2]'], 20]] } : {}) })

test('wasm functions are named, and their call site is the script that asked', () => {
  const r = autopsy({ ...wasmSpikes(), symbols: extractSymbols(unstripped) })
  assert.equal(r.bySelf[0].name, 'village_core::bay::query::heroes_at'); assert.equal(r.bySelf[0].fileLine, 'core.wasm#2')
  assert.equal(r.byCaller[0].name, 'walkers → world_los'); assert.equal(r.byCaller[0].fileLine, 'engine/page/people.ts:10')
  assert.ok(![...r.byOwner, ...r.bySelf].some((x) => /js-to-wasm/.test(x.name)))
})

test('the report keeps its shape through JSON, and a broken one is refused', () => {
  const r = JSON.parse(JSON.stringify(autopsy(wasmSpikes())))
  assertReport(r)
  for (const k of ['name', 'fileLine', 'meanMs', 'p95Ms', 'worstMs', 'onsetDeltaMs', 'prevFrameDeltaMs', 'betweenDeltaMs', 'combinedCausalScore', 'spikeCount']) assert.ok(k in r.byOwner[0], k)
  assert.match(sayAutopsy(r), /diagnosis: cpu-prev-carryover/)
  assert.throws(() => assertReport({ ...r, version: 9 }), /version should be 1, not 9/)
  assert.throws(() => assertReport({ ...r, bySelf: [{ ...r.bySelf[0], meanMs: null }] }), /bySelf\[0\]\.meanMs should be a number, not null/)
})

test('inputs that cannot be trusted are refused with a reason', () => {
  const made = makeRun()
  assert.throws(() => autopsy({ ...made, profile: { nodes: [] } }), /not a \.cpuprofile/)
  assert.throws(() => autopsy({ ...made, ticks: [1, 2] }), /2 frame ticks: at least 7 .*after 4 on time/)
  assert.throws(() => autopsy({ ...made, marks: null }), /no clock marks/)
  assert.throws(() => autopsy({ ...made, gpuFrames: [1] }), /1 `gpuFrames` for 200 frames/)
  assert.throws(() => autopsy({ ...made, options: { frameRoot: 'nothing' } }), /no outermost function matches --frame-root nothing.*frame engine\/page\/loop\.ts:10/)
  // One frame short of a frame to judge: not a run without misses.
  const short = makeRun({ frames: 6 })
  assert.throws(() => autopsy(short), /6 frame ticks: at least 7/); assert.equal(autopsy({ ...short, options: { onTimeFrames: 3 } }).diagnosis.class, 'no-misses')
  // A child the file does not hold is passed over.
  const dangling = makeRun(); dangling.profile.nodes[1].children.push(9999)
  assert.equal(autopsy(dangling).diagnosis.class, 'no-misses')
  assert.throws(() => autopsy({ ...made, options: { frameRoot: '(' } }), /--frame-root \( is not a regular expression/)
  assert.deepEqual(parseArgs(['x', '--top=3', '--frame-root=a=b', '--json']), { json: true, top: 3, frameRoot: 'a=b', input: 'x' })
  assert.throws(() => parseArgs(['x', '--json=yes']), /--json takes no value/)
  assert.throws(() => parseArgs(['x', '--symbols=']), /--symbols needs a value/)
  assert.throws(() => parseArgs(['x', '--top', 'many']), /--top should be a whole number of at least 1, not many/)
  assert.throws(() => parseArgs(['x', '--fast']), /--fast is not an option/)
})

test('the commands: a trace folder, a capture with its profile, names made and refused', () => {
  const made = wasmSpikes(), trace = join(dir, 'run.trace')
  mkdirSync(trace)
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(made.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ device: { targetFps: 60 }, samples: [{ passes: { glow: 2, totalGpuMs: 2 } }] }))
  writeFileSync(join(dir, 'alone.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))
  writeFileSync(join(dir, 'alone.cpuprofile'), JSON.stringify(made.profile))
  const named = join(dir, 'village_core.wasm'), shipped = join(dir, 'core.wasm'), symbols = join(dir, 'symbols.json')
  writeFileSync(named, unstripped); writeFileSync(shipped, stripped)

  const made1 = run('wasm-symbols.mjs', 'extract', named, '--out', symbols, '--verify', shipped)
  assert.equal(made1.status, 0, made1.stderr); assert.match(made1.stdout, /3 \/ 3 function bodies match/)
  const cli = run('autopsy.mjs', trace, '--symbols', symbols, '--top', '2', '--json')
  assert.equal(cli.status, 0, cli.stderr)
  const report = assertReport(JSON.parse(cli.stdout))
  assert.equal(report.bySelf[0].name, 'village_core::bay::query::heroes_at'); assert.equal(report.bySelf.length, 2)
  assert.deepEqual([report.symbols.profiled, report.symbols.bodies], ['2 / 2', '3 / 3'])
  assert.match(run('autopsy.mjs', trace, '--symbols', named).stdout, /heroes_at[^]*bodies were not compared/)
  assert.match(run('autopsy.mjs', trace).stdout, /wasm-function\[2\][^]*pass --symbols/)

  // The gate's own report finds the trace kept under its name, and gives the GPU's level.
  assert.equal(runAutopsy({ input: join(dir, 'run.json') }).gpu.meanMs, 2)
  assert.equal(loadCapture(join(dir, 'alone.json')).files.profile, join(dir, 'alone.cpuprofile'))

  // Names of another build are never used, and never written.
  const stale = join(dir, 'stale.wasm'), out = join(dir, 'stale.json')
  writeFileSync(stale, makeWasm([body(1, 41), BODIES[1], BODIES[2]], { names: RUST }))
  const refused = run('autopsy.mjs', trace, '--symbols', stale)
  assert.equal(refused.status, 1); assert.equal(refused.stdout, ''); assert.match(refused.stderr, /does not name core\.wasm: the names are from another build.*extract/)
  const unwritten = run('wasm-symbols.mjs', 'extract', stale, '--out', out, '--verify', shipped)
  assert.equal(unwritten.status, 1); assert.match(unwritten.stderr, /only 2 \/ 3 function bodies match.*Nothing was written/); assert.ok(!existsSync(out))
  assert.equal(JSON.parse(readFileSync(symbols, 'utf8')).verified.matched, 3)
  // Same sizes, one byte changed: the profile cannot tell, the module that ran can.
  const twin = BODIES.map((b) => [...b]); twin[0][3] ^= 1
  writeFileSync(stale, makeWasm(twin, { names: RUST }))
  assert.match(run('autopsy.mjs', trace, '--symbols', stale, '--wasm', shipped).stderr, /only 2 \/ 3 function bodies match/)

  // Stripping took a section from ahead of the code too: the bodies are the same and stand elsewhere.
  const moved = join(dir, 'moved.wasm')
  writeFileSync(moved, makeWasm(BODIES, { names: RUST, note: 90 }))
  assert.match(run('autopsy.mjs', trace, `--symbols=${moved}`).stderr, /another build/)
  assert.equal(run('wasm-symbols.mjs', 'extract', moved, `--out=${out}`, `--verify=${shipped}`).status, 0)
  for (const args of [[`--symbols=${out}`], ['--symbols', moved, '--wasm', shipped]]) {
    const r = run('autopsy.mjs', trace, ...args)
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /heroes_at/)
  }

  for (const script of ['autopsy.mjs', 'wasm-symbols.mjs']) for (const flag of ['-h', '--help']) {
    const r = run(script, flag)
    assert.equal(r.status, 0); assert.match(r.stdout, /^usage: /); assert.equal(r.stderr, '')
  }
  const broken = (name, frames, profile = made.profile) => { writeFileSync(join(dir, `${name}.json`), JSON.stringify(frames)); writeFileSync(join(dir, `${name}.cpuprofile`), JSON.stringify(profile)); return join(dir, `${name}.json`) }
  const good = { ticks: made.ticks, marks: made.marks }
  for (const [args, why] of [
    [[broken('null', null)], /should hold an object, not null/], [[broken('list', [1])], /should hold an object, not a list/],
    [[broken('empty', good, {}), '--symbols', symbols], /not a \.cpuprofile/], [[broken('nodes', good, { nodes: [null], samples: [], timeDeltas: [] }), '--symbols', symbols], /not a \.cpuprofile/],
  ]) {
    const r = run('autopsy.mjs', ...args)
    assert.equal(r.status, 1); assert.match(r.stderr, why); assert.doesNotMatch(r.stderr, /Cannot read/)
  }

  for (const [args, why] of [[[join(dir, 'none')], /does not exist.*--trace/], [[dir], /no frames\.json/], [[named], /neither a trace folder nor a capture/], [[], /usage:/]]) {
    const r = run('autopsy.mjs', ...args)
    assert.equal(r.status, 1); assert.match(r.stderr, why)
  }
})

test('resolveBundleSnippet extracts minified JS context, refuses traversal, and handles missing/non-JS cleanly', () => {
  const distDir = join(dir, 'dist-fixture')
  const assetsDir = join(distDir, 'assets')
  mkdirSync(assetsDir, { recursive: true })
  const secretFile = join(dir, 'outside-secret.js')
  writeFileSync(secretFile, 'const SECRET_TOKEN = "do-not-leak";\n')

  const prefix = 'a'.repeat(120)
  const targetExpr = 'function Ve(e,t){for(let r=0;r<e.length;r++)t[r]=e[r]*2;return t}'
  const suffix = 'b'.repeat(300)
  const minifiedLine = `${prefix};${targetExpr};${suffix}`
  const colOfVe = prefix.length + 1 + 'function '.length
  const chunkFile = join(assetsDir, 'c-chunk-869f9fc7.js')
  writeFileSync(chunkFile, `${minifiedLine}\n\tconst\tsecond = 42;\n`)
  writeFileSync(join(assetsDir, 'core-a1b2c3d4.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d]))
  symlinkSync(secretFile, join(assetsDir, 'escape-link.js'))

  // Exact extraction across full URL, leading-slash URL, and relative path (0-based V8 line/col).
  for (const url of [
    'http://127.0.0.1:4173/assets/c-chunk-869f9fc7.js?v=1',
    '/assets/c-chunk-869f9fc7.js',
    'assets/c-chunk-869f9fc7.js',
  ]) {
    const snip = resolveBundleSnippet(distDir, url, 0, colOfVe)
    assert.ok(snip, `expected snippet for ${url}`)
    assert.ok(snip.includes('function ▸Ve(e,t)'), `marker at exact site: ${snip}`)
    assert.ok(snip.startsWith('…') && snip.endsWith('…'), `windowed with ellipses: ${snip}`)
    assert.equal(snip.length, DEFAULT_SNIPPET_CHARS + '…▸…'.length)
  }

  // Second line collapses tabs to single spaces.
  const line2 = resolveBundleSnippet(distDir, '/assets/c-chunk-869f9fc7.js', 1, 7)
  assert.equal(line2, 'const ▸second = 42;')

  // Optional .map sidecar annotates mapped source when present.
  const mappedFile = join(assetsDir, 'mapped-12345678.js')
  writeFileSync(mappedFile, 'function He(){return 1}\n')
  writeFileSync(`${mappedFile}.map`, JSON.stringify({ version: 3, sources: ['engine/page/mover.ts'], mappings: 'AAAA' }))
  assert.match(resolveBundleSnippet(distDir, 'assets/mapped-12345678.js', 0, 9), /function ▸He\(\)\{return 1\} \[engine\/page\/mover\.ts:1\]/)

  // Path traversal & symlink escape are refused cleanly (never throw, always null).
  for (const bad of [
    '../outside-secret.js',
    '/assets/../../outside-secret.js',
    'http://127.0.0.1:4173/assets/../../outside-secret.js',
    'http://127.0.0.1:4173/assets/%2e%2e/%2e%2e/outside-secret.js',
    'file:///etc/passwd.js',
    'assets/escape-link.js',
  ]) {
    assert.equal(resolveBundleSnippet(distDir, bad, 0, 0), null, `must refuse ${bad}`)
  }

  // Non-JS, Wasm, missing files, and out-of-range coordinates return null cleanly.
  assert.equal(resolveBundleSnippet(distDir, 'http://127.0.0.1/assets/core-a1b2c3d4.wasm', 0, 0), null)
  assert.equal(resolveBundleSnippet(distDir, 'wasm://wasm/core.wasm', 0, 0), null)
  assert.equal(resolveBundleSnippet(distDir, 'http://127.0.0.1/assets/missing-00000000.js', 0, 0), null)
  assert.equal(resolveBundleSnippet(distDir, 'assets/c-chunk-869f9fc7.js', 99, 0), null)
  assert.equal(resolveBundleSnippet(distDir, 'assets/c-chunk-869f9fc7.js', -1, 0), null)
  assert.equal(resolveBundleSnippet(join(dir, 'no-such-dist'), 'assets/c-chunk-869f9fc7.js', 0, 0), null)
})

test('a snippet shows the body after the function\'s start, and --snippet-chars widens it (#2883)', () => {
  const distDir = join(dir, 'dist-forward'), trace = join(dir, 'dist-forward.trace'), url = 'assets/c-forward-869f9fc7.js'
  mkdirSync(join(distDir, 'assets'), { recursive: true }); mkdirSync(trace)
  // The function V8 names starts at `col`, with one word 150 characters into its body and another 320 in.
  const col = 400, put = (line, at, word) => line.slice(0, at) + word + line.slice(at + word.length)
  const line = [[col, 'Uc(e,r){'], [col + 150, 'bodyNear'], [col + 320, 'bodyFar']].reduce((l, [at, word]) => put(l, at, word), 'x'.repeat(1200))
  writeFileSync(join(distDir, url), line)
  const at = (width, c = col) => resolveBundleSnippet(distDir, url, 0, c, null, width)
  assert.equal(DEFAULT_SNIPPET_CHARS, 240)
  assert.equal(resolveBundleSnippet(distDir, url, 0, col), `…${line.slice(col - 60, col)}▸${line.slice(col, col + 180)}…`)
  assert.match(at(), /▸Uc\(e,r\)\{x+bodyNear/); assert.doesNotMatch(at(), /bodyFar/)
  assert.equal(at(500), `…${line.slice(col - 125, col)}▸${line.slice(col, col + 375)}…`); assert.match(at(500), /▸Uc.*bodyNear.*bodyFar/)
  // Near either end of the line the whole width is still used, and a short line is shown whole.
  assert.equal(at(240, 10), `${line.slice(0, 10)}▸${line.slice(10, 240)}…`)
  assert.equal(at(240, 1190), `…${line.slice(960, 1190)}▸${line.slice(1190)}`)
  assert.equal(at(2000), `${line.slice(0, col)}▸${line.slice(col)}`)
  for (const width of [40, 2000]) assert.ok(at(width))
  for (const width of [39, 2001, 100.5, NaN, null, '240']) assert.throws(() => at(width), /snippetChars should be a whole number from 40 to 2000/)

  // The library's options and the command line reach every table that has snippets.
  const made = makeRun({ extra: (n) => ({ on: [[['frame', 'Uc'], SPIKES.has(n) ? 20 : 1]] }) })
  for (const { callFrame: cf } of made.profile.nodes) if (cf.functionName === 'Uc') Object.assign(cf, { url: `http://127.0.0.1/${url}`, lineNumber: 0, columnNumber: col })
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(made.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))
  const snippets = (r) => {
    const { culprits } = r.diagnosis
    return [...culprits, ...culprits.map((c) => c.hotspot), ...r.profileSummary.topInclusive, ...r.profileSummary.topSelf, ...r.drill.targets, ...r.drill.targets.flatMap((t) => t.children)].map((x) => x?.snippet).filter(Boolean)
  }
  const options = { inclusive: true, drill: '^(Uc|frame)$' }
  const cli = run('autopsy.mjs', trace, '--dist', distDir, '--inclusive', '--drill', options.drill, '--snippet-chars', '500', '--json')
  assert.equal(cli.status, 0, cli.stderr)
  for (const r of [autopsy({ ...made, dist: distDir, options, snippetChars: 500 }), autopsy({ ...made, dist: distDir, options: { ...options, snippetChars: 500 } }), runAutopsy({ input: trace, dist: distDir, ...options, snippetChars: 500 }), JSON.parse(cli.stdout)]) {
    const found = snippets(assertReport(r))
    assert.ok(found.length >= 5, `${found.length} snippets`)
    for (const s of found) assert.equal(s, at(500))
  }
  for (const s of snippets(autopsy({ ...made, dist: distDir, options }))) assert.equal(s, at(240))
  assert.equal(summarizeProfile(made.profile, { dist: distDir, snippetChars: 500 }).topInclusive.find((r) => r.name === 'Uc').snippet, at(500))
  // --drill searches the text that is shown.
  assert.equal(drillProfile(made.profile, 'bodyFar', { dist: distDir }).matched, 0); assert.equal(drillProfile(made.profile, 'bodyFar', { dist: distDir, snippetChars: 500 }).matched, 1)
  // A bad width is refused with no --dist too.
  assert.throws(() => autopsy({ ...made, snippetChars: 10 }), /snippetChars should be/); assert.throws(() => drillProfile(made.profile, 'Uc', { snippetChars: 5000 }), /snippetChars should be/)

  assert.deepEqual(parseArgs(['x', '--snippet-chars', '500']), { json: false, snippetChars: 500, input: 'x' })
  assert.equal(parseArgs(['x', '--snippet-chars=40']).snippetChars, 40); assert.equal(parseArgs(['x', '--snippet-chars=2000']).snippetChars, 2000)
  for (const bad of ['10', '5000', 'abc', '100.5', '-1']) assert.throws(() => parseArgs(['x', '--snippet-chars', bad]), new RegExp(`--snippet-chars should be a whole number from 40 to 2000, not ${bad}`))
  assert.throws(() => parseArgs(['x', '--snippet-chars']), /--snippet-chars needs a value/)
  const refused = run('autopsy.mjs', trace, '--snippet-chars', '10')
  assert.equal(refused.status, 1); assert.equal(refused.stdout, ''); assert.match(refused.stderr, /^autopsy: --snippet-chars should be/)
})

test('autopsy suggests --dist once for bundled JS in the report and CLI, alongside --symbols', () => {
  const trace = join(dir, 'dist-hint.trace'), { profile, ticks, marks } = wasmSpikes()
  mkdirSync(trace)
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks, marks }))
  const hint = 'minified JS bundle frames found: pass --dist <dist-sf> for source snippets'
  const caller = profile.nodes.find((n) => n.callFrame.functionName === 'walkers').callFrame
  for (const url of ['https://example.test/assets/chunks/main-deadbeef.js?v=1', 'assets/c-chunk-deadbeef.js']) {
    caller.url = url
    writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(profile))
    const report = runAutopsy({ input: trace })
    assert.deepEqual(report.warnings.filter((w) => w.includes('--dist')), [hint])
    assert.match(report.warnings.join(), /pass --symbols/)
  }
  const cli = run('autopsy.mjs', trace, '--onsets')
  assert.equal(cli.status, 0, cli.stderr)
  assert.match(cli.stdout, /assets\/c-chunk-deadbeef\.js:10:1/)
  assert.ok(cli.stdout.includes(`warning: ${hint}`), cli.stdout)
})

test('autopsy omits the --dist hint for dev scripts and non-JS assets', () => {
  const trace = join(dir, 'dev.trace'), { profile, ticks, marks } = wasmSpikes()
  mkdirSync(trace)
  for (const { callFrame } of profile.nodes) {
    if (callFrame.functionName === 'march') callFrame.url = SRC + 'page/foo.js'
    if (callFrame.functionName === 'walkers') callFrame.url = 'app.js?next=/assets/main-deadbeef.js'
    if (callFrame.url.endsWith('.wasm')) callFrame.url = '/assets/core-deadbeef.wasm'
  }
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks, marks }))
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(profile))
  assert.doesNotMatch(runAutopsy({ input: trace, inclusive: true }).warnings.join(), /--dist/)
})

test('autopsy --dist attributes minified JS culprits and renders snippets in sayAutopsy', () => {
  const distDir = join(dir, 'dist-run')
  mkdirSync(join(distDir, 'assets'), { recursive: true })
  const bundleCode = 'function Wr(){return Ve()}function Ve(){for(let i=0;i<9;i++);return 1}'
  const colWr = bundleCode.indexOf('Wr')
  const colVe = bundleCode.indexOf('Ve(){')
  writeFileSync(join(distDir, 'assets', 'c-chunk-869f9fc7.js'), bundleCode)

  const made = makeRun({ extra: (n) => (SPIKES.has(n) ? { after: [[['Wr', 'Ve'], 18]] } : {}) })
  for (const node of made.profile.nodes) {
    if (node.callFrame.functionName === 'Wr') {
      node.callFrame.url = 'http://127.0.0.1:4173/assets/c-chunk-869f9fc7.js'
      node.callFrame.lineNumber = 0
      node.callFrame.columnNumber = colWr
    } else if (node.callFrame.functionName === 'Ve') {
      node.callFrame.url = 'http://127.0.0.1:4173/assets/c-chunk-869f9fc7.js'
      node.callFrame.lineNumber = 0
      node.callFrame.columnNumber = colVe
    }
  }

  // Without --dist: no snippet fields emitted (backward-compatible schema).
  const withoutDist = assertReport(autopsy(made))
  assert.equal('snippet' in withoutDist.diagnosis.culprits[0], false)
  assert.equal('snippet' in withoutDist.diagnosis.culprits[0].hotspot, false)

  // With dist: snippet attached to JS culprit & hotspot and rendered by sayAutopsy.
  const withDist = assertReport(autopsy({ ...made, dist: distDir }))
  const [culprit] = withDist.diagnosis.culprits
  assert.equal(culprit.name, 'Wr')
  assert.equal(culprit.fileLine, `assets/c-chunk-869f9fc7.js:1:${colWr + 1}`)
  assert.ok(culprit.snippet.includes('function ▸Wr(){return Ve()}'), culprit.snippet)
  assert.ok(culprit.hotspot.snippet.includes('function ▸Ve(){for(let i=0'), culprit.hotspot.snippet)
  const text = sayAutopsy(withDist)
  assert.match(text, /1\. Wr\s+assets\/c-chunk-869f9fc7\.js:1:10/)
  assert.match(text, /function ▸Wr\(\)\{return Ve\(\)\}/)
  assert.match(text, /hotspot \(Ve\): .*function ▸Ve\(\)/)

  // CLI accepts both `--dist dir` and `--dist=dir`.
  assert.deepEqual(parseArgs(['x', '--dist', distDir]), { json: false, dist: distDir, input: 'x' })
  assert.deepEqual(parseArgs(['x', `--dist=${distDir}`]), { json: false, dist: distDir, input: 'x' })
  const trace = join(dir, 'dist-run.trace')
  mkdirSync(trace)
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(made.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))
  const cliJson = run('autopsy.mjs', trace, `--dist=${distDir}`, '--json')
  assert.equal(cliJson.status, 0, cliJson.stderr)
  const parsed = assertReport(JSON.parse(cliJson.stdout))
  assert.ok(parsed.diagnosis.culprits[0].snippet.includes('▸Wr'))
  assert.doesNotMatch(parsed.warnings.join(), /pass --dist/)
  const cliText = run('autopsy.mjs', trace, '--dist', distDir)
  assert.equal(cliText.status, 0, cliText.stderr)
  assert.equal(cliText.stderr, '')
  assert.match(cliText.stdout, /function ▸Wr\(\)/)
  assert.doesNotMatch(cliText.stdout, /pass --dist/)

  // Passing the wrong subdirectory (e.g. dist/assets instead of dist) warns on stderr and in report.warnings.
  const wrongSubdir = join(distDir, 'assets')
  const missedJson = run('autopsy.mjs', trace, '--dist', wrongSubdir, '--json')
  assert.equal(missedJson.status, 0)
  assert.match(missedJson.stderr, /autopsy: warning: --dist .* resolved 0 JS culprit snippets/)
  const missedReport = assertReport(JSON.parse(missedJson.stdout))
  assert.ok(missedReport.warnings.some((w) => /resolved 0 JS culprit snippets/.test(w)), missedReport.warnings.join('; '))
})

// ── The whole run (#2883) ──

/** A profile of `[[stack, ms], ...]`, one after another: a sample a millisecond, the last lasting until the end. */
function stackProfile(work, files = {}) {
  const nodes = [{ id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 }, children: [] }], samples = []
  for (const [stack, ms] of work) {
    let at = nodes[0]
    for (const name of stack) {
      let next = at.children.map((c) => nodes[c - 1]).find((n) => n.callFrame.functionName === name)
      if (!next) {
        next = { id: nodes.length + 1, children: [], callFrame: { functionName: name, url: '', lineNumber: -1, columnNumber: -1, ...files[name] } }
        nodes.push(next); at.children.push(next.id)
      }
      at = next
    }
    for (let i = 0; i < ms; i++) samples.push(at.id)
  }
  return { nodes, samples, timeDeltas: samples.map((_, i) => (i ? 1000 : 0)), startTime: 5000, endTime: 5000 + samples.length * 1000 }
}
const times = (rows) => Object.fromEntries(rows.map((r) => [r.name, r.selfMs === undefined ? r.inclusiveMs : [r.inclusiveMs, r.selfMs]]))
const drilled = (profile, pattern, options) => drillProfile(profile, pattern, options).targets

test('a function that calls itself is counted once a sample, and so are its callers and children', () => {
  const p = stackProfile([[['main', 'A', 'A', 'B'], 10], [['main', 'A'], 3], [['main', 'C', 'A', 'X', 'A', 'B'], 4], [['(idle)'], 20], [['(program)'], 1], [[MARK_NAME], 7]])
  const s = summarizeProfile(p)
  assert.deepEqual([s.totalMs, s.activeMs, s.idleMs], [38, 18, 20])
  assert.deepEqual(times(s.topInclusive), { main: [17, 0], A: [17, 3], B: [14, 14], C: [4, 0], X: [4, 0], '(program)': [1, 1] })
  assert.deepEqual(s.topSelf.map((r) => r.name), ['B', 'A', '(program)'])
  assert.equal(s.topSelf.reduce((a, r) => a + r.selfMs, 0), s.activeMs)
  assert.equal(s.topInclusive[0].pctActive, 94.444); assert.equal(summarizeProfile(p, { top: 2 }).topInclusive.length, 2)

  const [a] = drilled(p, '^A$')
  assert.deepEqual([a.inclusiveMs, a.selfMs, a.pctActive], [17, 3, 94.444])
  // Its calls to itself are neither, and the mutual recursion through X is one sample's time to each edge.
  assert.deepEqual(times(a.callers), { main: 13, C: 4, X: 4 })
  assert.deepEqual(times(a.children), { B: [14, 14], X: [4, 0] })
  for (const t of drilled(p, '.', { top: 99 })) for (const r of [...t.callers, ...t.children]) assert.ok(r.inclusiveMs <= t.inclusiveMs, `${r.name} ${r.inclusiveMs} of ${t.name} ${t.inclusiveMs}`)
  // The browser's entry is said, and a child's own recursion is all below the one call.
  assert.deepEqual(times(drilled(p, 'main')[0].callers), { '(root)': 17 })
  assert.deepEqual(times(drilled(stackProfile([[['T', 'K', 'K'], 5]]), 'T')[0].children), { K: [5, 5] })
})

test('what a clock mark calls is the recorder\'s too', () => {
  const p = stackProfile([[['main', 'A'], 5], [['(anonymous)', MARK_NAME, 'now'], 7], [['(anonymous)', MARK_NAME], 4], [['(idle)'], 2]])
  const s = summarizeProfile(p)
  assert.deepEqual([s.totalMs, s.activeMs, s.idleMs], [7, 5, 2])
  assert.deepEqual(times(s.topInclusive), { main: [5, 0], A: [5, 5] }); assert.deepEqual(times(s.topSelf), { A: [5, 5] })
  for (const name of [MARK_NAME, '^now$']) assert.equal(drillProfile(p, name).matched, 0, name)
})

test('a run with no active time has no shares, and a profile without a start time is read', () => {
  const idle = summarizeProfile(stackProfile([[['(idle)'], 5]]))
  assert.deepEqual(idle, { totalMs: 5, activeMs: 0, idleMs: 5, topInclusive: [], topSelf: [] })
  // One sample that lasted no time still makes a row.
  const instant = { ...stackProfile([[['A', 'B'], 1]]), endTime: 0 }, s = summarizeProfile(instant), { targets } = drillProfile(instant, 'A')
  assert.equal(s.activeMs, 0); assert.equal(s.topInclusive.length, 2)
  for (const r of s.topInclusive) assert.deepEqual([r.pctActive, r.pctSelf], [0, 0])
  assert.equal(targets[0].pctActive, 0)
  const { startTime, ...bare } = stackProfile([[['A'], 3]])
  assert.equal(summarizeProfile({ ...bare, endTime: bare.endTime - startTime }).totalMs, 3)
})

test('the same function in two branches is one row, and the lists are cut to the largest', () => {
  const at = (columnNumber) => ({ url: 'http://127.0.0.1/engine/page/loop.ts', lineNumber: 4, columnNumber })
  const p = stackProfile([[['main', 'L', 'D'], 6], [['main', 'R', 'D'], 2]])
  assert.deepEqual(times(drilled(p, '^D$')[0].callers), { L: 6, R: 2 })
  // One line, one name, two columns: two functions.
  const twins = stackProfile([[['a', 'b'], 3]], { a: at(3), b: at(30) })
  for (const n of twins.nodes.slice(1)) n.callFrame.functionName = ''
  assert.deepEqual(summarizeProfile(twins).topInclusive.map((r) => [r.fileLine, r.col, r.inclusiveMs, r.selfMs]), [['engine/page/loop.ts:5', 4, 3, 0], ['engine/page/loop.ts:5', 31, 3, 3]])
  const many = stackProfile(Array.from({ length: 20 }, (_, i) => [[`from${i}`, 'hub', `to${i}`], i + 1]))
  const [hub] = drilled(many, 'hub')
  assert.deepEqual([hub.callers.length, hub.callerCount, hub.children.length, hub.childCount], [8, 20, 12, 20]); assert.equal(hub.children[0].name, 'to19')
  assert.equal(drilled(many, 'to').length, 5); assert.equal(drilled(many, 'to', { top: 7 }).length, 7); assert.equal(drillProfile(many, 'to').matched, 20)
  assert.throws(() => summarizeProfile({ nodes: [] }), /not a \.cpuprofile/)
})

test('--inclusive and --drill add to the report and change nothing else in it', () => {
  const made = wasmSpikes(), symbols = extractSymbols(unstripped), plain = autopsy({ ...made, symbols })
  assert.ok(!('profileSummary' in plain) && !('drill' in plain)); assert.doesNotMatch(sayAutopsy(plain), /whole run:|Top |drill/)
  const r = assertReport(JSON.parse(JSON.stringify(autopsy({ ...made, symbols, options: { inclusive: true, drill: 'HEROES_at|people\\.ts' } }))))
  const { profileSummary, drill, ...rest } = r
  assert.deepEqual(rest, JSON.parse(JSON.stringify(plain)))
  const text = sayAutopsy(r)
  assert.ok(text.startsWith(sayAutopsy({ ...plain, warnings: [] })))

  // Wasm by its names, wrappers left out, idle and the clock marks in no table.
  const rows = [...profileSummary.topInclusive, ...profileSummary.topSelf]
  assert.ok(!rows.some((x) => /idle|js-to-wasm|wasm-function/.test(x.name) || x.name === MARK_NAME))
  assert.ok(profileSummary.idleMs > 1000 && Math.abs(profileSummary.totalMs - profileSummary.activeMs - profileSummary.idleMs) < 0.01)
  assert.ok(profileSummary.topSelf.some((x) => x.name === 'village_core::bay::query::heroes_at' && x.file === 'core.wasm' && x.fileLine === 'core.wasm#2' && x.col === null))
  // By file, then by name.
  assert.deepEqual(drill.targets.map((t) => [t.name, t.matchedBy]), [['walkers', 'file'], ['village_core::bay::query::heroes_at', 'name']])
  assert.deepEqual(drill.targets[0].callers.map((c) => c.name), ['frame']); assert.deepEqual(drill.targets[0].children.map((c) => c.name), ['world_los'])
  assert.deepEqual(drill.targets[1].callers.map((c) => c.name), ['world_los'])
  assert.match(text, /Top Inclusive[^]*Top Self[^]*drill HEROES_at[^]*\nwalkers  engine\/page\/people\.ts:10\n  inclusive [^]*Callers, ms:\n +[\d.]+  frame [^]*Direct Children, ms \(inclusive, self\):\n +[\d.]+ +[\d.]+  world_los[^]*Direct Children: none/)
  // A name and a file together.
  assert.equal(drillProfile(made.profile, '^walkers .*people').matched, 1)
  assert.throws(() => assertReport({ ...r, drill: { ...drill, targets: [{ ...drill.targets[0], inclusiveMs: null }] } }), /drill\.targets\[0\]\.inclusiveMs should be a number/)

  for (const col of ['3', undefined, NaN]) assert.throws(() => assertReport({ ...r, profileSummary: { ...profileSummary, topSelf: [{ ...profileSummary.topSelf[0], col }] } }), /topSelf\[0\]\.col should be a number or null/)

  const none = autopsy({ ...made, options: { drill: 'nosuch' } })
  assert.deepEqual([none.drill.matched, none.drill.targets], [0, []])
  assert.match(none.warnings.join(), /--drill nosuch matches no function that ran.*pass --dist/); assert.match(sayAutopsy(none), /drill nosuch: no function matches/)
  assert.throws(() => autopsy({ ...made, options: { drill: '(' } }), /--drill \( is not a regular expression/)
  assert.deepEqual(parseArgs(['x', '--inclusive', '--drill=a=b']), { json: false, inclusive: true, drill: 'a=b', input: 'x' })
  assert.deepEqual(parseArgs(['x', '--drill', 'a', '--drill=b']), { json: false, drill: '(?:a)|(?:b)', input: 'x' })
  assert.throws(() => parseArgs(['x', '--drill']), /--drill needs a value/)
})

test('repeatable --drill combines patterns safely, preserves precedence, and rejects invalid second regex (#2883)', () => {
  // Single --drill passes pattern as-is; multiple --drill wrap each in (?:...) joined by |.
  assert.equal(parseArgs(['x', '--drill', 'folk']).drill, 'folk')
  assert.equal(parseArgs(['x', '--drill', 'a|b', '--drill', '^c']).drill, '(?:a|b)|(?:^c)')
  assert.equal(parseArgs(['x', '--drill=folk', '--drill', 'prepare', '--drill=drive']).drill, '(?:folk)|(?:prepare)|(?:drive)')

  // Precedence check: `--drill "a|b" --drill "^c"` matches a, b, and ^c, but NOT xc.
  const p = stackProfile([[['top', 'a'], 5], [['top', 'b'], 4], [['top', 'c'], 3], [['top', 'xc'], 6]])
  const combined = parseArgs(['x', '--drill', 'a|b', '--drill', '^c']).drill
  const names = drilled(p, combined).map((t) => t.name)
  assert.deepEqual(names, ['a', 'b', 'c'])
  assert.equal(names.includes('xc'), false)

  // Invalid regex in the second --drill is rejected naming the exact invalid pattern.
  assert.throws(() => parseArgs(['x', '--drill', 'valid', '--drill', '(']), /--drill \( is not a regular expression/)
  assert.throws(() => parseArgs(['x', '--drill', 'valid', '--drill=[unclosed']), /--drill \[unclosed is not a regular expression/)
  assert.throws(() => parseArgs(['x', '--drill', 'valid', '--drill']), /--drill needs a value/)
  assert.throws(() => parseArgs(['x', '--drill', 'valid', '--drill', '--json']), /--drill needs a value/)
  assert.throws(() => parseArgs(['x', '--drill', 'valid', '--drill=']), /--drill needs a value/)

  // End-to-end CLI check: multiple --drill flags match all patterns and bad second regex exits 1.
  const trace = join(dir, 'repeat-drill.trace')
  mkdirSync(trace)
  const made = makeRun({ extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : {}) })
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(made.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))

  const ok = run('autopsy.mjs', trace, '--drill', 'march', '--drill', 'walkers', '--json')
  assert.equal(ok.status, 0, ok.stderr)
  const rep = assertReport(JSON.parse(ok.stdout))
  assert.equal(rep.drill.pattern, '(?:march)|(?:walkers)')
  assert.deepEqual(rep.drill.targets.map((t) => t.name).sort(), ['march', 'walkers'])

  const badSecond = run('autopsy.mjs', trace, '--drill', 'march', '--drill', '[')
  assert.equal(badSecond.status, 1)
  assert.equal(badSecond.stdout, '')
  assert.match(badSecond.stderr, /^autopsy: --drill \[ is not a regular expression/)
})

test('--drill-only prints the drill and the warnings, leaves the JSON whole, and needs --drill (#2883)', () => {
  const trace = join(dir, 'drill-only.trace')
  mkdirSync(trace)
  const made = wasmSpikes()
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(made.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))
  const drill = ['--drill', 'walkers'], other = /by owner|by wasm call site|by function alone|diagnosis:|autopsy:|GPU:|whole run:|Top /

  const full = run('autopsy.mjs', trace, ...drill), only = run('autopsy.mjs', trace, ...drill, '--drill-only', '--inclusive')
  assert.equal(only.status, 0, only.stderr)
  assert.match(only.stdout, /^drill walkers: 1 function matches; ms of the whole run\n\nwalkers  engine\/page\/people\.ts:10\n  inclusive [^]*Callers, ms:\n +[\d.]+  frame [^]*Direct Children, ms \(inclusive, self\):\n +[\d.]+ +[\d.]+  /)
  assert.match(only.stdout, /\nwarning: wasm functions are shown by number/)
  assert.doesNotMatch(only.stdout, other); assert.match(full.stdout, /diagnosis:[^]*by owner[^]*by wasm call site[^]*by function alone/)
  // It is the end of the full report, word for word.
  assert.ok(full.stdout.endsWith(`\n\n${only.stdout}`))

  const json = run('autopsy.mjs', trace, ...drill, '--json'), onlyJson = run('autopsy.mjs', trace, ...drill, '--drill-only', '--json')
  assert.equal(onlyJson.status, 0, onlyJson.stderr); assertReport(JSON.parse(onlyJson.stdout)); assert.equal(onlyJson.stdout, json.stdout)

  const symbols = join(dir, 'drill-only.symbols.json')
  writeFileSync(symbols, JSON.stringify(extractSymbols(unstripped)))
  const named = run('autopsy.mjs', trace, ...drill, '--drill-only', '--symbols', symbols)
  assert.equal(named.status, 0, named.stderr); assert.match(named.stdout, /^drill walkers[^]*world_los[^]*\nnames: \d+ \/ \d+ profiled wasm functions fit/)

  const none = run('autopsy.mjs', trace, '--drill=nosuch', '--drill-only')
  assert.match(none.stdout, /^drill nosuch: no function matches\n[^]*warning: --drill nosuch matches no function/); assert.doesNotMatch(none.stdout, other)
  // A report with no drill in it is said whole.
  const plain = autopsy(made)
  assert.equal(sayAutopsy(plain, { drillOnly: true }), sayAutopsy(plain))

  assert.deepEqual(parseArgs(['x', '--drill', 'a', '--drill-only']), { json: false, drillOnly: true, drill: 'a', input: 'x' })
  assert.throws(() => parseArgs(['x', '--drill-only']), /--drill-only requires --drill <pattern>/); assert.throws(() => parseArgs(['x', '--drill=a', '--drill-only=1']), /--drill-only takes no value/)
  const alone = run('autopsy.mjs', trace, '--drill-only')
  assert.equal(alone.status, 1); assert.equal(alone.stdout, ''); assert.match(alone.stderr, /^autopsy: --drill-only requires --drill/)
})

test('--dist gives snippets to the whole-run tables, finds functions by them, and warns only when none resolved', () => {
  const distDir = join(dir, 'dist-whole'), trace = join(dir, 'dist-whole.trace')
  mkdirSync(join(distDir, 'assets'), { recursive: true }); mkdirSync(trace)
  const code = 'function Wr(){return Ve()}function Ve(){return "crowdNeedle"}'
  writeFileSync(join(distDir, 'assets', 'c-street-869f9fc7.js'), code)
  // No late frame, so no culprit could carry a snippet.
  const made = makeRun({ extra: () => ({ on: [[['frame', 'Wr', 'Ve'], 2]] }) })
  for (const { callFrame: cf } of made.profile.nodes) if (/^(Wr|Ve)$/.test(cf.functionName)) Object.assign(cf, { url: 'http://127.0.0.1/assets/c-street-869f9fc7.js', lineNumber: 0, columnNumber: code.indexOf(`${cf.functionName}(){`) })
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(made.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: made.ticks, marks: made.marks }))

  const good = run('autopsy.mjs', trace, '--dist', distDir, '--inclusive', '--drill', 'c-street', '--json')
  assert.equal(good.status, 0, good.stderr); assert.equal(good.stderr, '')
  const r = assertReport(JSON.parse(good.stdout))
  assert.equal(r.diagnosis.culprits.length, 0); assert.ok(!r.warnings.some((w) => /--dist/.test(w)), r.warnings.join())
  assert.match(r.profileSummary.topInclusive.find((x) => x.name === 'Wr').snippet, /▸Wr/); assert.match(r.profileSummary.topSelf.find((x) => x.name === 'Ve').snippet, /▸Ve/)
  const [wr, ve] = r.drill.targets
  assert.deepEqual([wr.name, wr.matchedBy, wr.file, wr.col], ['Wr', 'file', 'assets/c-street-869f9fc7.js', 10])
  assert.match(wr.snippet, /▸Wr/); assert.match(wr.children[0].snippet, /▸Ve/); assert.match(ve.callers[0].snippet, /▸Wr/)
  const said = run('autopsy.mjs', trace, `--dist=${distDir}`, '--drill=crowdneedle')
  assert.match(said.stdout, /matched in its snippet[^]*▸Ve/); assert.equal(said.stderr, '')

  for (const flags of [['--inclusive'], ['--drill', 'c-street']]) assert.match(run('autopsy.mjs', trace, '--dist', join(distDir, 'assets'), ...flags).stderr, /warning: --dist .* resolved 0 JS snippets/)
  assert.equal(run('autopsy.mjs', trace, '--dist', join(distDir, 'assets')).stderr, '')
  const none = run('autopsy.mjs', trace, '--drill', 'nosuch', '--json')
  assert.equal(none.status, 0); assert.match(none.stderr, /warning: --drill nosuch matches no function/); assert.equal(JSON.parse(none.stdout).drill.matched, 0)
  const bad = run('autopsy.mjs', trace, '--drill', '(')
  assert.equal(bad.status, 1); assert.equal(bad.stdout, ''); assert.match(bad.stderr, /^autopsy: --drill \( is not a regular expression/)
})

test('--onsets prints per-onset rows, respects --top, handles 0 onsets, works with --drill-only, and keeps --json unchanged (#2883)', () => {
  // 1. Default sayAutopsy(report) without --onsets is unchanged and omits per-onset table rows.
  const made = makeRun({ extra: (n) => (SPIKES.has(n) ? { on: [[['frame', 'compile'], 20]] } : {}) })
  const r = assertReport(autopsy(made))
  const plainText = sayAutopsy(r)
  assert.doesNotMatch(plainText, /\nonsets \(/)
  assert.doesNotMatch(plainText, /\nonsets: none/)
  assert.doesNotMatch(plainText, /frame\s+atMs\s+gapMs\s+class/)
  assert.equal(sayAutopsy(r, { onsets: false }), plainText)

  // 2. --onsets prints per-onset frame, atMs, gapMs, class, and signed deltas (no gpu column when gpuFrames absent).
  const withOnsets = sayAutopsy(r, { onsets: true })
  assert.ok(withOnsets.startsWith(`${plainText}\n\n`))
  assert.match(withOnsets, /\nonsets \(5; ms, onset less control\):\n  \s*frame\s+atMs\s+gapMs\s+class\s+\|\s+prev\s+between\s+gc\s+onFrame\n/)
  assert.doesNotMatch(withOnsets, /onFrame\s+gpu/)
  for (const o of r.onsets) {
    const rowRe = new RegExp(`\\n  \\s*${o.frame}\\s+${o.atMs.toFixed(2)}\\s+${o.gapMs.toFixed(2)}\\s+${o.class}\\s+\\|\\s+[+-]\\d+\\.\\d{2}\\s+[+-]\\d+\\.\\d{2}\\s+[+-]\\d+\\.\\d{2}\\s+[+-]\\d+\\.\\d{2}`)
    assert.match(withOnsets, rowRe)
  }

  // With gpuFrames present, the gpu delta column is rendered too; missing per-row gpu delta renders as '-'.
  const gpuFrames = made.ticks.map((_, n) => ({ marchVis: 4, smoke: SPIKES.has(n) ? 22 : 1, totalGpuMs: SPIKES.has(n) ? 26 : 5 }))
  const rGpu = assertReport(autopsy({ ...made, gpuFrames }))
  const gpuText = sayAutopsy(rGpu, { onsets: true })
  assert.match(gpuText, /onFrame\s+gpu\n/)
  assert.match(gpuText, /\|\s+[+-]\d+\.\d{2}\s+[+-]\d+\.\d{2}\s+[+-]\d+\.\d{2}\s+[+-]\d+\.\d{2}\s+\+21\.00/)
  const partialGpu = structuredClone(rGpu)
  delete partialGpu.onsets[1].deltas['gpu-bound']
  const partialGpuText = sayAutopsy(partialGpu, { onsets: true })
  assert.match(partialGpuText, /\n\s+81\s+[\d.]+\s+[\d.]+\s+\S+\s+\|\s+[+-]\d+\.\d{2}\s+[+-]\d+\.\d{2}\s+[+-]\d+\.\d{2}\s+[+-]\d+\.\d{2}\s+-\n/)

  // Respects --top truncation by selecting the worst K onsets by gapMs and displaying them in chronological frame order.
  const spikeSizes = new Map([[40, 20], [80, 20], [120, 40], [160, 20], [185, 60]])
  const varied = makeRun({ extra: (n) => (spikeSizes.has(n) ? { on: [[['frame', 'compile'], spikeSizes.get(n)]] } : {}) })
  const capped = assertReport(autopsy({ ...varied, options: { top: 3 } }))
  const cappedText = sayAutopsy(capped, { onsets: true })
  assert.match(cappedText, /\nonsets \(worst 3 of 5, in frame order; ms, onset less control; raise --top for more\):\n/)
  const onsetLines = cappedText.slice(cappedText.indexOf('\nonsets (worst 3 of 5')).trim().split('\n')
  assert.equal(onsetLines.length, 2 + 3) // title + header + 3 rows
  // Worst 3 gaps are frames 186 (66.67 ms), 121 (50.00 ms), and 41 (33.33 ms, tie-broken before 81/161), shown in frame order.
  assert.deepEqual(onsetLines.slice(2).map((l) => Number(l.trim().split(/\s+/)[0])), [41, 121, 186])

  // 3. --onsets with 0 onsets prints "onsets: none (0 late-frame onsets compared)".
  const clean = assertReport(autopsy(makeRun()))
  assert.equal(clean.onsets.length, 0)
  assert.doesNotMatch(sayAutopsy(clean), /onsets: none/)
  assert.match(sayAutopsy(clean, { onsets: true }), /\nonsets: none \(0 late-frame onsets compared\)$/)

  // 4 & 5. CLI: --onsets, --onsets + --drill --drill-only, and --onsets --json.
  const trace = join(dir, 'onsets-cli.trace')
  mkdirSync(trace)
  const wasmRun = wasmSpikes()
  writeFileSync(join(trace, 'play.cpuprofile'), JSON.stringify(wasmRun.profile))
  writeFileSync(join(trace, 'frames.json'), JSON.stringify({ ticks: wasmRun.ticks, marks: wasmRun.marks }))

  const fullDefault = run('autopsy.mjs', trace)
  assert.equal(fullDefault.status, 0, fullDefault.stderr)
  assert.doesNotMatch(fullDefault.stdout, /\nonsets \(/)

  const fullOnsets = run('autopsy.mjs', trace, '--drill', 'walkers', '--onsets', '--top', '2')
  assert.equal(fullOnsets.status, 0, fullOnsets.stderr)
  assert.match(fullOnsets.stdout, /\nonsets \(worst 2 of 5, in frame order; ms, onset less control; raise --top for more\):\n/)

  const drillOnlyOnsets = run('autopsy.mjs', trace, '--drill', 'walkers', '--drill-only', '--onsets', '--top', '2')
  assert.equal(drillOnlyOnsets.status, 0, drillOnlyOnsets.stderr)
  assert.match(drillOnlyOnsets.stdout, /^drill walkers: 1 function matches/)
  assert.match(drillOnlyOnsets.stdout, /\nonsets \(worst 2 of 5, in frame order; ms, onset less control; raise --top for more\):\n  \s*frame\s+atMs\s+gapMs\s+class/)
  assert.match(drillOnlyOnsets.stdout, /\nwarning: wasm functions are shown by number/)
  assert.doesNotMatch(drillOnlyOnsets.stdout, /by owner|by wasm call site|by function alone|diagnosis:|autopsy:|GPU:|whole run:|Top /)
  assert.ok(fullOnsets.stdout.endsWith(`\n\n${drillOnlyOnsets.stdout}`))

  const jsonPlain = run('autopsy.mjs', trace, '--json')
  const jsonOnsets = run('autopsy.mjs', trace, '--onsets', '--json')
  assert.equal(jsonOnsets.status, 0, jsonOnsets.stderr)
  assertReport(JSON.parse(jsonOnsets.stdout))
  assert.equal(jsonOnsets.stdout, jsonPlain.stdout)

  assert.deepEqual(parseArgs(['x', '--onsets']), { json: false, onsets: true, input: 'x' })
  assert.deepEqual(parseArgs(['x', '--drill', 'a', '--drill-only', '--onsets']), { json: false, drillOnly: true, onsets: true, drill: 'a', input: 'x' })
  assert.throws(() => parseArgs(['x', '--onsets=1']), /--onsets takes no value/)
})
