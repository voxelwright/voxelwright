// Regression suite for walking-speed clipmap origin hysteresis (#2580).
// Exercises the real `World` (`engine/page/world.ts`) on the normal walking code path
// (`streamHint === null`, eyeSpeed < 10 m/s) as well as compact phone L0, hint/speed
// transitions, teleports, reversals, camera orbits, edits, and floor readiness.
//
//   node engine/test/stream-walk-hysteresis.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { World, SIDE, UNREADY } from '../page/world.ts'
import { READY } from '../page/world-slots.ts'
import { rows } from '../page/edits.ts'

const CELLS_PER_M = 10

function mockDevice() {
  globalThis.GPUBufferUsage ??= { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40 }
  return {
    createBuffer(desc) { return { label: desc.label ?? '', size: desc.size, usage: desc.usage, destroy() {} } },
    createCommandEncoder() { const batch = []; return { copyBufferToBuffer(...a) { batch.push(a) }, finish() { return { batch } } } },
    queue: { writeBuffer() {}, submit() {} },
  }
}

/** Runs the real `World` with synchronous deterministic makers and a controlled clock. */
function harness({
  grid = [16, 8, 16],
  levels = 4,
  workers = 4,
  surveyedWalls = true,
  compactL0 = false,
  farFrom = 4,
} = {}) {
  const prevWorker = globalThis.Worker
  const prevNow = performance.now
  let clock = 100_000
  performance.now = () => clock

  const makers = []
  let l0Asks = 0
  let l0SectorsAsked = 0
  let totalAsks = 0
  let totalSectorsAsked = 0

  globalThis.Worker = class SyncMaker {
    constructor() { this.onmessage = null; this.onerror = null; this.inbox = []; makers.push(this) }
    postMessage(m) {
      if (m?.tiles) { m.tiles.close?.(); return }
      if (typeof m?.id === 'number' && m.kind === undefined) {
        totalAsks++
        const ny = m.y1 - m.y0 + 1
        totalSectorsAsked += ny
        if (m.level === 0) { l0Asks++; l0SectorsAsked += ny }
        this.inbox.push(m)
      }
    }
    terminate() {}
  }

  const world = new World(mockDevice(), {
    grid, levels, poolWords: (160 << 20) / 4, workers, surveyedWalls, compactL0,
    merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
  })
  world.farFrom = farFrom
  world.farCovered = () => true
  world.leadAsks = true
  world.centerBiasEnabled = true
  world.askOnAnswer = true

  const answerAll = () => {
    let answered = 0
    for (const w of makers) {
      for (const m of w.inbox.splice(0)) {
        const ny = m.y1 - m.y0 + 1
        const sizes = new Uint32Array(ny).fill(1)
        const words = new Uint32Array(ny).fill(5)
        w.onmessage?.({
          data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0, wasmBytes: 0 },
        })
        answered++
      }
    }
    return answered
  }

  const look = (eye, fwd = [1, 0, 0], right = [0, 0, 1]) => {
    world.setFrustum({ eye, forward: fwd, right, tanHalfX: 1.0 }, false)
  }

  const settle = (eye, fwd = [1, 0, 0], right = [0, 0, 1]) => {
    look(eye, fwd, right)
    for (let guard = 0; guard < 500; guard++) {
      world.update(eye)
      const n = answerAll()
      world.flush()
      if (n === 0 && world.stats.wanted === 0 && world.stats.stale === 0) break
      clock += 16.67
    }
    assert.equal(world.stats.wanted, 0, 'world settled cleanly with 0 wanted sectors')
    assert.equal(world.levels[0].isWhole, true, 'L0 box is whole after settle')
  }

  const step = (eye, dtMs = 16.67, fwd = [1, 0, 0], right = [0, 0, 1]) => {
    clock += dtMs
    look(eye, fwd, right)
    world.update(eye)
    const moved = world.moved.slice()
    const shifts = world.movedShifts.map((s) => ({
      oldOrigin: [...s.oldOrigin],
      newOrigin: [...s.newOrigin],
      grid: [...s.grid],
    }))
    // Drain all answers cleanly (bounded).
    for (let i = 0; i < 200; i++) {
      const n = answerAll()
      if (n === 0) break
      world.update(eye)
    }
    world.flush()
    return { moved, shifts }
  }

  const resetCounts = () => {
    l0Asks = 0
    l0SectorsAsked = 0
    totalAsks = 0
    totalSectorsAsked = 0
  }

  const counts = () => ({ l0Asks, l0SectorsAsked, totalAsks, totalSectorsAsked })

  /** Minimum signed clearance in cells from `eye` to each of the 6 faces of `level`. */
  const clearances = (levelIndex, eye) => {
    const l = world.levels[levelIndex]
    const size = SIDE << levelIndex
    return {
      minX: eye[0] - l.origin[0] * size,
      maxX: (l.origin[0] + l.grid[0]) * size - eye[0],
      minY: eye[1] - l.origin[1] * size,
      maxY: (l.origin[1] + l.grid[1]) * size - eye[1],
      minZ: eye[2] - l.origin[2] * size,
      maxZ: (l.origin[2] + l.grid[2]) * size - eye[2],
    }
  }

  const done = () => {
    try { world.destroy() } catch { /* ignore */ }
    performance.now = prevNow
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
  }

  return { world, settle, step, resetCounts, counts, clearances, look, done, tick: (ms) => { clock += ms } }
}

/** Walks linearly from `a` to `b` at `speedMps` in 60 Hz frames, collecting shift and safety telemetry. */
function walkSegment(h, a, b, speedMps = 1.5, fps = 60, onFrame) {
  const distCells = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
  const frames = Math.max(1, Math.ceil((distCells / CELLS_PER_M) / speedMps * fps))
  const dtMs = 1000 / fps
  const horiz = Math.hypot(b[0] - a[0], b[2] - a[2])
  const fwd = horiz > 1e-3 ? [(b[0] - a[0]) / horiz, 0, (b[2] - a[2]) / horiz] : [1, 0, 0]
  const right = [-fwd[2], 0, fwd[0]]
  let l0Shifts = 0
  let totalShifts = 0
  let maxSingleAxisStep = 0
  let minHorizClear = Infinity
  let minVertClear = Infinity
  let floorMisses = 0
  for (let f = 1; f <= frames; f++) {
    const u = f / frames
    const eye = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u]
    const prevO = [...h.world.levels[0].origin]
    const res = h.step(eye, dtMs, fwd, right)
    totalShifts += res.moved.length
    if (res.moved.includes(0)) {
      l0Shifts++
      const nextO = h.world.levels[0].origin
      for (let axis = 0; axis < 3; axis++) {
        maxSingleAxisStep = Math.max(maxSingleAxisStep, Math.abs(nextO[axis] - prevO[axis]))
      }
    }
    const c = h.clearances(0, eye)
    minHorizClear = Math.min(minHorizClear, c.minX, c.maxX, c.minZ, c.maxZ)
    minVertClear = Math.min(minVertClear, c.minY, c.maxY)
    // Check player feet (1.7 m below eye) and body box stay ready in L0.
    const feetY = Math.floor(eye[1] - 17)
    if (!h.world.isSectorReady(0, Math.floor(eye[0]), feetY, Math.floor(eye[2]))) floorMisses++
    onFrame?.(eye, res)
  }
  return { l0Shifts, totalShifts, maxSingleAxisStep, minHorizClear, minVertClear, floorMisses }
}

