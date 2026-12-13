// Real HSK1 views and passes. A fixed camera and direct readback keep TAA,
// bloom, display dithering and the live clock out of the protected-pixel test.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writePng, readPng } from '../sf/detail.mjs'
import { packHusk } from '../sf/husk-pack.mjs'
import { loadExampleShader } from '../shader/examples/index.ts'
import { chrome, serve } from './kit.mjs'

// A synthetic coupe. Constant face UVs select paint, windows, trim and rims
// from one atlas, so every pixel is either fully painted or fully protected.
function coupe(metallic = 0) {
  const positions = [], normals = [], uvs = [], indices = []
  const quad = (a, b, c, d, swatch) => {
    const i = positions.length / 3
    const [x,y,z] = b.map((v,k) => v - a[k]), [u,v,w] = c.map((r,k) => r - a[k])
    const n = [y*w-z*v, z*u-x*w, x*v-y*u]
    for (const p of [a,b,c,d]) {
      positions.push(...p)
      normals.push(...n.map(r => r / Math.hypot(...n)))
      uvs.push((swatch + 0.5) / 4, 0.5)
    }
    indices.push(i,i+1,i+2, i,i+2,i+3)
  }
  // Cross-sections from rocker to roof, x forward.
  const ring = (l,r,y,z) => [[l,y,z],[r,y,z],[r,y,-z],[l,y,-z]]
  const belt = (bottom, top, swatch) => {
    for (let i = 0; i < 4; i++) quad(bottom[i], bottom[(i+1)%4], top[(i+1)%4], top[i], swatch)
  }
  const base = ring(-2.17,2.19,.17,.86), sill = ring(-2.29,2.27,.29,.93)
  const waist = ring(-2.3,2.3,.72,.95), deck = ring(-2.18,2.07,.88,.86)
  const windows = ring(-1.83,1.08,.89,.82), roof = ring(-1.05,.31,1.4,.66)
  belt(base, sill, 2); belt(sill, waist, 0); belt(waist, deck, 0)
  belt(deck, windows, 0); belt(windows, roof, 1); quad(...roof, 0)
  const wheels = {}
  for (const side of [1,-1]) {
    const z = .83 * side
    quad([-.51,.88,z],[-.40,.88,z],[-.40,1.4,.67*side],[-.51,1.4,.67*side],2)
    for (const x of [1.43,-1.43]) {
      wheels[(x > 0 ? 'front_' : 'rear_') + (side > 0 ? 'right' : 'left')] = {
        arch_centre_mm: [x*1000,360], arch_radius_mm: 400, radius_mm: { default: 360 },
        width_mm: { default: 230 }, default_centre_y_mm: 360, default_outer_face_outboard_mm: 970,
      }
      const p = (i,r) => [x + r*Math.cos(i*Math.PI/12), .36 + r*Math.sin(i*Math.PI/12), .98*side]
      for (let i = 0; i < 24; i++) {
        for (const [r,s,k] of [[.36,.245,2],[.245,.215,3],[.215,.06,i%3 ? 2 : 3],[.06,0,3]]) {
          quad(p(i,r),p(i+1,r),p(i+1,s),p(i,s),k)
        }
      }
    }
  }
  const atlas = values => writePng(4,1,Uint8Array.from(values.flat()))
  return packHusk([{ name: 'outside', positions: Float32Array.from(positions), normals: Float32Array.from(normals),
    uvs: Float32Array.from(uvs), indices: Uint32Array.from(indices), roughness: .45,
    basePng: atlas([[200,63,21,255],[44,72,98,255],[32,31,36,255],[200,210,221,255]]),
    materialPng: atlas([[255,90,metallic,255],[0,50,0,255],[0,190,0,255],[0,77,0,255]]),
  }], { car_length_mm: 4600, wheels: { wheels } })
}

