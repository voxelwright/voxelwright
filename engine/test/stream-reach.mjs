// One sector still being made beside or behind the eye must not cut the finest box short for the road ahead (#1616).
//
//   node engine/test/stream-reach.mjs
//
// Before #1616 the shader was told only `whole`, the biggest box round the eye's sector in which every sector is made
// (world.ts `grow`), and the march (march-trace/core.ts) left a box where `whole` ended. One unmade column diagonally
// beside the eye stopped `whole` growing forward at the eye's own sector, so the finest cells ended a few metres ahead
// of the car at speed. Now the march walks the whole box and meets an unmade sector by its word (world.ts `UNREADY`),
// going on in the next coarser box for that sector alone.
//
// The world's own streamer (`World`, its plan, its asks, its flush) runs behind mock makers that answer every column
// but one at once. The check reads what is written to the GPU (the box words, and the reach word globals.ts tells the
// shader) and follows the march's rule on them in JS: from the eye's sector along a heading, sector by sector, until the
// ray leaves the box the march walks or meets an unmade sector. It fails on origin/main (no reach word: the march keeps
// to `whole`).
import { strict as assert } from 'node:assert'

globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04 }
const workers = []
class MockWorker {
  onmessage = null; onerror = null; inbox = []; terminated = false
  constructor() { workers.push(this) }
  postMessage(msg) { if (!msg?.tiles) this.inbox.push(msg) }
  terminate() { this.terminated = true }
}
globalThis.Worker = MockWorker

const worldModule = await import('../page/world.ts')
const globalsModule = await import('../page/march/globals.ts')
const { World, SIDE } = worldModule
// Absent on origin/main: the check then follows `whole`, as the march did, and fails on what it measures.
const UNREADY = worldModule.UNREADY ?? null
const reachWord = globalsModule.reachWord ?? (() => 0)

const GRID = [16, 8, 16]
const M = SIDE / 10 // metres a sector at the finest box
let failed = 0
const check = async (name, fn) => {
  try { await fn(); console.log(`ok ${name}`) } catch (err) { failed++; console.log(`FAIL ${name}: ${err instanceof Error ? err.message : err}`) }
}

/** A world of two boxes whose makers answer every ask at once with air, but for the finest box's column `missing`. */
async function worldWith(eye, missing) {
  workers.length = 0
  const uploads = new Map()
  const device = {
    createBuffer: (d) => ({ label: d.label, size: d.size }),
    queue: { writeBuffer(buffer, offset, data, start = 0, count = data.length) {
      // The top table is patched in ranges after the first full upload.
      if (buffer.label !== 'boxes') return
      if (!uploads.has(0)) uploads.set(0, new Uint32Array(buffer.size / 4))
      uploads.get(0).set(data.subarray(start, start + count), offset / 4)
    } },
  }
  const world = new World(device, { grid: GRID, levels: 2, poolWords: 1 << 20, workers: 2 })
  const answer = () => {
    let n = 0
    for (const w of workers) {
      const keep = []
      for (const m of w.inbox.splice(0)) {
        if (typeof m.level !== 'number' || m.kind === 'tidy') continue
        if (m.level === 0 && missing && m.sx === missing[0] && m.sz === missing[1]) { keep.push(m); continue }
        w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes: new Uint32Array(m.y1 - m.y0 + 1), words: new Uint32Array(0), ms: 1, refused: 0 } })
        n++
      }
      w.inbox.push(...keep)
    }
    return n
  }
  for (let i = 0; i < 400; i++) { world.update(eye); world.flush(); if (!answer()) break }
  world.update(eye)
  world.flush()
  return { world, uploads }
}

/**
 * What the march does from the eye's sector along `step` (one sector a step) in box 0, by what the GPU holds: how many
 * whole sectors past the eye's own it stays in that box (core.ts: `reachOf`, the box's sides, the `UNREADY` word).
 */
function marchAhead(world, uploads, eyeSector, step) {
  const level = world.levels[0]
  const top = uploads.get(0)
  assert.ok(top, 'the finest box was written to the GPU')
  const word = reachWord(level.whole.low, level.topOrigin)
  let low, size
  if (word & 0x80000000) {
    const off = [word & 255, (word >>> 8) & 255, (word >>> 16) & 255]
    low = level.whole.low.map((v, a) => v - off[a]); size = GRID
  } else {
    low = level.whole.low; size = level.whole.high.map((h, a) => h - level.whole.low[a])
  }
  const inBox = (s) => s.every((v, a) => v >= low[a] && v < low[a] + size[a])
  const slot = (s) => {
    const w = s.map((v, a) => ((v % GRID[a]) + GRID[a]) % GRID[a])
    return w[0] + GRID[0] * (w[2] + GRID[2] * w[1])
  }
  let s = [...eyeSector], n = -1
  while (inBox(s) && !(UNREADY !== null && top[slot(s)] === UNREADY)) { n++; s = s.map((v, a) => v + step[a]) }
  return n
}