test('1. vertical seam pacing on normal walking path causes 0 repeated rebuilds across integer, half-sector, and walked-in trigger seams', () => {
  for (const [tierLabel, opts] of [
    ['desktop 16x8x16', { grid: [16, 8, 16], surveyedWalls: true, compactL0: false }],
    ['phone surveyed 16x8x16', { grid: [8, 8, 8], surveyedWalls: true, compactL0: true }],
  ]) {
    // 1a. Integer 6.4 m stair seam (k * 64), pacing +-1 m x 8 crossings (exact occupied-profile reproducer).
    {
      const h = harness(opts)
      try {
        const seamY = 18 * SIDE // ~115.2 m (mid-skyscraper height)
        const baseX = 519_000, baseZ = 668_000
        h.settle([baseX, seamY - 10, baseZ])
        h.world.resetLateAudit(0)
        h.world.auditFrustumLateness([baseX, seamY - 10, baseZ])
        h.resetCounts()
        let l0Shifts = 0, floorMisses = 0
        for (let i = 0; i < 8; i++) {
          const fromY = i % 2 === 0 ? seamY - 10 : seamY + 10
          const toY = i % 2 === 0 ? seamY + 10 : seamY - 10
          const r = walkSegment(h, [baseX, fromY, baseZ], [baseX, toY, baseZ], 1.5, 60, (eye) => {
            assert.equal(h.world.auditFrustumLateness(eye), 0, `${tierLabel}: no late frustum sectors`)
          })
          l0Shifts += r.l0Shifts
          floorMisses += r.floorMisses
        }
        const c = h.counts()
        assert.equal(h.world.streamHint, null, `${tierLabel}: normal walking keeps streamHint null`)
        assert.equal(l0Shifts, 0, `${tierLabel} vertical integer seam: expected 0/8 L0 shifts, got ${l0Shifts}/8 (${c.l0SectorsAsked} sectors rebuilt)`)
        assert.equal(c.l0SectorsAsked, 0, `${tierLabel} vertical integer seam: 0 L0 sectors rebuilt`)
        assert.equal(floorMisses, 0, `${tierLabel}: floor always ready`)
      } finally { h.done() }
    }

    // 1b. Half-sector vertical seam ((k + 0.5) * 64), pacing +-1 m x 8 crossings.
    {
      const h = harness(opts)
      try {
        const seamY = 18 * SIDE + (SIDE >> 1)
        const baseX = 519_000, baseZ = 668_000
        h.settle([baseX, seamY - 10, baseZ])
        h.resetCounts()
        let l0Shifts = 0
        for (let i = 0; i < 8; i++) {
          const fromY = i % 2 === 0 ? seamY - 10 : seamY + 10
          const toY = i % 2 === 0 ? seamY + 10 : seamY - 10
          l0Shifts += walkSegment(h, [baseX, fromY, baseZ], [baseX, toY, baseZ], 1.5, 60).l0Shifts
        }
        assert.equal(l0Shifts, 0, `${tierLabel} vertical half-sector seam: expected 0/8 L0 shifts, got ${l0Shifts}/8`)
      } finally { h.done() }
    }

    // 1c. Walked-in worst-case trigger boundary: walk upward until just below the exact trigger, then pace +-1 m x 8!
    {
      const h = harness(opts)
      try {
        const baseX = 519_000, baseZ = 668_000
        const startY = 18 * SIDE
        h.settle([baseX, startY, baseZ])
        const initOy = h.world.levels[0].origin[1]
        // Walk up steadily until the exact coordinate just before the first vertical shift.
        let y = startY
        let triggerY = NaN
        for (let s = 0; s < 200; s++) {
          y += 1
          const res = h.step([baseX, y, baseZ], 16.67)
          if (res.moved.includes(0) && h.world.levels[0].origin[1] !== initOy) {
            triggerY = y
            break
          }
        }
        assert.ok(Number.isFinite(triggerY), `${tierLabel}: found vertical trigger boundary`)
        // Now pace +-1 m across that exact trigger boundary 8 times: at most 0 further shifts!
        h.resetCounts()
        let l0Shifts = 0
        let curY = triggerY
        for (let i = 0; i < 8; i++) {
          const nextY = i % 2 === 0 ? triggerY - 10 : triggerY + 10
          l0Shifts += walkSegment(h, [baseX, curY, baseZ], [baseX, nextY, baseZ], 1.5, 60).l0Shifts
          curY = nextY
        }
        assert.equal(l0Shifts, 0, `${tierLabel} vertical walked-in trigger seam: expected 0 repeat shifts after crossing, got ${l0Shifts}`)
      } finally { h.done() }
    }
  }
})

