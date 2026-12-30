// The trailer rig without a browser or ffmpeg: the plan's arithmetic, what it refuses, and the check on the picture's motion.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { graph, motion, pieces, problems, spans } from './edit.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const example = JSON.parse(readFileSync(join(HERE, 'example/film.json'), 'utf8'))
const plan = { frames: 100, shots: [{ take: 'a', at: 0, from: 0.5 }, { take: 'b', at: 40, from: 0 }], overlays: [{ id: 'x', from: 40, to: 60 }] }

test('a shot runs to the next one, and the last to the end', () => {
  assert.deepEqual(spans(plan), [{ take: 'a', at: 0, frames: 40, first: 30 }, { take: 'b', at: 40, frames: 60, first: 0 }])
  assert.equal(spans(example).reduce((n, s) => n + s.frames, 0), example.frames)
})

test('a plan that does not add up is refused by name', () => {
  const long = () => 1000
  assert.deepEqual(problems(plan, long), [])
  assert.deepEqual(problems(example, long), [])
  assert.match(problems(plan, (t) => (t === 'a' ? 69 : 1000))[0], /^a: needs frames 30 to 70, and the take has 69/)
  assert.match(problems(plan, () => null)[0], /no such take/)
  assert.match(problems({ ...plan, shots: [{ take: 'a', at: 3, from: 0 }] }, long)[0], /starts on frame 3, not 0/)
  assert.match(problems({ ...plan, shots: [plan.shots[0], { take: 'b', at: 0, from: 0 }] }, long)[0], /a: starts on 0, at or after the next shot/)
  assert.match(problems({ ...plan, shots: [{ take: 'a', at: 0 }] }, long)[0], /"from" is seconds/)
  assert.match(problems({ ...plan, overlays: [{ id: 'x', from: 90, to: 101 }] }, long)[0], /overlay x/)
  assert.match(problems({ shots: [] }, long)[0], /needs its length/)
})

test('the picture is cut to the frame, and overlays replace exactly their own frames', () => {
  const g = graph(plan, (t) => `${t}.mp4`)
  assert.deepEqual(g.inputs, ['-i', 'a.mp4', '-i', 'b.mp4'])
  assert.match(g.filter, /\[0:v\]trim=start_frame=30:end_frame=70,.*\[1:v\]trim=start_frame=0:end_frame=60,.*concat=n=2/)
  assert.deepEqual(pieces(plan), [{ from: 0, to: 40 }, { from: 40, to: 60, overlay: 'x' }, { from: 60, to: 100 }])
  assert.equal(pieces(example).reduce((n, p) => n + p.to - p.from, 0), example.frames)
})

test('a frozen frame and a leap inside a shot are found; a cut and a declared leap are not', () => {
  const diffs = Array.from({ length: 100 }, (_, f) => (f === 40 ? 60 : 5)), quiet = (r) => r.flatMap((s) => [...s.still, ...s.leap])
  assert.deepEqual(quiet(motion(diffs, plan)), [])
  diffs[20] = 0.1; diffs[70] = 40
  assert.deepEqual(motion(diffs, plan).map((s) => [s.still, s.leap]), [[[20], []], [[], [70]]])
  assert.deepEqual(quiet(motion(diffs, { ...plan, jumps: [70] })), [20])
})

test('the helpers and every example shot parse, and the shots name files that are there', () => {
  for (const f of ['director.ts', 'cast.ts']) new Script(stripTypeScriptTypes(readFileSync(join(HERE, f), 'utf8')))
  const shots = readdirSync(join(HERE, 'example/shots'))
  for (const s of example.shots) assert.ok(shots.includes(`${s.take}.js`), s.take)
  for (const f of shots) {
    const text = readFileSync(join(HERE, 'example/shots', f), 'utf8')
    new Script(`(async (d, e) => {${text}\n})`)
    for (const n of text.match(/^\/\/ with (.+)/)?.[1].split(' ') ?? []) assert.ok(shots.includes(n), `${f} names ${n}`)
  }
})
