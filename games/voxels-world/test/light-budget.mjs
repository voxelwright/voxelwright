// The lighting budget's quality steps (page/light-budget.ts, #704) as the passes take them, in Node with no GPU.
//
// Each pass is made on a stub device that keeps what is written to its buffers, so these read the numbers that reach
// the GPU after every clamp: the GI cascades' stride and gather rays, the clustered lights staged and the per-cluster
// cap, and the froxel fog's lights. Each case fails on the code before #704: there `giHalfRate`'s stride of 16 was
// clamped to 8 (the step did nothing), and no step capped lights or turned ReSTIR or GI off.
//
//   node games/voxels-world/test/light-budget.mjs
import assert from 'node:assert/strict'

const bits = new Proxy({}, { get: (_, k) => (typeof k === 'string' ? 1 << (k.length % 16) : undefined) })
for (const n of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage', 'GPUMapMode', 'GPUColorWrite']) globalThis[n] = bits

/** A device on which anything can be made and every buffer write is kept, by the buffer's label. */
const writes = []
const stub = (label) => new Proxy(function () {}, {
  get(_, k) {
    if (k === 'then') return undefined
    if (k === Symbol.toPrimitive) return () => 0
    if (k === 'label') return label
    if (k === 'writeBuffer') {
      return (buf, _off, data, dOff = 0, size) => {
        const src = ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data
        const unit = ArrayBuffer.isView(data) ? data.BYTES_PER_ELEMENT : 1
        writes.push({ buf: buf.label ?? '', bytes: src.slice(dOff * unit, size !== undefined ? (dOff + size) * unit : undefined) })
      }
    }
    if (k === 'createBuffer' || k === 'createTexture') return (d) => stub(d?.label ?? String(k))
    if (k === 'createComputePipelineAsync' || k === 'createRenderPipelineAsync') return async () => stub('pipeline')
    if (k === 'limits') return new Proxy({}, { get: () => 1 << 28 })
    if (k === 'features') return { has: () => false }
    if (k === 'getCompilationInfo') return async () => ({ messages: [] })
    return stub(`${label}.${String(k)}`)
  },
  apply() { return stub(`${label}()`) },
})
const device = stub('device')
const encoder = device.createCommandEncoder()
const last = (re) => [...writes].reverse().find((w) => re.test(w.buf))

const { FULL_LIGHT_BUDGET, LEAN, lightBudgetFor, setLightBudget, giStride, lightImportance, orderByBands } = await import('../../../engine/page/light-budget.ts')
const none = { giFarLean: false, lightsBudget: false, restirOff: false, giOff: false }
let n = 0
const failed = []
const ok = async (what, fn) => {
  setLightBudget(FULL_LIGHT_BUDGET); writes.length = 0; n++
  try { await fn(); console.log(`ok ${n} ${what}`) } catch (e) { failed.push(what); console.log(`FAIL ${n} ${what}\n  ${e.message.split('\n').join('\n  ')}`) }
}

// ── GI: the stride and rays the cascades are written with ─────────────────────────────────────────────────────────
const { createVoxelGI } = await import('../../../engine/page/gi.ts')
const gi = await createVoxelGI(device, { maxSize: [64, 64] })
const src = { originCells: [0, 0, 0], voxelCells: 8, size: [64, 32, 64], albedoOpacity: stub('a'), emissiveSun: stub('e') }
/** Two injects (the first is a reset) and each cascade's stride and gather rays from the second. */
const inject = (stride) => {
  const input = { cameraPosCells: [0, 0, 0], cascadeSources: [src, src, src], sunDir: [0, 1, 0], sunIrradiance: [1, 1, 1], sky: { zenith: [1, 1, 1], horizon: [1, 1, 1] }, amortizeStride: stride, gatherRays: 6 }
  gi.inject(encoder, input)
  gi.inject(encoder, input)
  return [0, 1, 2].map((c) => {
    const w = last(new RegExp(`gi-inject-ubo-${c}$`))
    return { stride: (new Int32Array(w.bytes)[11] >> 8) & 0xff, rays: new Float32Array(w.bytes)[39] }
  })
}

await ok('giHalfRate: a stride of 16 reaches every cascade (it was clamped to 8, so the step did nothing)', () => {
  assert.deepEqual(inject(8).map((c) => c.stride), [8, 8, 8], 'unshed: 8 as before')
  assert.deepEqual(inject(16).map((c) => c.stride), [16, 16, 16])
})

await ok('giFarLean: the medium and coarse cascades re-traced 4 times less often, with 4 gather rays', () => {
  assert.deepEqual(inject(8).map((c) => c.rays), [6, 4, 4], 'unshed: 6 rays near, 4 far, as before')
  setLightBudget(lightBudgetFor({ ...none, giFarLean: true }))
  const lean = inject(8)
  assert.deepEqual(lean.map((c) => c.stride), [8, 32, 32])
  assert.deepEqual(lean.map((c) => c.rays), [4, 4, 4])
  assert.deepEqual(inject(16).map((c) => c.stride), [16, 64, 64], 'with giHalfRate too')
  assert.equal(giStride(1, 2), 1, 'a forced full update stays full')
})

// ── ReSTIR-DI and GI off: main.ts asks the budget whether each runs ───────────────────────────────────────────────
await ok('restirOff and giOff: the budget says ReSTIR and GI do not run, and main.ts asks it', async () => {
  assert.equal(FULL_LIGHT_BUDGET.restir && FULL_LIGHT_BUDGET.gi, true, 'unshed: both run')
  const r = lightBudgetFor({ ...none, restirOff: true }), g = lightBudgetFor({ ...none, giOff: true })
  assert.deepEqual([r.restir, r.gi, g.restir, g.gi], [false, true, true, false])
  const { readFileSync } = await import('node:fs')
  const frameScene = readFileSync(new URL('../places/sf/main/frame-scene.ts', import.meta.url), 'utf8')
  assert.match(frameScene, /const giActive = Boolean\([^\n]*giWanted && lit\.gi &&/, 'GI runs only while the budget lets it')
  assert.match(frameScene, /const restirActive = Boolean\([^\n]*&& lit\.restir &&/, 'ReSTIR runs only while the budget lets it')
  assert.match(frameScene, /marchExtraScratch\.skipGi = Boolean\(shedding\('giOff'\)/, 'giOff keeps the active shade key via skipGi')
  assert.match(frameScene, /marchExtraScratch\.skipRestir = Boolean\(shedding\('restirOff'\)/, 'restirOff keeps the active shade key via skipRestir')
})

// ── ReSTIR-DI by day: one parked car's lamps do not start it (#2591) ─────────────────────────────────────────────
await ok('in full daylight a few lamps leave ReSTIR off; dusk, a tunnel and a street of lamps start it', async () => {
  const { lampsWantRestir } = await import('../../../engine/page/light-budget.ts')
  assert.equal(lampsWantRestir(0, 0, 0, 0, true), false, 'no lamp, no pass')
  assert.equal(lampsWantRestir(4, 1, 1, 0, false), false, 'a car with its lamps on at noon')
  assert.equal(lampsWantRestir(4, 1, 1, 0, true), false, 'and it is let go when it was running')
  assert.equal(lampsWantRestir(4, 0.3, 0, 0, false), true, 'dusk')
  assert.equal(lampsWantRestir(4, 1, 1, 1, false), true, 'a tunnel by day')
  assert.equal(lampsWantRestir(80, 1, 1, 0, false), true, 'a street full of lamps by day')
  for (const n of [30, 36]) assert.equal(lampsWantRestir(n, 1, 1, 0, true) && !lampsWantRestir(n, 1, 1, 0, false), true, `${n} lamps keep last frame's answer`)
  const { readFileSync } = await import('node:fs')
  assert.match(readFileSync(new URL('../places/sf/main/frame-scene.ts', import.meta.url), 'utf8'), /const restirActive = Boolean\([^\n]*lampsWantRestir\(march\.localLights\.clusterCount, march\.day, march\.direct, march\.roofed, state\.lastRestirActive\)/, 'the frame asks it')
})

// ── Local lights: what the cluster stages, keeps a cluster and gives the fog ──────────────────────────────────────
const { createLocalLights, LIGHT_CAR } = await import('../../../engine/page/lights.ts')
const lights = createLocalLights(device)
await lights.initClustered()
const view = { eye: [0, 50, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
await ok('only wet, live mesh lamps supply heads, including a hill and a distant lamp with no nearby pool', () => {
  const light = createLocalLights(device)
  const draw = (positions, mesh, wet = 0.8) => {
    light.beginFrame(view, -10, 100, 30, 'high', 1, wet)
    light.addStreetLamps(positions, undefined, 1, mesh)
    light.finishFrame()
    return last(/^local lights$/).bytes
  }
  const lamp = [-25, 354.2, 900]
  const live = draw(lamp, true)
  assert.equal(new Uint32Array(live)[7], 1)
  const head = new Float32Array(live).slice(-4)
  assert.deepEqual(Array.from(head), [-15, Math.fround(254.2), 870, 0])
  const far = new Uint32Array(draw([100, 30, 1400], true))
  assert.equal(far[4], 0, 'only the mirror sees this one')
  assert.equal(far[7], 1)
  assert.equal(new Uint32Array(draw([], true))[7], 0, 'removed lamp still reflects')
  assert.equal(new Uint32Array(draw(lamp, false))[7], 0, 'voxel glass would reflect twice')
  assert.equal(new Uint32Array(draw(lamp, true, 0))[7], 0, 'unnecessary upload on dry asphalt')
})

/**
 * A night street as a race sees it: 80 lamps every 9.5 m along both sides of the 380 m of road ahead, 40 off to the side
 * behind a block, and the player's car. Returns the clustered lights staged (their positions, in staged order).
 */
const street = (mesh = false) => {
  lights.beginFrame(view, 0, 0, 0, 'high', 1, 0.8)
  const lamps = []
  for (let i = 0; i < 40; i++) for (const x of [-90, 90]) lamps.push(x, 80, 100 + i * 95)
  for (let i = 0; i < 40; i++) lamps.push(1500 + (i % 4) * 300, 80, 200 + i * 60)
  lights.addStreetLamps(lamps, undefined, 1, mesh)
  lights.addVehicle(0, 0, 20, 0, 0, 1, 1, 0, 0, 0, 1, 0, 20, 9, 14, 1, 0, 0, 0, 0, true)
  lights.finishFrame()
  const heads = new Uint32Array(last(/^local lights$/).bytes)[7]
  writes.length = 0
  lights.dispatchCluster(encoder, view, 1.7)
  const staged = new Float32Array(last(/^lights-cluster-lights$/)?.bytes ?? new ArrayBuffer(0))
  const at = []
  for (let i = 0; i < lights.clusterCount; i++) at.push([staged[i * 16], staged[i * 16 + 2]])
  const params = new Uint32Array(last(/^lights-cluster-params$/).bytes)
  return { count: lights.clusterCount, perCluster: params[21], at, heads }
}

await ok('wet roads retain all 80 heads along 380 m and 40 off axis regardless of the direct light budget', () => {
  assert.equal(street(true).heads, 120)
  setLightBudget(lightBudgetFor({ ...none, lightsBudget: true }))
  assert.equal(street(true).heads, 120)
  assert.equal(street(false).heads, 0)
})

await ok('lightsBudget: 48 clustered lights by importance, no per-cluster truncation below staged count; the road ahead and the player\'s beams first', () => {
  const full = street()
  assert.equal(full.count, 124, 'unshed: every lamp and the player\'s two head and two tail lamps staged')
  assert.equal(full.perCluster, 64)
  setLightBudget(lightBudgetFor({ ...none, lightsBudget: true }))
  const lean = street()
  assert.equal(lean.count, LEAN.clusterLights)
  assert.equal(lean.perCluster, LEAN.perCluster)
  assert.ok(lean.perCluster >= lean.count, `perCluster (${lean.perCluster}) must cover staged clusterLights (${lean.count})`)
  const side = lean.at.filter(([x]) => x > 1000).length
  assert.equal(side, 0, `the lamps off to the side give way first (${side} of 40 kept)`)
  const near = lean.at.filter(([x, z]) => Math.abs(x) === 90 && z < 1500).length
  assert.equal(near, 30, `every lamp over the first 150 m of road kept (${near} of 30)`)
  // The first staged are the near road and the player's lamps: a cluster's cap keeps them.
  const first = lean.at.slice(0, 8)
  assert.ok(first.every(([x, z]) => Math.abs(x) <= 100 && z < 1200), `first staged: ${JSON.stringify(first)}`)
})

await ok('lightsBudget: the fog takes the 8 most important lights, the street\'s with the cars\', not the first 8', () => {
  const fogged = []
  const froxel = { beginLights() { fogged.length = 0 }, addPoint(...a) { fogged.push(['point', a[0], a[2]]) }, addSpot(...a) { fogged.push(['spot', a[0], a[2]]) } }
  street()
  lights.feedFroxel(froxel, 64)
  assert.equal(fogged.length, lights.stats.total, 'unshed: every light of the uniform list, as before')
  setLightBudget(lightBudgetFor({ ...none, lightsBudget: true }))
  street()
  lights.feedFroxel(froxel, 64)
  assert.equal(fogged.length, LEAN.froxelLights)
  const lamps = fogged.filter(([, x]) => Math.abs(x) === 90).length
  assert.ok(lamps >= 3, `street lamps in the fog: ${lamps} of ${fogged.length}`)
})

await ok('SF froxels add daylight stratus only for commanded fog above the independent marine bank', async () => {
  const { createFroxelFogStage } = await import('../places/sf/main/frame-froxel.ts')
  const { createFroxelFog } = await import('../../../engine/page/froxel-fog.ts')
  const volume = await createFroxelFog(device)
  let marine = 0
  const march = {
    front: 1e9, fog: 1, rain: 0, cloud: 0, day: 1, moon: { light: 0 }, sun: { s: [0, 1, 0] },
    localLights: { feedFroxel() {} }, updateFroxelFog: (enc, params) => volume.update(enc, params),
  }
  const stage = createFroxelFogStage({
    march, getMarineStrength: () => marine, getClock: () => null, farModel: {},
    getFroxelFogNeedsReset: () => true, setFroxelFogNeedsReset() {},
  })
  const sample = ({ fog = 1, bank = 0, rain = 0, sunY = 1, sun = [0, sunY, 0], twilight = 1 } = {}) => {
    writes.length = 0
    marine = bank
    march.fog = fog; march.rain = rain; march.sun.s = sun; march.day = twilight
    stage.prepare({
      encoder, view, to: { size: [640, 360] }, aspect: 16 / 9, fogLvl: Math.max(fog, bank), froxelFogActive: true,
      twilight, goldenHaze: 0, shownDirect: 1, shownLow: 0, dt: 1 / 60, seconds: 1,
    }, volume, null, null, {})
    return new Float32Array(last(/^froxel-inject-u$/).bytes)[123] // InjectUniforms.cloudShadowMeta.w
  }
  assert.equal(sample(), 1, 'settled noon fog')
  assert.equal(sample({ fog: 0.75, bank: 0.25 }), 0.5, 'only the excess above marine fog')
  assert.equal(sample({ fog: 0.25, bank: 0.5 }), 0, 'stronger marine bank')
  assert.equal(sample({ fog: 0, bank: 0.5 }), 0, 'marine alone')
  assert.equal(sample({ fog: 0, rain: 1 }), 0, 'pure rain')
  assert.equal(sample({ fog: 0 }), 0, 'clear air')
  assert.equal(sample({ sunY: 0.225 }), 0.5, 'partial daylight')
  assert.equal(sample({ sunY: 0.08, twilight: 0.4 }), 0, 'dawn')
  assert.equal(sample({ sunY: -0.5, twilight: 0 }), 0, 'night')
  // sunlight() replaces the below-horizon sun with a high light at full night.
  const nightLight = [0.45, 0.7, -0.55]
  assert.equal(sample({ fog: 1, sun: nightLight, twilight: 1 }), 1, 'same high light by day')
  assert.equal(sample({ fog: 1, sun: nightLight, twilight: 0 }), 0, 'full night with the replacement light')
  volume.destroy()
})

// ── The ranking and the order on their own ────────────────────────────────────────────────────────────────────────
await ok('importance: a lamp over the road ahead outranks an equal one off to the side and one behind', () => {
  const imp = (x, z) => lightImportance(10, x, 0, z, Math.hypot(x, z), 215, 0, 0, 1)
  assert.ok(imp(90, 800) > imp(1200, 800), 'ahead over the road beats off to the side')
  assert.ok(imp(1200, 800) > imp(0, -800), 'off to the side beats behind')
  assert.equal(lightImportance(0, 1, 0, 1, 1, 1, 0, 0, 1), 0)
})

await ok('bands: kept lights ordered by band, and within one by the order they were added, whatever small change of score', () => {
  const count = 6, kept = new Uint8Array([1, 1, 0, 1, 1, 1]), band = new Uint8Array(count), out = new Int32Array(count)
  const a = new Float32Array([1, 100, 50, 30, 98, 2])
  assert.equal(orderByBands(kept, a, count, band, out), 5)
  assert.deepEqual([...out.slice(0, 5)], [1, 3, 4, 5, 0])
  const b = new Float32Array([1.1, 97, 50, 31, 100, 2.1])
  orderByBands(kept, b, count, band, out)
  assert.deepEqual([...out.slice(0, 5)], [1, 3, 4, 5, 0], 'scores that cross within a band keep their order (ReSTIR keeps its history)')
})

await ok('nothing shed is the full budget, one object a set of steps', () => {
  assert.equal(lightBudgetFor(none), FULL_LIGHT_BUDGET)
  assert.equal(lightBudgetFor({ ...none, giFarLean: true }), lightBudgetFor({ ...none, giFarLean: true }))
})

await ok('fastShade: caps clustered lights to LEAN.fastShadeClusterLights (20) on min (#941)', () => {
  const b = lightBudgetFor({ ...none, lightsBudget: true, fastShade: true })
  assert.equal(b.clusterLights, LEAN.fastShadeClusterLights)
  assert.equal(b.clusterLights, 20)
  setLightBudget(b)
  const fast = street()
  assert.equal(fast.count, LEAN.fastShadeClusterLights)
})

// ── The driven car's lamps against the street's (#1984) ──────────────────────────────────────────────────────────
/**
 * A crowded night street: `posts` street lamps down both kerbs, `others` braking traffic cars in the two lanes and the
 * player's car. How many lights of the street's lamps and of the traffic reach the GPU, from each backend.
 */
const crowd = async (quality, others, posts, steps) => {
  setLightBudget(lightBudgetFor({ ...none, ...steps }))
  const light = createLocalLights(device)
  await light.initClustered()
  light.beginFrame(view, 0, 0, 0, quality, 1, 0)
  const lamps = []
  for (let i = 0; i < posts; i++) lamps.push(i % 2 ? 90 : -90, 80, 100 + i * 95)
  light.addStreetLamps(lamps)
  for (let i = 0; i < others; i++) light.addVehicle(i % 2 ? 40 : -40, 0, 70 + i * 55, 0, 0, 1, 1, 0, 0, 0, 1, 0, 20, 9, 14, 1, 1, 0, 0, 0, false)
  light.addVehicle(0, 0, 20, 0, 0, 1, 1, 0, 0, 0, 1, 0, 20, 9, 14, 1, 0, 0, 0, 0, true)
  writes.length = 0
  light.finishFrame()
  const kept = (xs) => ({ street: xs.filter((x) => Math.abs(x) >= 80).length, traffic: xs.filter((x) => Math.abs(x) >= 20 && Math.abs(x) < 80).length })
  const bytes = last(/^local lights$/).bytes, floats = new Float32Array(bytes)
  const uniform = Array.from({ length: new Uint32Array(bytes)[4] }, (_, i) => floats[8 + 128 + 16 * i])
  writes.length = 0
  light.dispatchCluster(encoder, view, 1.7)
  const staged = new Float32Array(last(/^lights-cluster-lights$/).bytes)
  return { uniform: kept(uniform), cluster: kept(Array.from({ length: light.clusterCount }, (_, i) => staged[16 * i])) }
}
const lean = { lightsBudget: true }, fast = { lightsBudget: true, fastShade: true }
/** What main kept before #1984, `[street, traffic]` of the uniform list then of the clusters: [others, posts, steps]. */
const LOW_BEFORE = [
  [8, 5, {}, [3, 7], [5, 16]], [8, 5, lean, [3, 7], [5, 16]], [8, 5, fast, [3, 7], [2, 16]],
  [24, 14, {}, [3, 7], [14, 48]], [24, 14, lean, [3, 7], [4, 42]], [24, 14, fast, [3, 7], [1, 17]],
]
const MEDIUM_BEFORE = [
  [8, 5, {}, [5, 16], [5, 16]], [8, 5, lean, [5, 16], [5, 16]],
  [24, 14, {}, [7, 19], [14, 48]], [24, 14, lean, [7, 19], [4, 42]],
]
const pairOf = (k) => [k.street, k.traffic]
await ok('#1984: on Low the driven car takes no street lamp or traffic light it did not take before', async () => {
  for (const [others, posts, steps, uniform, cluster] of LOW_BEFORE) {
    const now = await crowd('low', others, posts, steps)
    assert.deepEqual([pairOf(now.uniform), pairOf(now.cluster)], [uniform, cluster], `${others} cars, ${posts} lamps, ${JSON.stringify(steps)}`)
  }
})
await ok('#1984: on Medium no street lamp is lost to the driven car\'s second head and tail lights', async () => {
  for (const [others, posts, steps, uniform, cluster] of MEDIUM_BEFORE) {
    const now = await crowd('medium', others, posts, steps)
    assert.ok(now.uniform.street >= uniform[0] && now.cluster.street >= cluster[0],
      `${others} cars, ${posts} lamps, ${JSON.stringify(steps)}: ${now.uniform.street} of ${uniform[0]} uniform, ${now.cluster.street} of ${cluster[0]} clustered`)
  }
})

// ── What turns the night shader on by day (#1880) ────────────────────────────────────────────────────────────────
// march/draw.ts draws the whole screen with the night shader while any local light is counted, or the lamps are lit at
// all. One car braking 170 m off, or a thin haze, did it at noon.
const { lampsLit } = await import('../../../engine/page/march/globals.ts')
const daylight = createLocalLights(device)
await daylight.initClustered()
const noonView = { eye: [0, 100, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.577 }
// The lamps fade by the clock, so here it is the test's.
let clock = 1000
performance.now = () => clock
/** The lights a frame counts, uniform and clustered: cars 17 m to 170 m ahead with `lamps` (head, brake, reverse, hazard, boost), and what `more` adds. */
const counted = (dark, quality, lamps, more, roofed) => {
  daylight.beginFrame(noonView, 0, 64, 0, quality, dark, 0, roofed)
  for (const z of [-170, -600, -1700]) daylight.addVehicle(0, 100, z, 0, 0, -1, 1, 0, 0, 0, 1, 0, 22, 9, 15, ...lamps, z === -170)
  more?.(daylight)
  daylight.finishFrame()
  clock += 1000 / 60
  return daylight.count + daylight.clusterCount
}
/** The same, half a second on. */
const settled = (...a) => { let v = 0; for (let i = 0; i < 30; i++) v = counted(...a); return v }
await ok('#1880: by day, brake, reversing and hazard lamps alone count for no light, on every quality', () => {
  for (const quality of ['low', 'medium', 'high']) {
    assert.equal(counted(0, quality, [0, 1, 0, 0, 0]), 0, `braking, ${quality}`)
    assert.equal(counted(0, quality, [0, 1.35, 1, 1, 0]), 0, `braking, reversing and hazards, ${quality}`)
  }
})
await ok('#1880: a light that shows by day still counts, and the lamps of the cars come with it', () => {
  const fire = (l) => l.addPoint(0, 104, -300, 3.6, 1.2, 0.2, 28, 6.5, 0.85, 130)
  const signal = (l) => l.addSpot(0, 140, -300, 0, -0.2, 1, 2, 2, 2, 120, 40, 0.4, 0.8, 0, 0, 1, 60)
  for (const quality of ['low', 'medium', 'high']) {
    settled(0, quality, [0, 0, 0, 0, 0])
    const alone = settled(0, quality, [0, 0, 0, 0, 0], fire)
    assert.ok(alone >= 2, `a fire by day: ${alone}`)
    assert.ok(settled(0, quality, [0, 1, 0, 0, 0], fire) > alone, 'a fire, and cars braking by it')
    assert.equal(settled(0, quality, [0, 1, 0, 0, 0]), 0, 'the fire out, the cars still braking')
    assert.ok(counted(0, quality, [0, 0, 0, 0, 0], signal) >= 2, 'a spot by day')
    assert.equal(settled(0, quality, [1, 1, 0, 0, 0]), 0, 'head lamps under an open sky by day (#2591)')
    assert.ok(settled(0, quality, [1, 0, 0, 0, 0], undefined, 1) > 0, 'head lamps by day under a roof')
    assert.ok(counted(0, quality, [0, 0, 0, 0, 1]) > 0, 'a boost by day')
  }
})
await ok('#1880: from the first of dusk every lamp of a car counts', () => {
  for (const dark of [0.01, 0.3, 1]) { settled(0, 'low', [0, 1, 0, 0, 0]); assert.ok(settled(dark, 'low', [0, 1, 0, 0, 0]) > 0, `dark ${dark}`) }
})
// The red each lamp of the player's car is uploaded with, frame by frame: a lamp may come and go, but not in one frame.
await ok('#1880: no lamp of a car jumps at dusk, in rain, or when a flash by day begins and ends', () => {
  const flash = (l) => l.addPoint(0, 100, -300, 0, 0, 9, 60, 6.5, 0.85, 130)
  const lit = (dark, more) => {
    daylight.beginFrame(noonView, 0, 64, 0, 'high', dark, 0)
    daylight.addVehicle(0, 100, -170, 0, 0, -1, 1, 0, 0, 0, 1, 0, 22, 9, 15, 0, 1.35, 1, 1, 0, true)
    more?.(daylight); daylight.finishFrame(); clock += 1000 / 60
    if (daylight.count === 0) return 0
    const f = new Float32Array(last(/^local lights$/).bytes), at = 8 + 128
    let red = 0
    for (let i = 0; i < daylight.count; i++) red += f[at + 16 * i + 8]
    return red
  }
  const full = (() => { let r = 0; for (let i = 0; i < 60; i++) r = lit(0.0001); return r })()
  assert.ok(full > 1, `brake, reversing and hazard lamps at dusk: ${full} of red`)
  for (const [what, dark, more] of [['the first of dusk or rain', 0.0001], ['a flash', 0, flash]]) {
    let was = 0
    for (let i = 0; i < 60; i++) was = lit(0)
    assert.equal(was, 0, 'none by day')
    for (let i = 0; i < 120; i++) {
      const now = i < 60 ? lit(dark, more) : lit(0)
      assert.ok(Math.abs(now - was) < full * 0.1, `${what}: from ${was.toFixed(3)} to ${now.toFixed(3)} of red in one frame`)
      if (i === 59) assert.ok(now > full * 0.95, `${what}: they come up`)
      was = now
    }
    assert.equal(was, 0, `${what}: and go again`)
  }
})
await ok('#3053: the current view sets fog lighting before street simulation and mesh lamps', async () => {
  const { readFileSync } = await import('node:fs')
  const loop = readFileSync(new URL('../places/sf/main/frame-loop.ts', import.meta.url), 'utf8')
  const view = loop.indexOf('const v = view()')
  const light = loop.indexOf('march.setFogEye(v.eye[0])')
  assert.ok(view >= 0 && view < light && light < loop.indexOf('streetLife?.frame(') && light < loop.indexOf('streetLife.meshFrame('))
})
async function weatherMarcher() {
  const { marcher } = await import('../../../engine/page/march.ts')
  const world = { options: { fine: 0 }, levels: [{ grid: [8, 8, 8] }], stride: 1024, poolBuffer: stub('pool'), topBuffer: stub('top') }
  return marcher(device, 'rg11b10ufloat', world, false, true, [320, 200], { deferNonCritical: true })
}
await ok('#3053: mesh dullness follows local fog and keeps direct weather, rain and cloud', async () => {
  const march = await weatherMarcher()
  const eye = 516_000
  march.front = eye - 59_830
  march.fog = 1
  assert.equal(march.dull, 0.2, 'direct fog without a local eye')
  march.setFogEye(eye)
  assert.equal(march.dull, 0, 'bank still 5983 m west')
  march.front = eye
  assert.equal(march.dull, 0.1, 'centre of the front')
  march.front = eye + 9000
  assert.equal(march.dull, 0.2, 'bank 900 m past the eye')
  march.rain = 0.6
  assert.equal(march.dull, 0.6)
  march.cloud = 0.8
  assert.equal(march.dull, 0.8)
  assert.equal(march.fog, 1, 'volume keeps its strength')
})
await ok('#3053: a camera cut or front change refreshes the sun and lamps together at constant fog strength', async () => {
  const { setSkyWeather } = await import('../../../engine/page/sky-frame.ts')
  const march = await weatherMarcher()
  const read = () => [march.overlaySun[0], march.overlaySun[3], march.lights]
  const clear = [Math.fround(0.92), 1, 0], settled = [Math.fround(0.7728), Math.fround(0.88), 0.45]
  march.front = 516_000
  march.fog = 1
  assert.deepEqual(read(), settled, 'without a local view keep direct control')
  const sky = { v: { eye: [525_000, 500, 0] } }
  march.setFogEye(sky.v.eye[0])
  assert.deepEqual(read(), clear)
  setSkyWeather(sky, march, 0.95)
  assert.equal(sky.fogLvl, 0.95)
  assert.deepEqual(read(), clear, 'the marine layer affects the sky alone')
  assert.deepEqual([march.fog, march.front], [1, 516_000])
  march.setFogEye(507_000)
  assert.deepEqual(read(), settled)
  march.front = 498_000
  assert.deepEqual(read(), clear)
  march.front = 1e9
  assert.deepEqual(read(), settled)
  march.fog = 0.7
  assert.equal(march.lights, 0)
  march.fog = 0
  assert.deepEqual(read(), clear)
})
await ok('#1880: thin haze, daytime coastal fog, and a few clouds light no street lamp, and the lamps come up from there without a step', () => {
  assert.equal(lampsLit(1, 0, 0, 0), 0)
  assert.equal(lampsLit(1, 0, 0.1, 0), 0, 'a fog of 0.1 at noon')
  assert.equal(lampsLit(1, 0, 0.55, 0), 0, 'coastal fog of 0.55 at noon (#2648)')
  assert.equal(lampsLit(1, 0, 0.65, 0), 0, 'heavy daytime coastal fog of 0.65 at noon (#2648)')
  assert.equal(lampsLit(1, 0, 0, 0.4), 0, 'a sky two fifths covered')
  assert.ok(Math.abs(lampsLit(1, 0, 0, 1) - 0.25) < 1e-9, 'a covered sky as before')
  assert.ok(Math.abs(lampsLit(1, 1, 0, 1) - 0.7) < 1e-9, 'rain as before')
  assert.ok(Math.abs(lampsLit(1, 0, 1, 0) - 0.45) < 1e-9, 'thick fog as before')
  assert.equal(lampsLit(0, 0, 0, 0), 1)
  let was = 0
  for (let i = 1; i <= 1000; i++) { const v = lampsLit(1, 0, i / 1000, 0); assert.ok(v >= was && v - was < 0.004, `a step of ${v - was} at fog ${i / 1000}`); was = v }
})

// The share itself is kits/test/daylight-beams.test.ts's; a kit's test may not read the game.
await ok('the game hands each frame\'s sky to the lights, which street cars\' automatic beams give way to (#3120)', async () => {
  const { readFileSync } = await import('node:fs')
  const code = readFileSync(new URL('../places/sf/main/local-lights.ts', import.meta.url), 'utf8')
  assert.match(code, /localLights\.beginFrame\([^)]*march\.roofed, march\.skyLight\)/)
  const march = readFileSync(new URL('../../../engine/page/march.ts', import.meta.url), 'utf8')
  assert.match(march, /get skyLight\(\) \{ return skyLight\(st\.day, dullness\(st\)\) \}/)
})

// ── Night streetlamp starvation & pop-in (#3272) ─────────────────────────────────────────────────────────────────
await ok('#3272: indoor whole-house room and hall lamps never starve street lamps under lightsBudget', async () => {
  const { createLandmarkLamps } = await import('../../../engine/page/landmark-lamps.ts')
  const houseLamps = createLandmarkLamps()
  // Dense Chinatown / Powell St night block: 240 upstairs apartment rooms + 16 ground-floor halls flanking the street.
  const entries = []
  for (let i = 0; i < 120; i++) {
    const zM = 6 + (i % 30) * 2.2
    const floorM = 6 + Math.floor(i / 30) * 3.2
    entries.push([-14, floorM, zM, 3], [14, floorM, zM, 3])
  }
  for (let i = 0; i < 8; i++) entries.push([-14, 3.5, 10 + i * 7, 6.5], [14, 3.5, 10 + i * 7, 6.5])
  houseLamps.read({ hero_lamp: (_, i, which) => entries[i]?.[which] ?? NaN }, [{ sort: 1, foot: [0, 0, 0], turn: 0 }])

  setLightBudget(lightBudgetFor({ ...none, lightsBudget: true }))
  const light = createLocalLights(device)
  await light.initClustered()
  const streetView = { eye: [0, 20, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
  light.beginFrame(streetView, 0, 0, 0, 'medium', 1, 0)
  const posts = []
  for (let i = 0; i < 20; i++) for (const x of [-90, 90]) posts.push(x, 80, 100 + i * 95)
  light.addStreetLamps(posts, undefined, 1, false, 2200)
  for (let i = 0; i < 10; i++) light.addVehicle(i % 2 ? 40 : -40, 0, 120 + i * 85, 0, 0, 1, 1, 0, 0, 0, 1, 0, 20, 9, 14, 1, 0, 0, 0, 0, false)
  houseLamps.lights(light)
  light.finishFrame()
  writes.length = 0
  light.dispatchCluster(encoder, streetView, 1.7)
  const staged = new Float32Array(last(/^lights-cluster-lights$/).bytes)
  let streetKept = 0, nearStreet = 0
  for (let i = 0; i < light.clusterCount; i++) {
    const x = staged[i * 16], z = staged[i * 16 + 2]
    if (Math.abs(Math.abs(x) - 90) < 2) {
      streetKept++
      if (z <= 1000) nearStreet++
    }
  }
  assert.ok(streetKept >= 18, `street lamps kept under lightsBudget with 256 indoor room/hall lamps: ${streetKept} (expected >= 18)`)
  assert.ok(nearStreet >= 16, `near street lamps (<= 100 m) kept: ${nearStreet} of 20 (expected >= 16)`)
})

await ok('#3272: lightImportance varies smoothly across view angle and road corridor without step jumps', () => {
  let maxSideJump = 0, prev = lightImportance(65, 0, 0, 600, 600, 215, 0, 0, 1)
  for (let side = 5; side <= 650; side += 5) {
    const cur = lightImportance(65, side, 0, 600, Math.hypot(side, 600), 215, 0, 0, 1)
    maxSideJump = Math.max(maxSideJump, Math.abs(cur - prev) / Math.max(cur, prev, 1e-6))
    prev = cur
  }
  assert.ok(maxSideJump < 0.08, `road-corridor importance jump ${(maxSideJump * 100).toFixed(1)}% in 5 cells (expected < 8%)`)

  let maxAngJump = 0
  prev = lightImportance(65, 0, 0, 800, 800, 215, 0, 0, 1)
  for (let deg = 2; deg <= 180; deg += 2) {
    const rad = (deg * Math.PI) / 180
    const cur = lightImportance(65, Math.sin(rad) * 800, 0, Math.cos(rad) * 800, 800, 215, 0, 0, 1)
    maxAngJump = Math.max(maxAngJump, Math.abs(cur - prev) / Math.max(cur, prev, 1e-6))
    prev = cur
  }
  assert.ok(maxAngJump < 0.12, `angular importance jump ${(maxAngJump * 100).toFixed(1)}% in 2 deg (expected < 12%)`)
})

await ok('#3272: street lamps fade smoothly across both the clustered lightsBudget cutoff and outer lampRadius cutoff', async () => {
  const { readFileSync } = await import('node:fs')
  const localLightsCode = readFileSync(new URL('../places/sf/main/local-lights.ts', import.meta.url), 'utf8')
  assert.match(localLightsCode, /addStreetLamps\(\s*lamps\s*,\s*undefined\s*,\s*nightWeight\(march\.day\)\s*,\s*mesh\s*,\s*lampRadius\s*\)/,
    'local-lights.ts passes lampRadius to addStreetLamps for outer-reach fade')

  setLightBudget(lightBudgetFor({ ...none, lightsBudget: true }))
  const light = createLocalLights(device)
  await light.initClustered()
  const lamps = []
  for (let i = 0; i < 40; i++) for (const x of [-90, 90]) lamps.push(x, 80, 100 + i * 95)

  const sampleBudget = (eyeZ) => {
    const v = { eye: [0, 50, eyeZ], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
    light.beginFrame(v, 0, 0, 0, 'medium', 1, 0)
    light.addStreetLamps(lamps, undefined, 1, false, 4000)
    light.finishFrame()
    writes.length = 0
    light.dispatchCluster(encoder, v, 1.7)
    const staged = new Float32Array(last(/^lights-cluster-lights$/).bytes)
    const map = new Map()
    for (let i = 0; i < light.clusterCount; i++) {
      const key = `${Math.round(staged[i * 16])},${Math.round(staged[i * 16 + 2])}`
      map.set(key, staged[i * 16 + 4]) // colorType.r (HDR linear red)
    }
    return map
  }
  const fullRed = [...sampleBudget(0).values()].reduce((a, b) => Math.max(a, b), 0)
  assert.ok(fullRed > 1, `expected bright street lamp red channel (got ${fullRed})`)
  let maxBudgetJump = 0
  let prevMap = sampleBudget(0)
  for (let ez = 10; ez <= 400; ez += 10) {
    const curMap = sampleBudget(ez)
    const keys = new Set([...prevMap.keys(), ...curMap.keys()])
    for (const key of keys) {
      const r0 = prevMap.get(key) ?? 0
      const r1 = curMap.get(key) ?? 0
      maxBudgetJump = Math.max(maxBudgetJump, Math.abs(r1 - r0) / fullRed)
    }
    prevMap = curMap
  }
  assert.ok(maxBudgetJump < 0.25, `budget-cutoff pop: ${(maxBudgetJump * 100).toFixed(1)}% of full brightness in 1 m (expected < 25%)`)

  // Outer lampRadius fade: lamp crossing 220 m (2200 cells) fades smoothly to 0 instead of snapping off.
  setLightBudget(FULL_LIGHT_BUDGET)
  let maxReachJump = 0, prevR = null
  const reachFull = (() => {
    const v = { eye: [0, 50, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
    light.beginFrame(v, 0, 0, 0, 'medium', 1, 0)
    light.addStreetLamps([0, 80, 1200], undefined, 1, false, 2200)
    light.finishFrame()
    writes.length = 0
    light.dispatchCluster(encoder, v, 1.7)
    return new Float32Array(last(/^lights-cluster-lights$/).bytes)[4]
  })()
  for (let z = 1600; z <= 2240; z += 20) {
    const v = { eye: [0, 50, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
    light.beginFrame(v, 0, 0, 0, 'medium', 1, 0)
    light.addStreetLamps([0, 80, z], undefined, 1, false, 2200)
    light.finishFrame()
    writes.length = 0
    let curR = 0
    if (light.clusterCount > 0) {
      light.dispatchCluster(encoder, v, 1.7)
      curR = new Float32Array(last(/^lights-cluster-lights$/).bytes)[4]
    }
    if (prevR !== null) maxReachJump = Math.max(maxReachJump, Math.abs(curR - prevR) / reachFull)
    prevR = curR
  }
  assert.ok(maxReachJump < 0.15, `outer lampRadius pop: ${(maxReachJump * 100).toFixed(1)}% of full brightness in 2 m (expected < 15%)`)
})

if (failed.length) { console.log(`light-budget: ${failed.length} of ${n} checks failed`); process.exit(1) }
console.log(`light-budget: ${n} checks passed`)