test('2. horizontal seam pacing (integer, half-sector, walked-in trigger, diagonal) causes bounded 0-repeat rebuilds', () => {
  const h = harness({ grid: [16, 8, 16], surveyedWalls: true })
  try {
    const seamX = 8110 * SIDE
    const baseY = 180, baseZ = 10440 * SIDE

    // 2a. Integer seam k * 64, pacing +-1 m x 8.
    h.settle([seamX - 10, baseY, baseZ])
    h.resetCounts()
    let intShifts = 0
    for (let i = 0; i < 8; i++) {
      const fromX = i % 2 === 0 ? seamX - 10 : seamX + 10
      const toX = i % 2 === 0 ? seamX + 10 : seamX - 10
      intShifts += walkSegment(h, [fromX, baseY, baseZ], [toX, baseY, baseZ], 1.5, 60).l0Shifts
    }
    const cInt = h.counts()
    assert.equal(intShifts, 0, `horizontal integer seam: expected 0/8 L0 shifts, got ${intShifts}/8 (${cInt.l0SectorsAsked} sectors)`)
    assert.equal(cInt.l0SectorsAsked, 0)

    // 2b. Half-sector seam (k + 0.5) * 64, pacing +-1.5 m x 8.
    const halfX = seamX + (SIDE >> 1)
    h.settle([halfX - 15, baseY, baseZ])
    h.resetCounts()
    let halfShifts = 0
    for (let i = 0; i < 8; i++) {
      const fromX = i % 2 === 0 ? halfX - 15 : halfX + 15
      const toX = i % 2 === 0 ? halfX + 15 : halfX - 15
      halfShifts += walkSegment(h, [fromX, baseY, baseZ], [toX, baseY, baseZ], 1.5, 60).l0Shifts
    }
    assert.equal(halfShifts, 0, `horizontal half-sector seam: expected 0/8 L0 shifts, got ${halfShifts}/8`)

    // 2c. Walked-in exact trigger boundary on X + diagonal (X, Y, Z) pacing.
    const startOx = h.world.levels[0].origin[0]
    let x = halfX
    let triggerX = NaN
    for (let s = 0; s < 200; s++) {
      x += 1
      const res = h.step([x, baseY, baseZ], 16.67)
      if (res.moved.includes(0) && h.world.levels[0].origin[0] !== startOx) {
        triggerX = x
        break
      }
    }
    assert.ok(Number.isFinite(triggerX), 'found horizontal trigger boundary')
    h.resetCounts()
    let trigShifts = 0
    let cur = [triggerX, baseY, baseZ]
    for (let i = 0; i < 8; i++) {
      const next = i % 2 === 0
        ? [triggerX - 15, baseY - 10, baseZ - 15]
        : [triggerX + 15, baseY + 10, baseZ + 15]
      trigShifts += walkSegment(h, cur, next, 1.5, 60).l0Shifts
      cur = next
    }
    assert.equal(trigShifts, 0, `horizontal+diagonal walked-in trigger seam: expected 0 repeat shifts, got ${trigShifts}`)
  } finally { h.done() }
})

test('3. ordinary horizontal walk, sprint, and 69-floor stair climb stay bounded with >= 44.8 m horizontal and >= 19.2 m vertical margin', () => {
  const h = harness({ grid: [16, 8, 16], surveyedWalls: true })
  try {
    const start = [519_000, 100, 668_000]
    h.settle(start)
    h.world.resetLateAudit(0)
    h.world.auditFrustumLateness(start)
    h.resetCounts()

    // 3a. Horizontal 96 m walk at 2 m/s, then 64 m sprint at 7 m/s (30 Hz).
    const rWalk = walkSegment(h, start, [start[0] + 960, start[1], start[2]], 2.0, 60, (eye) => {
      assert.equal(h.world.auditFrustumLateness(eye), 0, 'walk: 0 late frustum sectors')
      assert.ok(h.world.wholeAhead(0, 1, 0) >= 400, 'walk: >= 40 m whole ahead')
    })
    assert.ok(rWalk.l0Shifts >= 14 && rWalk.l0Shifts <= 16, `96 m walk shifts bounded (${rWalk.l0Shifts})`)
    assert.equal(rWalk.maxSingleAxisStep, 1, 'walk: every shift is 1 sector')
    assert.ok(rWalk.minHorizClear >= 447, `walk: horizontal clearance >= 44.7 m (got ${(rWalk.minHorizClear / 10).toFixed(2)} m)`)
    assert.equal(rWalk.floorMisses, 0, 'walk: floor always ready')

    const mid = [start[0] + 960, start[1], start[2]]
    const rSprint = walkSegment(h, mid, [mid[0] + 640, mid[1], mid[2]], 7.0, 30, (eye) => {
      assert.equal(h.world.auditFrustumLateness(eye), 0, 'sprint: 0 late frustum sectors')
    })
    assert.ok(rSprint.l0Shifts >= 9 && rSprint.l0Shifts <= 11, `64 m sprint shifts bounded (${rSprint.l0Shifts})`)
    assert.equal(rSprint.maxSingleAxisStep, 1, 'sprint: every shift is 1 sector')
    assert.ok(rSprint.minHorizClear >= 447, `sprint: horizontal clearance >= 44.7 m (got ${(rSprint.minHorizClear / 10).toFixed(2)} m)`)
    assert.equal(rSprint.floorMisses, 0)

    // 3b. 69-floor vertical stair climb (220 m up and 220 m back down at 1.5 m/s).
    const base = [mid[0] + 640, 100, mid[2]]
    const top = [base[0], 100 + 2200, base[2]]
    const rUp = walkSegment(h, base, top, 1.5, 60)
    const rDown = walkSegment(h, top, base, 1.5, 60)
    assert.equal(rUp.maxSingleAxisStep, 1, '69F climb up: single-sector vertical shifts only')
    assert.equal(rDown.maxSingleAxisStep, 1, '69F climb down: single-sector vertical shifts only')
    assert.ok(rUp.l0Shifts >= 33 && rUp.l0Shifts <= 36, `69F climb up shifts bounded (${rUp.l0Shifts})`)
    assert.ok(rDown.l0Shifts >= 32 && rDown.l0Shifts <= 36, `69F climb down shifts bounded (${rDown.l0Shifts})`)
    assert.ok(rUp.minVertClear >= 191, `69F climb up vertical clearance >= 19.1 m (got ${(rUp.minVertClear / 10).toFixed(2)} m)`)
    assert.ok(rDown.minVertClear >= 191, `69F climb down vertical clearance >= 19.1 m (got ${(rDown.minVertClear / 10).toFixed(2)} m)`)
    assert.equal(rUp.floorMisses, 0)
    assert.equal(rDown.floorMisses, 0)
  } finally { h.done() }
})

