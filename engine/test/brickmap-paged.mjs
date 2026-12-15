// #1763. A real streamed sector per cascade, the same dirty L0 brick in
// both layouts, and a newly allocated cell observed at all six resolutions.
import { start } from './kit.mjs'
import { openStreet, probeSector } from './sf-brick-fixture.mjs'

const { city, check, failures, finish } = await start()
const MiB = 1 << 20
const levels = 6
const material = 0x5518 // coloured rubble
const atLevel = (point, level) => point.map(x => x >> level)
const sample = async (page, point, level) => {
  const at = atLevel(point, level)
  return (await probeSector(page, atLevel(at, 6), level, [at])).samples[0]
}
const settled = page => page.waitForFunction(() => {
  const w = engine.world
  return typeof engine.coreMem === 'function' && (w.stats.full || w.stats.crashed
    || (w.levels.every(l => l.isWhole && !l.dirty && !l.stale && !l.flying)
      && !w.paged?.stats.pending))
}, null, { timeout: 90000 })
const report = page => page.evaluate(() => {
  const w = engine.world, s = w.stats
  return { ready: s.ready, full: s.full, crashed: s.crashed, made: s.boxes.map(b => b.made),
    mainWasm: engine.coreMem().wasmBytes, used: s.poolUsed * 4, capacity: w.poolBuffer.size, uploaded: w.uploadBytes, paged: w.paged?.stats }
})
try {
  let baseline, seeds, after, sectors
  for (const mode of [false, 'paged']) {
    const street = await openStreet(city, failures, mode, { levels: 9, grid: [16, 8, 16] })
    const { page, ready } = street
    await settled(page)
    const start = await report(page)
    check(street.tiles > 0 && start.ready === 19584 && Boolean(start.paged) === Boolean(mode) && !start.full && !start.crashed,
      `${mode || 'default'} with ${start.ready} sectors, ${start.used} of ${start.capacity} pool bytes, ${start.uploaded} bytes uploaded`)
    sectors ??= await page.evaluate(() => engine.world.levels.map(l => {
      const slot = l.size.indexOf(Math.max(...l.size))
      if (l.size[slot] <= 1) throw new Error('Expected mixed SF sectors')
      return [...l.key.slice(slot * 3, slot * 3 + 3)]
    }))
    const before = []
    for (const [level, sector] of sectors.entries()) before.push(await probeSector(page, sector, level))
    if (!mode) {
      baseline = start
      seeds = before
    } else {
      check(start.capacity <= 96 * MiB && start.used <= start.capacity && start.used < baseline.used
        && start.paged.sectors === start.ready && start.paged.hits > 0
        && start.paged.slotBytes === start.paged.directoryBytes + start.paged.brickBytes + start.paged.attrBytes + start.paged.sideBytes, 'min budget and shared slots across the full resident box')
      check(start.uploaded < baseline.uploaded, 'streamed fewer GPU bytes than the same default street')
      check(start.paged.workerWasmBytes > start.used && start.paged.shadowWasmBytes === 0,
        'the worker owns the only paged arena')
      check(start.paged.cascadeMips?.slotCount > 0 && start.paged.cascadeMips.sectorsBuilt === 0 && start.paged.cascadeMips.dispatches === 0,
        `Plane 3 GPU directional cascade mips cleanly gated off on quality=min (0 dispatches, ${start.paged.cascadeMips?.slotCount ?? 0} reserved slots, #1797)`)
      console.log(`  GPU pool ${start.used} / ${start.capacity} B, main Wasm ${start.mainWasm} B (+${start.paged.shadowWasmBytes} receiver), world worker Wasm ${start.paged.workerWasmBytes} B`)
      for (const [i, v] of before.entries()) check(v.solid > 0 && v.hash === seeds[i].hash, `all 262144 L${i} GPU cells match`)
    }
    // The last brick in the sector includes bit 63. Check an attribute-only
    // change and a sparse window ID plus a charged cell sharing its palette.
    const sector = sectors[0]
    const points = [0, 1, 2, 3].map(i => sector.map((x, a) => x * 64 + 63 - (a ? 0 : 3 - i)))
    const values = [0x2203, 0xf90b, 0x2223, material]
    await page.evaluate(async ({ points, values }) => {
      const { rows } = await import('/page/edits.ts')
      const [x, y, z] = points[0]
      engine.world.edit(rows(values.flatMap((v, i) => [x + i, x + i + 1, y, z, v]), [x, y, z, x + 4, y + 1, z + 1]))
    }, { points, values })
    await ready()
    const edited = await probeSector(page, sector, 0, points)
    check(edited.samples.every((v, i) => v === values[i]) && edited.hash !== before[0].hash,
      `${mode || 'default'} mixed attributes, sideband and bit 63 (${edited.samples.join(',')})`)
    if (!mode) { after = edited; await page.close(); continue }
    check(edited.hash === after.hash, 'all L0 GPU cells match after editing')
    check(edited.attrs[1] >>> 31 === 1 && (edited.attrs[3] & (1 << 30))
      && [0.95, 0.05, 0.95, 0.90].every((r, i) => {
        const code = Math.round(15 * Math.sqrt(r))
        return (edited.attrs[i] >>> 20 & 15) === code && Math.abs(edited.rough[i] - Math.max(0.045, (code / 15) ** 2)) < 1e-6
      }), 'GPU decodes roughness, glass and rubble from the same visible cells')
    await settled(page)
    const dirty = await report(page)
    const wireBytes = dirty.paged.deltaBytes - start.paged.deltaBytes
    check(wireBytes > 0 && wireBytes * 10 < seeds[0].words * 4,
      `${wireBytes} BMD2 bytes including the vertical seam, ${seeds[0].words * 4} original tree bytes`)

    const point = await page.evaluate(() => {
      const l = engine.world.levels[0]
      const sector = l.origin.map((x, i) => x + (i === 1 ? l.grid[i] - 1 : l.grid[i] >> 1))
      if (l.top[l.slot(...sector)]) throw new Error('Expected sky above the street')
      return sector.map(x => x * 64 + 29)
    })
    const stamp = async value => {
      await page.evaluate(async ({ point: [x, y, z], value }) => {
        const { rows } = await import('/page/edits.ts')
        engine.world.edit(rows([x, x + 1, y, z, value], [x, y, z, x + 1, y + 1, z + 1]))
      }, { point, value })
      await ready()
      await settled(page)
    }
    await stamp(material)
    const made = await report(page)
    check(made.paged.derived.every((n, i) => n > dirty.paged.derived[i])
      && made.made.slice(1, levels).every((n, i) => n === dirty.made[i + 1]),
      'parents derive from L0 without coarse worker rebuilds')
    const cascade = []
    for (let i = 0; i < levels; i++) cascade.push(await sample(page, point, i))
    check(cascade.every(v => v === material), `allocated cell reached L0–L5 (${cascade})`)
    console.log(`  stamp ${made.paged.lastDelta} bytes, ${made.paged.uploaded - dirty.paged.uploaded} GPU pool bytes including derived levels and far seeds`)
    await stamp(0)
    const cleared = []
    for (let i = 0; i < levels; i++) cleared.push(await sample(page, point, i))
    check(cleared.every(v => v === 0), `clear reached L0–L5 (${cleared})`)

    // Four exact RGB565 steps in one polished brick. Compare a neighbouring
    // cell to the same material in a real inline, whole-sector entry.
    const whole = await page.evaluate(() => {
      const l = engine.world.levels[0]
      const slot = l.top.subarray(0, l.state.length).findIndex(v => (v >>> 31) && (v & 15))
      if (slot < 0) throw new Error('No uniform sector in the SF comparison')
      return { sector: [...l.key.slice(3 * slot, 3 * slot + 3)], kind: l.top[slot] & 0xffff }
    })
    const uniform = await probeSector(page, whole.sector, 0, [whole.sector.map(v => v * 64)])
    const paint = [182, 172, 162, 152].map(v => (v << 8) | 0x88).concat(whole.kind)
    const ramp = paint.map((_, i) => [point[0] + 3 + i, point[1], point[2]])
    await page.evaluate(async ({ paint, ramp }) => {
      const { rows } = await import('/page/edits.ts')
      const [x, y, z] = ramp[0]
      engine.world.edit(rows(paint.flatMap((v, i) => [x + i, x + i + 1, y, z, v]), [x, y, z, x + paint.length, y + 1, z + 1]))
    }, { paint, ramp })
    await ready()
    const painted = await probeSector(page, atLevel(point, 6), 0, ramp)
    const aux = await probeSector(page, atLevel(point, 6), 0, ramp, true)
    const expectedRamp = [6376, 6440, 6536, 6600]
    check(painted.samples.join() === paint.join() && painted.modes[0] === 4
      && painted.attrs.slice(0, 4).every((v, i) => (v & 65535) === expectedRamp[i] && (v >> 20 & 15) === 7),
      'GPU interpolates both endpoints and two interior colours, preserving POLISHED')
    check(painted.attrs[4] !== 0 && painted.attrs[4] === uniform.attrs[0] && painted.rough[4] === uniform.rough[0],
      'whole and mixed sectors give the same surface and nonlinear roughness')
    check(aux.hash === painted.hash && aux.modes[0] === 4, 'auxiliary auto decoder agrees across the sector')

    // The final sub-cell of both refinements exercises the sparse pointer,
    // its grain flag and the high bit in the last mask word.
    const detail = [point, [point[0] + 1, point[1], point[2]]]
    await page.evaluate(async detail => {
      const { fineRows } = await import('/page/edits.ts')
      for (const [i, [x, y, z]] of detail.entries()) {
        const g = i === 0 ? 4 : 8
        const last = v => (v + 1) * g - 1
        engine.world.edit(fineRows(Int32Array.of(last(x), last(x) + 1, last(y), last(z), 0x4608), [x, y, z, x + 1, y + 1, z + 1], g))
      }
    }, detail)
    await ready()
    const sub = await probeSector(page, atLevel(point, 6), 0, detail)
    check(sub.samples.every(v => (v & 64) !== 0) && sub.fineWords.join() === [4, 2 ** 31, 8, 2 ** 31].join(),
      `GPU followed relocated FINE blocks (${sub.fineWords})`)
    await settled(page)
    const released = await page.evaluate(() => {
      const w = engine.world, city = w.paged
      w.setPodium(true)
      const podium = w.paged
      w.setPodium(false)
      const resumed = w.paged
      return {
        old: [city, podium].map(p => ({ closed: p.closed, ...p.stats })),
        resumedEpoch: resumed?.stats.cascadeMips?.stageEpoch ?? 0,
      }
    })
    check(released.old.every(s => s.closed && !s.sectors && !s.slotBytes && !s.pending && !s.workerWasmBytes
      && s.cascadeMips && s.cascadeMips.pending === 0 && s.cascadeMips.pendingInvalidations === 0)
      && released.resumedEpoch > released.old[0].cascadeMips.stageEpoch
      && released.resumedEpoch > released.old[1].cascadeMips.stageEpoch,
      'changing stages releases the previous worker, drains cascade mip queues, and advances stageEpoch')
    await ready()
    await settled(page)
    const again = await probeSector(page, sector)
    check(again.hash === after.hash && !again.full && !again.crashed, 'same edited street after releasing and streaming again')
    const subAgain = await probeSector(page, atLevel(point, 6), 0, detail)
    check(subAgain.hash === sub.hash && subAgain.fineWords.join() === sub.fineWords.join(), 'fine blocks survive address reuse')
    await page.close()
  }
} catch (e) {
  failures.push(e.stack)
}
await finish('brickmap-paged')
