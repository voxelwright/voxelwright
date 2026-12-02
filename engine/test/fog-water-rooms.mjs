// Two faults of the picture (#407), each read from what the GPU drew.
//
// fog    With the froxels fogging the picture (froxel-fog.ts, composited over the march and the far model's depth), the
//        far model was fogged a second time by the march's bank (far.ts reads `g.fog.x`): the skyline past the
//        handover was paler than the cells in front of it. After real frames, the far model is drawn alone with the
//        bank's front moved off and on (`march.front`): under the froxels its own pixels must not change; with them
//        off they must (the bank is its fog then), which keeps the check from passing on a scene with no bank.
// water  Flowing water writes no depth of the march's and no motion vector, so TAA reprojected it with the vector of
//        whatever lay behind it. Where it is drawn, the velocity target must hold TAA's sentinel (2, 2): pixels with
//        it are counted with the water drawn and with it left out.
//
// The far model is San Francisco's, so the fog part opens the SF page from a built site: `--dist DIR` (sf/build.mjs's
// output), or one this builds (`sf/build.mjs --fast`, with `--staged DIR` passed on where the pin is not staged here).
//
//   node test/fog-water-rooms.mjs [--only fog,water] [--dist DIR | --staged DIR] [--out test/out/fog-water-rooms] [--tag new]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { arg, here, realmShot, start, still } from './kit.mjs'
import { lookFrom, strikeAt } from './rows.mjs'
import { plain } from '../player/serve.mjs'

const only = new Set(arg('only', 'fog-uniform,water').split(','))
const out = arg('out', join(here, 'test/out/fog-water-rooms'))
const tag = arg('tag', 'new')
mkdirSync(out, { recursive: true })
const { city, page: open, check, failures, finish } = await start()

/** Lets the page draw for a while, then stops it drawing, so that what the GPU holds is the last frame's. */
const frames = async (page, ms = 600) => {
  await page.evaluate(() => { globalThis.engine.resting = false })
  await page.waitForTimeout(ms)
  await page.evaluate(() => { globalThis.engine.resting = true })
  await page.waitForTimeout(100)
}