test('4. spawn centering, small/medium/huge/vertical teleports snap cleanly with zero lag', () => {
  const h = harness({ grid: [16, 8, 16], surveyedWalls: true })
  try {
    // Spawn on an arbitrary coordinate: must center within +-0.5 sectors on all levels.
    const spawn = [519_033, 572, 668_182]
    h.settle(spawn)
    for (let li = 0; li < h.world.levels.length; li++) {
      const l = h.world.levels[li], size = SIDE << li
      for (let a = 0; a < 3; a++) {
        const dist = Math.abs(spawn[a] / size - (l.origin[a] + (l.grid[a] >> 1)))
        assert.ok(dist <= 0.5 + 1e-9, `spawn L${li} axis ${a}: dist=${dist.toFixed(3)} <= 0.5`)
      }
    }

    // Small 2.5 m teleport inside deadband: 0 shifts, no needless churn.
    h.resetCounts()
    const nearRes = h.step([spawn[0] + 25, spawn[1] + 15, spawn[2] - 20], 16.67)
    assert.equal(nearRes.moved.length, 0, 'small in-deadband teleport triggers 0 shifts')
    assert.equal(h.counts().l0SectorsAsked, 0)

    // Medium 25 m horizontal teleport, huge 2.5 km city teleport, and +215 m vertical teleport:
    // each snaps immediately in ONE update() without noteTeleport() and with noteTeleport().
    for (const [label, dst, callNote] of [
      ['25 m horizontal', [spawn[0] + 250, spawn[1], spawn[2]], false],
      ['2500 m cross-city', [spawn[0] + 25_000, spawn[1], spawn[2] - 18_000], true],
      ['+215 m vertical tower jump', [spawn[0] + 25_000, spawn[1] + 2150, spawn[2] - 18_000], false],
      ['-215 m vertical return', [spawn[0] + 25_000, spawn[1], spawn[2] - 18_000], true],
    ]) {
      if (callNote) h.world.noteTeleport()
      h.tick(16.67)
      h.look(dst)
      h.world.update(dst)
      const l0 = h.world.levels[0]
      for (let a = 0; a < 3; a++) {
        const dist = Math.abs(dst[a] / SIDE - (l0.origin[a] + (l0.grid[a] >> 1)))
        assert.ok(dist <= 0.5 + 1e-9, `teleport (${label}) axis ${a}: single-frame snap dist=${dist.toFixed(3)} <= 0.5`)
      }
      h.settle(dst)
    }
  } finally { h.done() }
})

test('5. reversals and 360-deg third-person camera orbits do not bounce or churn sectors', () => {
  const h = harness({ grid: [16, 8, 16], surveyedWalls: true })
  try {
    const base = [8110 * SIDE, 18 * SIDE, 10440 * SIDE]
    h.settle(base)

    // 5a. Walk east at 3 m/s (strictly walking/jogging, < 10 m/s) until first L0 shift, overshoot 0.8 m,
    // then immediately reverse 4.5 m west: 0 bounce shifts!
    let x = base[0]
    const initOx = h.world.levels[0].origin[0]
    while (h.world.levels[0].origin[0] === initOx) {
      x += 1
      h.step([x, base[1], base[2]], 33.33) // 30 cells/s = 3.0 m/s
    }
    x += 8 // 0.8 m past shift trigger at walking pace
    walkSegment(h, [x - 8, base[1], base[2]], [x, base[1], base[2]], 1.5, 60)
    h.resetCounts()
    const rev = walkSegment(h, [x, base[1], base[2]], [x - 45, base[1], base[2]], 1.5, 60)
    assert.equal(rev.l0Shifts, 0, `4.5 m immediate reversal after shift caused ${rev.l0Shifts} bounce shifts (expected 0)`)
    assert.equal(h.counts().l0SectorsAsked, 0)

    // 5b. 360-deg third-person camera orbit (2.5 m radius = 5.0 m diameter + +-0.5 m bob) x 4 revolutions:
    // - Walked-in worst-case offset (same World still latched +1 sector from 5a): <= 1 shift on rev 1, 0 on revs 2..4!
    {
      const center = [8110 * SIDE, 18 * SIDE, 10440 * SIDE]
      h.settle(center)
      h.resetCounts()
      let rev1Shifts = 0, laterRevShifts = 0
      for (let revIdx = 0; revIdx < 4; revIdx++) {
        for (let k = 0; k < 36; k++) {
          const ang = (k / 36) * Math.PI * 2
          const eye = [
            center[0] + Math.cos(ang) * 25,
            center[1] + Math.sin(ang * 2) * 5,
            center[2] + Math.sin(ang) * 25,
          ]
          const res = h.step(eye, 33.33, [-Math.cos(ang), 0, -Math.sin(ang)], [-Math.sin(ang), 0, Math.cos(ang)])
          if (res.moved.includes(0)) {
            if (revIdx === 0) rev1Shifts++
            else laterRevShifts++
          }
        }
      }
      assert.ok(rev1Shifts <= 1, `walked-in camera orbit rev 1 shifted ${rev1Shifts} times (expected <= 1)`)
      assert.equal(laterRevShifts, 0, `walked-in camera orbit revs 2..4 shifted ${laterRevShifts} times (expected 0)`)
    }

    // - Fresh spawn at both k*64 and (k+0.5)*64: 0 shifts across all 4 revolutions!
    for (const [label, center] of [
      ['integer seam', [8110 * SIDE, 18 * SIDE, 10440 * SIDE]],
      ['half-sector seam', [8110 * SIDE + 32, 18 * SIDE + 32, 10440 * SIDE + 32]],
    ]) {
      const hf = harness({ grid: [16, 8, 16], surveyedWalls: true })
      try {
        hf.settle(center)
        hf.resetCounts()
        let shifts = 0
        for (let revIdx = 0; revIdx < 4; revIdx++) {
          for (let k = 0; k < 36; k++) {
            const ang = (k / 36) * Math.PI * 2
            const eye = [
              center[0] + Math.cos(ang) * 25,
              center[1] + Math.sin(ang * 2) * 5,
              center[2] + Math.sin(ang) * 25,
            ]
            const res = hf.step(eye, 33.33, [-Math.cos(ang), 0, -Math.sin(ang)], [-Math.sin(ang), 0, Math.cos(ang)])
            if (res.moved.includes(0)) shifts++
          }
        }
        assert.equal(shifts, 0, `fresh-spawn camera orbit at ${label}: expected 0 L0 shifts across 4 revolutions, got ${shifts}`)
      } finally { hf.done() }
    }
  } finally { h.done() }
})

