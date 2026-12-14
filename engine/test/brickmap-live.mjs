// #1741. Read the renderer's actual pool through its exact GPU lookup at the
// same surveyed SF coordinates, before and after an edit and a sector reload.
import { start } from './kit.mjs'
import { openStreet, probeSector } from './sf-brick-fixture.mjs'

const { city, check, failures, finish } = await start()
try {
  let sector
  const runs = []
  for (const live of [false, true]) {
    const street = await openStreet(city, failures, live)
    const { page, ready } = street
    await ready()
    const tiles = street.tiles
    sector ??= await page.evaluate(() => {
      const l = engine.world.levels[0]
      const slot = l.size.indexOf(Math.max(...l.size))
      if (l.size[slot] <= 1) throw new Error('Expected a nonuniform SF sector')
      return [...l.key.slice(slot * 3, slot * 3 + 3)]
    })
    const probe = () => probeSector(page, sector)
    const before = await probe()
    check(tiles > 0 && before.enabled === live && before.solid > 0 && !before.full && !before.crashed,
      `${live ? 'live' : 'default'} SF, ${tiles} fine tiles, ${before.solid} solid cells, ${before.words * 4} bytes`)
    const value = before.sample === 0x5503 ? 0x1103 : 0x5503
    await page.evaluate(async ({ sector, value }) => {
      const { rows } = await import('/page/edits.ts')
      const [x, y, z] = sector.map(n => 64 * n + 63)
      engine.world.edit(rows([x - 1, x, y, z, 0x2203, x, x + 1, y, z, value], [x - 1, y, z, x + 1, y + 1, z + 1]))
    }, { sector, value })
    await ready()
    const after = await probe()
    check(after.sample === value && after.hash !== before.hash, 'edit reached bit 63 of the last brick')
    if (live) {
      await page.evaluate(() => { engine.world.setPodium(true); engine.world.setPodium(false) })
      await ready()
      const again = await probe()
      check(again.hash === after.hash && !again.full && !again.crashed, 'edit survived releasing and re-streaming the SF world')
    }
    runs.push({ before, after })
    await page.close()
  }
  check(runs[0].before.words !== runs[1].before.words, 'the live worker delivered a different sector encoding')
  for (const stage of ['before', 'after']) check(runs[0][stage].hash === runs[1][stage].hash, `all 262144 GPU cells match ${stage} editing`)
} catch (e) {
  failures.push(e.stack)
}
await finish('brickmap-live')
