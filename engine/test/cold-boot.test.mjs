// The arithmetic of the first-visit timer (cold-boot.mjs): what it says of compiles, requests and the play after them.
import assert from 'node:assert/strict'
import test from 'node:test'
import { kindOf, report, summarizeCompiles, summarizeFrames } from './cold-boot.mjs'

const compile = (label, start, end, sync = false) => ({ label, start, end, sync })

test('compiles are counted up to the opening, overlaps once and unfinished ones apart', () => {
  const c = summarizeCompiles([compile('a', 0, 100), compile('b', 50, 150), compile('c', 300, 900), compile('late', 700, 800), compile('stuck', 10, null)], 500)
  assert.deepEqual(c, { count: 3, unfinished: 1, peak: 2, busyMs: 350, summedMs: 400, lastEndMs: 500 })
  assert.equal(summarizeCompiles([compile('a', 0, 100), compile('b', 100, 200)]).peak, 1, 'one ending as the next begins is not two at once')
})

test('play is judged by its gaps, and the worst says when it came', () => {
  const frames = [...Array.from({ length: 98 }, (_, i) => [1000 + i * 16, 16]), [2900, 300], [2960, 60]]
  assert.deepEqual(summarizeFrames(frames, 1000), { seconds: 2, medianMs: 16, p99Ms: 300, over50: 2, over250: 1, worstMs: 300, worstAfterMs: 1900 })
  assert.equal(summarizeFrames([], 0), null)
})

test('requests are grouped by what they are for', () => {
  assert.deepEqual(['/sf/core.wasm', '/sf/main.js', '/sf/tiles/L2/3.bin', '/people/style-c.chr', '/x/sculpted/a.bin', '/a/b.mp3', '/map.bin'].map(kindOf),
    ['core', 'code', 'city', 'people', 'cars', 'sound', 'other'])
})

test('a page that never opened says so with its reason', () => {
  const run = { doneAt: null, failReason: 'boot shaders incomplete (13/19)', now: 90_000, stages: { gpu: 300 }, compiles: [compile('march', 1000, null)], frames: [], wire: [], fcpMs: 20 }
  assert.match(report(run), /NEVER OPENED: boot shaders incomplete \(13\/19\)/)
  assert.match(report(run), /march \(unfinished\)/)
})