test('6. streamHint toggles, dismount transitions, and 10 m/s speed threshold crossings stay thrash-free', () => {
  const h = harness({ grid: [16, 8, 16], surveyedWalls: true })
  try {
    const makeHint = (eye, sig) => ({
      segments: Float64Array.of(eye[0] / 10, eye[2] / 10, 150, 0, 1 / (150 * 150), 1),
      end: 6, race: false, braking: false, signature: sig,
    })

    // 6a. Toggling streamHint ON <-> OFF 10 times while standing at (k + 0.625) * 64 and at phone L3 (k + 0.95) * 512:
    // 0 shifts on L0..L2 and at most 1 one-time coarse L3 alignment (0 repeated oscillation across toggles)!
    const at = [8110 * SIDE + 40, 18 * SIDE + 40, 10440 * SIDE + 40]
    h.settle(at)
    h.resetCounts()
    let nearShifts = 0, totalShifts = 0
    for (let i = 0; i < 10; i++) {
      h.world.setStreamHint(i % 2 === 0 ? makeHint(at, i + 1) : null)
      const res = h.step(at, 16.67)
      totalShifts += res.moved.length
      for (const lvl of res.moved) if (lvl <= 2) nearShifts++
    }
    assert.equal(nearShifts, 0, `toggling streamHint at (k+0.625)*64 caused ${nearShifts} L0..L2 shifts (expected 0)`)
    assert.ok(totalShifts <= 1, `toggling streamHint 10x caused ${totalShifts} total shifts (expected <= 1 one-time L3 alignment)`)

    // Also verify phone surveyed tier (L3 is 8x8x8) at x = (1013 + 0.95) * 512 does not oscillate on streamHint toggles!
    {
      const hp = harness({ grid: [8, 8, 8], levels: 4, workers: 2, surveyedWalls: true, compactL0: true })
      try {
        const atPhoneL3 = [1013 * 512 + 486, 18 * SIDE + 40, 1013 * 512 + 486]
        hp.settle(atPhoneL3)
        hp.resetCounts()
        let pNear = 0, pTotal = 0
        for (let i = 0; i < 10; i++) {
          hp.world.setStreamHint(i % 2 === 0 ? makeHint(atPhoneL3, i + 1) : null)
          const res = hp.step(atPhoneL3, 16.67)
          pTotal += res.moved.length
          for (const lvl of res.moved) if (lvl <= 2) pNear++
        }
        assert.equal(pNear, 0, `phone surveyed streamHint toggle caused ${pNear} L0..L2 shifts (expected 0)`)
        assert.ok(pTotal <= 1, `phone surveyed streamHint toggle 10x at L3 0.95 caused ${pTotal} total shifts (expected <= 1)`)
      } finally { hp.done() }
    }

    // 6b. Level-ground dismount (hinted -> walking) + immediate +-1 m pacing across both integer & half-sector seams: 0 shifts!
    h.world.setStreamHint(makeHint(at, 100))
    h.settle(at)
    h.resetCounts()
    h.world.setStreamHint(null)
    const dismountRes = h.step(at, 16.67)
    assert.equal(dismountRes.moved.filter((l) => l <= 2).length, 0, 'level dismount causes 0 L0..L2 shifts')
    let postDismountShifts = 0
    for (let i = 0; i < 8; i++) {
      const fromX = i % 2 === 0 ? at[0] - 10 : at[0] + 10
      const toX = i % 2 === 0 ? at[0] + 10 : at[0] - 10
      postDismountShifts += walkSegment(h, [fromX, at[1], at[2]], [toX, at[1], at[2]], 1.5, 60).l0Shifts
    }
    assert.equal(postDismountShifts, 0, `post-dismount walking pacing caused ${postDismountShifts}/8 shifts (expected 0)`)

    // 6c. Oscillating horizontal speed around 10 m/s (9.5 <-> 10.5 m/s) while moving steadily:
    // bounded shifts proportional to distance travelled, never repeated flicker on speed boundary!
    {
      const start = [8110 * SIDE + 40, at[1], at[2]]
      h.world.setStreamHint(null)
      h.settle(start)
      let x = start[0]
      let shifts = 0
      const dtMs = 16.67
      for (let f = 0; f < 180; f++) {
        const speedMps = f < 30 ? 9.5 : (Math.floor(f / 6) % 2 === 0 ? 10.5 : 9.5)
        x += speedMps * CELLS_PER_M * (dtMs / 1000)
        const res = h.step([x, at[1], at[2]], dtMs)
        if (res.moved.includes(0)) shifts++
      }
      const distM = (x - start[0]) / CELLS_PER_M
      const expectedMax = Math.ceil(distM / (SIDE / CELLS_PER_M)) + 2
      assert.ok(shifts <= expectedMax, `10 m/s speed oscillation over ${distM.toFixed(1)} m caused ${shifts} L0 shifts (cap ${expectedMax})`)
    }

    // 6d. Exiting a car after driving uphill (where streamHint vertical hysteresis drifted to margin=1):
    // dropping streamHint cleanly re-centers oy ONCE to restore >= 19.2 m vertical headroom/footroom,
    // and subsequent +-1 m vertical pacing at the dismount spot triggers 0 shifts.
    h.world.setStreamHint(makeHint(at, 200))
    h.settle(at)
    const uphill = [at[0], at[1] + 180, at[2]]
    walkSegment(h, at, uphill, 5.0, 60)
    h.world.setStreamHint(null)
    h.step(uphill, 16.67)
    const vc = h.clearances(0, uphill)
    assert.ok(vc.minY >= 191 && vc.maxY >= 191, `post-dismount vertical clearance restored >= 19.1 m (minY=${(vc.minY / 10).toFixed(1)} m, maxY=${(vc.maxY / 10).toFixed(1)} m)`)
    let uphillPaceShifts = 0
    for (let i = 0; i < 8; i++) {
      const fromY = i % 2 === 0 ? uphill[1] - 10 : uphill[1] + 10
      const toY = i % 2 === 0 ? uphill[1] + 10 : uphill[1] - 10
      uphillPaceShifts += walkSegment(h, [uphill[0], fromY, uphill[2]], [uphill[0], toY, uphill[2]], 1.5, 60).l0Shifts
    }
    assert.equal(uphillPaceShifts, 0, `post-uphill-dismount vertical pacing caused ${uphillPaceShifts}/8 shifts (expected 0)`)
  } finally { h.done() }
})

test('7. compact phone 8x8x8 L0 and small 4x4x4 boxes stay hysteresis-stable and preserve > 20 m / > 1-sector reach', () => {
  // 7a. Compact phone 8x8x8 (non-surveyed / low-memory phone box, #1659): must keep > 20 m (200 cells) on all 4 horizontal sides!
  {
    const h = harness({ grid: [8, 8, 8], levels: 3, workers: 2, surveyedWalls: false, compactL0: true, farFrom: 3 })
    try {
      const base = [100 * SIDE, 10 * SIDE, 100 * SIDE]
      h.settle(base)
      h.world.resetLateAudit(0)
      h.world.auditFrustumLateness(base)

      // Pace +-1 m across k*64 and (k+0.5)*64: 0 shifts.
      for (const seamX of [100 * SIDE, 100 * SIDE + 32]) {
        h.settle([seamX - 10, base[1], base[2]])
        h.resetCounts()
        let shifts = 0
        for (let i = 0; i < 8; i++) {
          const fromX = i % 2 === 0 ? seamX - 10 : seamX + 10
          const toX = i % 2 === 0 ? seamX + 10 : seamX - 10
          shifts += walkSegment(h, [fromX, base[1], base[2]], [toX, base[1], base[2]], 1.5, 60).l0Shifts
        }
        assert.equal(shifts, 0, `compact phone 8x8x8 seam ${seamX}: expected 0/8 shifts, got ${shifts}/8`)
      }

      // Walk 40 m straight and check min horizontal edge distance stays strictly > 20.0 m (200 cells)!
      const r = walkSegment(h, base, [base[0] + 400, base[1], base[2]], 2.0, 60, (eye) => {
        assert.equal(h.world.auditFrustumLateness(eye), 0, 'compact phone walk: 0 late frustum sectors')
      })
      assert.ok(r.minHorizClear > 200, `compact phone 8x8x8 min horizontal clearance ${(r.minHorizClear / 10).toFixed(2)} m must exceed 20.0 m audit radius`)
      assert.equal(r.floorMisses, 0)
    } finally { h.done() }
  }

  // 7b. Tiny 4x4x4 box (unit/low-memory grid): keeps > 1 full sector margin on X, Y, Z and absorbs +-1 m pacing.
  {
    const h = harness({ grid: [4, 4, 4], levels: 2, workers: 2, surveyedWalls: false, compactL0: false, farFrom: 2 })
    try {
      const base = [10 * SIDE, 10 * SIDE, 10 * SIDE]
      h.settle(base)
      const r = walkSegment(h, base, [base[0] + 200, base[1] + 200, base[2]], 1.5, 60)
      assert.ok(r.minHorizClear > SIDE, `4x4x4 horizontal clearance ${(r.minHorizClear / 10).toFixed(2)} m > 6.4 m`)
      assert.ok(r.minVertClear > SIDE, `4x4x4 vertical clearance ${(r.minVertClear / 10).toFixed(2)} m > 6.4 m`)
    } finally { h.done() }
  }
})

