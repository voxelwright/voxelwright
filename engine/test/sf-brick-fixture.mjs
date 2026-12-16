// The same surveyed street, streamed from the pinned SF release, for the GPU parity and hit checks.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pilotDirectory } from '../serve/studio.mjs'
import { here } from './kit.mjs'

const dir = pilotDirectory(here, 'tiles')
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const index = { levels: manifest.levels.map(({ size, gstep }) => ({ size, gstep })),
  tiles: manifest.levels.map(l => Object.keys(l.tiles).map(k => k.split('_').map(Number))), squares: [] }

export async function openStreet(city, failures, modeArg = 'paged', { levels = 3, grid = [8, 8, 8], quality = 'min' } = {}) {
  let tiles = 0
  const mode = typeof modeArg === 'string' && modeArg ? modeArg : 'paged'
  const page = await city(`bay=1&at=52008,75,67056&look=170,-20&rest=0&grid=${grid.join(',')}&levels=${levels}&quality=${quality}&brickmap=${mode}`, {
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
    return l.state.every(s => s === 3) && !l.dirty && l.isWhole && !engine.world.paged?.pendingEdits
  }, null, { timeout: 90000 })
  return { page, ready, get tiles() { return tiles } }
}

// Hash actual GPU contents, independent of the pool allocator and the maker.
export function probeSector(page, sector, level = 0, points = [], auxiliary = false) {
  return page.evaluate(async ({ sector, level, points, auxiliary }) => {
    const { treeCommonWgsl, fineCellWgsl } = await import('/page/march-trace.ts')
    const { GLOBALS } = await import('/page/march/wgsl-lib.ts')
    const { world, march, gpu: { device } } = engine
    const l = world.levels[level], slot = l.slot(...sector)
    if (!l.holds(...sector) || l.provisional[slot]) throw new Error('Missing authoritative SF sector ' + sector)
    const fine = level === 0 && points.length > 0
    let common = treeCommonWgsl(world)
    if (auxiliary) {
      // Use the auto-detecting decoder shared by brick-surface, particles,
      // smoke and sculpting against the same resident bytes and coordinates.
      const { leafKindWgsl } = await import('/page/brickmap-live.ts')
      const main = leafKindWgsl('pool', !!world.options.brickmap, !!world.options.pagedCore)
      if (!common.includes(main)) throw new Error('Missing specialized leaf decoder')
      common = common.replace(main, leafKindWgsl('pool', true))
    }
    const module = device.createShaderModule({ code: `${GLOBALS}
      @group(0) @binding(0) var<uniform> g: Globals;
      @group(0) @binding(1) var<storage, read> top: array<u32>;
      @group(0) @binding(2) var<storage, read> pool: array<u32>;
      @group(0) @binding(3) var<storage, read_write> result: array<u32>;
      ${common}
      ${fine ? fineCellWgsl(16).FINER : ''}
      @compute @workgroup_size(64) fn readSector(@builtin(global_invocation_id) c: vec3u) {
        let p = vec3i(c) + vec3i(${sector.join(',')}) * 64 - g.level[${level}].cells;
        result[c.x + 64u * (c.z + 64u * c.y)] = kindExactAt(p, ${level}u);
        ${fine ? points.map((point, i) => `
        if (all(c == vec3u(${point.map(v => v & 63).join(',')}))) {
          let entry = sectorOf(p, 0u);
          ${world.paged ? `let surface = pagedSurfaceAt(p, 0u);
          result[${64 ** 3 + points.length * 2 + i}u] = surface;
          result[${64 ** 3 + points.length * 3 + i}u] = bitcast<u32>(pagedRoughness(surface));
          if (entry > 0u && (entry & UNIFORM) == 0u) {
            let mid = midOf(entry, pool[entry], pool[entry + 1u], pool[entry + 2u], p);
            if (mid > 1u) {
              let b = vec3u(p >> vec3u(2u)) & vec3u(3u);
              let bit = b.x + 4u * b.z + 16u * b.y;
              if (has(pool[mid], pool[mid + 1u], bit)) {
                let leaf = leafNode(entry, entry + (pool[mid + 2u] & 0xfffffu), before(pool[mid], pool[mid + 1u], bit));
                result[${64 ** 3 + points.length * 4 + i}u] = pool[leaf + 2u] >> 28u;
              }
            }
          }` : ''}
          let word = fineWord(entry, p);
          if (word != 0u) {
            let wide = word >> 31u;
            let block = leafFineBlock(entry, word);
            result[${64 ** 3 + 2 * i}u] = 4u << wide;
            result[${64 ** 3 + 2 * i + 1}u] = pool[block + select(1u, 15u, wide == 1u)];
          }
        }`).join('') : ''}
      }` })
    const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'readSector' } })
    const size = (64 ** 3 + (fine ? points.length * 5 : 0)) * 4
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
    const words = new Uint32Array(read.getMappedRange())
    const cells = words.subarray(0, 64 ** 3)
    const fineWords = [...words.subarray(64 ** 3, 64 ** 3 + 2 * points.length)]
    const attrs = [...words.subarray(64 ** 3 + 2 * points.length, 64 ** 3 + 3 * points.length)]
    const rough = [...new Float32Array(words.buffer).subarray(64 ** 3 + 3 * points.length, 64 ** 3 + 4 * points.length)]
    const modes = [...words.subarray(64 ** 3 + 4 * points.length)]
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', cells))].join('.')
    const solid = cells.reduce((n, v) => n + Number(v !== 0), 0)
    const sample = cells[63 + 64 * (63 + 64 * 63)]
    const samples = points.map(([x, y, z]) => cells[(x & 63) + 64 * ((z & 63) + 64 * (y & 63))])
    read.destroy()
    out.destroy()
    return { hash, solid, sample, samples, fineWords, attrs, rough, modes, words: l.size[slot], enabled: !!world.options.brickmap, full: world.stats.full, crashed: world.stats.crashed }
  }, { sector, level, points, auxiliary })
}
