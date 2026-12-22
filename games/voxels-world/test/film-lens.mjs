// The camera a film is shot with (#2365): `engine.film.lens`, off in play, and the page draws from it while it is set.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { film, lensFrame } from '../places/sf/main/film.ts'

const near = (a, b, what) => a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < 1e-12, `${what}: ${a} is not ${b}`))
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

test('north, east and up are where the page has them', () => {
  const north = lensFrame({ p: [0, 0, 0], yaw: 0, pitch: 0, fov: 90 })
  near(north.forward, [0, 0, -1], 'forward'); near(north.right, [1, 0, 0], 'right'); near(north.up, [0, 1, 0], 'up')
  assert.ok(Math.abs(north.tanHalf - 1) < 1e-12)
  near(lensFrame({ p: [0, 0, 0], yaw: Math.PI / 2, pitch: 0, fov: 90 }).forward, [1, 0, 0], 'east')
  near(lensFrame({ p: [0, 0, 0], yaw: 0, pitch: Math.PI / 2, fov: 90 }).forward, [0, 1, 0], 'up')
})

test('the axes stay square and one long, turned, pitched and rolled', () => {
  for (const [yaw, pitch, roll] of [[0.4, 0.2, 0], [2.9, -1.1, 0.3], [-1.7, 0.6, -2]]) {
    const { forward: f, right: r, up: u } = lensFrame({ p: [1, 2, 3], yaw, pitch, roll, fov: 40 })
    for (const v of [f, r, u]) assert.ok(Math.abs(dot(v, v) - 1) < 1e-12)
    for (const [a, b] of [[f, r], [f, u], [r, u]]) assert.ok(Math.abs(dot(a, b)) < 1e-12)
    near(f, [u[1] * r[2] - u[2] * r[1], u[2] * r[0] - u[0] * r[2], u[0] * r[1] - u[1] * r[0]], 'handedness')
  }
})

test('there is no lens in play, and one with a number missing is refused by name and not kept', () => {
  assert.equal(film.lens, null)
  assert.throws(() => { film.lens = { p: [0, NaN, 0], yaw: 0, pitch: 0, fov: 40 } }, /film\.lens: y is not a number/)
  assert.throws(() => { film.lens = { p: [0, 0, 0], yaw: 0, pitch: 0 } }, /fov is not a number/)
  assert.throws(() => { film.lens = { p: [0, 0, 0], yaw: 0, pitch: 0, fov: 180 } }, /not between 0 and 180/)
  assert.equal(film.lens, null)
  film.lens = { p: [1, 2, 3], yaw: 0, pitch: 0, fov: 40 }
  assert.deepEqual(film.lens.p, [1, 2, 3])
  film.lens = null
})

test('the camera asks for the lens before anything moves the player\'s own view, and the page hands it out', () => {
  const read = (f) => readFileSync(new URL(`../places/sf/main/${f}`, import.meta.url), 'utf8')
  assert.match(read('camera.ts'), /const view = \(\): View => \{\n\s+if \(film\.lens\) \{/)
  assert.match(read('tools-api.ts'), /Object\.assign\(engineObj, \{ film, prop: thing \}\)/)
})