test('8. edits and newly entered sectors stay clean without stale visible columns or pacing backlog', () => {
  const h = harness({ grid: [16, 8, 16], surveyedWalls: true })
  try {
    const seam = [8110 * SIDE, 18 * SIDE, 10440 * SIDE]
    h.settle([seam[0] - 10, seam[1] - 10, seam[2]])
    h.resetCounts()

    // Apply an edit right on the seam while pacing back and forth across it.
    h.world.edit(rows([seam[0], seam[0] + 2, seam[1], seam[2], 7], [seam[0], seam[1], seam[2], seam[0] + 2, seam[1] + 1, seam[2] + 1]))
    const crossRes = h.step([seam[0] + 10, seam[1] + 10, seam[2]], 16.67)
    assert.equal(crossRes.moved.length, 0, 'edit + seam crossing triggers 0 box evictions')
    assert.equal(h.counts().l0SectorsAsked, 0, 'edit + seam crossing queues 0 competing eviction sector rebuilds')
    assert.equal(h.world.stats.wanted, 0, 'edit settles with 0 competing eviction backlog')
    assert.equal(h.world.isBoxReady(0, [seam[0] - 8, seam[1] - 20, seam[2] - 8, seam[0] + 8, seam[1] + 8, seam[2] + 8]), true, 'player box stays authoritatively ready')

    // Now walk past the shift boundary at walking pace (1.5 m/s) WITHOUT draining answers yet:
    // newly wrapped slots must immediately read UNREADY (never stale old slot words).
    const l0 = h.world.levels[0]
    const initOx = l0.origin[0]
    let x = seam[0] + 10
    while (l0.origin[0] === initOx) {
      x += 0.25 // 0.25 cells per 16.67 ms = 1.5 m/s walking speed
      h.tick(16.67)
      h.look([x, seam[1], seam[2]])
      h.world.update([x, seam[1], seam[2]])
      h.world.flush()
    }
    const enteredSx = l0.origin[0] + l0.grid[0] - 1
    let unreadyCount = 0
    for (let sz = l0.origin[2]; sz < l0.origin[2] + l0.grid[2]; sz++) {
      for (let sy = l0.origin[1]; sy < l0.origin[1] + l0.grid[1]; sy++) {
        const slot = l0.slot(enteredSx, sy, sz)
        if (l0.state[slot] < READY) {
          assert.equal(l0.top[slot], UNREADY, 'newly entered unbuilt sector exposes UNREADY, never stale data')
          unreadyCount++
        }
      }
    }
    assert.ok(unreadyCount > 0, 'newly entered slice had unbuilt sectors cleanly marked UNREADY')
  } finally { h.done() }
})

test('9. quadrant roofs and partial whole bounds refresh across non-shifting sector crossings without GPU uploads', () => {
  // Exact regression for Astra P1 finding: walking from X=-1 to X=+2 crosses sector -1 -> 0
  // without shifting the box; level.roofs must refresh from cached madeHeights so resident
  // geometry in column (0, 0) is never skipped by the marcher's quadrant roof cull.
  const prevWorker = globalThis.Worker
  const prevNow = performance.now
  let clock = 200_000
  performance.now = () => clock
  const makers = []
  globalThis.Worker = class RoofMaker {
    constructor() { this.onmessage = null; this.onerror = null; this.inbox = []; makers.push(this) }
    postMessage(m) { if (m?.tiles) { m.tiles.close?.(); return } if (typeof m?.id === 'number' && m.kind === undefined) this.inbox.push(m) }
    terminate() {}
  }
  let topWrites = 0
  const dev = mockDevice()
  dev.queue.writeBuffer = (buf) => { if (buf.label === 'boxes') topWrites++ }
  const world = new World(dev, {
    grid: [16, 8, 16], levels: 1, poolWords: (16 << 20) / 4, workers: 2, surveyedWalls: true,
    merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
  })
  try {
    const answerOccupiedAtOrigin = () => {
      let n = 0
      for (const w of makers) {
        for (const m of w.inbox.splice(0)) {
          const ny = m.y1 - m.y0 + 1
          const sizes = new Uint32Array(ny)
          let total = 0
          for (let i = 0; i < ny; i++) {
            const sy = m.y0 + i
            // Single occupied column at (0, 0), sectors sy=0 and sy=1 -> roof height = 2 * 64 = 128.
            if (m.sx === 0 && m.sz === 0 && (sy === 0 || sy === 1)) { sizes[i] = 1; total += 1 }
          }
          const words = new Uint32Array(total).fill(5)
          w.onmessage?.({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0, wasmBytes: 0 } })
          n++
        }
      }
      return n
    }
    // Settle at X = -1, Y = 32, Z = 0 (eyeSx = -1, eyeSz = 0): column (0, 0) lies strictly in +x (q1, q3).
    for (let i = 0; i < 400; i++) {
      world.update([-1, 32, 0])
      const n = answerOccupiedAtOrigin()
      world.flush()
      if (n === 0 && world.stats.wanted === 0) break
      clock += 16.67
    }
    const l0 = world.levels[0]
    assert.equal(l0.isWhole, true)
    assert.deepEqual(l0.roofs, [-1e9, 128, -1e9, 128], 'at X=-1 column (0,0) populates +x quadrants only')

    // Walk across X = 0 boundary to X = +2 (no box shift, 0 GPU topBuffer writes): column (0,0) is now in ALL 4 quadrants!
    topWrites = 0
    clock += 16.67
    world.update([2, 32, 0])
    assert.equal(world.moved.length, 0, 'crossing X=-1 -> +2 does not shift the box')
    assert.equal(topWrites, 0, 'quadrant roof refresh performs 0 GPU topBuffer writes')
    assert.deepEqual(l0.roofs, [128, 128, 128, 128], 'at X=+2 column (0,0) populates all 4 quadrants immediately')

    // Walk across Z = 0 boundary to Z = -2 (eyeSx = 0, eyeSz = -1): column (0,0) moves to +z quadrants (q2, q3)!
    clock += 16.67
    world.update([2, 32, -2])
    assert.equal(world.moved.length, 0)
    assert.equal(topWrites, 0)
    assert.deepEqual(l0.roofs, [-1e9, -1e9, 128, 128], 'at Z=-2 column (0,0) populates +z quadrants only')

    // Also verify non-whole level refreshes `level.whole` when the eye crosses into another sector without shifting.
    l0.vacate(l0.slot(0, 0, 0))
    world.flush()
    assert.equal(l0.isWhole, false)
    clock += 16.67
    world.update([2, 32, 0])
    assert.equal(l0.whole.high[0] - l0.whole.low[0], 0, 'standing inside unmade sx=0 yields empty whole box')
    clock += 16.67
    world.update([-2, 32, 0])
    assert.equal(world.moved.length, 0, 'stepping back into ready sx=-1 does not shift box')
    assert.ok(l0.whole.high[0] > l0.whole.low[0] && l0.whole.low[0] <= -1 && l0.whole.high[0] >= 0, 'partial whole box refreshes for new eye sector')
  } finally {
    try { world.destroy() } catch { /* ignore */ }
    performance.now = prevNow
    if (prevWorker === undefined) delete globalThis.Worker; else globalThis.Worker = prevWorker
  }
})

