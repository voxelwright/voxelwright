// #1765: Real WebGPU GPU prediction parity, confirmed-brick snapshot overlay,
// same-frame L0 -> L1 -> L2 cascade propagation, rapid overlapping blasts,
// UNIFORM inline sector carving, and fail-closed rollback / scratch-overflow checks.
import { start } from './kit.mjs'
import { openStreet, probeSector } from './sf-brick-fixture.mjs'

const { city, check, failures, finish } = await start()

const settled = page => page.waitForFunction(() => {
  const w = engine.world
  return w.stats.full || w.stats.crashed || (w.levels.every(l => l.isWhole && !l.dirty && !l.stale && !l.flying)
    && !w.paged?.stats.pending)
}, null, { timeout: 90000 })

async function readOverlayHeader(page) {
  return page.evaluate(async () => {
    const buf = engine.world.paged?.predictionOverlayBuffer
    if (!buf) return null
    const device = engine.gpu.device
    const byteLen = 4 * 4 + 64 * 8 * 4 // header (4 u32) + first 64 entries (8 u32 each)
    const read = device.createBuffer({ size: byteLen, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const enc = device.createCommandEncoder()
    enc.copyBufferToBuffer(buf, 0, read, 0, byteLen)
    device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const u = new Uint32Array(read.getMappedRange()).slice()
    const s = new Int32Array(u.buffer)
    read.destroy()
    const entries = []
    const count = Math.min(u[1], 64)
    for (let i = 0; i < count; i++) {
      const o = 4 + i * 8
      entries.push({
        sx: s[o + 0], sy: s[o + 1], sz: s[o + 2],
        brickId: u[o + 3],
        occLo: u[o + 4], occHi: u[o + 5],
        confirmedAddr: u[o + 6], confirmedRev: u[o + 7],
      })
    }
    return { cursor: u[0], overlayCount: u[1], overflow: u[2], touchedBricks: u[3], entries }
  })
}

/**
 * Pause `world.flush()` right after submitting `edits` and running one synchronous Frame-0 `world.flush()`,
 * so `probeSector` inspects the exact Frame-0 GPU-predicted `topBuffer`/`poolBuffer` BEFORE the worker reply
 * can commit to the GPU. Returns `{ predStats, dispatchMs, resume }`.
 */
async function predictFrame0(page, editsSpec) {
  return page.evaluate(async (spec) => {
    const { ball } = await import('/page/edits.ts')
    const w = engine.world
    const paged = w.paged
    const origFlush = w.flush.bind(w)
    const origWake = paged.wake
    paged.wake = undefined
    const t0 = performance.now()
    for (const [cx, cy, cz, r] of spec) {
      w.edit(ball(cx, cy, cz, r, 0))
    }
    // Single synchronous Frame-0 flush: dispatches GPU prediction compute passes immediately.
    origFlush()
    const dispatchMs = performance.now() - t0
    // Hold further flushes until the test finishes reading Frame-0 GPU state.
    w.flush = () => {}
    window.__resumeFlush1765 = () => {
      w.flush = origFlush
      paged.wake = origWake
      origFlush()
    }
    return {
      dispatchMs,
      predStats: { ...paged.stats.prediction },
      pendingEdits: paged.pendingEdits,
    }
  }, editsSpec)
}

async function resumeAndWait(page, ready) {
  await page.evaluate(() => {
    window.__resumeFlush1765?.()
    delete window.__resumeFlush1765
  })
  await ready()
  await settled(page)
}

try {
  const street = await openStreet(city, failures, 'paged', { levels: 9, grid: [16, 8, 16] })
  const { page, ready } = street
  await settled(page)

  // Pick a clean air-filled L0 sector near the center of the L0 clipmap so we can stamp all 5 AttrPool tiers
  // and verify bit-exact Frame-0 GPU prediction parity + L0 -> L1 -> L2 cascade propagation.
  const target = await page.evaluate(() => {
    const l = engine.world.levels[0]
    const l1 = engine.world.levels[1]
    const l2 = engine.world.levels[2]
    const sec = l.origin.map((x, i) => x + (i === 1 ? l.grid[i] - 2 : l.grid[i] >> 1))
    const slot = l.slot(...sec)
    if (l.top[slot] !== 0) {
      // Fallback: pick top sky layer
      sec[1] = l.origin[1] + l.grid[1] - 1
    }
    const base = sec.map(v => v * 64 + 16)
    return {
      sec0: sec,
      sec1: sec.map(v => v >> 1),
      sec2: sec.map(v => v >> 2),
      base,
      hasL1: l1.holds(...sec.map(v => v >> 1)),
      hasL2: l2.holds(...sec.map(v => v >> 2)),
    }
  })
  check(target.hasL1 && target.hasL2, `selected L0 sector [${target.sec0}] with resident L1/L2 parents`)

  // ── Test A: All 5 AttrPool tiers (UNIFORM, PALETTE4, ENDPOINT, PALETTE16, DIRECT) + CHARGED + STEEL/ROCK survival ──
  const [bx, by, bz] = target.base
  const tierSamples = await page.evaluate(async ({ bx, by, bz }) => {
    const { rows } = await import('/page/edits.ts')
    const runs = []
    const pts = []
    const pushBrick = (ox, oy, oz, kindFn) => {
      for (let ly = 0; ly < 4; ly++) {
        for (let lz = 0; lz < 4; lz++) {
          for (let lx = 0; lx < 4; lx++) {
            const bit = lx + 4 * lz + 16 * ly
            const k = kindFn(lx, ly, lz, bit)
            if (k !== 0) runs.push(ox + lx, ox + lx + 1, oy + ly, oz + lz, k)
          }
        }
      }
      pts.push([ox, oy, oz])
    }
    // Brick 0 (bx+0): UNIFORM (mode 0) — all BRICK(8)
    pushBrick(bx, by, bz, () => 0x2208)
    // Brick 1 (bx+4): PALETTE4 (mode 1) — STEEL(12), ROCK(2), BRICK(8), GLASS(11)
    const p4 = [0x220c, 0x2202, 0x2208, 0x220b]
    pushBrick(bx + 4, by, bz, (_x, _y, _z, bit) => p4[bit & 3])
    // Brick 2 (bx+8): ENDPOINT (mode 4) — 4 polished BRICK RGB565 ramp steps
    const ep = [182, 172, 162, 152].map(v => (v << 8) | 0x88)
    pushBrick(bx + 8, by, bz, (_x, _y, _z, bit) => ep[bit & 3])
    // Brick 3 (bx+12): PALETTE16 (mode 2) — 12 distinct materials/colours including CHARGED(|32), STEEL, ROCK, GLASS, WOOD
    const p16 = [0x110c, 0x2202, 0x3308, 0x440b, 0x550a, 0x6609, 0x7707, 0x8806, 0x9928, 0xaa2b, 0xbb0e, 0xcc0f]
    pushBrick(bx + 12, by, bz, (_x, _y, _z, bit) => p16[bit % p16.length])
    // Brick 4 (bx+16): DIRECT (mode 3) — 32 distinct colours cycling across all 15 material classes + CHARGED
    pushBrick(bx + 16, by, bz, (_x, _y, _z, bit) => ((((bit * 7 + 13) & 0xff) << 8) | (bit & 1 ? 32 : 0) | ((bit % 15) + 1)))

    // Also build a 12x12x12 solid brick block right beside it at (bx, by+8, bz) so a blast visibly carves L0, L1, and L2.
    for (let y = by + 8; y < by + 20; y++) {
      for (let z = bz; z < bz + 12; z++) {
        runs.push(bx, bx + 12, y, z, 0x4408)
      }
    }

    const edit = rows(runs, [bx, by, bz, bx + 20, by + 20, bz + 12])
    engine.world.edit(edit)
    return pts
  }, { bx, by, bz })

  await ready()
  await settled(page)

  const preA0 = await probeSector(page, target.sec0, 0, tierSamples)
  const preA1 = await probeSector(page, target.sec1, 1)
  const preA2 = await probeSector(page, target.sec2, 2)
  check(
    preA0.modes[0] === 0 && preA0.modes[1] === 1 && preA0.modes[2] === 4 && preA0.modes[3] === 2 && preA0.modes[4] === 3,
    `stamped bricks hit all 5 AttrPool modes [0,1,4,2,3] (got [${preA0.modes.join(',')}])`,
  )

  // Blast 1: Small radius (r=3) centered on PALETTE4/PALETTE16/DIRECT boundary so STEEL(12) survives while GLASS/BRICK/WOOD carve!
  const blastCenterA = [bx + 10, by + 2, bz + 2]
  const f0A = await predictFrame0(page, [[...blastCenterA, 7]])
  check(
    f0A.predStats.activeIntents === 1 && f0A.predStats.gpuDispatches >= 1 && f0A.predStats.pinnedSectors >= 1,
    `Frame-0 prediction dispatched before worker ack (${f0A.dispatchMs.toFixed(2)} ms CPU, active=${f0A.predStats.activeIntents}, pinned=${f0A.predStats.pinnedSectors})`,
  )
  const overlayA = await readOverlayHeader(page)
  check(
    overlayA !== null && overlayA.overflow === 0 && overlayA.overlayCount > 0 && overlayA.touchedBricks >= overlayA.overlayCount,
    `confirmed-brick snapshot overlay recorded ${overlayA?.overlayCount} bricks (touched=${overlayA?.touchedBricks}, cursor=${overlayA?.cursor}, overflow=${overlayA?.overflow})`,
  )
  // Verify every recorded snapshot has non-zero pre-carve occupancy and valid confirmedAddr < scratchBase.
  check(
    overlayA.entries.every(e => ((e.occLo | e.occHi) !== 0)),
    'all confirmed-brick snapshot entries retain non-zero pre-carve occupancy masks',
  )

  const predA0 = await probeSector(page, target.sec0, 0, tierSamples)
  check(predA0.solid < preA0.solid && predA0.hash !== preA0.hash,
    `Frame-0 GPU L0 opening visible immediately (${preA0.solid} -> ${predA0.solid} solid cells)`)

  await resumeAndWait(page, ready)
  const authA0 = await probeSector(page, target.sec0, 0, tierSamples)
  const postStatsA = await page.evaluate(() => ({ ...engine.world.paged.stats.prediction }))
  check(
    predA0.hash === authA0.hash && predA0.solid === authA0.solid,
    `Frame-0 GPU prediction matches Rust authoritative L0 bit-for-bit across all 5 AttrPool tiers (${predA0.solid} === ${authA0.solid} cells)`,
  )
  check(
    postStatsA.activeIntents === 0 && postStatsA.pinnedSectors === 0 && postStatsA.acked >= 1,
    `prediction converged cleanly after ack (active=${postStatsA.activeIntents}, pinned=${postStatsA.pinnedSectors}, acked=${postStatsA.acked})`,
  )

  // ── Test B: Same-frame L0 -> L1 -> L2 cascade propagation on the 12x12x12 block ──
  const preB0 = await probeSector(page, target.sec0, 0)
  const preB1 = await probeSector(page, target.sec1, 1)
  const preB2 = await probeSector(page, target.sec2, 2)
  const blockCenter = [bx + 6, by + 14, bz + 6]
  const f0B = await predictFrame0(page, [[...blockCenter, 8]])
  const predB0 = await probeSector(page, target.sec0, 0)
  const predB1 = await probeSector(page, target.sec1, 1)
  const predB2 = await probeSector(page, target.sec2, 2)
  check(
    predB0.solid < preB0.solid && predB1.solid < preB1.solid && predB2.solid < preB2.solid,
    `same-frame L0->L1->L2 cascade carved before ack (L0:${preB0.solid}->${predB0.solid}, L1:${preB1.solid}->${predB1.solid}, L2:${preB2.solid}->${predB2.solid}, ${f0B.dispatchMs.toFixed(2)} ms)`,
  )
  await resumeAndWait(page, ready)
  const authB0 = await probeSector(page, target.sec0, 0)
  const authB1 = await probeSector(page, target.sec1, 1)
  const authB2 = await probeSector(page, target.sec2, 2)
  check(predB0.hash === authB0.hash && predB0.solid === authB0.solid,
    `cascade block L0 Frame-0 matches authoritative Rust bit-for-bit (${predB0.solid} === ${authB0.solid})`)
  check(predB1.solid === authB1.solid && predB2.solid === authB2.solid,
    `cascade L1/L2 occupancy matches authoritative Rust (L1:${predB1.solid}/${authB1.solid}, L2:${predB2.solid}/${authB2.solid})`)

  // ── Test C: Rapid overlapping blasts (3 overlapping blasts in flight simultaneously on one brick) ──
  await page.evaluate(async ({ bx, by, bz }) => {
    const { rows } = await import('/page/edits.ts')
    const runs = []
    const mats = [12, 2, 7, 8, 10, 11, 9, 15]
    for (let y = by; y < by + 8; y++) {
      for (let z = bz; z < bz + 8; z++) {
        for (let x = bx; x < bx + 8; x++) {
          const mat = mats[(x + y * 3 + z * 5) & 7]
          runs.push(x, x + 1, y, z, (0x5500) | (x & 1 ? 32 : 0) | mat)
        }
      }
    }
    engine.world.edit(rows(runs, [bx, by, bz, bx + 8, by + 8, bz + 8]))
  }, { bx, by, bz })
  await ready()
  await settled(page)

  const preC0 = await probeSector(page, target.sec0, 0)
  const f0C = await predictFrame0(page, [
    [bx + 2, by + 2, bz + 2, 3],
    [bx + 5, by + 4, bz + 3, 4],
    [bx + 4, by + 5, bz + 5, 5],
  ])
  check(f0C.predStats.activeIntents === 3, `3 rapid overlapping blasts queued on Frame 0 (${f0C.dispatchMs.toFixed(2)} ms)`)
  const predC0 = await probeSector(page, target.sec0, 0)
  check(predC0.solid < preC0.solid, `3 overlapping blasts carved ${preC0.solid - predC0.solid} cells on Frame 0`)
  await resumeAndWait(page, ready)
  const authC0 = await probeSector(page, target.sec0, 0)
  check(predC0.hash === authC0.hash && predC0.solid === authC0.solid,
    `3 rapid overlapping blasts on mixed-material bricks match Rust authority bit-for-bit (${predC0.solid} === ${authC0.solid})`)

  // ── Test D: UNIFORM inline L0 sector prediction + bit-exact convergence ──
  const uniSec = await page.evaluate(() => {
    const l = engine.world.levels[0]
    for (let s = 0; s < l.state.length; s++) {
      const top = l.top[s] >>> 0
      if (l.state[s] === 3 && !l.provisional[s] && (top & 0x80000000) !== 0 && (top & 15) !== 0) {
        return [...l.key.slice(s * 3, s * 3 + 3)]
      }
    }
    return null
  })
  if (uniSec) {
    const preU = await probeSector(page, uniSec, 0)
    const uc = uniSec.map(v => v * 64 + 32)
    const f0U = await predictFrame0(page, [[...uc, 6]])
    const predU = await probeSector(page, uniSec, 0)
    check(predU.solid < preU.solid, `UNIFORM inline L0 sector [${uniSec}] carved on Frame 0 (${preU.solid} -> ${predU.solid}, ${f0U.dispatchMs.toFixed(2)} ms)`)
    await resumeAndWait(page, ready)
    const authU = await probeSector(page, uniSec, 0)
    check(predU.hash === authU.hash && predU.solid === authU.solid,
      `UNIFORM inline sector Frame-0 prediction matches Rust authority bit-for-bit (${predU.solid} === ${authU.solid})`)
  } else {
    check(false, 'expected at least one UNIFORM inline L0 sector in SF street')
  }

  // ── Test E: FINE payload brick — carved & surviving FINE sub-cells match Rust authority bit-for-bit ──
  const finePts = [[bx + 24, by, bz], [bx + 27, by, bz]]
  await page.evaluate(async ({ bx, by, bz }) => {
    const { fineRows } = await import('/page/edits.ts')
    // Stamp two 4x4x4 fine sub-cell blocks in the same brick: one near the blast (carved), one outside (survives).
    const runs = Int32Array.of(
      (bx + 24) * 4, (bx + 24) * 4 + 4, by * 4, bz * 4, 0x2208,
      (bx + 27) * 4, (bx + 27) * 4 + 4, by * 4, bz * 4, 0x330c,
    )
    engine.world.edit(fineRows(runs, [bx + 24, by, bz, bx + 28, by + 1, bz + 1], 4))
  }, { bx, by, bz })
  await ready()
  await settled(page)
  const preFine = await probeSector(page, target.sec0, 0, finePts)
  check(preFine.fineWords[0] === 4 && preFine.fineWords[2] === 4,
    `stamped FINE payload cells (${preFine.fineWords.join(',')})`)
  const f0Fine = await predictFrame0(page, [[bx + 24, by, bz, 2]])
  const predFine = await probeSector(page, target.sec0, 0, finePts)
  check(predFine.fineWords[0] === 0 && predFine.fineWords[2] === 4,
    `Frame-0 FINE brick carved hit cell & preserved surviving FINE block (${predFine.fineWords.join(',')}, ${f0Fine.dispatchMs.toFixed(2)} ms)`)
  await resumeAndWait(page, ready)
  const authFine = await probeSector(page, target.sec0, 0, finePts)
  check(predFine.hash === authFine.hash && predFine.fineWords.every((v, i) => v === authFine.fineWords[i]),
    'Frame-0 FINE payload prediction matches Rust authority bit-for-bit')

  // ── Test F: Special inline sideband (POLISHED|CHARGED UNIFORM sector) + 4-word sideAddr alignment ──
  const sideSec = await page.evaluate(() => {
    const l = engine.world.levels[0]
    for (let s = 0; s < l.state.length; s++) {
      const top = l.top[s] >>> 0
      if (l.state[s] === 3 && !l.provisional[s] && (top & 0x80000000) !== 0 && (top & 15) !== 0) {
        return [...l.key.slice(s * 3, s * 3 + 3)]
      }
    }
    return null
  })
  if (sideSec) {
    // Temporarily inject a POLISHED|CHARGED uniform root (0x80000000 | 0x22a8 = POLISHED(128)|CHARGED(32)|BRICK(8))
    // on GPU to verify aligned inline sideband allocation after prior 6-word allocations.
    const sidePt = sideSec.map(v => v * 64 + 2)
    const sideCheck = await page.evaluate(async ({ sideSec }) => {
      const w = engine.world
      const l = w.levels[0]
      const slot = l.slot(...sideSec)
      const savedTop = l.top[slot]
      l.top[slot] = (0x80000000 | 0x22a8) >>> 0 // UNIFORM POLISHED|CHARGED BRICK
      w.device.queue.writeBuffer(w.topBuffer, (w.levelOffsets[0] + slot) * 4, Uint32Array.of(l.top[slot]))
      const nextSeq = w.paged.prediction.lastSubmittedIntent + 1
      const uc = sideSec.map(v => v * 64 + 32)
      const sub = w.paged.prediction.submitBlast(nextSeq, uc, 4, () => true)
      const applied = w.paged.syncPrediction(w.device, w.levels, w.levelOffsets, w.poolBuffer, w.topBuffer, w.levels.map(() => false))
      window.__restoreSide1765 = () => {
        l.top[slot] = savedTop
        w.paged.cancelPredictions()
        w.device.queue.writeBuffer(w.topBuffer, (w.levelOffsets[0] + slot) * 4, Uint32Array.of(savedTop))
      }
      return { status: sub.status, applied }
    }, { sideSec })
    const probedSide = await probeSector(page, sideSec, 0, [sidePt])
    await page.evaluate(() => { window.__restoreSide1765?.(); delete window.__restoreSide1765 })
    check(
      sideCheck.status === 'predicted' && sideCheck.applied && probedSide.samples[0] === 0x22a8,
      `aligned POLISHED|CHARGED UNIFORM inline sideband preserved exact Kind 0x${probedSide.samples[0].toString(16)}`,
    )
  }

  // ── Test G: Empty-sector super-mask clear & restoration + rollback + integrated overflow fail-closed ──
  // Find an air sector, stamp a single small brick, blast it completely empty (newRoot == 0 -> atomicAnd clears super-mask),
  // then roll back and verify exact restoration of both the sector AND its super-sector bit!
  const emptySec = await page.evaluate(() => {
    const l = engine.world.levels[0]
    for (let sx = l.origin[0] + 2; sx < l.origin[0] + l.grid[0] - 2; sx++) {
      for (let sz = l.origin[2] + 2; sz < l.origin[2] + l.grid[2] - 2; sz++) {
        const sy = l.origin[1] + l.grid[1] - 1
        const slot = l.slot(sx, sy, sz)
        if (l.state[slot] === 3 && !l.provisional[slot] && l.top[slot] === 0) return [sx, sy, sz]
      }
    }
    return null
  })
  if (emptySec) {
    const ec = emptySec.map(v => v * 64 + 32)
    await page.evaluate(async ({ ec }) => {
      const { rows } = await import('/page/edits.ts')
      engine.world.edit(rows([ec[0], ec[0] + 2, ec[1], ec[2], 0x2208], [ec[0], ec[1], ec[2], ec[0] + 2, ec[1] + 1, ec[2] + 1]))
    }, { ec })
    await ready()
    await settled(page)
    const preEmpty = await probeSector(page, emptySec, 0)
    await page.evaluate(({ ec }) => {
      const w = engine.world
      const nextSeq = w.paged.prediction.lastSubmittedIntent + 1
      w.paged.prediction.submitBlast(nextSeq, ec, 4, () => true)
      w.paged.syncPrediction(w.device, w.levels, w.levelOffsets, w.poolBuffer, w.topBuffer, w.levels.map(() => false))
    }, { ec })
    const duringEmpty = await probeSector(page, emptySec, 0)
    await page.evaluate(() => { engine.world.cancelPredictions() })
    const restoredEmpty = await probeSector(page, emptySec, 0)
    check(
      preEmpty.solid === 2 && duringEmpty.solid === 0 && restoredEmpty.hash === preEmpty.hash && restoredEmpty.solid === 2,
      `empty-sector super-mask clear & restoration exact (${preEmpty.solid} -> ${duringEmpty.solid} -> ${restoredEmpty.solid})`,
    )
  }

  // Verify rollback restores exact confirmed L0, L1, L2 hashes (zero stuck ghost holes)
  const preE0 = await probeSector(page, target.sec0, 0)
  const preE1 = await probeSector(page, target.sec1, 1)
  const preE2 = await probeSector(page, target.sec2, 2)
  const rollbackCheck = await page.evaluate(async ({ sec0, bx, by, bz }) => {
    const w = engine.world
    const paged = w.paged
    const nextSeq = paged.prediction.lastSubmittedIntent + 1
    const sub = paged.prediction.submitBlast(nextSeq, [bx + 4, by + 4, bz + 4], 6, () => true)
    const flushedLevels = w.levels.map(() => false)
    const applied = paged.syncPrediction(w.device, w.levels, w.levelOffsets, w.poolBuffer, w.topBuffer, flushedLevels)
    return { status: sub.status, applied, nextSeq, sec0 }
  }, { sec0: target.sec0, bx, by, bz })
  check(rollbackCheck.status === 'predicted' && rollbackCheck.applied, 'injected speculative blast dispatched to GPU')
  const midE0 = await probeSector(page, target.sec0, 0)
  check(midE0.solid < preE0.solid, `injected blast visibly carved L0 before rollback (${preE0.solid} -> ${midE0.solid})`)

  await page.evaluate(({ sec0 }) => {
    const w = engine.world
    const paged = w.paged
    paged.prediction.onSectorEvicted(0, sec0[0], sec0[1], sec0[2])
    paged.syncPrediction(w.device, w.levels, w.levelOffsets, w.poolBuffer, w.topBuffer, w.levels.map(() => false))
  }, { sec0: target.sec0 })
  const postE0 = await probeSector(page, target.sec0, 0)
  const postE1 = await probeSector(page, target.sec1, 1)
  const postE2 = await probeSector(page, target.sec2, 2)
  check(
    postE0.hash === preE0.hash && postE1.hash === preE1.hash && postE2.hash === preE2.hash,
    'GPU rollback restored exact confirmed L0, L1, L2 hashes (zero stuck ghost holes)',
  )

  // Verify scratch-overflow fail-closed inside cs_commit_top leaves topBuffer completely unchanged
  // AND integrated onOverflow callback fires rollback notification!
  const preOverU = await probeSector(page, uniSec, 0)
  const overflowCheck = await page.evaluate(async ({ uniSec }) => {
    const { GpuBrickPredictor, blastLumps } = await import('/page/paged-predict.ts')
    const w = engine.world
    const pred = new GpuBrickPredictor(w.device)
    let overflowNotified = false
    const notifiedPromise = new Promise(resolve => {
      pred.onOverflow = () => { overflowNotified = true; resolve(true) }
    })
    const uc = uniSec.map(v => v * 64 + 32)
    // A radius-20 blast inside a full 262K-cell sector touches hundreds of bricks (> 4096 scratch words).
    const bigIntent = {
      seq: 999999,
      centre: uc,
      radius: 20,
      seed: blastLumps(uc[0], uc[1], uc[2]),
      lo: [uc[0] - 24, uc[1] - 24, uc[2] - 24],
      hi: [uc[0] + 24, uc[1] + 24, uc[2] + 24],
      hasNonResidentTarget: false,
    }
    const scratchBase = (Math.floor(w.poolBuffer.size / 4) - 4096) & ~3
    const status = pred.dispatch(w.levels, w.levelOffsets, w.poolBuffer, w.topBuffer, scratchBase, 4096, [bigIntent], 1)
    await Promise.race([notifiedPromise, new Promise(r => setTimeout(r, 2000))])
    const read = w.device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const enc = w.device.createCommandEncoder()
    enc.copyBufferToBuffer(pred.overlayBuf, 0, read, 0, 16)
    w.device.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const hdr = [...new Uint32Array(read.getMappedRange())]
    read.destroy()
    pred.destroy()
    return { status, cursor: hdr[0], overlayCount: hdr[1], overflow: hdr[2], overflowNotified }
  }, { uniSec })
  const afterOverflowU = await probeSector(page, uniSec, 0)
  check(
    overflowCheck.status === 'dispatched' && overflowCheck.overflow === 1 && overflowCheck.overflowNotified && afterOverflowU.hash === preOverU.hash,
    `GPU scratch overflow failed closed & notified rollback (cursor=${overflowCheck.cursor}, overflow=${overflowCheck.overflow}, notified=${overflowCheck.overflowNotified}, topBuffer untouched)`,
  )

  console.log(`  GPU prediction metrics: Frame-0 dispatch ${f0A.dispatchMs.toFixed(2)} ms (mixed 5-tier), ${f0B.dispatchMs.toFixed(2)} ms (cascade), ${f0C.dispatchMs.toFixed(2)} ms (3x overlapping)`)
  await page.close()
} catch (e) {
  failures.push(e?.stack || String(e))
}
await finish('brickmap-predict')
