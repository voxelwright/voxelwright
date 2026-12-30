// node engine/perf/tape.test.mjs — no browser, GPU or city assets.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { supportsDisplayCuts } from '../page/wasm.ts'
import { coreBuildOf } from '../page/core-meta.ts'
import { compareAudio, pairedStats, readTape, recorderInitScript, runTape, stats, writeTape } from './tape-lib.mjs'

const wasm = fileURLToPath(new URL('../page/core.wasm', import.meta.url))
if (!existsSync(wasm)) execFileSync(process.execPath, [fileURLToPath(new URL('../core/build.mjs', import.meta.url)), '--fast'], { stdio: 'inherit' })
const dir = await mkdtemp(join(tmpdir(), 'vw-tape-'))
after(() => rm(dir, { recursive: true, force: true }))
const events = [0, 1, 2].map(id => ({ id, kind: 'impact', scheduledMs: id * 100, travelMs: 12, pos: [id, 0, 0] }))

// Run the exact worker hook in a separate realm so WebAssembly stays untouched
// in the test runner.
async function instrument(bytes) {
  const worker = { bytes, crypto, performance }
  const { instance } = await runInNewContext(recorderInitScript() + 'WebAssembly.instantiate(bytes)', worker)
  return { core: instance.exports, recorder: worker.__vwTape }
}

// The living body consumes the upload and emits real poses.
async function capture() {
  const bytes = await readFile(wasm)
  const { core, recorder } = await instrument(bytes)
  core.world_set_focus(720, 4070)
  const ptr = core.edits_room(8)
  new Int32Array(core.memory.buffer, ptr, 8).fill(3)
  core.living_spawn(2, 2, 2, 720, 500, 4070, 0)
  const id = core.living_last()
  assert.ok(id)
  core.bodies_advance(1 / 60)
  core.bodies_draw_moves()
  if (core.living_damage_get(id)) core.living_damage_ptr()
  core.bodies_blast(720, 503, 4070, 3, -1, 0)
  core.bodies_release(720, 500, 4070, 0)
  core.bodies_flush()
  for (let i = 0; i < 10; i++) core.bodies_advance(1 / 60)
  const { calls, written } = await recorder.finish()
  assert.ok(supportsDisplayCuts(core), 'recorder must preserve the arity checked at mover boot')
  assert.equal(written, 32)
  return { calls: structuredClone(calls), bytes: Buffer.concat(recorder.chunks), coreBuild: await coreBuildOf(bytes), audio: events }
}
const fixture = await capture()
const stem = await writeTape(join(dir, 'body'), fixture)

