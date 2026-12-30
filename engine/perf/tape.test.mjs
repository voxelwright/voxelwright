// node engine/perf/tape.test.mjs — no browser, GPU or city assets.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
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
// in the test runner. The living body consumes the upload and emits real poses.
async function capture() {
  const bytes = await readFile(wasm)
  const worker = { bytes, crypto, performance }
  const instance = await runInNewContext(recorderInitScript() + 'WebAssembly.instantiate(bytes)', worker)
  const core = instance.instance.exports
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
  const { calls, written } = await worker.__vwTape.finish()
  assert.ok(supportsDisplayCuts(core), 'recorder must preserve the arity checked at mover boot')
  assert.equal(written, 32)
  return { calls: structuredClone(calls), bytes: Buffer.concat(worker.__vwTape.chunks), coreBuild: await coreBuildOf(bytes), audio: events }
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
  tape.calls[5].expectedReturn = -1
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
  const result = spawnSync(process.execPath, [script, ...args, '--json'], { encoding: 'utf8' })
  assert.equal(result.status, status, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('CLI compares fresh instances in AB/BA order and reports single-core timings', () => {
  const diff = cli(0, 'diff', stem, '--base', wasm, '--cand', wasm, '--reps', '2')
  assert.deepEqual(diff.order, ['base', 'cand', 'cand', 'base'])
  assert.equal(diff.paired.deltaMs.length, 2)
  assert.equal(diff.cand.perCall[4].count, 2)
  assert.equal(cli(0, 'bench', stem, '--compare', wasm, wasm).ok, true)
  assert.equal(cli(0, 'bench', stem, '--wasm', wasm).wasm.calls.count, fixture.calls.length)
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
