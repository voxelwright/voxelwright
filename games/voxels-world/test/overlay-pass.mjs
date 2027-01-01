// The cars' overlay pass holds no indirect draw (#957, page/main/overlay-pass.ts). With the crumbs' sparks (an indirect
// draw whose count crumbs-compute writes from this frame's depth) in the same pass, the cars' vertex work on Apple's GPU
// waited for the far model's fragments with nothing beside it; in a pass of their own it ran beside them and the
// chase's GPU frame took 0.7 ms less. Without a GPU:
//
//   - the split: `tail` ends the cars' pass before it begins `overlay-tbdr-crumbs`, over the same colour (and velocity)
//     views, its depth loaded in both passes, its viewport and scissor the picture's;
//     with `inline` the one pass goes on;
//   - the wiring: frame-overlays.ts records every draw of the cars' pass before the tail, and the crumbs (whose record
//     is the indirect draw), tube lights, beacons and in-pass glass on the tail, in the order they had;
//   - the same frame driven through a stand-in encoder: no pass that draws pieces or cars holds an indirect draw.
//
//   node ../games/voxels-world/test/overlay-pass.mjs
import { readFileSync } from 'node:fs'
import { createOverlayPass } from '../places/sf/main/overlay-pass.ts'
import { createFroxelFogStage } from '../places/sf/main/frame-froxel.ts'
import { passes } from '../../../engine/page/plugins.ts'
import { readSource } from '../../../engine/test/lib/page-source.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

/** A stand-in encoder: each pass's descriptor as it was at begin, what was drawn in it, and the order of begin and end. */
function standIn() {
  const passes = [], order = []
  return {
    passes, order,
    beginRenderPass(d) {
      const rec = {
        label: d.label,
        colors: d.colorAttachments.map((c) => ({ view: c.view, loadOp: c.loadOp })),
        depth: { view: d.depthStencilAttachment?.view, loadOp: d.depthStencilAttachment?.depthLoadOp, readOnly: d.depthStencilAttachment?.depthReadOnly },
        draws: [], viewport: null, scissor: null, ended: false,
      }
      passes.push(rec); order.push(`begin ${d.label}`)
      return {
        rec,
        setViewport(...a) { rec.viewport = a },
        setScissorRect(...a) { rec.scissor = a },
        draw(what) { rec.draws.push(what ?? 'draw') },
        drawIndirect() { rec.draws.push('indirect') },
        end() { rec.ended = true; order.push(`end ${d.label}`) },
      }
    },
  }
}

console.log('the split')
{
  const op = createOverlayPass(), enc = standIn()
  const pass = op.begin(enc, 'colour', 'velocity', 'depth', [640, 360])
  pass.draw('cars')
  const tail = op.tail(enc, pass, [640, 360], false)
  tail.drawIndirect()
  tail.end()
  const [a, b] = enc.passes
  check(enc.order.join(' > ') === 'begin overlay-tbdr > end overlay-tbdr > begin overlay-tbdr-crumbs > end overlay-tbdr-crumbs', `the cars' pass ends before the crumbs' begins (${enc.order.join(' > ')})`)
  check(b && JSON.stringify(b.colors.map((c) => c.view)) === JSON.stringify(['colour', 'velocity']) && b.colors.every((c) => c.loadOp === 'load'), 'the crumbs\' pass loads the same colour and velocity')
  check(a.depth.loadOp === 'load' && b.depth.loadOp === 'load' && b.depth.view === 'depth', 'both passes load the scene depth')
  check(JSON.stringify(b.viewport) === '[0,0,640,360,0,1]' && JSON.stringify(b.scissor) === '[0,0,640,360]', 'its viewport and scissor are the picture\'s')
  check(!a.draws.includes('indirect'), 'the cars\' pass holds no indirect draw')
  const op2 = createOverlayPass(), enc2 = standIn()
  const p2 = op2.begin(enc2, 'colour', null, 'depth', [800, 450])
  check(op2.tail(enc2, p2, [800, 450], true) === p2 && enc2.passes.length === 1 && enc2.passes[0].colors.length === 1 && enc2.passes[0].depth.loadOp === 'load', 'inline (crumbsInline): one pass goes on; without TAA one colour target')
  const p3 = op2.begin(enc2, 'colour2', 'vel2', 'depth2', [800, 450])
  const t3 = op2.tail(enc2, p3, [800, 450], false)
  check(t3.rec.colors.length === 2 && t3.rec.colors[1].view === 'vel2' && t3.rec.depth.view === 'depth2', 'the next frame\'s tail follows that frame\'s targets')
}

console.log('the air between (#2325)')
{
  const op = createOverlayPass(), enc = standIn()
  const pass = op.begin(enc, 'colour', 'velocity', 'depth', [640, 360])
  const tail = op.air(enc, pass, [640, 360], () => enc.order.push('fog'))
  tail.drawIndirect()
  tail.end()
  check(enc.order.join(' > ') === 'begin overlay-tbdr > end overlay-tbdr > fog > begin overlay-tbdr-crumbs > end overlay-tbdr-crumbs', `the fog is laid with no pass open, after all that is solid and before all that shines (${enc.order.join(' > ')})`)
  const b = enc.passes[1]
  check(b.colors.length === 2 && b.colors.every((c) => c.loadOp === 'load') && b.depth.loadOp === 'load' && b.depth.view === 'depth' && JSON.stringify(b.viewport) === '[0,0,640,360,0,1]', 'and the pass after it goes on over the same picture')
}

// Exercise the actual SF maximum of marine and weather fog, including the case
// where the weaker independent bank would otherwise be lost under the maximum.
console.log('the weather front in the froxel overlay (#3053)')
{
  let marine = 0.08, captured, halfRate = false
  const march = {
    fog: 1, front: 514000, rain: 0.4, cloud: 0.3, day: 1, moon: { light: 0 }, sun: { s: [0, 1, 0] },
    localLights: { feedFroxel() {} }, updateFroxelFog(_, params) { captured = { ...params } },
  }
  const stage = createFroxelFogStage({
    march, getMarineStrength: () => marine, getClock: () => null, getFroxelFogNeedsReset: () => !halfRate,
    setFroxelFogNeedsReset() {}, farModel: {}, shedding: () => halfRate,
  })
  const sample = () => {
    stage.prepare({
      view: { eye: [516000, 200, 664000], forward: [-1, 0, 0], right: [0, 0, -1], tanHalf: 0.5 },
      to: { size: [640, 360] }, aspect: 16 / 9, fogLvl: Math.max(march.fog, marine), froxelFogActive: true,
      twilight: 1, goldenHaze: 0, shownDirect: 1, shownLow: 0, dt: 1 / 60, seconds: 1,
    }, { prepareApply() {} }, null, null, {})
    return captured
  }
  const overlap = sample()
  check(overlap.weatherFrontX === march.front, 'SF forwards the weather boundary at full strength')
  march.fog = 0
  const independent = sample()
  check(overlap.aheadBaseDensity === independent.baseDensity && overlap.aheadHeightDensity === independent.heightDensity
    && independent.heightDensity > 0 && independent.weatherFrontX === 1e9,
    'rain, cloud mist and weaker independent marine fog survive ahead of the front')
  marine = 0
  march.fog = 0.5
  march.front = 1e9
  const thinning = sample()
  check(thinning.weatherFrontX === 1e9, 'fully arrived weather stays unbounded as it thins')
  halfRate = true
  check(sample() === thinning, 'unchanged fog may carry its last injection')
  sample() // scheduled refresh, so the next frame would normally carry
  march.front = 456000
  check(sample().weatherFrontX === march.front, 'a restarted bank refreshes immediately even at half rate')
}