test('codec round trip, binary corruption, invalid offset and call order', async () => {
  const path = await writeTape(join(dir, 'copy.vwtape.json'), fixture)
  const tape = await readTape(path + '.bin')
  assert.deepEqual(tape.calls, fixture.calls)
  assert.deepEqual(tape.coreBuild, fixture.coreBuild)
  assert.deepEqual(tape.audio, events)
  assert.deepEqual(tape.bytes, fixture.bytes)
  assert.deepEqual(tape.calls[1].uploadRange, [0, 32])
  tape.bytes[0] ^= 1
  await writeFile(path + '.bin', tape.bytes)
  await assert.rejects(readTape(path), /SHA-256 mismatch/)
  tape.calls[1].uploadRange = [1, 32]
  await assert.rejects(writeTape(path, tape), /upload range at call #1/)
  tape.calls[0].index = 2
  await assert.rejects(writeTape(path, tape), /invalid call #0/)
})

test('audio matches IDs across order and includes travel time, drops and additions', () => {
  const cand = events.map(e => ({ ...e, scheduledMs: e.scheduledMs - 4 })).reverse()
  assert.equal(compareAudio(events, cand).ok, true)
  cand[0].travelMs += 30
  cand.pop()
  const report = compareAudio(events, cand)
  assert.equal(report.ok, false)
  assert.equal(report.maxShiftMs, 26)
  assert.equal(report.shiftedOver10ms, 1)
  assert.equal(report.shiftedOver25ms, 1)
  assert.equal(report.droppedEvents, 1)
  assert.deepEqual(report.dropped, [0])
  assert.equal(compareAudio(events, events.slice(1)).ok, false)
  assert.equal(compareAudio(events.slice(1), events).ok, false)
  assert.throws(() => compareAudio(events, [...events, events[0]]), /duplicate/)
})

test('audio p99 and maximum are independent gates', () => {
  const base = Array.from({ length: 100 }, (_, id) => ({ ...events[0], id }))
  const cand = structuredClone(base)
  cand[0].scheduledMs = 26
  assert.equal(compareAudio(base, cand, { maxShiftMs: 26 }).ok, true)
  assert.equal(compareAudio(base, cand, { maxP99Ms: 26 }).ok, false)
  cand[1].scheduledMs = 11
  assert.equal(compareAudio(base, cand, { maxShiftMs: 26 }).ok, false)
})

test('nearest ranks and within-pair timing deltas', () => {
  assert.deepEqual(stats([3, 1, 2]), { count: 3, totalMs: 6, meanMs: 2, p50Ms: 2, p95Ms: 3, p99Ms: 3, maxMs: 3 })
  const paired = pairedStats([10, 12, 9], [8, 13, 6])
  assert.deepEqual(paired.deltaMs, [-2, 1, -3])
  assert.equal(paired.delta.p50Ms, -2)
  assert.equal(paired.faster, 2)
  assert.throws(() => pairedStats([10], []), /equal/)
})

test('real core matches all returns, uploads and output hashes and exposes step work', async () => {
  const result = await runTape(await readTape(stem), { wasm })
  const { mismatches, firstDivergence, runs: [run], perCall, perExport, peakMiB } = result.wasm
  assert.equal(firstDivergence, null)
  assert.equal(mismatches, 0)
  assert.ok(result.ok && peakMiB > 0 && run.checks > 10 && run.cpuMs > 0)
  assert.equal(perCall.length, fixture.calls.length)
  assert.equal(perExport.bodies_advance.count, 11)
  assert.ok(perCall[4].meanMs > 0)
  assert.ok(run.steps.some(s => s.work.substeps > 0))
  console.log(JSON.stringify({ ...run, steps: run.steps.length, peakMiB }))
})

test('first differing output and return identify the exact call and field', async () => {
  const tape = await readTape(stem)
  const advance = tape.calls[4]
  assert.equal(advance.name, 'bodies_advance')
  advance.outputChecks[0].sha256 = '0'.repeat(64)
  tape.calls[5].expectedReturn = 0
  const { wasm: bad } = await runTape(tape, { wasm })
  assert.equal(bad.mismatches, 2)
  const { index, name, field } = bad.firstDivergence
  assert.deepEqual([index, name, field], [4, 'bodies_advance', 'output[bodies_words].sha256'])
  console.log('Injected mismatch', JSON.stringify(bad.firstDivergence))
  tape.calls[3].expectedReturn = 99
  const changed = await runTape(tape, { wasm })
  assert.deepEqual(changed.wasm.firstDivergence, { index: 3, name: 'living_last', field: 'return', expected: 99, actual: 1 })
  assert.equal(changed.ok, false)
})

test('changed memory input and missing exports fail at the first consumer', async () => {
  const tape = await readTape(stem)
  tape.bytes.fill(0)
  const changed = await runTape(tape, { wasm })
  assert.equal(changed.wasm.firstDivergence.index, 2)
  tape.calls[1].name = 'missing_room'
  const missing = await runTape(tape, { wasm })
  assert.equal(missing.wasm.firstDivergence.index, 1)
  assert.match(missing.wasm.firstDivergence.actual, /missing export/)
})

function cli(status, ...args) {
  const script = fileURLToPath(new URL('./tape.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [script, ...args, ...(args.includes('--json') ? [] : ['--json'])], { encoding: 'utf8' })
  assert.equal(result.status, status, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('CLI compares fresh instances in AB/BA order and reports single-core timings', () => {
  const diff = cli(0, 'diff', stem, '--base', wasm, '--cand', wasm)
  assert.equal(diff.warmup, 1)
  assert.deepEqual(diff.order, ['base', 'cand', 'cand', 'base'])
  assert.equal(diff.paired.deltaMs.length, 2)
  assert.equal(diff.cand.perCall[4].count, 2)
  const compared = cli(0, '--json', 'bench', stem, '--compare', wasm, wasm)
  assert.deepEqual(compared.order, diff.order)
  assert.equal(compared.warmup, 1)
  const single = cli(0, 'bench', stem, '--wasm', wasm)
  assert.equal(single.warmup, 1)
  assert.equal(single.wasm.calls.count, fixture.calls.length)
  assert.equal(cli(0, 'verify', stem, '--wasm', wasm).warmup, 0)
  const cold = cli(0, 'bench', stem, '--compare', wasm, wasm, '--warmup', '0', '--reps', '1')
  assert.equal(cold.warmup, 0)
  assert.deepEqual(cold.order, ['base', 'cand'])
  assert.match(cli(1, 'bench', stem, '--wasm', wasm, '--warmup=-1').error, /warmup/)
  assert.equal(cli(1, 'bench', stem, '--wasm', wasm, '--reps', '0').ok, false)
})

test('CLI verify uses embedded or supplied audio, failing on late events', async () => {
  const file = join(dir, 'events.json')
  await writeFile(file, JSON.stringify(events.map(e => ({ ...e, travelMs: e.travelMs + 26 }))))
  const args = ['verify', stem, '--wasm', wasm, '--audio-cand', file]
  assert.equal(cli(1, ...args).audio.shiftedOver25ms, events.length)
  assert.equal(cli(0, ...args, '--audio-base', file).audio.maxShiftMs, 0)
  assert.equal(cli(0, ...args, '--max-audio-shift-ms', '26', '--max-audio-p99-ms', '26').ok, true)
})

test('CLI fails closed for corrupted payloads, ambiguous A/B options and incomplete audio', async () => {
  const path = await writeTape(join(dir, 'no-audio'), { ...fixture, audio: undefined })
  const file = join(dir, 'candidate.json')
  await writeFile(file, JSON.stringify(events))
  assert.match(cli(1, 'verify', path, '--wasm', wasm, '--audio-cand', file).error, /--audio-base/)
  assert.match(cli(1, 'diff', stem, '--base', wasm, '--cand', wasm, '--max-audio-p99-ms', '5').error, /--audio-cand/)
  assert.equal(cli(1, 'diff', stem, '--compare', wasm, wasm, '--base', wasm).ok, false)
  await writeFile(path + '.bin', Buffer.alloc(0))
  assert.match(cli(1, 'verify', path, '--wasm', wasm).error, /SHA-256 mismatch/)
})

test('CLI rejects a wrong output hash with a precise diagnostic even when returns match', async () => {
  const tape = await readTape(stem)
  const check = tape.calls[4].outputChecks[0]
  check.sha256 = 'f'.repeat(64)
  const path = await writeTape(join(dir, 'bad-output'), tape)
  const report = cli(1, 'verify', path, '--wasm', wasm)
  assert.equal(report.wasm.mismatches, 1)
  assert.deepEqual(report.wasm.firstDivergence, {
    index: 4, name: 'bodies_advance', field: 'output[bodies_words].sha256',
    expected: check.sha256, actual: fixture.calls[4].outputChecks[0].sha256,
  })
})

// Tiny independent cores with one memory, constant i32 exports and identity
// functions for i64 and f64. No compiler or platform-specific tools required.
function tinyCore(constants) {
  const names = Object.keys(constants)
  const section = (id, bytes) => [id, ...(bytes.length < 128 ? [bytes.length] : [bytes.length % 128 + 128, bytes.length >> 7]), ...bytes]
  const entry = (name, i) => [name.length, ...Buffer.from(name), 0, i]
  const identity = [4, 0, 0x20, 0, 0x0b] // local.get 0
  return Buffer.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [3, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7e, 1, 0x7e, 0x60, 1, 0x7c, 1, 0x7c]),
    ...section(3, [names.length + 2, ...names.map(() => 0), 1, 2]),
    ...section(5, [1, 0, 1]),
    ...section(7, [names.length + 3, 6, ...Buffer.from('memory'), 2, 0, ...[...names, 'echo64', 'echoF'].flatMap(entry)]),
    ...section(10, [names.length + 2, ...Object.values(constants).flatMap(n => {
      assert.ok(n >= 0 && n < 64) // single-byte signed LEB128 for i32.const
      return [4, 0, 0x41, n, 0x0b]
    }), ...identity, ...identity]),
  ])
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const call = (index, name, expectedReturn) => ({ index, name, expectedReturn, args: [], recordedMs: 0, simTimeMs: 0 })

test('distinct binaries may relocate rooms and outputs while preserving their bytes and nullity', async () => {
  const base = join(dir, 'base.wasm'), cand = join(dir, 'candidate.wasm')
  const module = at => tinyCore({ edits_room: at, output_ptr: at, bodies_words: at })
  const bytes = Buffer.from([1, 2, 3, 4])
  const calls = [
    { ...call(0, 'edits_room', 8), uploadRange: [0, bytes.length] },
    { ...call(1, 'output_ptr', 8), outputChecks: [{ ptrExportOrAddr: 'output_ptr', len: bytes.length, sha256: hash(bytes) }] },
    call(2, 'bodies_words', 8),
  ]
  await writeFile(base, module(8))
  await writeFile(cand, module(12))
  const path = await writeTape(join(dir, 'shifted'), { calls, bytes, coreBuild: await coreBuildOf(module(8)) })
  const tape = await readTape(path)
  const diff = await runTape(tape, { compare: [base, cand] })
  assert.equal(diff.ok, true, JSON.stringify(diff.cand.firstDivergence))
  assert.notEqual(diff.base.build.sha256, diff.cand.build.sha256)
  assert.ok(diff.paired)
  assert.equal(cli(0, 'verify', path, '--wasm', cand).ok, true)
  assert.ok(cli(0, 'bench', path, '--compare', base, cand).paired)
  await writeFile(cand, tinyCore({ edits_room: 12, output_ptr: 16, bodies_words: 12 }))
  const corrupt = await runTape(tape, { compare: [base, cand] })
  assert.equal(corrupt.cand.firstDivergence.field, 'output[output_ptr].sha256')
  await writeFile(cand, module(0))
  const bad = await runTape(tape, { compare: [base, cand] })
  assert.equal(bad.ok, false)
  assert.equal(bad.paired, null)
  assert.deepEqual(bad.cand.firstDivergence, { index: 0, name: 'edits_room', field: 'return', expected: 'non-zero ptr', actual: 0 })
})

test('a null pointer cannot satisfy an all-zero output digest but literal address zero can', async () => {
  const path = join(dir, 'null.wasm')
  await writeFile(path, tinyCore({ step: 1, output_ptr: 0 }))
  const check = { ptrExportOrAddr: 'output_ptr', len: 4, sha256: hash(Buffer.alloc(4)) }
  const tape = { calls: [{ ...call(0, 'step', 1), outputChecks: [check] }] }
  const bad = await runTape(tape, { wasm: path })
  assert.equal(bad.ok, false)
  assert.equal(bad.wasm.firstDivergence.field, 'output[output_ptr].sha256')
  assert.match(bad.wasm.firstDivergence.actual, /invalid output pointer/)
  check.ptrExportOrAddr = 0
  assert.equal((await runTape(tape, { wasm: path })).ok, true)
})

test('recorder preserves i64 and special float arguments and returns through JSON and Wasm', async () => {
  const bytes = tinyCore({ bodies_advance: 0 })
  const { core, recorder } = await instrument(bytes)
  core.echo64(-9223372036854775808n)
  for (const value of [-0, NaN, Infinity, -Infinity]) core.echoF(value)
  const { calls } = await recorder.finish()
  const path = join(dir, 'scalars.wasm')
  await writeFile(path, bytes)
  const tape = await readTape(await writeTape(join(dir, 'scalars'), { calls, bytes: Buffer.alloc(0), coreBuild: await coreBuildOf(bytes) }))
  const expected = ['-9223372036854775808n', '-0', 'NaN', 'Infinity', '-Infinity']
  assert.deepEqual(tape.calls.map(c => c.expectedReturn), expected)
  assert.deepEqual(tape.calls.map(c => c.args[0]), expected)
  assert.ok((await runTape(tape, { wasm: path })).ok)
  tape.calls[1].expectedReturn = 0
  assert.equal((await runTape(tape, { wasm: path })).wasm.firstDivergence.actual, '-0')
})

test('recorder hashes furniture, rotorcraft telemetry and wrecker anchors at mover widths', async () => {
  const bytes = tinyCore({
    bodies_advance: 0, bay_furniture: 2, bay_furniture_told: 8, rotorcraft_telemetry: 16,
    wrecker_rope_anchors_world: 1, wrecker_rope_anchors_ptr: 32,
  })
  const { core, recorder } = await instrument(bytes)
  const memory = new Uint8Array(core.memory.buffer, 0, 72)
  memory.set(Array.from(memory.keys()))
  core.bay_furniture()
  core.bay_furniture_told()
  core.rotorcraft_telemetry()
  core.wrecker_rope_anchors_world()
  core.wrecker_rope_anchors_ptr()
  const { calls } = await recorder.finish()
  assert.deepEqual(structuredClone(calls).flatMap(c => c.outputChecks ?? []), [
    { ptrExportOrAddr: 'bay_furniture_told', len: 64, sha256: hash(memory.subarray(8, 72)) },
    { ptrExportOrAddr: 'rotorcraft_telemetry', len: 20, sha256: hash(memory.subarray(16, 36)) },
    { ptrExportOrAddr: 'wrecker_rope_anchors_ptr', len: 24, sha256: hash(memory.subarray(32, 56)) },
  ])
})

test('malformed call, output and audio entries fail validation with context', async () => {
  const path = join(dir, 'invalid')
  await assert.rejects(writeTape(path, { ...fixture, calls: [call(0, 'edits_room', null)] }), /invalid pointer return at call #0/)
  for (const invalid of [null, 1, 'str', []]) {
    await assert.rejects(writeTape(path, { ...fixture, calls: [invalid] }), /invalid call #0/)
    const calls = [{ ...fixture.calls[0], outputChecks: [invalid] }]
    await assert.rejects(writeTape(path, { ...fixture, calls }), /invalid output check at call #0/)
    assert.throws(() => compareAudio(events, [invalid]), /invalid audio event/)
  }
  for (const invalid of [{ id: '' }, { id: ' ' }, { scheduledMs: NaN }, { travelMs: -1 }]) {
    assert.throws(() => compareAudio(events, [{ ...events[0], ...invalid }]), /invalid audio event/)
  }
  const changed = compareAudio([events[0]], [{ ...events[0], kind: 'other' }])
  assert.equal(changed.ok, false)
  assert.deepEqual(changed.dropped, [0])
  assert.deepEqual(changed.added, [0])
})

test('CLI rejects empty numeric options and audio paths before applying defaults', () => {
  for (const key of ['warmup', 'reps', 'max-audio-shift-ms', 'max-audio-p99-ms', 'audio-base', 'audio-cand']) {
    const result = cli(1, 'verify', stem, '--wasm', wasm, '--' + key, key === 'audio-base' ? '' : '  ')
    assert.equal(result.error, 'empty value for --' + key)
  }
  assert.match(cli(1, 'record', '--out', stem, '--seconds=').error, /empty value for --seconds/)
})

test('CLI --quiet and -q print a concise 1-line PASS summary, keep failure diagnostics and preserve --json', async () => {
  const script = fileURLToPath(new URL('./tape.mjs', import.meta.url))
  const runRaw = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  const verbose = runRaw('verify', stem, '--wasm', wasm)
  assert.equal(verbose.status, 0, verbose.stderr)
  const quietLong = runRaw('verify', stem, '--wasm', wasm, '--quiet')
  assert.equal(quietLong.status, 0, quietLong.stderr)
  const quietShort = runRaw('verify', stem, '--wasm', wasm, '-q')
  assert.equal(quietShort.status, 0, quietShort.stderr)

  for (const out of [quietLong.stdout, quietShort.stdout]) {
    const lines = out.trim().split('\n')
    assert.equal(lines.length, 1, out)
    assert.match(lines[0], /^tape verify: PASS \(\d+ calls, \d+ hashes, [\d.]+ ms\)$/)
    assert.ok(out.length < verbose.stdout.length, 'quiet output should be shorter than default table output')
  }

  const quietDiff = runRaw('diff', stem, '--base', wasm, '--cand', wasm, '--quiet', '--warmup', '0', '--reps', '2')
  assert.equal(quietDiff.status, 0, quietDiff.stderr)
  const diffLines = quietDiff.stdout.trim().split('\n')
  assert.equal(diffLines.length, 1, quietDiff.stdout)
  assert.match(diffLines[0], new RegExp(`^tape diff: PASS \\(${fixture.calls.length} calls, \\d+ hashes x2 reps, paired delta mean=[+-]?\\d+\\.\\d{2} ms, \\d+/2 faster\\)$`))
  assert.equal(diffLines[0].includes('-0.00'), false)

  // Failure under --quiet still prints full divergence diagnostics.
  const badTape = await readTape(stem)
  badTape.calls[4].outputChecks[0].sha256 = 'e'.repeat(64)
  const badPath = await writeTape(join(dir, 'quiet-fail'), badTape)
  const failedQuiet = runRaw('verify', badPath, '--wasm', wasm, '--quiet')
  assert.equal(failedQuiet.status, 1)
  assert.match(failedQuiet.stdout, /first divergence at call #4 bodies_advance/)
  assert.match(failedQuiet.stdout, /\bFAIL\b/)

  // --quiet + --json still outputs valid full JSON.
  const quietJson = runRaw('verify', stem, '--wasm', wasm, '--quiet', '--json')
  assert.equal(quietJson.status, 0, quietJson.stderr)
  const parsed = JSON.parse(quietJson.stdout)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.wasm.calls.count, fixture.calls.length)
})
