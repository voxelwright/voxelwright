// node engine/perf/audio-track.test.mjs --unit
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { coreBuildOf } from '../page/core-meta.ts'
import { compareAudio, writeTape } from './tape-lib.mjs'
import { audioRecorderInitScript, compareAudioTracks, normalizeAudioTrack, writeAudioTrack } from './audio-track.mjs'

const event = { kind: 'blast', scheduledMs: 20, travelMs: 5, pos: [1, 2, 3] }
const base = normalizeAudioTrack([event, { ...event, kind: 'glass' }, event])
const shifted = ms => ({ ...base, events: base.events.map(e => ({ ...e, travelMs: e.travelMs + ms })) })

test('page hook forwards all start arguments and only records successful starts', () => {
  const calls = []
  class AudioBufferSourceNode {
    context = { currentTime: 2 }
    start(...args) {
      if (args[0] < 0) throw Error('negative time')
      calls.push(args)
    }
  }
  const page = { AudioBufferSourceNode }
  runInNewContext(audioRecorderInitScript({ originSec: 1 }), page)
  const source = new AudioBufferSourceNode()
  source.start(2.25, .4, 3)
  source.start()
  assert.throws(() => source.start(-1), /negative/)
  assert.deepEqual(calls, [[2.25, .4, 3], [0]])
  const raw = structuredClone(page.__audioTrack.events)
  assert.deepEqual(raw.map(e => e.scheduledMs), [1250, 1000])
  assert.deepEqual(normalizeAudioTrack(raw).events[0],
    { id: 'buffer:1', kind: 'buffer', scheduledMs: 1250, travelMs: 0, pos: [0, 0, 0] })
})

test('sample and synth clocks share an origin, rejected calls leave no metadata behind', () => {
  class MessagePort { postMessage() {} }
  class AudioBufferSourceNode { start() {} }
  const port = new MessagePort(), source = new AudioBufferSourceNode()
  const voice = {
    context: { currentTime: 1, sampleRate: 48000 },
    ai: { playSfx() { source.start(1.25); return true } },
    play(patch, how) {
      if (how.skip) return false
      return how.synth || this.ai.playSfx('glass')
    },
    flush() {},
  }
  const page = { MessagePort, Float64Array, AudioBufferSourceNode, engine: { ears: { voice } } }
  runInNewContext(audioRecorderInitScript({ armed: false }), page)
  source.start(1)
  page.__audioTrack.begin()
  const patch = { how: 'struck', shape: 'tube', pitch: 84 }, at = [1, 2, 3]
  voice.play(patch, { skip: true })
  voice.play(patch, { at, after: .125 })
  voice.play(patch, { at, synth: true, travels: false })
  at[0] = 999
  port.postMessage({ notes: Float64Array.of(72000, 1, 0, 1, .7, 0, 1, 1, 0, 0, 0, 0) })
  assert.deepEqual(structuredClone(page.__audioTrack.finish()), [
    { kind: 'glass', scheduledMs: 125, travelMs: 125, pos: [1, 2, 3] },
    { kind: 'struck/tube/84', scheduledMs: 500, travelMs: 0, pos: [1, 2, 3] },
  ])
})

test('IDs use per-kind ordinals and preserve explicit metadata', () => {
  assert.deepEqual(base.events.map(e => e.id), ['blast:1', 'glass:1', 'blast:2'])
  assert.deepEqual(normalizeAudioTrack(base.events), base)
  assert.deepEqual(normalizeAudioTrack([{ ...event, id: 0 }]), { version: 1, events: [{ ...event, id: 0 }] })
})

test('invalid timing, position, duplicate IDs and empty reference are rejected', () => {
  for (const change of [{ scheduledMs: NaN }, { travelMs: Infinity }, { travelMs: -1 }, { pos: [1, 2] }, { kind: '' }]) {
    assert.throws(() => normalizeAudioTrack([{ ...event, ...change }]), /invalid audio event/)
  }
  assert.throws(() => normalizeAudioTrack([base.events[0], base.events[0]]), /duplicate/)
  assert.throws(() => compareAudioTracks([], []), /empty/)
  assert.throws(() => compareAudioTracks(base, { ...base, version: 2 }), /version/)
})