console.log('the wiring in frame-overlays.ts')
const src = readFileSync(new URL('../places/sf/main/frame-overlays.ts', import.meta.url), 'utf8')
const crumbs = readFileSync(new URL('../../../engine/page/crumbs.ts', import.meta.url), 'utf8')
const begin = src.indexOf('overlayPass.begin('), split = src.indexOf('overlayPass.tail('), end = src.indexOf('tail.end()')
const block = src.slice(begin, end + 20)
const onPass = [...block.matchAll(/(\w[\w.?]*)\((pass)\)/g)].map((m) => ({ at: m.index + begin, call: m[1] }))
const onTail = [...block.matchAll(/(\w[\w.?]*)\((tail)[,)]/g)].map((m) => ({ at: m.index + begin, call: m[1] }))
{
  check(begin > 0 && split > begin && end > split, 'frame-overlays.ts begins the overlay pass, splits it, and ends the tail')
  check(onPass.every((c) => c.at < split) && onPass.some((c) => /falling\.record$/.test(c.call)) && onPass.some((c) => /husk\.record$/.test(c.call)), `every draw on the cars' pass is recorded before the split (${onPass.map((c) => c.call).join(', ')})`)
  check(JSON.stringify(onTail.map((c) => c.call)) === JSON.stringify(['debris.record', 'sparkling?.record', 'march.tubeLights.record', 'racing?.recordBeacons', 'glowing?.record', 'sourceDisplay.recordGlass?.', 'husk.recordGlass', 'falling.recordGlass']), `the crumbs, sparks, tube lights, beacons, lamps' glow and glass on the tail, in their order (${onTail.map((c) => c.call).join(', ')})`)
  const rec = crumbs.slice(crumbs.indexOf('    record(pass) {'), crumbs.indexOf('    draw(encoder, to, view, temporal) {'))
  check(/drawIndirect\(/.test(rec), 'the crumbs\' record is the indirect draw (crumbs.ts), the reason for the split')
}

console.log('wire fog and native TSR')
{
  const { createOverlayRenderer } = await import('../places/sf/main/frame-overlays.ts')
  const { setHuskStreet } = await import('../../../engine/page/husk-car.ts')
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8 }
  globalThis.GPUTextureUsage ??= { COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8 }
  const device = {
    createTexture: () => ({ createView: () => ({}), destroy() {} }), createBuffer: () => ({ destroy() {} }),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createSampler: () => ({}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createComputePipelineAsync: async () => ({}), createRenderPipelineAsync: async () => ({}),
    queue: { writeTexture() {} },
  }
  const events = [], none = () => null
  const pluginDraws = passes()
  pluginDraws.add('first', () => events.push('plugins'))
  const fog = { veil() {}, prepareApply: () => true, recordApply() { events.push('fog') } }
  let volume = fog
  const wires = {
    count: 1,
    prepare() { events.push('prepare'); return true },
    record(pass, volume) { events.push(volume === fog ? 'fogged' : 'inline') },
  }
  const alive = { inside: false }, hooks = { alive }
  let plume = null, folk = null, shot = null
  const off = new Set(['contact', 'hiz'])
  let pieces = null
  const renderer = createOverlayRenderer({
    device, sceneFormat: 'rgba16float', canvas: { width: 640, height: 360 }, farModel: {},
    query: new URLSearchParams(), off, pluginDraws,
    getClock: none, getFroxelFogNeedsReset: () => false, setFroxelFogNeedsReset() {},
    shedding: (step) => step === 'fogHalfRate', getFroxelFog: () => volume, getCatenaryWires: () => wires,
    getTaaPass: () => ({ stats: () => ({ depthHistory: true }), reactiveTarget: () => 'reactive', setFrameReactive() {} }),
    getCarWheels: none, getFalling: () => pieces, getShade: none, getRoadTracks: none, getFolk: () => folk, getDebris: none,
    getSmoke: none, getCombat: none, getStaff: none, getPodiumRefl: none, getSkyLut: none, getNeighborhood: none,
    getWalkInSys: none, getRacing: none, getShaderProbeGpu: none, getEagerAll: none, getSeenFirst: none,
    getCarplayUnit: none, getPlayHooks: () => hooks, getShot: () => shot, getGpuSmokeGrid: () => plume,
    march: {
      day: 1, rain: 0, cloud: 0, sun: { s: [0, 1, 0] }, moon: { light: 0 },
      surfaceAuxView: {}, vis0View: {}, vis1View: {}, velocityView: 'velocity', localLights: { feedFroxel() {} },
      tubeLights: { prepare: () => false }, knobs: {}, overlaySun: [1, 1, 1], overlayAmbient: [1, 1, 1],
      overlayHorizon: [1, 1, 1], overlayFogTint: [1, 1, 1], updateFroxelFog() { events.push('refresh') },
    },
  })
  const frame = {
    to: { size: [640, 360], allocSize: [800, 450], texture: {}, color: 'colour', depth: 'depth', format: 'rgba16float' },
    view: { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], tanHalf: 0.7 },
    aspect: 640 / 360, dt: 1 / 60, seconds: 0, fogLvl: 1, goldenHaze: 0, twilight: 1, shownLow: 0, shownDirect: 1,
    froxelFogActive: true, upscaleActive: true, upscaleMode: 'tsr', jitter: [0, 0], taaReset: true,
    catenaryWanted: true, taaActive: true, overlayTemporal: { ndcJitter: [0, 0], writeVelocity: true },
  }
  const run = () => {
    events.length = 0
    frame.encoder = standIn()
    frame.encoder.copyTextureToTexture = () => events.push(frame.encoder.passes.some(p => !p.ended) ? 'copy-in-pass' : 'snapshot')
    return renderer.draw(frame)
  }
  check(run().deferredFroxelSkyWeight === null && events.join() === 'prepare,refresh,fog,fogged,plugins',
    'native zero-jitter TSR fogs the scene before wires on a volume refresh')
  const late = frame.encoder.passes.at(-1)
  check(renderer.overlayPasses.passes === 1 && frame.encoder.passes.length === 2 && late.depth.readOnly
    && late.colors.map(c => c.view).join() === 'colour,velocity' && late.colors.every(c => c.loadOp === 'load')
    && late.viewport.join() === '0,0,640,360,0,1' && late.scissor.join() === '0,0,640,360',
    'wire-only fog frame skips empty early pass and loads both targets at active size with read-only depth')
  frame.taaReset = false
  check(run().fogCarried && events.join() === 'prepare,fog,fogged,plugins',
    'carried volume still composites before wires without another refresh')
  frame.catenaryWanted = false
  check(run().deferredFroxelSkyWeight === 1, 'wire-free native TSR can still defer fog')
  frame.catenaryWanted = true
  frame.froxelFogActive = false
  run()
  check(events.join() === 'prepare,inline,plugins' && frame.encoder.passes.length === 1, 'dry wires stay in the shared overlay')
  // Board screens write scene depth. The letter halos and neighbouring plugins keep their late slots.
  const boards = readFileSync(new URL('../../../engine/page/boards.ts', import.meta.url), 'utf8')
  check(/const drawScreens: Pass =.*?drawn\.draw\(/s.test(boards) && boards.match(/drawn\.draw\(/g)?.length === 1
    && /o\.passes\.add\('signs',.*?glow\.draw\(.*?world: drawScreens/s.test(boards),
    'the signs plugin opts its single screen draw into the world phase and keeps halos late')
  pluginDraws.add('signs', () => events.push('halo'), {
    world: (encoder, to) => events.push(encoder === frame.encoder && to === frame.to ? 'screens' : 'wrong-target'),
  })
  pluginDraws.add('last', () => events.push('last'))
  events.length = 0
  pluginDraws.draw(frame.encoder, frame.to, frame.view, frame.seconds)
  check(events.join() === 'plugins,screens,halo,last', 'landing draws both parts once in the original plugin slot')
  frame.catenaryWanted = false
  run()
  check(events.join() === 'plugins,screens,halo,last' && !frame.encoder.passes.length,
    'dry signs without pieces preserve plugin order and need no extra overlay pass')
  frame.froxelFogActive = true
  volume = null
  run()
  check(events.join() === 'plugins,screens,halo,last', 'while the fog pass loads, screens and halos still draw together')
  volume = fog
  const prepareApply = fog.prepareApply
  fog.prepareApply = (encoder, params) => { events.push(params.depth === frame.to.depth ? 'depth' : 'wrong-depth'); return true }
  frame.taaReset = true
  frame.jitter = [0.375, 0.05556]
  check(run().froxelFogRan && events.join() === 'screens,refresh,depth,fog,plugins,halo,last' && frame.encoder.passes.length === 1,
    'without pieces or wires, screens draw once before fresh fog reads depth')
  frame.taaReset = false
  check(run().fogCarried && events.join() === 'screens,depth,fog,plugins,halo,last',
    'carried fog still reads the current screens before compositing')
  frame.jitter = [0, 0]
  check(run().deferredFroxelSkyWeight === 1 && events.join() === 'screens,refresh,plugins,halo,last',
    'native TSR keeps one screen draw and leaves the fog composite deferred')
  frame.podiumActive = frame.taaReset = true
  run()
  check(events.join() === 'refresh', 'the podium skips both plugin phases')
  frame.podiumActive = false
  frame.catenaryWanted = true
  // Use the real instance tally and batch selection, including a second model with the same instance index.
  const { createColorPass } = await import('../../../engine/page/sculpted-car-runtime/draw.ts')
  const slots = []
  const carFrame = { worldGroup: {}, velocityFlag: 1 }
  const color = createColorPass({ slots, frame: carFrame, damageBridge: {} }, { glass1React: {}, glass0: {} }, {})
  const car = (key, group = 'settled') => ({
    ordered: [{ car: { key } }], [`${group}Count`]: 1, [`${group}Ranges`]: [{ first: 0, count: 1 }],
    instCrashViews: [], instPrevCrashViews: [], damagedDrawsNow: 0,
    tiers: [{ model: { vertex: key }, batches: [{ glass: true, group: {}, count: 3 }] }],
    instPartMask: [0xffffffff], instShatteredGlass: [0], instShatteredPanes: [0], detachedWheelRange: { count: 0 },
    drawsNow: 0, solidDrawsNow: 0, trianglesNow: 0,
  })
  alive.inside = true
  alive.riding = { id: 77 }
  slots.push(car(-42), car(77))
  pieces = {
    hasGlass: true, list: () => [], prepare: () => true, stats: () => ({}), dispatchCull() {}, record() {},
    recordGlass(pass) { events.push(pass.rec.depth.loadOp === 'load' ? 'voxel' : 'wrong-depth') },
  }
  frame.activeProbe = null // A probe would suppress native TSR's post-resolve fog path.
  setHuskStreet({
    hasGlass: true, record() {}, ghosts() {}, glassReactiveReady: () => true,
    prepare(input) {
      carFrame.velocityFlag = Number(input.writeVelocity)
      if (input.glassSplit) input.glassSplit.hasCockpit = input.glassSplit.hasOther = false
      for (const slot of slots) color.tallyDraws(slot, input.glassSplit)
      return true
    },
    recordGlass(pass, reactive, filter) {
      let key
      color.draw({
        setPipeline() {}, setBindGroup() {}, setIndexBuffer() {},
        setVertexBuffer(_, vertex) { key = vertex },
        drawIndexed() { events.push(reactive ? String(key) : `plain(${key})`) },
      }, 'glass', reactive, filter)
    },
  })
  try {
    check(run().glassWroteReactive && events.join() === 'prepare,snapshot,-42,voxel,screens,refresh,depth,fog,fogged,snapshot,77,plugins,halo,last',
      'fog sees screens before the wire and cockpit snapshot, while halos and other plugins follow the cockpit')
    pluginDraws.remove('signs')
    pluginDraws.remove('last')
    // Open the actual ad pass on the stand-in device. Each screen draw reads faced() once,
    // even with no pictures loaded, so we can trace its slot without spawning boards.
    const { adBoardsFeature } = await import('../places/sf/features/ad-boards.ts')
    try {
      adBoardsFeature.init({
        device, format: frame.to.format, passes: pluginDraws, media: null,
        day: () => 1, dull: () => 0, faced() { events.push('ads'); return null },
      })
      await new Promise(resolve => setImmediate(resolve)) // Let the stub pipelines resolve and register the pass.
      frame.froxelFogActive = false
      run()
      check(events.join() === 'prepare,inline,snapshot,-42,77,voxel,plugins,ads',
        'dry ad screens draw once in their original plugin slot')
      frame.froxelFogActive = true
      check(run().froxelFogRan && events.join() === 'prepare,snapshot,-42,voxel,ads,refresh,depth,fog,fogged,snapshot,77,plugins',
        'ad screens draw once before fog reads depth and the cockpit takes its snapshot')
    } finally { adBoardsFeature.destroy() }
    fog.prepareApply = prepareApply
    frame.froxelFogActive = false
    check(run().glassWroteReactive && events.join() === 'prepare,inline,snapshot,-42,77,voxel,plugins',
      'dry cockpit keeps all glass on the early path with one snapshot')
    frame.froxelFogActive = frame.taaReset = true
    const fresh = run()
    const pane = frame.encoder.passes.at(-1)
    check(fresh.glassWroteReactive && events.join() === 'prepare,snapshot,-42,voxel,refresh,fog,fogged,snapshot,77,plugins',
      'only the occupied car refracts the fogged wire, with street and voxel glass before fog')
    check(frame.encoder.passes.some(p => p.colors[2]?.loadOp === 'clear')
      && frame.encoder.passes.some(p => p.colors[1]?.view === 'reactive' && p.colors[1].loadOp === 'load')
      && pane.depth.readOnly && pane.colors[2]?.view === 'reactive' && pane.colors[2].loadOp === 'load',
      'early glass initializes the reactive mask, fog and the cockpit preserve it')
    check(frame.encoder.passes.filter(p => p.label.startsWith('overlay-tbdr')).length === 3
      && renderer.overlayPasses.passes === 5, 'one early snapshot pass writes glass and reactivity before the voxel tail')
    frame.taaReset = false
    check(run().fogCarried && events.join() === 'prepare,snapshot,-42,voxel,fog,fogged,snapshot,77,plugins',
      'carried fog keeps both snapshots and the same vehicle split')
    const checkUnwired = (what, expected, carried = false) => {
      const result = run(), last = frame.encoder.passes.at(-1)
      check(!result.lastCatenaryActive && result.deferredFroxelSkyWeight === null && result.fogCarried === carried
        && events.join() === expected && last.label === 'cockpit-glass' && last.depth.readOnly
        && last.colors.map(c => c.view).join() === 'colour,velocity,reactive' && last.colors.every(c => c.loadOp === 'load')
        && frame.encoder.passes.every(p => p.ended && p.label !== 'post-froxel-wires'), what)
    }
    wires.count = 0
    frame.taaReset = true
    const mixed = 'snapshot,-42,voxel,refresh,fog,snapshot,77,plugins'
    checkUnwired('zero spans keep the cockpit after fresh fog at native resolution', mixed)
    frame.taaReset = false
    checkUnwired('zero spans keep the cockpit after carried fog', 'snapshot,-42,voxel,fog,snapshot,77,plugins', true)
    frame.taaReset = true
    wires.count = 1
    frame.catenaryWanted = false
    checkUnwired('disabling wires preserves the same native cockpit snapshots', mixed)
    frame.jitter = [0.125, 0.25]
    checkUnwired('jittered TSR also fogs the street before the cockpit', mixed)
    frame.jitter = [0, 0]
    slots.shift()
    checkUnwired('cockpit alone needs only the late snapshot without wires', 'voxel,refresh,fog,snapshot,77,plugins')
    alive.inside = false
    check(run().deferredFroxelSkyWeight === 1 && events.join() === 'snapshot,77,voxel,refresh,plugins',
      'wire-free chase view still defers fog after native TSR')
    alive.inside = true
    slots[0] = car(-42)
    check(run().deferredFroxelSkyWeight === 1 && events.join() === 'snapshot,-42,voxel,refresh,plugins',
      'missing occupied glass leaves native deferral intact without wires')
    slots.push(car(77))
    frame.catenaryWanted = true
    alive.inside = false
    check(run().glassWroteReactive && events.join() === 'prepare,snapshot,-42,77,voxel,refresh,fog,fogged,plugins',
      'chase view keeps the ridden car early')
    alive.inside = true
    for (const group of ['damagedSettled', 'fading', 'damagedFading']) {
      slots[0] = car(-42, group)
      slots[1] = car(77, group)
      check(run().glassWroteReactive && events.join() === 'prepare,snapshot,-42,voxel,refresh,fog,fogged,snapshot,77,plugins',
        `${group} batches use the same cockpit filter across both model slots`)
    }
    // A shattered pane contributes no draw. Mirror and ceramic border geometry can survive in the glass batch.
    const batch = slots[1].tiers[0].batches[0]
    batch.partRanges = [{ first: 0, count: 3, partId: 0, paneId: 1 }]
    slots[1].instShatteredPanes[0] = 1 << 1
    check(run().glassWroteReactive && events.join() === 'prepare,snapshot,-42,voxel,refresh,fog,fogged,plugins',
      'fully shattered cockpit skips the late snapshot')
    batch.partRanges.push({ first: 3, count: 3, partId: 0, paneId: 0 })
    batch.count = 6
    check(run().glassWroteReactive && events.join() === 'prepare,snapshot,-42,voxel,refresh,fog,fogged,snapshot,77,plugins',
      'surviving mirror or frit stays with the cockpit even when the pane is shattered')
    slots.pop()
    check(run().glassWroteReactive && events.join() === 'prepare,snapshot,-42,voxel,refresh,fog,fogged,plugins',
      'no late snapshot without visible occupied glass')
    slots[0] = car(77)
    check(!run().glassWroteReactive && events.join() === 'prepare,voxel,refresh,fog,fogged,snapshot,77,plugins',
      'cockpit alone skips the early snapshot and lets fog initialize reactivity')
    slots.push(car(-42))
    off.add('glassRefraction')
    check(run().glassWroteReactive && events.join() === 'prepare,-42,voxel,refresh,fog,fogged,77,plugins'
      && frame.encoder.passes.at(-1).colors[2]?.loadOp === 'load',
      'a reactive cockpit needs a separate pass even without a snapshot')
    frame.taaActive = frame.upscaleActive = frame.overlayTemporal.writeVelocity = false
    check(!run().glassWroteReactive && events.join() === 'prepare,plain(-42),voxel,refresh,fog,fogged,plain(77),plugins'
      && frame.encoder.passes.at(-1).label === 'post-froxel-wires' && renderer.overlayPasses.passes === 2,
      'without refraction or TAA, the cockpit shares the wire pass and neither group copies')
    wires.count = 0
    check(!run().glassWroteReactive && events.join() === 'plain(-42),voxel,refresh,fog,plain(77),plugins'
      && frame.encoder.passes.at(-1).label === 'cockpit-glass' && renderer.overlayPasses.passes === 2,
      'without wires, refraction or TAA, only the cockpit needs a late pass')
    off.delete('glassRefraction')
    check(!run().glassWroteReactive && events.join() === 'snapshot,plain(-42),voxel,refresh,fog,snapshot,plain(77),plugins'
      && frame.encoder.passes.at(-1).colors.length === 1,
      'without wires or TAA, the cockpit still refracts the fogged scene')
    wires.count = 1
  } finally {
    setHuskStreet(null)
  }
  run()
  check(events.join() === 'prepare,voxel,refresh,fog,fogged,plugins' && frame.encoder.passes.at(-1).colors.length === 1
    && frame.encoder.passes.at(-1).depth.readOnly && renderer.overlayPasses.passes === 2,
    'voxel glass stays early without TAA, leaving wire depth read-only')

  // Whom the smoke plume is thinned for (#3196), as its own draw is told. Only Ultra draws it.
  const { film } = await import('../places/sf/main/film.ts')
  frame.qualityTier = 'ultra'
  frame.drawPeople = true
  alive.riding = null
  folk = { hideOwn: false, hasSkinned: false, record() {}, ghosts() {} }
  let told = [], active = true
  plume = { get active() { return active }, setEnabled() {}, step() {}, record(_, params) { told.push(params.runner) } }
  // (Not at the origin, where a distance that forgets the eye would read the same.)
  const eye = frame.view.eye = [7, 5, -9], feet = [eye[0] + 18, eye[1] - 24, eye[2] - 36]
  const me = { view: 'behind', scoped: false, visible: true, carEntryPose: null, chest: null, figure: { at: feet } }
  const smoke = () => { told = []; run(); return told[0] }
  const is = (want, what) => { const got = smoke(); check(Math.abs(got - want) < 0.001, `${what} (${got?.toFixed(2)} for ${want.toFixed(2)})`) }
  hooks.me = undefined
  is(0, 'smoke with nobody in the world is told 0')
  hooks.me = me
  // (18 to the side, 12 down and 36 ahead: each of the three counts.)
  const far = Math.hypot(18, 12, 36)
  is(far, 'on foot with the eye behind, smoke is told the cells from the eye to the chest, off to a side and lower')
  me.chest = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 1, feet[0] + 2, feet[1] + 6, feet[2] - 5])
  is(Math.hypot(20, 18, 41), 'to the chest as it is drawn, bent over, where there is one')
  me.chest.set([feet[0] + 300, feet[1], feet[2]], 9)
  is(far, 'not to one left where the body was')
  me.chest = null
  me.figure.at = [eye[0] + 9, eye[1] - 20, eye[2] - 12]
  is(17, 'an eye pushed in close is followed at once')
  me.figure.at = feet
  const not = (what, set, unset) => { smoke(); set(); is(0, `0 in the first frame ${what}`); unset(); is(far, '  and the whole distance in the first one after') }
  not('in first person', () => { me.view = 'head' }, () => { me.view = 'behind' })
  not('through a scope', () => { me.scoped = true }, () => { me.scoped = false })
  not('riding', () => { alive.riding = { id: 77 } }, () => { alive.riding = null })
  not('getting into a car', () => { me.carEntryPose = {} }, () => { me.carEntryPose = null })
  not('of free flight, or with the eye too near the body to draw it', () => { me.visible = false }, () => { me.visible = true })
  not('a film camera has', () => { film.lens = { p: [10, 1, 0], yaw: 0, pitch: 0, fov: 50 } }, () => { film.lens = null })
  not('a garage or the intro has the camera', () => { shot = {} }, () => { shot = null })
  not('with people off', () => { frame.drawPeople = false }, () => { frame.drawPeople = true })
  not('with their own body hidden', () => { folk.hideOwn = true }, () => { folk.hideOwn = false })
  // Nothing is kept over the frames that draw no plume: the next blast is told what is so then.
  const quiet = () => { active = false; for (let i = 0; i < 600; i++) run(); active = true }
  smoke()
  quiet()
  alive.riding = { id: 77 }
  is(0, 'ten seconds without a plume, then one seen from a car: 0')
  for (let i = 0; i < 60; i++) run()
  quiet()
  alive.riding = null
  is(far, 'ten more, then one on foot: the whole distance')
  // The real plume puts that number where its shader reads it (`viewSize.w`), and 0 for who leaves it out.
  const { createGpuSmokeGrid } = await import('../../../engine/page/smoke-grid.ts')
  Object.assign(GPUBufferUsage, { STORAGE: 128, COPY_SRC: 4 }); Object.assign(GPUTextureUsage, { COPY_SRC: 1 })
  let sent = null
  const grid = await createGpuSmokeGrid({
    ...device, createBindGroup: () => ({}), createBuffer: (d) => ({ label: d.label, destroy() {} }),
    queue: { ...device.queue, writeBuffer(to, _, data) { if (to.label === 'gpu-smoke-rend-u') sent = new Float32Array(data.slice(0)) } },
  }, { colorFormat: 'rgba16float' })
  grid.addBlastPlume(0, 0, -50, 20)
  const upload = (more) => { sent = null; grid.record({ setPipeline() {}, setBindGroup() {}, draw() {} }, { view: { ...frame.view, up: [0, 1, 0] }, size: [640, 360], depthView: {}, time: 0, sunDir: [0, 1, 0], day: 1, ...more }); return sent && [sent[28], sent[29], sent[31]].join() }
  const given = upload({ runner: 47 }), left = upload({})
  check(given === '640,360,47' && left === '640,360,0', `the plume's own upload carries it beside the picture's size (${given}; ${left} where it is left out)`)
  plume = null
  renderer.destroy()
}

console.log('a frame through the stand-in')
{
  // The overlay block's calls, in source order, made on a stand-in: `pass` and `tail` as frame-overlays.ts makes them.
  const op = createOverlayPass(), enc = standIn()
  const pass = op.begin(enc, 'colour', 'velocity', 'depth', [640, 360])
  let tail = pass, split = false
  const calls = [...onPass, ...onTail].sort((x, y) => x.at - y.at)
  for (const c of calls) {
    const target = onTail.includes(c) ? (split ? tail : (split = true, tail = op.tail(enc, pass, [640, 360], false))) : pass
    if (c.call === 'debris.record') target.drawIndirect(); else target.draw(c.call)
  }
  tail.end()
  const carsPass = enc.passes.find((p) => p.draws.some((d) => /falling\.record$|husk\.record$/.test(d)))
  check(carsPass && !carsPass.draws.includes('indirect'), `the pass that draws the pieces and cars holds no indirect draw (${carsPass?.label}: ${carsPass?.draws.length} draws)`)
  check(enc.passes.some((p) => p.draws.includes('indirect') && p.label === 'overlay-tbdr-crumbs'), 'the indirect draw is in overlay-tbdr-crumbs')
}

console.log('fixed-cost overlay & shader guards (#957, #1155, #1181, #1182)')
{
  const loopSrc = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
  const piecesSrc = readSource(new URL('../../../engine/page/pieces.ts', import.meta.url), 'utf8')
  const screensSrc = readFileSync(new URL('../../../engine/page/screens.ts', import.meta.url), 'utf8')
  const farSrc = readFileSync(new URL('../../../engine/page/far.ts', import.meta.url), 'utf8')
  const envProbeSrc = readFileSync(new URL('../../../engine/page/env-probe.ts', import.meta.url), 'utf8')
  const glowSrc = readSource(new URL('../../../engine/page/glow.ts', import.meta.url), 'utf8')
  const marchSrc = readSource(new URL('../../../engine/page/march.ts', import.meta.url), 'utf8')
  const marchShadeSrc = readSource(new URL('../../../engine/page/march-shade.ts', import.meta.url), 'utf8')
  const sceneSrc = readFileSync(new URL('../places/sf/main/frame-scene.ts', import.meta.url), 'utf8')
  const gtaoSrc = readFileSync(new URL('../../../engine/page/gtao.ts', import.meta.url), 'utf8')
  const streetSrc = readFileSync(new URL('../../../kits/open-world/street/types.ts', import.meta.url), 'utf8')
  const livingSrc = readFileSync(new URL('../../../kits/vehicles/living/controller.ts', import.meta.url), 'utf8')
  check(/overlayAuxNeeded\s*=\s*Boolean\(isLookCompositeActive\(glowLook\)\s*\|\|\s*isDofActive\(glowLook\)\)/.test(loopSrc) && /const runOverlayAux = taaActive && overlayAuxNeeded/.test(src), 'overlay surfaceAux passes are gated on active look composite or DoF (skipped in normal play)')
  check(!/label:\s*'overlay-voxel-glass'/.test(src), 'voxel glass merges into the overlay tail rather than a pass of its own (#1155)')
  check(/getCarplayUnit\(\)\?\.record\(pass,/.test(src) && /anyInView/.test(screensSrc), 'CarPlay records inline inside overlay-tbdr and screens.ts frustum-culls before opening a pass')
  check(/override GHOST: bool = false;/.test(piecesSrc) && /override SOLID_CULL: bool = true;/.test(piecesSrc) && /constants:\s*\{\s*GHOST:\s*1\s*\}/.test(piecesSrc) && /constants:\s*\{\s*SOLID_CULL:\s*0\s*\}/.test(piecesSrc), 'pieces.ts specializes GHOST discard out of normal solid pipelines and early-rejects rigid back-facing solid quads')
  const farVs = farSrc.slice(farSrc.indexOf('fn farVertex('), farSrc.indexOf('@vertex fn vs('))
  check(farVs.length > 0 && !/\bpow\s*\(/.test(farVs) && /dot\(n, baseWorld\) >= 0\.0/.test(farVs), 'far.ts farVertex avoids per-vertex pow() and rejects back-facing quads before projection')
  const fsOpaqueIdx = farSrc.indexOf('@fragment fn fsOpaque(')
  const fsOpaqueEnd = farSrc.indexOf('@fragment fn fsOpaqueVel(', fsOpaqueIdx)
  const fsOpaqueBody = fsOpaqueIdx > 0 && fsOpaqueEnd > fsOpaqueIdx ? farSrc.slice(fsOpaqueIdx, fsOpaqueEnd) : ''
  const fsBoundaryColorIdx = farSrc.indexOf('@fragment fn fs(')
  const fsBoundaryColorEnd = farSrc.indexOf('@fragment fn fsVel(', fsBoundaryColorIdx)
  const fsBoundaryColorBody = fsBoundaryColorIdx > 0 && fsBoundaryColorEnd > fsBoundaryColorIdx ? farSrc.slice(fsBoundaryColorIdx, fsBoundaryColorEnd) : ''
  check(
    /@fragment fn fsSeed\(/.test(farSrc)
    && /@fragment fn fsBoundaryDepth\(/.test(farSrc)
    && fsOpaqueBody.length > 0
    && !/\bdiscard\b/.test(fsOpaqueBody)
    && !/textureLoad\s*\(\s*marched/.test(fsOpaqueBody)
    && fsBoundaryColorBody.length > 0
    && !/\bdiscard\b/.test(fsBoundaryColorBody)
    && /draws\.issueOpaque\(/.test(farSrc)
    && !/march-patch-vel/.test(marchSrc)
    && !/patchVelocity/.test(sceneSrc),
    'far.ts restores Early-Z/HSR (depth-only boundary prepass + zero-discard equal colour pass + fsOpaque) and folds velocity without march-patch-vel (#1181)',
  )
  const pfBody = envProbeSrc.slice(envProbeSrc.indexOf('prefilterMips(encoder'), envProbeSrc.indexOf('invalidate() {'))
  check(
    !/scratchTexture/.test(envProbeSrc)
    && !/copyTextureToTexture/.test(envProbeSrc)
    && (pfBody.match(/beginComputePass/g)?.length ?? 0) === 1
    && /envProbePrefilterFaces\(/.test(pfBody),
    'env-probe.ts prefilters mips in 1 compute pass, 0 copies, with rolling single-face updates for mips >= 32px (#1182)',
  )
  check(
    /override RCAS: bool = false;/.test(glowSrc)
    && /override RAIN: bool = false;/.test(glowSrc)
    && !/const RAIN = \/\* wgsl \*\//.test(glowSrc)
    && /glowRcasSharp/.test(loopSrc),
    'glow.ts folds RCAS and rain into the final display composite behind WGSL overrides (#1182)',
  )
  check(
    /override USE_VOL_CLOUDS: bool = false;/.test(marchShadeSrc)
    && /compositeVolumetricCloudsSky\(/.test(marchShadeSrc)
    && !/volClouds\.compositeSky\(/.test(sceneSrc),
    'volumetric clouds composite folds into march-shade.ts sky-miss branch behind USE_VOL_CLOUDS (#1182)',
  )
  const fxSrc = readFileSync(new URL('../places/sf/main/frame-post-fx.ts', import.meta.url), 'utf8')
  const froxelSrc = readFileSync(new URL('../places/sf/main/frame-froxel.ts', import.meta.url), 'utf8')
  check(
    /name:\s*'post-puffs'/.test(fxSrc) && /name:\s*'post-combat'/.test(fxSrc) && /name:\s*'post-froxel'/.test(fxSrc) && /overlayGraph\.execute\(encoder\)/.test(fxSrc)
    && /smoke\.prepare\(/.test(fxSrc)
    && /combat\.prepare\(/.test(fxSrc)
    && /froxelFog\.prepareApply\(/.test(froxelSrc)
    && /postFx\.record\(frameInput, resultScratch\)/.test(src),
    'the post-overlay stage merges puffs, combat-tools, and froxel-fog into one post-overlays-color pass (#1182, #1495)',
  )
  // A renderer that prepared nobody still holds the people of the last frame that drew some, and would name them.
  check(
    /bodyCount = frameInput\.drawPeople \?[^\n]*selfLit/.test(fxSrc),
    'the contact shadows leave a body alone only in a frame that draws people (#2498)',
  )
  check(
    /carReflInputScratch\.cull = !off\.has\(CAR_REFL_CULL\)/.test(fxSrc),
    "carReflCull in engine.off reaches the car reflections pass, for the frame ledger's paired A/B (#2646)",
  )
  check(
    fxSrc.indexOf('smoke.prepare(') > 0 && fxSrc.indexOf('smoke.prepare(') < fxSrc.indexOf('froxel.prepare('),
    "smoke's solid flames write depth before froxel fog looks for depth edges (#1182)",
  )
  const looksSrc = readFileSync(new URL('../../../engine/page/looks.ts', import.meta.url), 'utf8')
  check(
    !/textureSampleLevel\(spread,[^;]*\bsrcLo\b/.test(looksSrc),
    "looks.ts clamps the bloom picture by its own lower bound, not the scene's half texel",
  )
  check(
    !/['"]march-vis-depth['"]/.test(marchSrc)
    && /visInput:\s*true/.test(marchSrc)
    && /vis1Tex:\s*texture_2d<f32>/.test(gtaoSrc)
    && /vis0Tex:\s*texture_2d<u32>/.test(gtaoSrc),
    'march.ts eliminates march-vis-depth and dispatches vis-direct compute GTAO (#1182)',
  )
  check(
    /export const CAR_DRAWN = DEVICE === 'phone' \? 1400 : 1600/.test(streetSrc)
    && /const LIVING_FINE_OUT_SQ = 620 \* 620/.test(livingSrc)
    && /const ang = rad \/ \(depthAlong \* tanHalf\)/.test(piecesSrc),
    'street cars draw to 160 m (140 m on a phone), distant living vehicles fall back to coarse body past 60 m with hysteresis, and pieces.ts angular-culls tiny distant pieces (#957)',
  )
}

console.log('zero-copy car glass (#1155)')
{
  // See-through car glass drew in two passes of its own, each after a full-screen copy of the scene, and per skin in
  // podium reflections and probes. It now blends at the tail of the overlay pass.
  const pipelinesSrc = ['pipelines', 'pipeline-warmup', 'pipeline-prewarm'].map((n) => readFileSync(new URL(`../places/sf/main/${n}.ts`, import.meta.url), 'utf8')).join('\n')
  const beginPasses = [...src.matchAll(/beginRenderPass\(\s*(\w+)/g)].map((m) => m[1])
  check(!/label:\s*'hero-glass'/.test(src) && !beginPasses.some((d) => /glass/i.test(d)), `no render pass of the glass's own (passes begun: ${beginPasses.join(', ')})`)
  check(!/heroSceneCopy|hero-behind-glass/.test(src + pipelinesSrc) && !/copyTextureToTexture/.test(src), 'no full-screen copy of the scene for the glass')
  const glassAt = onTail.find((c) => c.call === 'husk.recordGlass')?.at ?? -1
  check(glassAt > 0 && glassAt > Math.max(...onTail.filter((c) => !/recordGlass/.test(c.call)).map((c) => c.at)), 'the street\'s car glass draws on the overlay tail, after every opaque draw')
}

console.log('vehicle glass refraction copy split (#2181)')
{
  const op = createOverlayPass(), enc = standIn()
  const p = op.begin(enc, 'colour', 'velocity', 'depth', [1280, 720])
  p.draw('husk-opaque')
  const g = op.glass(enc, p, [1280, 720], () => { enc.order.push('copy scene-color') })
  g.draw('husk-glass')
  g.end()
  const [, glassPass] = enc.passes
  check(
    enc.order.join(' > ') === 'begin overlay-tbdr > end overlay-tbdr > copy scene-color > begin overlay-tbdr-glass > end overlay-tbdr-glass',
    `overlayPass.glass ends opaque pass, runs copy callback outside render pass, and opens overlay-tbdr-glass (${enc.order.join(' > ')})`,
  )
  check(
    glassPass && JSON.stringify(glassPass.colors.map((c) => c.view)) === JSON.stringify(['colour', 'velocity'])
    && glassPass.colors.every((c) => c.loadOp === 'load') && glassPass.depth.loadOp === 'load' && glassPass.depth.view === 'depth'
    && JSON.stringify(glassPass.viewport) === '[0,0,1280,720,0,1]' && JSON.stringify(glassPass.scissor) === '[0,0,1280,720]',
    'overlay-tbdr-glass loads colour, velocity, and depth with the active viewport/scissor',
  )
  const opaqueAt = src.indexOf('if (drawHusk && husk) husk.record(pass)')
  const copySplitAt = src.indexOf('overlayPass.glass(encoder, tail, to.size')
  const glassAt = src.indexOf('husk.recordGlass(tail')
  check(opaqueAt > 0 && copySplitAt > opaqueAt && glassAt > copySplitAt, 'frame-overlays.ts schedules opaque -> overlayPass.glass copy -> husk.recordGlass in order')
  // Inline reactive attachment on overlay-tbdr-glass when TAA + sculpted glass are active (zero extra pass).
  {
    const opR = createOverlayPass(), encR = standIn()
    const pR = opR.begin(encR, 'colour', 'velocity', 'depth', [1280, 720])
    opR.setGlassReactive('reactive')
    const gR = opR.glass(encR, pR, [1280, 720], () => { encR.order.push('copy scene-color') })
    gR.draw('husk-glass-react')
    gR.end()
    const [, glassReactPass] = encR.passes
    check(
      glassReactPass && JSON.stringify(glassReactPass.colors.map((c) => c.view)) === JSON.stringify(['colour', 'velocity', 'reactive'])
      && glassReactPass.colors[0].loadOp === 'load' && glassReactPass.colors[1].loadOp === 'load' && glassReactPass.colors[2].loadOp === 'clear',
      'overlay-tbdr-glass attaches cleared reactive mask inline for sculpted car glass with zero extra pass',
    )
  }
  const ghostsAt = src.indexOf('drawGhosts(pass, ghosts)')
  check(['husk.record(pass)', 'furnishing?.record(pass)', 'folk.record(pass)', 'catenaryWires.record(pass)', 'clothBanners.record(pass)', 'husk.ghosts(ghosts)', 'folk.ghosts(ghosts)'].every((c) => src.indexOf(c) > 0 && src.indexOf(c) < ghostsAt) && ghostsAt < copySplitAt,
    'people in passive mode and their cars are blended after all that is solid, and before the glass (#2447)')
  check(
    /isVehicleGlassRefractionEnabled\(qualityTier, off\)/.test(src)
    && /sceneColorCopy\.prepare\(to\.size\[0\], to\.size\[1\], to\.format, wantSceneColorCopy, to\.allocSize\)/.test(src)
    && /huskWorldScratch\.sceneColorTex = sceneColorSnap\.view/.test(src)
    && /huskWorldScratch\.sceneColorSampler = sceneColorSnap\.sampler/.test(src)
    && /huskWorldScratch\.sceneColorEnabled = sceneColorSnap\.enabled/.test(src)
    && /huskWorldScratch\.sceneColorUvScale = sceneColorSnap\.uvScale/.test(src)
    && /huskWorldScratch\.sceneColorUvClamp = sceneColorSnap\.uvClamp/.test(src)
    && /overlayPass\.glass\(encoder, tail, to\.size, runSceneColorCopy\)/.test(src)
    && /sceneColorCopy\.destroy\(\)/.test(src),
    'frame-overlays.ts tier-gates sceneColorCopy on to.allocSize, exposes HuskWorld bindings with zero-alloc callback, and destroys on teardown',
  )
}

console.log('vehicle contact shade handover & exact world_los sky-cover wiring')
{
  const opticsSrc = readFileSync(new URL('../places/sf/main/frame-optics.ts', import.meta.url), 'utf8')
  const overlayWiringSrc = readFileSync(new URL('../places/sf/main/overlay-wiring.ts', import.meta.url), 'utf8')
  check(
    /scratch\.dynShadowRan = sceneOut\.dynShadowRan/.test(opticsSrc)
    && /shade\.prepare\([^\n]*, dynShadowRan, shadeEditSeq, shadeRoadEpoch\)/.test(src),
    'the game passes dynShadowRan, editCount, and bay_road_epoch to shade.prepare',
  )
  check(
    !/\(ph\.alive\.things\.length > 0 \|\| ph\.alive\.chunks\(\)\.length > 0\)[\s\S]{0,60}shade\.prepare/.test(src)
    && /shadeList\.length > 0 && shade\.prepare\(/.test(src),
    'frame-overlays.ts draw gate allows parked-only streets with 0 living things and 0 chunks',
  )
  check(
    overlayWiringSrc.includes('shell.core.world_los') && !overlayWiringSrc.includes('createCoarseSkyLos'),
    'SF overlay-wiring uses exact core.world_los with no coarse stepper',
  )

  // Behavioral zero-doubling parked↔landing↔living↔parked transition test using REAL `createModelsRender.meshShades()`:
  const { createModelsRender } = await import('../../../kits/open-world/street/models-render.ts')
  const { VehicleTable } = await import('../../../kits/open-world/street/vehicles.ts')
  const vehicles = new VehicleTable()
  const aliveThings = []
  const livePoses = new Map()
  const aliveMock = {
    things: aliveThings,
    riding: null,
    where: (t) => livePoses.get(t) ?? null,
    pieces: () => ({ body: null, worn: [] }),
  }
  const model = {
    id: 'hoshi_wrt',
    kind: 'car',
    size: [44, 14, 19],
    front: 0,
    long: 44,
    wide: 19,
    variants: [],
    motor: {
      front: 0, steer: 0.55, top: 200,
      feet: [
        { at: [8, 3.2, 1.4], reach: 6 },
        { at: [8, 3.2, 17.6], reach: 6 },
        { at: [36, 3.2, 1.4], reach: 6 },
        { at: [36, 3.2, 17.6], reach: 6 },
      ],
    },
  }
  const streetCar = {
    id: 42, seed: 7, kind: 'parked', model, paint: -1,
    x: 100, y: 12, z: 200, heading: 0.4, pitch: 0, roll: 0,
    piece: null, shown: 'mesh', drawnAs: 'full',
    lifecycle: { kind: 'parked' },
  }
  const mr = createModelsRender(
    {
      cars: new URL('https://example.invalid/cars/'),
      hour: () => 13,
      pieces: { add() { throw new Error('unexpected piece') }, detail: () => 0 },
      alive: aliveMock,
    },
    vehicles,
    { changedNear: () => false, hasLoadedGround: () => true, wheelAt: () => 12, roadAt: () => 12 },
    { getSimTime: () => 1, getPendingCars: () => [], getParkedCars: () => [streetCar], getTrafficCars: () => [], getLivingCars: () => [] },
  )
  mr.drawn.add(streetCar)
  const combinedShades = () => {
    const out = []
    for (const t of aliveThings) {
      const w = aliveMock.where(t)
      if (!w) continue
      out.push({ at: w.at, yaw: 0, half: [22, 9.5], high: 14, lift: 0, cacheKey: t.id })
    }
    for (const s of mr.meshShades()) out.push(s)
    return out
  }
  const sParked = combinedShades()
  check(sParked.length === 1 && sParked[0].cacheKey === -43 && sParked[0].wheels?.length === 4, 'real meshShades() emits 1 parked car shade with 4 real wheels (0 living things)')
  const thing = { id: 901, alive: true, size: [44, 14, 19] }
  streetCar.lifecycle = { kind: 'waking' }
  check(combinedShades().length === 1, 'real meshShades() keeps 1 shade during waking')
  streetCar.lifecycle = { kind: 'landing', thing }
  aliveThings.push(thing)
  const sLanding = combinedShades()
  check(sLanding.length === 1 && sLanding[0].cacheKey === -43, 'real meshShades() keeps 1 shade through landing before alive.where is live (no gap)')
  livePoses.set(thing, { at: [100, 19, 200], rot: [0, 0, 0, 1] })
  streetCar.lifecycle = { kind: 'living_idle', thing }
  const sLivingOverlap = combinedShades()
  check(sLivingOverlap.length === 1 && sLivingOverlap[0].cacheKey === 901, 'real meshShades() drops parked shade the instant alive.where is live (no doubling)')
  streetCar.lifecycle = { kind: 'driven', thing }
  check(combinedShades().length === 1 && combinedShades()[0].cacheKey === 901, 'real meshShades() stays deduplicated when driven')
  mr.drawn.delete(streetCar)
  check(combinedShades().length === 1, 'steady living car keeps 1 shade')
  aliveThings.length = 0; livePoses.delete(thing)
  streetCar.lifecycle = { kind: 'parked' }; streetCar.drawnAs = 'full'; mr.drawn.add(streetCar)
  const sBack = combinedShades()
  check(sBack.length === 1 && sBack[0].cacheKey === -43, 'real meshShades() restores parked shade cleanly on return to sleep')
  streetCar.drawnAs = 'none'
  check(mr.meshShades().length === 0, 'unloaded street car (drawnAs=none) emits 0 orphan shadows')
}

if (failures.length) { console.log(`\noverlay-pass: ${failures.length} failed`); process.exit(1) }
console.log('\noverlay-pass: ok')
