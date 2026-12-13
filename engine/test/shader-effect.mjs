// Isolated image preview (#1543). SHADER_FRAMES keeps matched, unscaled PNGs.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compileEffect } from '../shader/effect.ts'
import { start } from './kit.mjs'

const example = file => readFileSync(new URL('../shader/examples/' + file, import.meta.url), 'utf8')
const effect = JSON.parse(example('blur.json'))
const source = example(effect.shader)
const edited = source.replace('= 2 }', '= 3 }')
const compile = (text, overrides) => compileEffect(new Map([[effect.shader, text]]), { ...effect, ...overrides })
const [y, x] = effect.kernels
const startTime = performance.now()
const program = compile(source)
const compilerMs = performance.now() - startTime
const wider = compile(edited)
assert.equal(wider.code, program.code)
assert.notDeepEqual(wider.bytes, program.bytes)
assert.equal((program.code.match(/fn fn_box_tap\(/g) ?? []).length, 1)
const invalid = [
  [{ stage: 'fragment' }, /image effect/],
  [{ kernels: [y, { ...x, binding: 5 }] }, /declares only/],
  [{ kernels: [x] }, /two kernels/],
  [{ kernels: [y, { ...x, read: y.write }] }, /Cyclic/],
  [{ kernels: [{ ...y, read: 'scene' }, x] }, /input → x/],
  [{ kernels: [y, { ...x, write: x.read }] }, /Overlapping/],
  [{ kernels: [y, { ...x, axis: 'y' }] }, /distinct/],
  [{ kernels: [y, { ...x, name: y.name }] }, /distinct/],
  [{ kernels: [y, { ...x, name: 't()' }] }, /identifier/],
  [{ format: 'rgba8unorm-srgb' }, /rgba8unorm/],
  [{}, /integer radius/, source.replace('= 2 }', '= 2.5 }')],
  [{}, /integer radius/, source.replace('1..16', '1..999')],
  [{}, /contribution/, source.replaceAll('contribution', 'rgb')],
  [{}, /fragment stage/, source.replace('input {', 'texture paint: color linear\n  input {')],
  [{}, /unknown function/, source.replace('box_tap(texel, radius)', 'dpdx(texel)')],
]
for (const [changes, reason, text = source] of invalid) assert.throws(() => compile(text, changes), reason)
console.log('  ok  shared tap, radius-only edit and', invalid.length, 'rejections')

const frames = process.env.SHADER_FRAMES
const { url, page: open, check, failures, finish } = await start()
try {
  const page = await open()
  await page.route(url + '/effect.html', route => route.fulfill({ contentType: 'text/html',
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
    body: '<!doctype html><title>Image filter</title>' }))
  await page.goto(url + '/effect.html')
  const report = await page.evaluate(async ({ effect, source, edited, save }) => {
    const { createEffectPreview } = await import('/shader/effect.ts')
    const { createRenderGraph, openGpu } = await import('/render/index.ts')
    const { adapter, device, canTime, ledger, pipelines, faults } = await openGpu()
    const { vendor, architecture, description, isFallbackAdapter } = adapter.info
    const preview = createEffectPreview(device)
    const graph = createRenderGraph(device)
    const apply = text => preview.apply(new Map([[effect.shader, text]]), effect)
    const checks = [], images = {}
    const expect = (ok, label) => checks.push([ok, label])
    const rejects = async (action, pattern) => {
      try { await action() } catch (e) { if (pattern.test(e.message)) return true; throw e }
      return false
    }
    let moduleStart, pipelineEnd
    const module = device.createShaderModule.bind(device)
    device.createShaderModule = desc => { moduleStart = performance.now(); return module(desc) }
    const pipeline = device.createComputePipelineAsync.bind(device)
    device.createComputePipelineAsync = async desc => {
      const built = await pipeline(desc)
      pipelineEnd = performance.now()
      return built
    }
    await apply(source)
    const coldMs = pipelineEnd - moduleStart
    device.createShaderModule = module
    device.createComputePipelineAsync = pipeline

    const format = effect.format
    function image(width, height, usage, type = format) {
      const texture = device.createTexture({ size: [width, height], format: type, usage })
      const view = texture.createView()
      return { texture, handle: () => graph.importTexture('image', texture, view) }
    }
    const read = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST
    const write = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC
    const a = image(7, 5, read | write)
    const alias = { handle: () => graph.importTexture('alias', a.texture, a.texture.createView()) }
    for (const [b, pattern] of [[alias, /Overlapping/], [image(7, 5, read), /storage/],
      [image(8, 5, write), /equally sized/], [image(7, 5, write, 'rgba16float'), /rgba8unorm/]]) {
      graph.beginFrame()
      expect(await rejects(() => preview.schedule(graph, a.handle(), b.handle(), true), pattern)
        && graph.compile().stats.declaredPassCount === 0, 'reject ' + pattern + ' before graph mutation')
      b.texture?.destroy()
    }
    a.texture.destroy()

    // Inspect actual commands between schedule and execution, excluding fixture readback.
    let commands = 0, groups = 0, dispatches = []
    for (const name of ['beginComputePass', 'beginRenderPass', 'copyBufferToBuffer', 'copyBufferToTexture',
      'copyTextureToTexture', 'copyTextureToBuffer', 'clearBuffer']) {
      const original = GPUCommandEncoder.prototype[name]
      GPUCommandEncoder.prototype[name] = function (...args) {
        commands++
        return original.apply(this, args)
      }
    }
    for (const name of ['submit', 'writeTexture', 'writeBuffer', 'copyExternalImageToTexture']) {
      const original = device.queue[name].bind(device.queue)
      device.queue[name] = (...args) => { commands++; return original(...args) }
    }
    const dispatch = GPUComputePassEncoder.prototype.dispatchWorkgroups
    GPUComputePassEncoder.prototype.dispatchWorkgroups = function (...args) {
      dispatches.push(args.join(','))
      return dispatch.apply(this, args)
    }
    const bind = device.createBindGroup.bind(device)
    device.createBindGroup = desc => { groups++; return bind(desc) }

    function keep(label, bytes, width, height) {
      if (!save) return
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(bytes), width, height), 0, 0)
      images[label] = canvas.toDataURL().split(',')[1]
    }

    // Direct square convolution in byte space, one final rounding. The GPU
    // rounds once more in its rgba8unorm intermediate, allowing one byte.
    function reference(data, w, h, radius) {
      const result = new Uint8ClampedArray(data.length)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) {
        let sum = 0
        for (let j = y - radius; j <= y + radius; j++) for (let i = x - radius; i <= x + radius; i++) {
          sum += data[4 * (Math.min(h - 1, Math.max(j, 0)) * w + Math.min(w - 1, Math.max(i, 0))) + c]
        }
        result[4 * (y * w + x) + c] = sum / ((2 * radius + 1) ** 2)
      }
      return result
    }
    function error(a, b) {
      let max = 0
      for (let i = 0; i < a.length; i++) max = Math.max(max, Math.abs(a[i] - b[i]))
      return max
    }

    async function capture(w, h, kind, r) {
      const input = image(w, h, read), output = image(w, h, write)
      const data = new Uint8Array(w * h * 4)
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const center = x === (w >> 1) && y === (h >> 1)
        const corner = x === w - 1 && y === h - 1
        const mark = Math.hypot(x - w * .35, y - h / 2) < h * .32
        data.set(kind === 'impulses' ? [center ? 255 : 0, corner ? 255 : 0, x + y ? 0 : 255, 255]
          : kind === 'uniform' ? [39, 117, 210, 87]
          : mark ? [252, 166, 48, 255] : x > w * .55 && (x + y) % 20 < 10 ? [38, 212, 174, 255]
          : [14, 29, 58, 255], (y * w + x) * 4)
      }
      device.queue.writeTexture({ texture: input.texture }, data, { bytesPerRow: w * 4 }, [w, h])
      const stride = Math.ceil(w / 64) * 256
      const buffer = device.createBuffer({ size: stride * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
      async function pixels(encoder, texture) {
        encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: stride }, [w, h])
        device.queue.submit([encoder.finish()])
        await buffer.mapAsync(GPUMapMode.READ)
        const mapped = new Uint8Array(buffer.getMappedRange())
        const out = new Uint8Array(data.length)
        for (let y = 0; y < h; y++) out.set(mapped.subarray(y * stride, y * stride + w * 4), y * w * 4)
        buffer.unmap()
        return out
      }
      graph.beginFrame()
      preview.schedule(graph, input.handle(), output.handle(), true)
      const plan = graph.compile()
      const [[scratch, lifetime]] = plan.lifetimes
      const encoder = device.createCommandEncoder()
      commands = 0
      dispatches = []
      graph.execute(encoder)
      const grid = [Math.ceil(w / 8), Math.ceil(h / 8)].join(',')
      expect(plan.names.join() === 'horizontal,vertical' && commands === 2 && dispatches.join('|') === grid + '|' + grid
        && plan.stats.physicalBytes === w * h * 4 && lifetime.join() === '0,1', w + '×' + h + ' order, dispatch, lifetime and zero copies')
      const actual = await pixels(encoder, output.texture)
      const wanted = reference(data, w, h, r)
      const delta = error(actual, wanted)
      expect(delta <= (kind === 'uniform' ? 0 : 1), kind + ' radius ' + r + ' max byte error ' + delta)
      if (kind === 'edges') {
        keep('input', data, w, h)
        keep('radius-' + r, actual, w, h)
        keep('reference-' + r, wanted, w, h)
        // Stop at the first pass by reading its actual result.
        const broken = await pixels(device.createCommandEncoder(), graph.resolveTexture(scratch))
        keep('horizontal-only-' + r, broken, w, h)
        const miss = error(broken, wanted)
        expect(miss > 30, 'horizontal alone fails with max byte error ' + miss)
      }
      buffer.destroy()
      input.texture.destroy()
      output.texture.destroy()
    }
    await capture(31, 19, 'impulses', 2)
    await capture(1, 13, 'uniform', 2)
    await capture(321, 181, 'edges', 2)
    const [old, current] = await Promise.all([apply(source), apply(edited)])
    expect(!old && current, 'only latest radius edit accepted')
    expect(await rejects(() => apply(source.replace('1..16', '1..90')), /integer radius/), 'bad revision rejected')
    await capture(321, 181, 'edges', 3)
    await capture(17, 9, 'impulses', 3)
    graph.beginFrame()
    graph.trim(0)

    const w = 1280, h = 800
    const input = image(w, h, read), output = image(w, h, write)
    device.queue.writeTexture({ texture: input.texture }, new Uint8Array(w * h * 4).fill(128), { bytesPerRow: w * 4 }, [w, h])
    const querySet = canTime && device.createQuerySet({ type: 'timestamp', count: 2 })
    const resolve = canTime && device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    const staging = canTime && device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const add = graph.addPass
    if (canTime) graph.addPass = pass => add({ ...pass, timestampWrites: pass.name === 'horizontal'
      ? { querySet, beginningOfPassWriteIndex: 0 } : { querySet, endOfPassWriteIndex: 1 } })
    function record(enabled) {
      graph.beginFrame()
      const a = input.handle(), b = output.handle()
      const encoder = device.createCommandEncoder()
      commands = 0
      const result = preview.schedule(graph, a, b, enabled)
      const stats = graph.execute(encoder)
      if (enabled ? commands !== 2 || result !== b : commands || result !== a) throw new Error('Unexpected work or result')
      return { encoder, stats }
    }
    const costs = [[], []]
    for (let i = -4; i < 16; i++) for (const which of (i % 2 ? [1, 0] : [0, 1])) {
      await apply(which ? edited : source)
      const { encoder } = record(true)
      if (canTime) {
        encoder.resolveQuerySet(querySet, 0, 2, resolve, 0)
        encoder.copyBufferToBuffer(resolve, 0, staging, 0, 16)
      }
      const begin = performance.now()
      device.queue.submit([encoder.finish()])
      let ms
      if (canTime) {
        await staging.mapAsync(GPUMapMode.READ)
        const [a, b] = new BigUint64Array(staging.getMappedRange())
        staging.unmap()
        ms = Number(b - a) / 1e6
      } else {
        await device.queue.onSubmittedWorkDone()
        ms = performance.now() - begin
      }
      if (i >= 0) costs[which].push(ms)
    }
    const stats = graph.stats()
    const before = groups
    for (let i = 0; i < 4; i++) device.queue.submit([record(true).encoder.finish()])
    expect(before === groups && stats.poolTextureCount === 1 && stats.physicalBytes === w * h * 4, 'warm frames reuse bind groups and one transient')
    const off = record(false)
    expect(!off.stats.declaredPassCount && !off.stats.physicalBytes && groups === before, 'disabled returns input with zero commands or transient reservations')
    expect(pipelines.snapshot().asyncTotal === 2 && !pipelines.snapshot().syncTotal, 'only two pipelines across edits, resizes and frames')
    await apply(source)
    // Force a real pipeline error in the second entry point of a changed
    // program. The first pipeline must never be installed on its own.
    const changed = source.replace('2 * extent', '4 * extent')
    device.createComputePipelineAsync = desc => pipeline(desc.label !== 'vertical' ? desc :
      { ...desc, compute: { ...desc.compute, entryPoint: 'missing' } })
    expect(await rejects(() => apply(changed), /missing|entry point/i), 'GPU rejected bad replacement')
    device.createComputePipelineAsync = pipeline
    await capture(31, 19, 'impulses', 2)
    expect(await apply(changed), 'rejected pipeline cache entry can be retried')
    await device.queue.onSubmittedWorkDone()
    for (const obj of [graph, preview, input.texture, output.texture, querySet, resolve, staging]) if (obj) obj.destroy()
    expect(!ledger.snapshot().totalBytes, 'all buffers and textures released')
    expect(!faults.length, 'GPU faults ' + JSON.stringify(faults))
    return { checks, images, metrics: { vendor, architecture, description, isFallbackAdapter, coldMs,
      method: canTime ? 'GPU timestamp' : 'submit and wait', passes: stats.compiledPassCount, bytes: stats.physicalBytes,
      warmMs: costs.map(times => {
        times.sort((a, b) => a - b)
        return { median: (times[7] + times[8]) / 2, p95: times.at(-1) }
      }) } }
  }, { effect, source, edited, save: !!frames })
  for (const [ok, label] of report.checks) check(ok, label)
  console.log({ compilerMs, ...report.metrics })
  if (frames) {
    mkdirSync(frames, { recursive: true })
    for (const [name, png] of Object.entries(report.images)) writeFileSync(join(frames, name + '.png'), Buffer.from(png, 'base64'))
  }
  console.log(report.checks.length, 'preview checks')
} catch (error) { failures.push(error.stack) }
await finish('shader-effect')
