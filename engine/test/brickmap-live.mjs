// #1741. Read the renderer's actual pool through its exact GPU lookup at the
// same surveyed SF coordinates, before and after an edit and a sector reload.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pilotDirectory } from '../serve/studio.mjs'
import { here, start } from './kit.mjs'

const dir = pilotDirectory(here, 'tiles')
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const index = { levels: manifest.levels.map(({ size, gstep }) => ({ size, gstep })),
  tiles: manifest.levels.map(l => Object.keys(l.tiles).map(k => k.split('_').map(Number))), squares: [] }
const { city, check, failures, finish } = await start()
try {
  let sector
  const runs = []
  for (const live of [false, true]) {
    let tiles = 0
    const page = await city('bay=1&at=52008,75,67056&look=170,-20&rest=0&grid=8,8,8&levels=3&quality=min' + (live ? '&brickmap=live' : ''), {
      size: [640, 360],
      beforeGoto: async page => {
        page.on('console', m => { if (/GPUPipelineError|pipeline could not be compiled|Error while parsing WGSL/i.test(m.text())) failures.push(m.text()) })
        await page.route('**/bay/tiles/**', route => {
          const path = new URL(route.request().url()).pathname.slice(5)
          if (path === 'tiles/index.json') return route.fulfill({ json: index })
          if (path.startsWith('tiles/0/')) tiles++
          return route.fulfill({ path: join(dir, path) })
        })
        await page.route('**/bay/earth/**', route => route.fulfill({ status: 204 }))
      },
    })
    const ready = () => page.waitForFunction(() => {
      const l = engine.world.levels[0]
      return l.state.every(s => s === 3) && !l.dirty && l.isWhole
    }, null, { timeout: 90000 })
    await ready()
    sector ??= await page.evaluate(() => {
      const l = engine.world.levels[0]
      const slot = l.size.indexOf(Math.max(...l.size))
      if (l.size[slot] <= 1) throw new Error('Expected a nonuniform SF sector')
      return [...l.key.slice(slot * 3, slot * 3 + 3)]
    })
    const probe = () => page.evaluate(async sector => {
      const { treeCommonWgsl } = await import('/page/march-trace.ts')
      const { GLOBALS } = await import('/page/march/wgsl-lib.ts')
      const { world, march, gpu: { device } } = engine
      const l = world.levels[0], slot = l.slot(...sector)
      if (!l.holds(...sector) || l.provisional[slot]) throw new Error('Missing authoritative SF sector ' + sector)
      const module = device.createShaderModule({ code: `${GLOBALS}
        @group(0) @binding(0) var<uniform> g: Globals;
        @group(0) @binding(1) var<storage, read> top: array<u32>;
        @group(0) @binding(2) var<storage, read> pool: array<u32>;
        @group(0) @binding(3) var<storage, read_write> result: array<u32>;
        ${treeCommonWgsl(world)}
        @compute @workgroup_size(64) fn readSector(@builtin(global_invocation_id) c: vec3u) {
          let p = vec3i(c) + vec3i(${sector.join(',')}) * 64 - g.level[0].cells;
          result[c.x + 64u * (c.z + 64u * c.y)] = kindExactAt(p, 0u);
        }` })
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'readSector' } })
      const size = 64 ** 3 * 4
      const out = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: [march.globals, world.topBuffer, world.poolBuffer, out].map((buffer, binding) => ({ binding, resource: { buffer } })) })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.dispatchWorkgroups(1, 64, 64)
      pass.end()
      encoder.copyBufferToBuffer(out, 0, read, 0, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const cells = new Uint32Array(read.getMappedRange())
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', cells))].join('.')
      const solid = cells.reduce((n, v) => n + Number(v !== 0), 0)
      const sample = cells[63 + 64 * (63 + 64 * 63)]
      read.destroy()
      out.destroy()
      return { hash, solid, sample, words: l.size[slot], enabled: !!world.options.brickmap, full: world.stats.full, crashed: world.stats.crashed }
    }, sector)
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