const eye = [GRID[0] * SIDE * 20 + 0.5 * SIDE, 3.5 * SIDE, GRID[2] * SIDE * 20 + 0.5 * SIDE]
const eyeSector = eye.map((v) => Math.floor(v / SIDE))
const forward = [0, 0, 1]

// The box with every column made: how far forward the march stays in the finest box.
const { world: full, uploads: fullUploads } = await worldWith(eye, null)
const boxAhead = marchAhead(full, fullUploads, eyeSector, forward)

await check('with every sector made the finest box reaches its front face ahead of the eye', () => {
  const level = full.levels[0]
  assert.ok(level.isWhole, `box 0 whole (whole ${JSON.stringify(level.whole)})`)
  assert.equal(boxAhead, level.origin[2] + GRID[2] - 1 - eyeSector[2], 'forward sectors to the box face')
  assert.ok(boxAhead * M >= 40, `${(boxAhead * M).toFixed(1)} m of finest cells ahead`)
})

// Each column round the eye's that is beside or behind it, left unmade alone.
const around = [[1, 0], [-1, 0], [1, -1], [-1, -1], [0, -1], [1, 1], [-1, 1], [2, -2], [-3, 1]]
let collapsedBefore = 0
for (const [dx, dz] of around) {
  const missing = [eyeSector[0] + dx, eyeSector[2] + dz]
  const { world, uploads } = await worldWith(eye, missing)
  const level = world.levels[0]
  const wholeAhead = level.whole.high[2] - 1 - eyeSector[2]
  if (wholeAhead < boxAhead) collapsedBefore++
  await check(`column (${dx}, ${dz}) from the eye's unmade: forward reach ${boxAhead} sectors (whole alone gave ${wholeAhead})`, () => {
    assert.equal(marchAhead(world, uploads, eyeSector, forward), boxAhead, 'sectors of finest cells straight ahead')
    // A diagonal forward look too, which passes beside the unmade column.
    const away = [dx > 0 ? -1 : 1, 0, 1]
    const diagonalFull = marchAhead(full, fullUploads, eyeSector, away)
    assert.equal(marchAhead(world, uploads, eyeSector, away), diagonalFull, 'sectors ahead on the diagonal away from it')
  })
  await check(`column (${dx}, ${dz}): the march meets it by its word, never steps over it`, () => {
    assert.notEqual(UNREADY, null, 'world.ts exports UNREADY')
    const top = uploads.get(0)
    const gx = GRID[0], gz = GRID[2], slots = gx * GRID[1] * gz
    const w = [((missing[0] % gx) + gx) % gx, ((missing[1] % gz) + gz) % gz]
    for (let wy = 0; wy < GRID[1]; wy++) {
      const s = w[0] + gx * (w[1] + gz * wy)
      assert.equal(top[s], UNREADY, `slot y ${wy} reads UNREADY`)
      const mask = slots + 2 * ((w[0] >> 2) + (gx >> 2) * ((w[1] >> 2) + (gz >> 2) * (wy >> 2)))
      const bit = (w[0] & 3) + 4 * (w[1] & 3) + 16 * (wy & 3)
      assert.ok((top[mask + (bit >> 5)] >>> (bit & 31)) & 1, `slot y ${wy}'s mask bit is set`)
    }
    const roof = top[slots + (slots / 64) * 2 + w[0] + gx * w[1]] | 0
    assert.equal(roof, (level.origin[1] + GRID[1]) * SIDE, 'its column reaches the box top')
    assert.ok(reachWord(level.whole.low, level.topOrigin, level.unmade) & 0x40000000, 'the march is told not to jump down to the box roof')
    assert.ok(level.roof < (level.origin[1] + GRID[1]) * SIDE, 'the box roof stays that of what is made (rays rising over it go on coarser)')
    const toward = [Math.sign(dx), 0, Math.sign(dz)]
    if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1) assert.equal(marchAhead(world, uploads, eyeSector, toward), 0, 'a look straight at it leaves the box there')
  })
  await check(`column (${dx}, ${dz}): every made slot keeps its own word`, () => {
    const top = uploads.get(0)
    for (let i = 0; i < level.state.length; i++) if (level.state[i] >= 3) assert.notEqual(top[i], UNREADY, `made slot ${i}`)
  })
}

await check('some of those columns did cut `whole` short ahead (else this check proves nothing)', () => {
  assert.ok(collapsedBefore >= 2, `${collapsedBefore} of ${around.length} columns cut whole short ahead`)
})

if (failed) { console.log(`${failed} failed`); process.exit(1) }
console.log('stream-reach: ok')
process.exit(0)