const dir = mkdtempSync(join(tmpdir(), 'shader-preview-'))
mkdirSync(join(dir, 'husk'))
writeFileSync(join(dir, 'husk/coupe.bin'), coupe())
writeFileSync(join(dir, 'husk/metallic.bin'), coupe(140))
const server = await serve(undefined, ['--workbench', '--workbench-dir', dir])
const browser = await chrome()
const source = loadExampleShader('bodyCoat')
const tile = loadExampleShader('printedTile')
const frames = process.env.SHADER_FRAMES
let count = 0
const check = (ok, msg) => { assert.ok(ok, msg); count++; console.log('  ok', msg) }
try {
  const page = await browser.newPage({ viewport: { width: 896, height: 512 } })
  const errors = []
  page.on('pageerror', e => { errors.push(e.message); console.error(e.message) })
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') console.warn(m.text().slice(0,400)) })
  await page.goto(server.url + '/city?stage=workbench&headless=1&fly=0&people=0&fire=0&sound=0&hour=12')
  await page.waitForFunction(() => globalThis.engine?.workbench?.setHuskDisplay, null, { timeout: 60000 })
  await page.evaluate(async () => {
    const { workbench: wb, march } = engine
    await wb.setHuskDisplay(true, 'coupe')
    const [x,y,z] = march.tubeLights.stageCenter.map(v => v/10)
    await wb.setCamera({ at: [x+3,y+1.8,z+5], lookAt: [x,y+.75,z] })
    for (let i = 0; i < 12; i++) await new Promise(requestAnimationFrame)
  })
  check(await page.evaluate(() => !performance.getEntriesByType('resource').some(e => e.name.endsWith('/shader/preview.ts')) &&
    engine.workbench.materialRevision() === null), 'untouched Workbench loads no preview')
  const result = await page.evaluate(async ({ source, tile }) => {
    const { createHuskView } = await import('/page/husk-view.ts')
    const { createRenderGraph } = await import('/render/index.ts')
    const { materialLibrary } = await import('/shader/material.ts')
    const { openGpu, DEPTH } = await import('/probe/gpu.ts')
    const { GLOBALS_BYTES } = await import('/page/march.ts')
    const { createLocalLights } = await import('/page/lights.ts')
    const { createWorkbenchKnobs } = await import('/page/studio/workbench-knobs.ts')
    const { TUBE_LIGHTS_BYTES } = await import('/page/tube-lights.ts')
    const { device, adapter, faults } = await openGpu()
    const { vendor, architecture, description, isFallbackAdapter } = adapter.info
    const uniform = size => device.createBuffer({ size, usage: GPUBufferUsage.UNIFORM })
    const world = { globals: uniform(GLOBALS_BYTES), localLights: createLocalLights(device).buffer,
      sunMap: device.createTexture({ size: [1,1,4], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING }).createView() }
    const width = 1024, height = 320, format = 'rgba8unorm-srgb', size = [width,height]
    const input = { width, height, format, ndcJitter: [0,0], writeVelocity: false, clipBelowY: -1e9,
      sun: [.25,.6,.76,1.2], sunColour: [1,.97,.95,1], ambient: [.2,.2,.2,1],
      tubeLights: uniform(TUBE_LIGHTS_BYTES), knobs: createWorkbenchKnobs(device).buffer,
      view: { eye: [0,19,85], forward: [0,-.14,-.99015], right: [1,0,0], up: [0,.99015,-.14], tanHalf: .21 } }
    const cars = await Promise.all([-27,27].map(async x => {
      const h = createHuskView(device, () => world, input.tubeLights, format)
      await h.load('/workbench/asset/husk/metallic.bin')
      h.setAnchor([x,0]); h.setDisplay(true)
      return h
    }))
    const graph = createRenderGraph(device)
    const color = device.createTexture({ size, format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const depth = device.createTexture({ size, format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
    const bytes = width*height*4
    const read = device.createBuffer({ size: bytes + 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST })
    const querySet = device.features.has('timestamp-query') && device.createQuerySet({ type: 'timestamp', count: 2 })
    const resolve = querySet && device.createBuffer({ size: 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
    async function draw(debug = 'beauty') {
      for (const car of cars) car.prepare({ ...input, debug })
      graph.beginFrame()
      const encoder = device.createCommandEncoder()
      graph.addPass({ name: 'paired-cars', kind: 'render', sideEffect: true,
        timestampWrites: querySet ? { querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined,
        colorAttachments: [{ texture: graph.importTexture('cars',color,color.createView()), loadOp: 'clear', storeOp: 'store', clearValue: [.035,.045,.065,1] }],
        depthStencilAttachment: { texture: graph.importTexture('depth',depth,depth.createView()), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
        execute({ pass }) { for (const car of cars) car.record(pass) },
      })
      graph.execute(encoder)
      if (querySet) { encoder.resolveQuerySet(querySet,0,2,resolve,0); encoder.copyBufferToBuffer(resolve,0,read,bytes,16) }
      encoder.copyTextureToBuffer({ texture: color }, { buffer: read, bytesPerRow: width*4 }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const buf = read.getMappedRange()
      const data = new Uint32Array(buf,0,bytes/4).slice()
      const times = new BigUint64Array(buf,bytes)
      const ms = Number(times[1]-times[0])/1e6
      read.unmap()
      return { data, ms }
    }
    const [car] = cars
    const doc = materialLibrary(localStorage).create('coat', { source, instances: { left: { tint_color: [.01,.36,.91] }, right: {} }, protectedTargets: [], resources: {} })
    const edit = () => ({ material: doc.current, instance: 'left', revision: doc.revision })
    const preview = (e = edit()) => car.previewMaterial(e)
    const before = await draw()
    const roles = await draw('role')
    const counts = {}
    let outstanding = 0, compileStart = 0
    const methods = ['createBuffer','createTexture','createSampler','createBindGroup','createBindGroupLayout','createPipelineLayout','createShaderModule','createRenderPipelineAsync','createRenderPipeline']
    for (const name of methods) {
      const create = device[name].bind(device)
      counts[name] = 0
      device[name] = desc => {
        counts[name]++
        if (name === 'createShaderModule') compileStart = performance.now()
        const resource = create(desc)
        if (name === 'createBuffer' || name === 'createTexture') {
          outstanding++
          const destroy = resource.destroy.bind(resource)
          resource.destroy = () => { outstanding--; destroy() }
        }
        return resource
      }
    }
    const first = await preview()
    if (first.status !== 'applied') throw Error(JSON.stringify(first))
    const cold = performance.now() - compileStart
    const after = await draw()
    const warm = []
    for (let i=0; i<12; i++) {
      const { ms } = await draw()
      if (i >= 4) warm.push(ms)
    }
    const base = { ...counts }
    let untinted
    for (let i=0; i<64; i++) {
      const draft = doc.draft(doc.revision, { scope: 'instance', instance: 'left', param: 'tint_weight', value: i/63 })
      draft.apply()
      if ((await preview()).status !== 'applied') throw Error('sweep failed')
      if (!i) untinted = await draw()
    }
    const sweep = Object.fromEntries(methods.map(m => [m,counts[m] - base[m]]))
    const change = src => ({ ...edit(), material: { ...doc.current, source: src } })
    const bad = await preview(change(source.replace('tint_weight >', 'missing >')))
    // Inject an invalid emitted identifier to exercise Dawn's diagnostics,
    // separately from a source rejected by the offline compiler.
    const createModule = device.createShaderModule
    device.createShaderModule = d => createModule({ ...d, code: d.code.replace('let l_blend:', 'let wrong:') })
    const badGpu = await preview(change(source.replace('0.70','0.60')))
    device.createShaderModule = createModule
    const textureEdit = { instance: 'left', revision: 'tile', material: { ...doc.current, source: tile, instances: { left: {} },
      resources: { ink: 'ink', stencil: 'stencil' } }, assets: {
        ink: { width: 1, height: 1, data: new Uint8Array([25,230,85,255]) },
        stencil: { width: 1, height: 1, data: new Uint8Array([255]) },
      } }
    const budget = await preview({ ...textureEdit, assets: { ...textureEdit.assets,
      ink: { width: 4096, height: 4096, data: new Uint8Array(4096*4096*4) } } })
    const hold = async src => {
      const original = device.createRenderPipelineAsync
      const gate = Promise.withResolvers(), started = Promise.withResolvers()
      device.createRenderPipelineAsync = async d => {
        const pipe = await original(d)
        started.resolve()
        await gate.promise
        return pipe
      }
      const pending = preview(change(src))
      await Promise.race([started.promise, pending.then(r => { throw Error(JSON.stringify(r)) })])
      device.createRenderPipelineAsync = original
      return async () => { gate.resolve(); return pending }
    }
    const late = await hold(source.replace('0.70','0.61'))
    const newer = await preview({ ...change('// same program\n' + source), revision: 'newer' })
    const stale = await late()
    const cancel = await hold(source.replace('0.70','0.62'))
    car.cancelMaterial()
    const cancelled = await cancel()
    car.setDisplay(false)
    const hidden = await preview({ ...edit(), revision: 'hidden' })
    car.setDisplay(true)
    const retained = await draw()
    const revision = car.appliedMaterial.revision
    const texture = await preview(textureEdit)
    const printed = await draw()
    const compiles = counts.createRenderPipelineAsync
    const noInk = await preview({ ...textureEdit, assets: { ...textureEdit.assets,
      stencil: { width: 1, height: 1, data: new Uint8Array([0]) } } })
    const masked = await draw()
    const cached = await preview()
    const reused = counts.createRenderPipelineAsync === compiles
    const broken = await preview(change(source.replace('paint_mask > 0.5','paint_mask > -1.0').replace('smoothstep(0.5, 0.65, paint_mask)','1.0')))
    const control = await draw()
    car.cancelMaterial(true)
    const cleared = await draw()
    const pixels = frame => {
      let changed = 0, drift = 0, other = 0, target = 0, trim = 0
      for (let i=0; i<frame.data.length; i++) {
        const diff = frame.data[i] !== before.data[i]
        if (i % width >= width/2) { if (diff) other++; continue }
        const paint = (roles.data[i] & 255) > 220
        if (paint) { target++; if (diff) changed++ }
        else { if (roles.data[i] !== roles.data[0]) trim++; if (diff) drift++ }
      }
      return { target, changed, drift, other, trim }
    }
    const captures = [before,after,control].map(f => {
      const canvas = document.createElement('canvas')
      canvas.width = width; canvas.height = height
      canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(f.data.buffer),width,height),0,0)
      return canvas.toDataURL().split(',')[1]
    })
    const equal = (a,b) => a.data.every((x,i) => x === b.data[i])
    const result = { hidden, vendor, architecture, description, isFallbackAdapter, cold, warm: querySet ? warm : null, base, sweep, bad, badGpu, budget,
      noInk: noInk.status === 'applied' && equal(before,masked), revision, swept: !equal(untinted,after), newer, stale, cancelled, retained: equal(after,retained), texture, printed: pixels(printed), reused, cached, broken,
      pixels: pixels(after), control: pixels(control), cleared: equal(before,cleared), outstanding, faults: faults.length, captures }
    for (const h of cars) h.unload()
    graph.destroy()
    device.destroy()
    return result
  }, { source, tile })
  const { captures, ...stats } = result
  console.log(JSON.stringify(stats))
  if (frames) {
    mkdirSync(frames, { recursive: true })
    captures.forEach((frame,i) => writeFileSync(join(frames,['before.png','after.png','broken.png'][i]),Buffer.from(frame,'base64')))
  }
  check(result.pixels.target > 10000 && result.pixels.changed === result.pixels.target, 'all masked paint changed')
  check(result.pixels.trim > 5000 && !result.pixels.drift && !result.pixels.other, 'trim and second car byte-identical')
  check(result.broken.status === 'applied' && result.control.drift > 5000, 'unguarded control fails protection')
  check(result.swept && Object.values(result.sweep).every(n => n === 0), '64 live edits create no pipelines or resources')
  check(result.bad.diagnostics[0].span.start.line === 29, 'diagnostic on authored guard')
  check(result.badGpu.diagnostics[0].code === 'E400' && result.badGpu.diagnostics[0].span.start.line === 29, 'GPU compiler error maps to authored layer')
  check(result.budget.diagnostics[0].message.includes('32 MiB'), 'texture budget rejected')
  check(result.hidden.status === 'cancelled', 'hidden mesh refuses direct material edits')
  check(result.revision === 'newer' && result.stale.status === 'cancelled' && result.newer.status === 'applied' && result.cancelled.status === 'cancelled' && result.retained, 'cancel, rejection and late build retain exact frame')
  check(result.noInk, 'empty stencil preserves stock metallic paint at grazing angles')
  check(result.texture.status === 'applied' && result.printed.changed > 10000 && !result.printed.other, 'colour and stencil maps bound on one mesh')
  check(result.cached.status === 'applied' && result.reused, 'return to cached pipelines')
  check(!result.faults && result.cleared && result.outstanding === 0, 'clear restores stock draw and releases every preview buffer and texture')
  // Exercise the live overlay, recovery hook and actual Workbench API.
  async function shot(name) {
    await page.evaluate(async () => { for (let i=0; i<16; i++) await new Promise(requestAnimationFrame) })
    const png = await page.screenshot({ type: 'png' })
    if (frames) writeFileSync(join(frames,name + '.png'),png)
    const { width, height, data } = readPng(new Uint8Array(png))
    let blue = 0
    // Exclude the sky. Count only blue pixels across the side panels.
    for (let y=Math.floor(.48*height); y<.65*height; y++) for (let x=Math.floor(.32*width); x<.68*width; x++) {
      const i = 4*(y*width+x)
      if (data[i+2] - data[i] > 70) blue++
    }
    return blue
  }
  const normal = await shot('stock')
  const applied = await page.evaluate(async source => {
    const wb = engine.workbench
    const edit = { material: { source, instances: { left: { tint_color: [.005,.22,.98] } }, resources: {}, protectedTargets: [] },
      instance: 'left', revision: 'blue' }
    const good = await wb.previewMaterial(edit)
    const bad = await wb.previewMaterial({ ...edit, revision: 'bad', material: { ...edit.material, source: 'shader incomplete' } })
    window.edit = edit
    return [good.status, bad.status, wb.materialRevision()]
  }, source)
  assert.deepEqual(applied, ['applied','error','blue'])
  const painted = await shot('live')
  console.log({ normal, painted })
  check(painted > normal + 3000, 'live overlay paints the staged mesh and keeps it on error')
  await page.setViewportSize({ width: 800, height: 450 })
  check(await shot('resized') > 3000, 'resized Workbench keeps the applied paint')
  await page.evaluate(async () => {
    const device = window.oldDevice = engine.gpu.device
    const gate = Promise.withResolvers(), started = Promise.withResolvers()
    const create = device.createRenderPipelineAsync.bind(device)
    device.createRenderPipelineAsync = async d => {
      const pipe = await create(d)
      if (d.label?.startsWith('preview-')) { started.resolve(); await gate.promise }
      return pipe
    }
    window.release = gate.resolve
    window.late = engine.workbench.previewMaterial({ ...edit, revision: 'late', material: { ...edit.material, source: edit.material.source.replace('0.70','0.64') } })
    await Promise.race([started.promise, late.then(r => { throw Error(JSON.stringify(r)) })])
    device.destroy()
  })
  await page.waitForFunction(() => engine.recoveryCount() > 0 && engine.gpu.device !== oldDevice, null, { timeout: 45000 })
  const recovered = await page.evaluate(async () => {
    release()
    return [(await late).status, engine.workbench.materialRevision(), engine.gpu.faults]
  })
  console.log({ recovered })
  assert.deepEqual(recovered, ['cancelled','blue',[]])
  const restored = await shot('restored')
  await page.evaluate(() => engine.workbench.cancelMaterial(true))
  check(restored > await shot('cleared') + 3000, 'device loss discards pending build and restores accepted revision')
  check(await page.evaluate(() => engine.workbench.materialRevision() === null && !engine.gpu.faults.length), 'recovered session clears preview without GPU faults')
  // The recovered device must get fresh textures from the accepted snapshot.
  const printed = await page.evaluate(async source => {
    const ink = new Uint8Array([10,60,255,255])
    const result = await engine.workbench.previewMaterial({
      instance: 'left', revision: 'printed', material: { source, instances: { left: {} },
        resources: { ink: 'ink', stencil: 'stencil' }, protectedTargets: [] },
      assets: { ink: { width: 1, height: 1, data: ink }, stencil: { width: 1, height: 1, data: new Uint8Array([255]) } },
    })
    ink.fill(0)
    engine.gpu.device.destroy()
    return result.status
  }, tile)
  assert.equal(printed, 'applied')
  await page.waitForFunction(() => engine.recoveryCount() === 2, null, { timeout: 45000 })
  check(await page.evaluate(() => engine.workbench.materialRevision() === 'printed' && !engine.gpu.faults.length)
    && await shot('printed') > 3000, 'recovery uploads the accepted texels even after caller mutation')
  // Clear while the new device is still waiting for the mesh pack.
  await page.route('**/workbench/asset/husk/coupe.bin', async route => {
    await page.evaluate(() => engine.workbench.cancelMaterial(true))
    await route.continue()
  }, { times: 1 })
  await page.evaluate(() => engine.gpu.device.destroy())
  await page.waitForFunction(() => engine.recoveryCount() === 3, null, { timeout: 45000 })
  check(await page.evaluate(() => engine.workbench.materialRevision() === null && !engine.gpu.faults.length)
    && await shot('clearedDuringRestore') < 3000, 'clear during mesh reload prevents replay')
  check(!errors.length, 'no page errors')
  console.log('shader-preview:', count, 'passed')
} finally {
  await browser.close()
  server.stop()
  rmSync(dir, { recursive: true, force: true })
}
