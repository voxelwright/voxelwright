// CPU only. Run with node games/voxels-world/test/flight-pads.mjs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { helicopter, ROTOR, SKIDS } from '../places/sf/flight/craft.ts'
import { checkPad, flightPads, HELIPADS } from '../places/sf/flight/pads.ts'

test('the +X flyer has two connected runners and four distinct outer skid ends', () => {
  const { motor, controls, size: [w, h, d], cells, seats, eye } = helicopter([0, 0, 0])
  assert.equal(controls, 'fly')
  assert.equal(motor.front, 0)
  assert.deepEqual(motor.feet, [])
  assert.ok(motor.lift > 0 && motor.hover === 0)
  assert.equal(cells.length, w * h * d)
  const index = (x, y, z) => Math.floor(x) + w * (Math.floor(z) + d * Math.floor(y))
  for (const p of [...seats, eye]) assert.equal(cells[index(...p)], 0)
  const { left, right, rear, front } = SKIDS
  assert.ok(left < right && rear < front)
  for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) {
    assert.equal(!!cells[index(x, 0, z)], (z === left || z === right) && x >= rear && x <= front)
  }
  // Flood from one sole to catch a floating fin, cab, lamp or mast as well as a detached skid.
  const todo = [[rear, 0, left]]
  while (todo.length) {
    const [x, y, z] = todo.pop()
    if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d || !cells[index(x, y, z)]) continue
    cells[index(x, y, z)] = 0
    for (const s of [-1, 1]) todo.push([x + s, y, z], [x, y + s, z], [x, y, z + s])
  }
  assert.ok(!cells.some(Boolean), 'one face-connected body')
})

test('the highest occupied layer gives the exact sweep.rs mount and twin blade span', () => {
  const { size: [w, , d], cells } = helicopter([0, 0, 0])
  const y = Math.floor(cells.findLastIndex(Boolean) / (w * d))
  let x = 0, z = 0, count = 0
  for (let i = 0; i < w * d; i++) if (cells[y * w * d + i]) {
    x += i % w
    z += Math.floor(i / w)
    count++
  }
  assert.deepEqual(ROTOR, { hub: [x / count + 0.5, y + 1.5, z / count + 0.5], blades: 2, root: 2, radius: 50 })
})

// Single-column edits relative to the mast. As in world_under, the start is inclusive.
function deck(site, edit = {}) {
  const { x, y, z } = HELIPADS[site]
  const changed = (i, j) => i === x + edit.dx && j === z + edit.dz
  return {
    loaded: () => true,
    world_kind(i, at, j) {
      if (at !== y - 1) return 0
      return changed(i, j) ? edit.material ?? 14 : 14
    },
    world_under(i, start, j, depth) {
      const top = changed(i, j) ? y + (edit.height ?? 0) : y
      return top <= start - depth + 1 ? -2147483648 : Math.min(top, start + 1)
    },
  }
}

test('both pads align the mast over a flush white H and amber ring, preserving roofing', () => {
  for (const [site, { x, y, z }] of Object.entries(HELIPADS)) {
    const { low, exit, mark } = checkPad(deck(site), site)
    assert.deepEqual(low.map((v, i) => v + ROTOR.hub[i]), [x + 0.5, y + 25.5, z + 0.5])
    assert.deepEqual(exit, [x + 0.5, y, z + 15.5])
    const painted = new Map()
    assert.equal(mark.words.length, 2 + 5 * mark.words[1])
    for (let i = 2; i < mark.words.length; i += 5) {
      const [a, b, at, j, kind] = mark.words.slice(i, i + 5)
      assert.equal(at, y - 1)
      assert.equal(kind & 255, 14)
      for (let t = a; t < b; t++) painted.set([t - x, j - z].join(), kind >> 8)
    }
    for (const key of ['0,0', '-9,12', '9,-12']) assert.equal(painted.get(key), 1)
    assert.equal(painted.has('0,10'), false)
    assert.equal(painted.get('0,29'), 60)
  }
})

test('a missing runner cell, hole between skids or yielding surface invalidates the roof', () => {
  for (const edit of [
    { dx: -14, dz: -8, height: -1 }, { dx: 4, dz: 8, height: -1 }, { dx: 0, dz: 0, height: -1 },
    { dx: 0, dz: 8, material: 13 }, { dx: 0, dz: 8, material: 5 },
  ]) assert.equal(checkPad(deck('downtown', edit), 'downtown'), null)
})

test('tail, tip, diagonal sweep and overhead obstructions block a pad, a near miss does not', () => {
  for (const [dx, dz, height] of [[-44, 0, 14], [50, 0, 26], [36, 35, 26], [6, -31, 32]]) {
    assert.equal(checkPad(deck('downtown', { dx, dz, height }), 'downtown'), null)
  }
  assert.ok(checkPad(deck('downtown', { dx: 51, dz: 0, height: 26 }), 'downtown'))
})

test('the way past the blades must carry a walker and have headroom', () => {
  for (const height of [-1, 18]) {
    assert.equal(checkPad(deck('waterfront', { dx: 4, dz: 56, height }), 'waterfront'), null)
  }
})

test('incomplete tiles skip all reads, marks and spawns until the entire site loads', async () => {
  const { x, z } = HELIPADS.waterfront
  const world = {
    loaded: (...bounds) => { assert.deepEqual(bounds, [x - 50, z - 50, x + 50, z + 60]); return false },
    world_under: assert.fail,
  }
  const visit = flightPads(world, assert.fail, assert.fail)
  assert.equal(await visit('waterfront'), null)
})

test('revisiting during and after spawn cannot duplicate the pickup or occupy the destination', async () => {
  let marks = 0, spawns = 0
  const world = deck('waterfront')
  const visit = flightPads(world, () => ++marks, async making => {
    spawns++
    assert.deepEqual(making.low, checkPad(world, 'waterfront').low)
    return { alive: true, id: 7 }
  })
  const first = visit('waterfront')
  assert.equal(await visit('waterfront'), null)
  assert.equal((await first).id, 7)
  assert.equal(await visit('waterfront'), null)
  Object.assign(world, deck('downtown'))
  await visit('downtown')
  await visit('downtown')
  assert.deepEqual([marks, spawns], [2, 1])
})

test('a refused or failed spawn releases the reservation and retries only on intact ground', async () => {
  let attempts = 0, marks = 0
  const world = deck('waterfront')
  const visit = flightPads(world, () => ++marks, async () => {
    if (++attempts === 1) throw Error('worker stopped')
    return { alive: attempts > 2 }
  })
  await assert.rejects(visit('waterfront'), /worker stopped/)
  assert.equal(await visit('waterfront'), null)
  Object.assign(world, deck('waterfront', { dx: 3, dz: 8, height: -1 }))
  assert.equal(await visit('waterfront'), null)
  Object.assign(world, deck('waterfront'))
  assert.ok((await visit('waterfront')).alive)
  assert.deepEqual([attempts, marks], [3, 1])
})

test('a rejected marking edit is retried before spawning, including a synchronous revisit', async () => {
  let marks = 0, spawns = 0
  const visit = flightPads(deck('waterfront'), () => {
    if (++marks === 1) return 0
    void visit('waterfront')
    return 1
  }, async () => { spawns++; return { alive: true } })
  assert.equal(await visit('waterfront'), null)
  assert.equal(spawns, 0)
  await visit('waterfront')
  assert.deepEqual([marks, spawns], [2, 1])
})
