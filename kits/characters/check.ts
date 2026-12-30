// @ts-nocheck
// Real shipped rigs and renderer, isolated lighting so only fabric exposure
// changes between wet and dry. Set CHARACTER_BASE to a local git revision to
// time the matching character pass before and after in one WebGPU session.
import { execFileSync } from 'node:child_process'
import { stripTypeScriptTypes } from 'node:module'
import { characterSurfaceWgsl } from '../../engine/shader/character/build.ts'
import { CHARACTER_SURFACE } from '../../engine/page/character-surface.ts'

export async function checkCharacters(page, url: string, check: (arg0: boolean, arg1: string) => void) {
  check(CHARACTER_SURFACE === '\n' + characterSurfaceWgsl + '\n', 'published character layers match the offline compiler')
  await page.route('**/character-proof', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Character light</title>' }))
  await page.goto(url + '/character-proof')
  const base = process.env.CHARACTER_BASE
  if (base) {
    const current = 'kits/characters/characters.ts'
    const moved = !!execFileSync('git', ['ls-tree', '--name-only', base, '--', current], { encoding: 'utf8', cwd: new URL('../..', import.meta.url) }).trim()
    const path = moved ? current : 'engine/page/characters.ts'
    // Resolve either revision from the comparison module served under /page/.
    const source = execFileSync('git', ['show', base + ':' + path], { encoding: 'utf8' })
      .replaceAll('../../engine/', '/')
      .replace(/(['"])\.\/(character-(?:anim|borrow|ik|ragdoll)\.ts)/g, '$1/kits/characters/$2')
    await page.route('**/page/character-base.ts', (route) => route.fulfill({ contentType: 'text/javascript', body: stripTypeScriptTypes(source) }))
  }
  const result = await page.evaluate(async (compare) => {
    const { CHARACTER_SURFACE } = await import('/page/character-surface.ts')
    const { createComputePipelineAsync } = await import('/page/pipeline-registry.ts')
    const { createCharacterRenderer } = await import('/kits/characters/characters.ts')
    const { GLOBALS_LIGHT_SUN_F32: sun, GLOBALS_BYTES } = await import('/page/march.ts')
    const { offscreen } = await import('/probe/gpu.ts')
    const adapter = await navigator.gpu.requestAdapter()
    const clock = adapter.features.has('timestamp-query')
    const d = await adapter.requestDevice({ requiredFeatures: clock ? ['timestamp-query'] : [] })
    d.pushErrorScope('validation')
    const size = [1280, 720]
    const view = { eye: [0, 9, 0], right: [1, 0, 0], up: [0, 1, 0], forward: [0, 0, -1], tanHalf: 0.55 }
    const temporal = { prevView: view, prevAspect: size[0] / size[1], writeVelocity: true, ndcJitter: [0, 0] }
    const to = offscreen({ device: d }, size, 'rgba8unorm')
    const motion = d.createTexture({ size, format: 'rg16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
    const uniform = () => d.createBuffer({ size: 65536, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
    const depth = d.createTexture({ size: [1, 1, 2], format: 'depth32float', usage: GPUTextureUsage.TEXTURE_BINDING })
    const dummy = d.createTexture({ size: [1, 1, 2], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING })
    const dyn = { uniform: uniform(), view: depth.createView(), sampler: d.createSampler({ compare: 'less' }) }
    const panes = dummy.createView({ dimension: '2d', arrayLayerCount: 1 })
    const march = { globals: uniform(), localLights: { buffer: uniform() }, dynShadowSource: () => dyn,
      sun: { all: dummy.createView() }, panes: () => panes, fastShade: false }
    const g = new Float32Array(GLOBALS_BYTES / 4)
    g.set([0, 0.8, 0.6], 16)
    g[26] = 1
    g.set([0.6, 0.57, 0.53, 1, 0.25, 0.31, 0.36, 1], sun)
    const paint = (wet: number) => {
      g[sun + 29] = wet
      d.queue.writeBuffer(march.globals, 0, g)
    }
    const bytes = size[0] * size[1] * 4
    const read = d.createBuffer({ size: bytes * 2, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    // At either end of the seed range, ochre, rust and brown must
    // remain warm (R > G > B) and within their original pigment range.
    const swatches = d.createBuffer({ size: 96, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
    const module = d.createShaderModule({ code: CHARACTER_SURFACE + `
      @group(0) @binding(0) var<storage, read_write> samples: array<vec4f>;
      @compute @workgroup_size(6) fn warm(@builtin(local_invocation_index) i: u32) {
        let base = array(vec3f(0.65, 0.42, 0.035), vec3f(0.55, 0.16, 0.03), vec3f(0.29, 0.081, 0.028))[i / 2u];
        let c = fn_dye(base, select(-0.44, 0.44, i % 2u == 1u), 0.0);
        samples[i] = vec4f(c, min(base.r - c.r, c.b - base.b));
      }` })
    const pipeline = await createComputePipelineAsync(d, { label: 'character-check-warm', layout: 'auto', compute: { module, entryPoint: 'warm' } }, { warmPhase: 'studio' })
    const enc = d.createCommandEncoder()
    const pass = enc.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0, d.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: swatches } }] }))
    pass.dispatchWorkgroups(1)
    pass.end()
    enc.copyBufferToBuffer(swatches, 0, read, 0, 96)
    d.queue.submit([enc.finish()])
    await read.mapAsync(GPUMapMode.READ, 0, 96)
    const colours = new Float32Array(read.getMappedRange(0, 96))
    let warm = 0
    for (let i = 0; i < colours.length; i += 4) {
      const [r, g, b, margin] = colours.subarray(i, i + 4)
      if (r > g && g > b && margin >= 0) warm++
    }
    read.unmap()
    const packs = ['resident-01-tech-founder', 'resident-06-mission-muralist', 'style-c']
    const meshes = await Promise.all(packs.map(async id => (await fetch('/characters/' + id + '.chr?shipped=1')).arrayBuffer()))
    let textures = 0, jobs = 0, frame: GPUBuffer, instances: GPUBuffer, pigment, probe = null
    const texture = d.createTexture.bind(d), buffer = d.createBuffer.bind(d)
    d.createTexture = desc => { textures++; return texture(desc) }
    d.createBuffer = desc => {
      const buf = buffer(desc)
      if (desc.label === 'char-frame-u') frame = buf
      if (desc.label === 'char-instances') instances = buf
      if (desc.label === 'char-jobs') jobs++
      return buf
    }
    const write = d.queue.writeBuffer.bind(d.queue)
    d.queue.writeBuffer = (dest, offset, data, ...range) => {
      if (dest === instances && !offset) pigment = data.slice(37, 39)
      write(dest, offset, data, ...range)
    }
    async function make(create, computeSkinning: boolean) {
      const renderer = create(d, march, { computeSkinning })
      for (const [i, id] of packs.entries()) await renderer.loadBuffer(id, meshes[i].slice(0))
      return renderer
    }
    const vertex = await make(createCharacterRenderer, false)
    const stock = textures
    function stage(renderer, count: number, person = {}, t = 0) {
      renderer.beginFrame([0, 0, 0], t, view.tanHalf)
      for (let i = 0; i < count; i++) {
        const z = count === 1 ? 26 : 65 + 65 * Math.floor(i / 12)
        const x = count === 1 ? 0 : (i % 12 - 5.5) * z * 0.145 + t * 3
        const seed = person.seed ?? 2400 + i
        renderer.setNpcAvatar(seed, packs[i % 2])
        const state = renderer.claim({ at: [x, 0, -z], yaw: Math.PI, seed, avatar: person.inCar ? packs[2] : i >= 94 ? packs[i % 2] : undefined,
          own: i >= 94, walking: count > 1 ? 1 : 0, stride: t, ...person }, Math.hypot(x, z))
        if (state !== 'skinned') throw new Error('missing crowd slot ' + i + ': ' + state)
      }
      renderer.prepare(to, view, temporal)
    }
    const attachments = [to.color, motion.createView()].map(view => ({ view, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }))
    function draw(encoder: GPUCommandEncoder, renderer, timestampWrites?: { querySet: GPUQuerySet; beginningOfPassWriteIndex: number; endOfPassWriteIndex: number }) {
      renderer.recordGiProbe(encoder, probe)
      const pass = encoder.beginRenderPass({ colorAttachments: attachments, timestampWrites, depthStencilAttachment: {
        view: to.depth, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } })
      renderer.record(pass)
      pass.end()
    }
    async function pixels(renderer, velocity = false) {
      const encoder = d.createCommandEncoder()
      draw(encoder, renderer)
      for (const [i, texture] of (velocity ? [to.texture, motion] : [to.texture]).entries()) {
        encoder.copyTextureToBuffer({ texture }, { buffer: read, offset: i * bytes, bytesPerRow: size[0] * 4 }, size)
      }
      d.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const data = new Uint8Array(read.getMappedRange()).slice(0, velocity ? bytes * 2 : bytes)
      read.unmap()
      return data
    }
    function diff(a: Uint8Array<ArrayBuffer>, b: Uint8Array<ArrayBuffer>) {
      let peak = 0, changed = 0
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) {
        peak = Math.max(peak, Math.abs(a[i] - b[i]))
        changed++
      }
      return { peak, changed }
    }
    const wet: number[] = []
    for (const flag of ['open', 'umbrella', 'sheltered', 'inCar']) {
      stage(vertex, 1, { [flag]: true })
      paint(0)
      const dry = await pixels(vertex)
      if (!dry.some(v => v)) throw new Error('empty ' + flag + ' frame')
      paint(1)
      wet.push(diff(dry, await pixels(vertex)).changed)
    }
    // Change only the shading eye. Projection, raster samples, mip level
    // and animation stay identical across each 2 mm threshold crossing.
    const lod: number[] = []
    for (const end of [120, 250, 380, 500]) {
      march.fastShade = end === 120
      stage(vertex, 1)
      const at = (z: number) => d.queue.writeBuffer(frame, 34 * 4, Float32Array.of(z - 26))
      at(end - 0.01)
      const a = await pixels(vertex)
      at(end + 0.01)
      lod.push(diff(a, await pixels(vertex)).peak)
    }
    // Positive control for the 12 m tier. Only quality changes at 15 m.
    const atMid = async (low: boolean) => {
      march.fastShade = low
      stage(vertex, 1)
      d.queue.writeBuffer(frame, 34 * 4, Float32Array.of(150 - 26))
      return pixels(vertex)
    }
    const mid = diff(await atMid(true), await atMid(false)).changed
    // Separate colour from the per-seed animation/height variation. Replay
    // the exact same stage and replace only the two instance dye words.
    const variants = new Set<number>()
    const pigments = Array.from({ length: 8 }, (_, i) => {
      stage(vertex, 1, { seed: 81 + i })
      return pigment
    })
    stage(vertex, 1)
    for (const colour of pigments) {
      d.queue.writeBuffer(instances, 37 * 4, colour)
      variants.add((await pixels(vertex)).reduce((hash, v) => Math.imul(hash ^ v, 16777619), 0))
    }
    const growth = textures - stock
    // Run the real upward GI cone with an empty sky, then a roof above
    // the player. No per-person shelter flag is supplied in either case.
    const volume = d.createTexture({ size: [32, 32, 32], dimension: '3d', format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
    const specularParams = uniform()
    const params = new Float32Array(20)
    new Int32Array(params.buffer).set([-16, -12, -20, 1])
    params.set([4, 4, 4, 0, 32, 32, 32], 12)
    d.queue.writeBuffer(specularParams, 0, params)
    probe = { cascadeViews: Array(3).fill(volume.createView()), specularParams,
      cascadeSampler: d.createSampler({ addressModeU: 'repeat', addressModeW: 'repeat' }) }
    stage(vertex, 1, { own: true, avatar: packs[0] })
    for (let i = 0; i < 120 && !vertex.stats().giProbed; i++) {
      await pixels(vertex)
      await new Promise(requestAnimationFrame)
    }
    if (!vertex.stats().giProbed) throw new Error('no ambient probe above player ' + vertex.stats().lastError + ' ' + (await d.popErrorScope())?.message)
    for (const covered of [false, true]) {
      if (covered) d.queue.writeTexture({ texture: volume, origin: [0, 5, 0] },
        new Uint8Array(32 * 4 * 32 * 4).fill(255), { bytesPerRow: 128, rowsPerImage: 4 }, [32, 4, 32])
      paint(0)
      const dry = await pixels(vertex)
      paint(1)
      wet.push(diff(dry, await pixels(vertex)).changed)
    }
    probe = null
    vertex.destroy()
    const direct = await make(createCharacterRenderer, false)
    const compute = await make(createCharacterRenderer, true)
    async function move(r) {
      stage(r, 96)
      await pixels(r)
      stage(r, 96, {}, 0.08)
      return pixels(r, true)
    }
    const a = await move(direct), b = await move(compute)
    const rgb = diff(a.subarray(0, bytes), b.subarray(0, bytes))
    const velocity = diff(a.subarray(bytes), b.subarray(bytes))
    const moving = a.subarray(bytes).some(v => v)
    let timing: { before: number; after: number; delta: number; computePlusDraw: number; computeDelta: number }
    if (compare && clock) {
      const old = await make((await import('/page/character-base.ts')).createCharacterRenderer, false)
      await move(old)
      // Rotate pass order each time, average each complete cycle
      // before taking medians to cancel first-pass and attachment costs.
      const querySet = d.createQuerySet({ type: 'timestamp', count: 8 })
      const resolve = d.createBuffer({ size: 64, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC })
      const stamps = (j: number) => ({ querySet, beginningOfPassWriteIndex: j * 2, endOfPassWriteIndex: j * 2 + 1 })
      const before: number[] = [], after: number[] = [], cached: number[] = [], deltas: number[] = [], computeDeltas: number[] = []
      for (let i = 0; i < 24; i++) {
        const sums = [0, 0, 0]
        for (const order of [[0, 1, 2], [1, 2, 0], [2, 0, 1]]) {
          const enc = d.createCommandEncoder()
          const begin = enc.beginComputePass.bind(enc)
          enc.beginComputePass = desc => begin({ ...desc, timestampWrites: stamps(3) })
          for (const j of order) draw(enc, [old, direct, compute][j], stamps(j))
          enc.resolveQuerySet(querySet, 0, 8, resolve, 0)
          enc.copyBufferToBuffer(resolve, 0, read, 0, 64)
          d.queue.submit([enc.finish()])
          await read.mapAsync(GPUMapMode.READ, 0, 64)
          const ticks = new BigUint64Array(read.getMappedRange(0, 64))
          for (let j = 0; j < 4; j++) sums[Math.min(j, 2)] += Number(ticks[2 * j + 1] - ticks[2 * j]) / 3e6
          read.unmap()
        }
        if (i < 4) continue
        before.push(sums[0])
        after.push(sums[1])
        cached.push(sums[2])
        deltas.push(sums[1] - sums[0])
        computeDeltas.push(sums[2] - sums[0])
      }
      const median = (x: number[]) => {
        x.sort((a, b) => a - b)
        return (x[9] + x[10]) / 2
      }
      timing = { before: median(before), after: median(after), delta: median(deltas), computePlusDraw: median(cached), computeDelta: median(computeDeltas) }
      old.destroy()
    }
    direct.destroy()
    compute.destroy()
    const error = await d.popErrorScope()
    d.destroy()
    if (error) throw new Error(error.message)
    return { warm, wet, lod, mid, variants: variants.size, growth, jobs, rgb, velocity, moving, timing }
  }, Boolean(base))
  const { warm, wet, lod, mid, variants, growth, jobs, rgb, velocity, moving, timing } = result
  check(wet[0] > 1000 && wet.slice(1, 4).every((n) => !n), 'rain changes exposed fabric only (open, umbrella, awning, cabin): ' + wet.slice(0, 4))
  check(wet[4] > 1000 && !wet[5], 'player sky probe (open, roof): ' + wet.slice(4))
  check(lod.every((n: number) => n <= 1), 'LOD 12/25/38/50 m crossing within one display step: ' + lod)
  check(mid > 100, 'low drops close shading by 15 m: ' + mid + ' channels differ from high')
  check(warm === 6, 'ochre, rust and brown stay warm and in range at both dye extremes: ' + warm + '/6')
  check(variants === 8 && !growth, 'distinct dyed outfits with no texture allocation: ' + variants + ', allocations ' + growth)
  check(jobs === 2 && moving && rgb.changed / (1280 * 720 * 4) < 0.001 && velocity.changed / (1280 * 720 * 4) < 0.001,
    '96 animated bodies, two compute batches match vertex colour and motion: ' + JSON.stringify({ jobs, moving, rgb, velocity }))
  if (base) check(timing?.before > 0 && timing.after > 0 && timing.delta <= 0.35 && timing.computeDelta <= 0.35, '96-character paired GPU ms: ' + JSON.stringify(timing))
}