test('tape and track compare agree on shifts, p99, additions and drops', () => {
  for (const [cand, ok] of [[shifted(4), true], [shifted(10), true], [shifted(11), false],
    [{ ...base, events: base.events.slice(1) }, false], [{ ...base, events: [] }, false]]) {
    const tape = compareAudio(base.events, cand.events)
    assert.equal(tape.ok, ok)
    assert.deepEqual(compareAudioTracks(base, cand), { ...tape, verdict: ok ? 'PASS' : 'FAIL' })
  }
  assert.equal(compareAudioTracks(base, shifted(4), { maxP99Ms: 3 }).verdict, 'FAIL')
  assert.deepEqual(compareAudioTracks(base.events.slice(1), base).added, ['blast:1'])
})

const cli = (name, ...args) => spawnSync(process.execPath, [join(import.meta.dirname, name + '.mjs'), ...args, '--json'], { encoding: 'utf8' })
async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'audio-track-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('CLI compares both file formats and honors both bounds', async t => {
  const dir = await temp(t)
  const a = await writeAudioTrack(join(dir, 'a.json'), base)
  const b = await writeAudioTrack(join(dir, 'b.json'), shifted(11))
  for (const [cand, status, flags] of [[a.path, 0, []], [b.path, 1, []], [b.tapePath, 1, ['--max-shift-ms', '12']],
    [b.path, 0, ['--max-shift-ms', '12', '--max-p99-ms', '12']]]) {
    const result = cli('audio-track', 'compare', '--base', a.path, '--cand', cand, ...flags)
    assert.equal(result.status, status, result.stderr)
    assert.equal(JSON.parse(result.stdout).verdict, status ? 'FAIL' : 'PASS')
  }
})

test('tape verify accepts the recorder companion files with no conversion', async t => {
  const dir = await temp(t)
  const a = await writeAudioTrack(join(dir, 'a.json'), base)
  assert.deepEqual(JSON.parse(await readFile(a.path, 'utf8')), base)
  // A one-page memory and an empty function f(). No engine build required.
  const bytes = Buffer.from('0061736d01000000010401600000030201000503010001070e02066d656d6f72790200016600000a040102000b', 'hex')
  const wasm = join(dir, 'test.wasm')
  await writeFile(wasm, bytes)
  const tape = await writeTape(join(dir, 'test'), { coreBuild: await coreBuildOf(bytes), bytes: Buffer.alloc(0),
    calls: [{ index: 0, name: 'f', args: [], recordedMs: 0, simTimeMs: 0, expectedReturn: null }] })
  for (const shift of [4, 11]) {
    const b = await writeAudioTrack(join(dir, 'b.json'), shifted(shift))
    const result = cli('tape', 'verify', tape, '--wasm', wasm, '--audio-base', a.tapePath, '--audio-cand', b.tapePath)
    assert.equal(result.status, shift > 10 ? 1 : 0, result.stdout + result.stderr)
    assert.equal(JSON.parse(result.stdout).audio.maxShiftMs, shift)
  }
})

test('a voice recording ignores asynchronous bed and radio starts and still captures held samples', async () => {
  class AudioBufferSourceNode { start() {} }
  const source = new AudioBufferSourceNode()
  const voice = {
    context: { currentTime: 2 }, flush() {}, ai: {},
    holdSample() { source.start(2.5); return 1 },
  }
  const page = { AudioBufferSourceNode, engine: { ears: { voice } } }
  runInNewContext(audioRecorderInitScript(), page)
  page.__audioTrack.begin()
  voice.holdSample({ how: 'struck', shape: 'bell', pitch: 330 })
  await Promise.resolve()
  source.start(2.75)
  source.start()
  assert.deepEqual(structuredClone(page.__audioTrack.finish()), [
    { kind: 'struck/bell/330', scheduledMs: 500, travelMs: 0, pos: [0, 0, 0] },
  ])
})

test('voice recording also works with no AI sample layer', () => {
  const voice = { context: { currentTime: 1 }, flush() {} }
  const page = { engine: { ears: { voice } } }
  runInNewContext(audioRecorderInitScript(), page)
  page.__audioTrack.begin()
  assert.equal(page.__audioTrack.finish().length, 0)
})

test('audio CLI accepts leading --json and rejects empty thresholds', async t => {
  const dir = await temp(t)
  const { path } = await writeAudioTrack(join(dir, 'a.json'), base)
  const compare = ['compare', '--base', path, '--cand', path]
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'audio-track.mjs'), '--json', ...compare], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).verdict, 'PASS')
  for (const flag of ['--max-shift-ms', '--max-p99-ms']) {
    assert.equal(cli('audio-track', ...compare, flag, '').status, 2)
  }
})
