// Run from the repo root or the engine runner. No studio, remote assets or live model.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { start } from '../engine/test/kit.mjs'
import asset from '../kits/weather/rain.json' with { type: 'json' }
import { rainMaterial } from '../kits/weather/material.ts'
import { roadMaterial } from '../games/voxels-world/src/road-material.ts'
import type { PageKit } from '../services/deploy/studio-render.ts'

const publish = fileURLToPath(new URL('../kits/weather/publish.ts', import.meta.url))
// (`JSON.parse` turns the output's bytes into their text itself.)
const next: typeof asset = JSON.parse(execFileSync(process.execPath, [publish]) as Buffer & string)
assert.deepEqual({ ...next, revision: asset.revision }, asset)
assert.ok(roadMaterial.startsWith(rainMaterial('dense')))
assert.notEqual(rainMaterial('dense'), rainMaterial('porous'))
const dir = process.env.SHADER_FRAMES
if (dir) mkdirSync(dir, { recursive: true })
// (`failures`: what has failed so far, which `finish` prints.)
const { page, url, check, failures, finish }: PageKit & { failures: (string | undefined)[] } = await start()
try {
  const p = await page({ dpr: 1 })
  await p.route(url + '/rain.html', (route) => route.fulfill({ contentType: 'text/html', body: '<canvas width="640" height="640"></canvas>' }))
  await p.goto(url + '/rain.html')
  // Probe dark linear asphalt at 65 view angles. A diffuse sky tint used to
  // brighten a fully shaded road at grazing angles, even without reflections.
  const drift = await p.evaluate(async (code) => {
    const device = await (await navigator.gpu.requestAdapter())!.requestDevice()
    try {
      const module = device.createShaderModule({ code: code + `
        @group(0) @binding(0) var<storage, read_write> failures: atomic<u32>;
        @compute @workgroup_size(1) fn check(@builtin(global_invocation_id) i: vec3u) {
          let nv = f32(i.x) / 64.0;
          let base = vec3f(0.03, 0.04, 0.05);
          let wet = applyRain(base, 0.8, 1.0, 1.0, 0.0, nv);
          let dry = applyRain(base, 0.8, 1.0, 0.0, 0.0, nv);
          let paint = applyRain(base, 0.8, 1.0, 1.0, 0.001, nv);
          if (any(wet.rgb > base) || any(dry != vec4f(base, 0.8)) || any(paint != dry)) {
            atomicAdd(&failures, 1u);
          }
        }` })
      const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module } })
      const buffer = device.createBuffer({ size: 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const read = device.createBuffer({ size: 4, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer } }] }))
      pass.dispatchWorkgroups(65)
      pass.end()
      encoder.copyBufferToBuffer(buffer, 0, read, 0, 4)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      return new Uint32Array(read.getMappedRange())[0]
    } finally { device.destroy() }
  }, rainMaterial('dense'))
  check(drift === 0, '65 view angles preserve paint and dry patches without diffuse brightening')
  const report = await p.evaluate(async (save) => {
    // @ts-expect-error -- the address the check's server gives the module at, not a path on disk; its type is said here
    const { createPaving }: typeof import('../games/sandbox/paving.ts') = await import('/games/sandbox/paving.ts')
    // @ts-expect-error -- as above: an address on the check's server
    const { bootSandboxGame }: typeof import('../games/sandbox/main.ts') = await import('/games/sandbox/main.ts')
    const canvas = document.querySelector('canvas')!
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    const begin = performance.now()
    const paving = await createPaving(640, 640)
    const setup = performance.now() - begin
    const images: Record<string, string> = {}
    const read = (x: number, rain: number, sun = 0.65) => {
      ctx.drawImage(paving.draw(x, 320, 25, 12, rain, sun), 0, 0)
      return ctx.getImageData(0, 0, 640, 640).data
    }
    const dry = read(320, 0), wet = read(320, 1), damp = read(320, 0.4)
    const pan = read(280, 1), back = read(320, 1), end = read(320, 0)
    let changed = 0, middle = 0, protectedCount = 0, drift = 0, seam = 0, control = 0
    for (let y = 0; y < 640; y++) for (let x = 40; x < 640; x++) {
      const i = 4 * (y * 640 + x)
      const ring = Math.abs(Math.hypot(x + 0.5 - 320, y + 0.5 - 320) - 105) < 1.25
      const outside = x >= 620 || y >= 620 || y < 20
      if (ring || outside) protectedCount++
      for (let k = i; k < i+3; k++) {
        if (wet[k] !== dry[k]) changed++
        if (damp[k] !== dry[k]) middle++
        if ((ring || outside) && wet[k] !== dry[k]) drift++
        if (wet[k] !== pan[k-160] || back[k] !== wet[k] || end[k] !== dry[k]) seam++
        if (ring && wet[k] !== wet[k+40]) control++
      }
    }
    // Paced wall time, including Canvas2D compositing and a synchronous readback.
    const times: number[][] = [[], []]
    for (let pair = 0; pair < 10; pair++) for (const rain of pair % 2 ? [1, 0] : [0, 1]) {
      const start = performance.now()
      read(320, rain)
      times[rain].push(performance.now() - start)
    }
    const wallMs = times.map(samples => samples.sort((a, b) => a - b)[5])
    paving.destroy()
    const game = await bootSandboxGame({ canvas, rain: true })
    const before = game.courtyard.snapshot()
    const frames: ImageDataArray[] = []
    for (const t of [0, 4, 8, 12, 16]) {
      if (t) for (let j = 0; j < 80; j++) game.engine.clock.step(0.05)
      game.engine.tick(0)
      frames.push(ctx.getImageData(0, 0, 640, 640).data)
      if (save) images['clay' + t] = canvas.toDataURL().split(',')[1]
    }
    const centre = 4 * (320 * 640 + 320)
    const car = frames.every(frame => frame[centre] === 242 && frame[centre+1] === 208 && frame[centre+2] === 78)
    const shower = frames[0].some((v, i) => v - frames[2][i] > 40 && frames[4][i] - frames[2][i] > 20)
    const after = game.courtyard.snapshot()
    await game.teardown()
    return { wallMs, car, shower, changed, middle, protectedCount, drift, seam, control, setup, images, before, after }
  }, !!dir)
  const { images, ...r } = report
  if (dir) for (const [name, png] of Object.entries(images)) writeFileSync(join(dir, name + '.png'), Buffer.from(png, 'base64'))
  console.log(r)
  check(r.changed > r.middle && r.middle > 1000, 'coverage grows in the shower')
  check(r.protectedCount > 1000 && !r.drift && r.control > 100, 'ring and border preserved, shifted control detected')
  check(!r.seam, '40 pixel pan across a tile, repeat and dry return match')
  check(r.shower && r.car, 'live courtyard wets and dries beneath the vehicle')
  check(JSON.stringify(r.before) === JSON.stringify(r.after), 'collision cells unchanged')
} catch (err) { failures.push((err as Error).stack) }
await finish('shader-weather')