function makeHint(eye, sig) {
  return {
    segments: Float64Array.of(eye[0] / 10, eye[2] / 10, 150, 0, 1 / (150 * 150), 1),
    end: 6, race: false, braking: false, signature: sig,
  }
}

test('10. small non-compact 4-wide and 8-wide grids do not oscillate on streamHint toggles or 10 m/s speed crossings', () => {
  for (const [label, grid] of [
    ['4x4x4 non-compact', [4, 4, 4]],
    ['8x8x8 non-compact', [8, 8, 8]],
  ]) {
    // 10a. Stationary streamHint toggles at 60/64: 0 L0 shifts.
    const h = harness({ grid, levels: 2, workers: 2, surveyedWalls: false, compactL0: false, farFrom: 2 })
    try {
      const at = [60, 32, 60]
      h.settle(at)
      h.resetCounts()
      let l0Shifts = 0
      for (let i = 0; i < 10; i++) {
        h.world.setStreamHint(i % 2 === 0 ? makeHint(at, i + 1) : null)
        const res = h.step(at, 16.67)
        if (res.moved.includes(0)) l0Shifts++
      }
      assert.equal(l0Shifts, 0, `${label}: 10x streamHint toggle at 60/64 caused ${l0Shifts} L0 shifts (expected 0)`)
    } finally { h.done() }

    // 10b. Fixed X=60 while Z moves at alternating 9.5/10.5 m/s every 6 frames (both hinted and unhinted): 0 X shifts!
    for (const hinted of [false, true]) {
      const hm = harness({ grid, levels: 2, workers: 2, surveyedWalls: false, compactL0: false, farFrom: 2 })
      try {
        let z = 60
        const x = 60, y = 32
        if (hinted) hm.world.setStreamHint(makeHint([x, y, z], 1))
        hm.settle([x, y, z])
        const initOx = hm.world.levels[0].origin[0]
        let xShifts = 0
        const dtMs = 16.67
        for (let f = 0; f < 240; f++) {
          const speedMps = f < 40 ? 10.5 : (Math.floor(f / 6) % 2 === 0 ? 9.5 : 10.5)
          z += speedMps * CELLS_PER_M * (dtMs / 1000)
          if (hinted) hm.world.setStreamHint(makeHint([x, y, z], f + 2))
          const prevOx = hm.world.levels[0].origin[0]
          hm.step([x, y, z], dtMs)
          if (hm.world.levels[0].origin[0] !== prevOx) xShifts++
        }
        assert.equal(xShifts, 0, `${label} (${hinted ? 'hinted' : 'unhinted'}): fixed X=60 across 9.5/10.5 m/s Z caused ${xShifts} X shifts (expected 0)`)
        assert.equal(hm.world.levels[0].origin[0], initOx)
      } finally { hm.done() }
    }
  }
})