try {
  if (only.has('fog')) {
    let dist = arg('dist', null)
    if (!dist) {
      dist = join(out, 'dist')
      const staged = arg('staged', null)
      const built = spawnSync(process.execPath, [join(here, 'sf/build.mjs'), '--fast', '--out', dist, ...(staged ? ['--staged', staged] : [])], { cwd: here, encoding: 'utf8' })
      if (built.status !== 0) throw new Error(`the SF site was not built: ${(built.stdout + built.stderr).trim().split('\n').at(-1)}`)
    }
    if (!existsSync(join(dist, 'sf', 'index.html'))) throw new Error(`no SF page in ${dist}`)
    const site = await plain(resolve(dist), '127.0.0.1', 0)
    const page = await open({ size: [960, 540], dpr: 1 })
    await page.goto(`${site.url}/sf/index.html`)
    await page.waitForFunction(() => globalThis.engine?.far?.whole && globalThis.engine.far.listing && globalThis.engine.froxelFog, null, { timeout: 300_000 })
    await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over, #realm, #boards { display: none }' })
    // The realm's weather takes the fog back to its own (weather.ts): it is set again every frame while this runs.
    await page.evaluate(() => {
      const e = globalThis.engine
      e.hour = 13; e.froxelFog.enabled = true; e.march.front = 1e9
      const pin = () => { e.march.fog = 0.7; requestAnimationFrame(pin) }
      pin()
    })
    await page.waitForTimeout(3000)
    await frames(page, 2500)
    /** The far model alone, drawn now into a target of its own with what the last frame told the shaders, at four yaws. */
    const farAlone = () => page.evaluate(async () => {
      // (The built site has the probe as JavaScript.)
      const e = globalThis.engine, { offscreen } = await import(location.pathname.startsWith('/sf/') ? '/probe/gpu.js' : '/probe/gpu.ts')
      const { device } = e.gpu, size = [480, 270], packed = e.gpu.sceneFormat === 'rg11b10ufloat', bytes = packed ? 4 : 8
      const row = Math.ceil((size[0] * bytes) / 256) * 256
      const small = (m, ex, bits) => ex === 0 ? (m / 2 ** bits) * 2 ** -14 : ex === 31 ? 0 : (1 + m / 2 ** bits) * 2 ** (ex - 15)
      const texel = (words, halves, y, x, k) => {
        if (!packed) { const h = halves[(y * row) / 2 + x * 4 + k]; return small(h & 0x3ff, (h >> 10) & 31, 10) }
        const w = words[(y * row) / 4 + x], v = k === 2 ? w >>> 22 : (w >>> (11 * k)) & 0x7ff, bits = k === 2 ? 5 : 6
        return small(v & (2 ** bits - 1), v >>> bits, bits)
      }
      const to = offscreen(e.gpu, size, e.gpu.sceneFormat)
      const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      // Nothing marched in front of it: the far model reads the march's depth (far.ts `ours`), cleared to the far plane.
      encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: to.depth, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } }).end()
      e.far.draw(encoder, to, e.view())
      encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const raw = read.getMappedRange().slice(0), words = new Uint32Array(raw), halves = new Uint16Array(raw)
      read.unmap(); read.destroy(); to.destroy()
      const lum = new Float32Array(size[0] * size[1])
      for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
        const c = [0, 1, 2].map((k) => texel(words, halves, y, x, k)), l = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
        lum[y * size[0] + x] = l / (1 + l)
      }
      return Array.from(lum)
    })
    const differ = (a, b) => {
      let d = 0, n = 0
      for (let i = 0; i < a.length; i++) if (a[i] > 0 || b[i] > 0) { d += Math.abs(a[i] - b[i]); n++ }
      return { n, d: n ? (d / n) * 255 : 0 }
    }
    const flip = async (froxels) => {
      await page.evaluate((on) => { globalThis.engine.froxelFog.enabled = on; globalThis.engine.march.front = 1e9 }, froxels)
      await frames(page, 1500)
      const active = await page.evaluate(() => globalThis.engine.froxelFog.active)
      const banked = await farAlone()
      await page.evaluate(() => { globalThis.engine.march.front = -1e9 })
      await frames(page, 600)
      const clear = await farAlone()
      return { active, ...differ(banked, clear) }
    }
    const on = await flip(true), off = await flip(false)
    console.log(`  fog: froxels ${on.active ? 'on' : 'OFF?'}: far pixels ${on.n}, bank in/out ${on.d.toFixed(2)}/255; froxels off: ${off.n} pixels, ${off.d.toFixed(2)}/255`)
    check(on.active && on.n > 2000, `the froxels fog the picture and the far model draws ${on.n} pixels of the skyline`)
    check(off.d > 2, `with the froxels off the march's bank fogs the far model (its pixels move ${off.d.toFixed(2)}/255 as the bank comes and goes)`)
    check(on.d < 0.15 * off.d, `with the froxels on the bank does not fog the far model again (${on.d.toFixed(2)}/255 as it comes and goes, under 15 % of ${off.d.toFixed(2)})`)
    await page.evaluate(() => { globalThis.engine.froxelFog.enabled = true; globalThis.engine.march.front = 1e9 })
    await frames(page, 1500)
    await page.evaluate(() => { globalThis.engine.resting = false })
    await page.waitForTimeout(300)
    await realmShot(page, join(out, `fog-skyline-${tag}.png`))
    await page.context().close()
    site.close?.()
  }

  const page = await city('fire=0&scale=0.7', { size: [960, 540], dpr: 1 })
  await still(page)
  await page.addStyleTag({ content: '#hud, #aim, #boom, #tools, #over { display: none }' })

  if (only.has('fog-uniform')) {
    await page.evaluate(() => {
      const cap = { globals: null }
      globalThis.__fogCap = cap
      const origWrite = GPUQueue.prototype.writeBuffer
      GPUQueue.prototype.writeBuffer = function (buffer, bufferOffset, data, dataOffset, size) {
        if (bufferOffset === 0 && globalThis.engine?.march?.globals === buffer) {
          const isAb = data instanceof ArrayBuffer
          const ab = isAb ? data : data.buffer
          const elem = isAb ? 1 : (data.BYTES_PER_ELEMENT || 1)
          const baseOff = isAb ? 0 : data.byteOffset
          const byteOff = baseOff + (dataOffset ?? 0) * elem
          const byteLen = size !== undefined ? size * elem : (data.byteLength - (dataOffset ?? 0) * elem)
          cap.globals = new Float32Array(ab.slice(byteOff, byteOff + byteLen))
        }
        return origWrite.call(this, buffer, bufferOffset, data, dataOffset, size)
      }
    })
    const sampleFogX = async (froxels) => {
      await page.evaluate((on) => {
        const e = globalThis.engine
        e.hour = 13
        e.fog = 0.7
        e.march.fog = 0.7
        e.froxelFog.enabled = on
      }, froxels)
      await frames(page, 400)
      return page.evaluate(async () => {
        const { MAX_LEVELS } = await import('/page/march.ts')
        const idx = (144 + MAX_LEVELS * 128 + 128) / 4 + 8
        const g = globalThis.__fogCap.globals
        return { active: globalThis.engine.froxelFog.active, fogX: g ? g[idx] : null }
      })
    }
    const on = await sampleFogX(true)
    const off = await sampleFogX(false)
    await page.evaluate(() => { globalThis.engine.fog = 0; globalThis.engine.march.fog = 0; globalThis.engine.froxelFog.enabled = true })
    console.log(`  fog-uniform: froxels on (active=${on.active}) g.fog.x=${on.fogX}; froxels off (active=${off.active}) g.fog.x=${off.fogX}`)
    check(on.active && on.fogX === 0, `with froxels on, march writes g.fog.x = 0 so far.ts is not fogged twice (got ${on.fogX})`)
    check(!off.active && off.fogX !== null && off.fogX > 0.0001, `with froxels off, march writes g.fog.x > 0 for bank fog (got ${off.fogX})`)
  }

  if (only.has('water')) {
    await page.evaluate(() => { const e = globalThis.engine; e.hour = 13; e.taa.enabled = true; e.resting = false })
    await lookFrom(page, [28, 411], 1.6, [40, 425], 5)
    await page.waitForTimeout(400)
    await still(page, { sun: true })
    await strikeAt(page, [38.75, 423.57], 12.6, 8, false)
    await page.waitForTimeout(6000)
    await page.waitForFunction(() => globalThis.engine.dropping === 0, null, { timeout: 30_000 }).catch(() => {})
    /** Pixels of the last frame's velocity target, and how many hold TAA's sentinel (taa.ts: x > 1.5 and y > 1.5). */
    const sentinels = () => page.evaluate(async () => {
      const e = globalThis.engine, { device } = e.gpu
      const module = device.createShaderModule({ code: `
        @group(0) @binding(0) var vel: texture_2d<f32>;
        @group(0) @binding(1) var<storage, read_write> n: array<atomic<u32>, 2>;
        @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
          let dim = textureDimensions(vel);
          if (id.x >= dim.x || id.y >= dim.y) { return; }
          let v = textureLoad(vel, vec2i(id.xy), 0).xy;
          atomicAdd(&n[0], 1u);
          if (v.x > 1.5 && v.y > 1.5) { atomicAdd(&n[1], 1u); }
        }` })
      const pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } })
      const counts = device.createBuffer({ size: 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size: 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: e.march.velocityView }, { binding: 1, resource: { buffer: counts } }] })
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass()
      pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(4096 / 8, 4096 / 8); pass.end()
      encoder.copyBufferToBuffer(counts, 0, read, 0, 8)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const [all, flagged] = new Uint32Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); counts.destroy()
      return { all, flagged, columns: e.water.columns, taa: e.taa.enabled }
    })
    await frames(page, 800)
    const wet = await sentinels()
    await page.evaluate(() => globalThis.engine.off.add('water'))
    await frames(page, 800)
    const dry = await sentinels()
    await page.evaluate(() => globalThis.engine.off.delete('water'))
    const share = (wet.flagged - dry.flagged) / Math.max(1, wet.all)
    console.log(`  water: ${wet.columns} columns wet, TAA ${wet.taa}; sentinel pixels ${wet.flagged} drawn, ${dry.flagged} left out, of ${wet.all}`)
    check(wet.columns > 2000 && wet.taa, `the tank's water lies over ${wet.columns} columns of the yard, TAA on`)
    check(share > 0.01, `where the water is drawn TAA is told it has no history there: ${(share * 100).toFixed(1)} % of the picture more holds the sentinel with the water than without`)
    // Two frames with the eye turning, for the eye: ghosting is where the water's edge smears into the wall.
    await page.evaluate(() => { globalThis.engine.resting = false })
    for (let k = 0; k < 2; k++) {
      await page.evaluate(() => { globalThis.engine.pose.yaw += 0.04 })
      await page.waitForTimeout(60)
      await realmShot(page, join(out, `water-moving-${k}-${tag}.png`))
    }
  }

} catch (e) {
  failures.push(String(e?.stack ?? e))
}
await finish('fog-water-rooms')