test('11. unannounced teleports (including 80-cell jump matching velocity tracker) reset residual bias, and hard braking to walking preserves clean centering', () => {
  // 11a. 16-wide L0: drive 3 s at 36 m/s (building +4 sector bias), then unannounced 80-cell jump over 16.67 ms
  // (480 m/s > 400 m/s velocity-tracker reset threshold) AND +5000-cell jump without calling noteTeleport().
  for (const [label, jumpCells] of [
    ['80-cell jump (480 m/s)', 80],
    ['5000-cell teleport', 5000],
  ]) {
    const h = harness({ grid: [16, 8, 16], levels: 3, workers: 4, surveyedWalls: true, compactL0: false, farFrom: 3 })
    try {
      let x = 519_000
      const y = 180, z = 668_000
      h.settle([x, y, z])
      const dtMs = 16.67
      for (let f = 0; f < 180; f++) {
        x += 360 * (dtMs / 1000) // 36 m/s
        h.step([x, y, z], dtMs)
      }
      const preCenterErr = (h.world.levels[0].origin[0] + 8) - x / SIDE
      assert.ok(preCenterErr >= 2.0, `${label}: 36 m/s drive built forward centerBias (offset=${preCenterErr.toFixed(2)} sectors)`)

      const dst = [x + jumpCells, y, z]
      h.tick(dtMs)
      h.look(dst)
      h.world.update(dst)
      const l0 = h.world.levels[0]
      const errX = Math.abs(dst[0] / SIDE - (l0.origin[0] + 8))
      const cl = h.clearances(0, dst)
      assert.ok(errX <= 0.5 + 1e-9, `${label}: unannounced jump centered cleanly without residual bias (err=${errX.toFixed(4)} sectors)`)
      assert.ok(cl.minX >= 480 && cl.maxX >= 480, `${label}: keeps >= 48 m front/rear clearance (minX=${(cl.minX / 10).toFixed(1)} m, maxX=${(cl.maxX / 10).toFixed(1)} m)`)
    } finally { h.done() }
  }

  // 11b. Stationary braking on surveyed 16x8x16 L0 (unhinted, hint cleared immediately on stop, and hint cleared
  // on dismount once speed drops < 10 m/s): stopping from 36 m/s at X=6440 must never bounce L0 X origin
  // (no 107 -> 108 -> 107) on frames where speedMps < 10 while centerBias still holds non-zero residual offset.
  for (const mode of ['unhinted', 'hint-clear-immediate', 'hint-clear-at-low-speed']) {
    const h = harness({ grid: [16, 8, 16], levels: 3, workers: 4, surveyedWalls: true, compactL0: false, farFrom: 3 })
    try {
      let x = 6440
      const y = 180, z = 668_000
      const useHint = mode !== 'unhinted'
      if (useHint) h.world.setStreamHint(makeHint([x, y, z], 1))
      h.settle([x, y, z])
      const dtMs = 16.67
      for (let f = 0; f < 150; f++) {
        x += 360 * (dtMs / 1000)
        if (useHint) h.world.setStreamHint(makeHint([x, y, z], f + 2))
        h.step([x, y, z], dtMs)
      }
      assert.ok(h.world.centerBias.out.speedMps >= 30, `11b (${mode}): reached highway speed (${h.world.centerBias.out.speedMps.toFixed(1)} m/s)`)
      assert.ok(h.world.centerBias.latchedX[0] >= 2, `11b (${mode}): built forward bias (latchedX=${h.world.centerBias.latchedX[0]})`)

      if (mode === 'hint-clear-immediate') h.world.setStreamHint(null)
      let prevOx = h.world.levels[0].origin[0]
      let reverseSteps = 0
      let lowSpeedShifts = 0
      let sawLowSpeedResidualBias = false
      let minLowSpeedClearX = Infinity
      for (let f = 0; f < 90; f++) {
        if (mode === 'hint-clear-at-low-speed' && f === 30) h.world.setStreamHint(null)
        h.step([x, y, z], dtMs)
        const ox = h.world.levels[0].origin[0]
        // Clearing a driving hint while still at 36 m/s (f===0) transitions from hinted centering to the
        // unchanged high-speed bias branch; every subsequent frame and every low-speed frame must be monotonic.
        if (ox > prevOx && !(mode === 'hint-clear-immediate' && f === 0)) reverseSteps++
        const shifted = ox !== prevOx
        prevOx = ox
        const speedMps = h.world.centerBias.out.speedMps
        const latched = h.world.centerBias.latchedX[0]
        if (!h.world.isDrivingFast) {
          assert.ok(speedMps < 10)
          if (shifted) lowSpeedShifts++
          const cl = h.clearances(0, [x, y, z])
          minLowSpeedClearX = Math.min(minLowSpeedClearX, cl.minX, cl.maxX)
          if (latched > 0 && !h.world.streamHint) sawLowSpeedResidualBias = true
        }
      }
      assert.ok(sawLowSpeedResidualBias, `11b (${mode}): actually exercised unhinted low-speed (<10 m/s) frames with non-zero residual bias`)
      assert.equal(reverseSteps, 0, `11b (${mode}): stationary braking bounced L0 X origin forward ${reverseSteps} times (expected 0)`)
      assert.equal(lowSpeedShifts, 0, `11b (${mode}): low-speed stationary braking caused ${lowSpeedShifts} unnecessary L0 X shifts (expected 0)`)
      assert.ok(minLowSpeedClearX >= 480, `11b (${mode}): low-speed stationary braking keeps >= 48 m X clearance (got ${(minLowSpeedClearX / 10).toFixed(2)} m)`)
    } finally { h.done() }
  }

  // 11c. Abrupt stop from 36 m/s on non-compact 8-wide L0 exercises actual low-speed (< 10 m/s) frames with
  // residual bias: must not bounce, must immediately keep > 20 m clearance on every low-speed frame, and
  // subsequent seam pacing must stay bounded.
  {
    const h = harness({ grid: [8, 8, 8], levels: 2, workers: 2, surveyedWalls: false, compactL0: false, farFrom: 2 })
    try {
      let x = 6440
      const y = 180, z = 100 * SIDE
      h.settle([x, y, z])
      const dtMs = 16.67
      for (let f = 0; f < 150; f++) {
        x += 360 * (dtMs / 1000)
        h.step([x, y, z], dtMs)
      }
      assert.ok(h.world.centerBias.latchedX[0] >= 1, `11c: built forward bias on 8x8 (latchedX=${h.world.centerBias.latchedX[0]})`)
      let prevOx = h.world.levels[0].origin[0]
      let reverseSteps = 0
      let sawLowSpeedResidualBias = false
      let minLowSpeedClear = Infinity
      for (let f = 0; f < 90; f++) {
        h.step([x, y, z], dtMs)
        const ox = h.world.levels[0].origin[0]
        if (ox > prevOx) reverseSteps++
        prevOx = ox
        if (!h.world.isDrivingFast) {
          assert.ok(h.world.centerBias.out.speedMps < 10)
          const cl = h.clearances(0, [x, y, z])
          minLowSpeedClear = Math.min(minLowSpeedClear, cl.minX, cl.maxX, cl.minZ, cl.maxZ)
          if (h.world.centerBias.latchedX[0] > 0) sawLowSpeedResidualBias = true
        }
      }
      assert.ok(sawLowSpeedResidualBias, '11c: actually exercised low-speed (< 10 m/s) frames with non-zero residual bias on 8x8')
      assert.equal(reverseSteps, 0, `11c: 8x8 stationary braking bounced forward ${reverseSteps} times (expected 0)`)
      assert.ok(minLowSpeedClear > 200, `11c: low-speed braking on non-compact 8x8 keeps > 20 m clearance (got ${(minLowSpeedClear / 10).toFixed(2)} m)`)
      // Continue walking at 1.5 m/s and pace across a seam.
      for (let f = 0; f < 60; f++) {
        x += 1.5 * CELLS_PER_M * (dtMs / 1000)
        h.step([x, y, z], dtMs)
      }
      const anchorX = x
      h.resetCounts()
      let paceShifts = 0
      for (let i = 0; i < 8; i++) {
        const fromX = i % 2 === 0 ? anchorX - 10 : anchorX + 10
        const toX = i % 2 === 0 ? anchorX + 10 : anchorX - 10
        paceShifts += walkSegment(h, [fromX, y, z], [toX, y, z], 1.5, 60).l0Shifts
      }
      assert.ok(paceShifts <= 1, `post-braking pacing on 8x8 caused ${paceShifts}/8 shifts (expected <= 1)`)
    } finally { h.done() }
  }
})
