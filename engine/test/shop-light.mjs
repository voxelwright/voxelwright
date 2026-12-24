// Warm local light thrown onto the pavement by lit storefront glass (page/shop-light.ts, #2648), in Node with no GPU.
// Mirrors engine/test/sign-light.mjs: panels come from the real joinery (shop-joinery.ts) and the LitShopPane API
// (#2580 whole-buildings), and what reaches the GPU is read back from the real local-light collector and light-budget
// shedding on a stub WebGPU device.
//
//   node engine/test/shop-light.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const bits = new Proxy({}, { get: (_, k) => (typeof k === 'string' ? 1 << (k.length % 16) : 1) })
for (const n of ['GPUBufferUsage', 'GPUTextureUsage', 'GPUShaderStage', 'GPUMapMode', 'GPUColorWrite']) globalThis[n] = bits
globalThis.location ??= { search: '?bay=1', href: 'http://localhost/?bay=1', hostname: 'localhost' }

const {
  createShopLight,
  shopLight,
  shopPaneLight,
  SHOP_LIGHTS,
  SHOP_MAX_EMITTERS,
  SHOP_HALF,
  SHOP_RANGE,
  SHOP_PRIORITY,
} = await import('../page/shop-light.ts')
const { createSignLight } = await import('../page/sign-light.ts')
const { shopJoinery, RUN_FLOATS } = await import('../page/shop-joinery.ts')
const { createLocalLights } = await import('../page/lights.ts')
const { FULL_LIGHT_BUDGET, LEAN, lightBudgetFor, setLightBudget } = await import('../page/light-budget.ts')

let n = 0
const ok = async (what, fn) => { await fn(); n++; console.log(`ok - ${what}`) }

/** Minimal LocalLightSink stub that records every emitted spot and point. */
const sink = (over = {}) => ({
  quality: 'high',
  dark: 1,
  eyeX: 0,
  eyeY: 20,
  eyeZ: 0,
  fwdX: 0,
  fwdY: 0,
  fwdZ: 1,
  spots: [],
  points: [],
  addPoint(...a) { this.points.push({ at: a.slice(0, 3), rgb: a.slice(3, 6), range: a[6], priority: a[9] }) },
  addSpot(...a) {
    this.spots.push({
      at: a.slice(0, 3),
      dir: a.slice(3, 6),
      rgb: a.slice(6, 9),
      range: a[9],
      dHalf: a[10],
      cosOuter: a[11],
      cosInner: a[12],
      priority: a[16],
      keepHue: a[18],
    })
  },
  ...over,
})

const emit = (light, over) => { const s = sink(over); light.lights(s); return s.spots }
const peak = (s) => Math.max(s.rgb[0], s.rgb[1], s.rgb[2])

/** Stub WebGPU device that records every writeBuffer payload by buffer label. */
const makeStubDevice = () => {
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
  return { device, encoder, writes, last }
}

/** Real shop-joinery.ts output for one ground-floor shopfront facing +z (with canopy & neon blade). */
const joineryFront = (seed, width = 50) => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  // RUN: [x, ground, z, width, nx, nz, seed, canopy, edited, form, height, glass]
  new Float32Array(memory.buffer, 0, RUN_FLOATS).set([0, 100, 0, width, 0, 1, seed, 7, 0, 0, 0, 0])
  return shopJoinery(
    { memory, bay_street_faces_local: () => 0, bay_street_face_count: () => 1, world_kind: () => 9, bay_street_blade_edited: () => 0 },
    521_000,
    668_000,
    [],
    [],
  )
}

/** Helper to construct a LitShopPane facing `normal` at `at`. */
const pane = (at, over = {}) => ({
  at,
  normal: [0, 0, -1],
  width: 44,
  lit: true,
  ...over,
})

await ok('real shopJoinery storefront glass emits one warm outward-and-downward spot over the pavement at dusk/night', () => {
  const panels = joineryFront(4 + 7 * 3, 50) // also includes fascia, pilasters, awning, and a -9 neon blade
  const light = createShopLight()
  light.show({}, panels)
  assert.equal(light.count, 1, 'only the ground-floor -1 glass panel counts, not trim, awning, or neon blade')
  const [spot] = emit(light, { eyeX: 521_000, eyeY: 118, eyeZ: 668_120, fwdX: 0, fwdY: 0, fwdZ: -1, dark: 1 })
  assert.equal(light.lit, 1)
  assert.ok(spot.at[2] > 668_005, `emitter stands clear of the glass over the pavement: z=${spot.at[2]}`)
  assert.ok(Math.abs(spot.at[0] - 521_000) < 1e-6, `centered on shopfront x=${spot.at[0]}`)
  assert.ok(spot.at[1] > 110 && spot.at[1] < 125, `at glazing height under the awning: y=${spot.at[1]}`)
  assert.ok(spot.dir[2] > 0.6 && spot.dir[1] < -0.5, `aimed out and down over pavement, never into wall: ${spot.dir}`)
  assert.ok(spot.rgb[0] > spot.rgb[1] && spot.rgb[1] > spot.rgb[2] && spot.rgb[2] > 0, `warm tint: ${spot.rgb}`)
  assert.ok(spot.rgb[0] / spot.rgb[2] >= 1.5, `clearly warm red/blue ratio: ${(spot.rgb[0] / spot.rgb[2]).toFixed(2)}`)
  assert.equal(spot.keepHue, true, 'keeps warm amber hue past lights.ts traffic-signal saturation clamp')
  assert.equal(spot.priority, SHOP_PRIORITY)

  // Dusk (partial darkness) scales smoothly and still emits.
  const [dusk] = emit(light, { eyeX: 521_000, eyeY: 118, eyeZ: 668_120, fwdX: 0, fwdY: 0, fwdZ: -1, dark: 0.3 })
  assert.ok(peak(dusk) > 0 && peak(dusk) < peak(spot), `dusk softer than full night: ${peak(dusk)} < ${peak(spot)}`)

  // Every trade tint in SHOP_LIGHTS & bay seed stays strictly warm and finite.
  for (let room = 0; room < SHOP_LIGHTS.length; room++) {
    for (let seed = 0; seed < 4; seed++) {
      const [r, g, b] = shopPaneLight(room, seed)
      assert.ok(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b))
      assert.ok(r > g && g > b && b > 0, `room ${room} seed ${seed} is warm: ${[r, g, b]}`)
    }
  }
})

await ok('emits 0 lights in daylight, 0 on low quality, and 0 when gain is 0', () => {
  const light = createShopLight()
  light.show({}, [pane([0, 17, 100])])
  assert.equal(emit(light, { dark: 1 }).length, 1)
  assert.equal(emit(light, { dark: 0 }).length, 0, 'zero emitters in full daylight')
  assert.equal(light.lit, 0)
  assert.equal(emit(light, { dark: 0.01 }).length, 0, 'zero emitters below dusk threshold')
  assert.equal(emit(light, { quality: 'low', dark: 1 }).length, 0, 'zero emitters on Min/fastShade')
  light.gain = 0
  assert.equal(emit(light, { dark: 1 }).length, 0, 'zero emitters when disabled via gain=0')
})

await ok('LitShopPane interface (#2580 whole-buildings) coexists with street joinery and isolates owners', () => {
  const light = createShopLight()
  const streetOwner = {}
  const buildingOwner = {}
  const panels = joineryFront(12, 44)
  light.show(streetOwner, panels)
  light.show(buildingOwner, [
    pane([521_060, 117, 668_020], { normal: [0, 0, 1], width: 60, rgb: [1.0, 0.72, 0.30], luminance: 1.2 }),
    pane([521_120, 117, 668_020], { normal: [0, 0, 1], width: 44, lit: false }),
    pane([521_180, 117, 668_020], { normal: [0, 0, 1], width: 44, luminance: 0 }),
  ])
  assert.equal(light.count, 2, '1 street joinery panel + 1 lit building pane (unlit & zero-lum panes skipped)')
  const spots = emit(light, { eyeX: 521_030, eyeY: 120, eyeZ: 668_120, fwdX: 0, fwdY: 0, fwdZ: -1 })
  assert.equal(spots.length, 2)

  light.drop({})
  assert.equal(light.count, 2, 'unrelated owner drop changes nothing')
  light.drop(buildingOwner)
  assert.equal(light.count, 1, 'dropping building leaves street joinery intact')
  light.drop(streetOwner)
  assert.equal(light.count, 0, 'dropping street clears remaining panels')
})

await ok('enforces the 16-emitter cap, ranks nearer + on-screen + wider/brighter first, and never pops while walking', () => {
  const light = createShopLight()
  const many = []
  for (let i = 0; i < 40; i++) {
    many.push(pane([i % 2 ? 70 : -70, 17, 30 + i * 25], {
      normal: [i % 2 ? -1 : 1, 0, 0],
      width: 36 + (i % 4) * 12,
    }))
  }
  light.show({}, many)

  let before = null, worstStep = 0
  for (let z = 0; z <= 600; z += 5) {
    const high = emit(light, { eyeZ: z, fwdZ: 1, quality: 'high' })
    const med = emit(light, { eyeZ: z, fwdZ: 1, quality: 'medium' })
    assert.ok(high.length <= SHOP_MAX_EMITTERS, `high cap <= ${SHOP_MAX_EMITTERS}, got ${high.length}`)
    assert.ok(med.length <= 8, `medium cap <= 8, got ${med.length}`)
    const now = new Map(high.map((s) => [s.at.map((v) => v.toFixed(1)).join(','), peak(s)]))
    if (before) {
      for (const k of new Set([...before.keys(), ...now.keys()])) {
        worstStep = Math.max(worstStep, Math.abs((before.get(k) ?? 0) - (now.get(k) ?? 0)))
      }
    }
    before = now
  }
  assert.ok(worstStep < 0.25, `no popping across 0.5 m steps: worst delta ${worstStep.toFixed(3)}`)

  // Explicit ranking checks: nearer, on-screen, and wider/brighter beat farther, behind, and dimmer.
  // Fill 16 slots with baseline shops at z = 260, plus 1 challenger that must beat a weaker candidate.
  const rankLight = createShopLight()
  const baseline = Array.from({ length: 16 }, (_, i) => pane([i * 15 - 120, 17, 260], { width: 44, luminance: 1.0 }))
  const aheadNear = pane([0, 17, 140], { width: 44, luminance: 1.0 })
  const behindSameDist = pane([0, 17, -140], { normal: [0, 0, 1], width: 44, luminance: 1.0 })
  const wideBright = pane([10, 17, 260], { width: 80, luminance: 1.6 })
  const farDim = pane([0, 17, 520], { width: 24, luminance: 0.4 })
  rankLight.show({}, [...baseline, aheadNear, behindSameDist, wideBright, farDim])
  const chosen = emit(rankLight, { eyeX: 0, eyeY: 20, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1 })
  assert.ok(chosen.length <= SHOP_MAX_EMITTERS)
  const hasNear = chosen.some((s) => Math.abs(s.at[2] - (140 - 5.5)) < 1)
  const hasWideBright = chosen.some((s) => Math.abs(s.at[0] - 10) < 1 && Math.abs(s.at[2] - (260 - 5.5)) < 1)
  const hasFarDim = chosen.some((s) => Math.abs(s.at[2] - (520 - 5.5)) < 1)
  assert.ok(hasNear, 'near on-screen shop is selected')
  assert.ok(hasWideBright, 'wider/brighter shop is selected')
  assert.equal(hasFarDim, false, 'far dim shop is cut past the 16-emitter cap')

  // Behind-camera shop at 200 cells loses to identical on-screen shop at 200 cells when cap is tight.
  const viewLight = createShopLight()
  const fill15 = Array.from({ length: 15 }, (_, i) => pane([i * 10 - 70, 17, 100], { width: 44 }))
  const frontShop = pane([0, 17, 220], { width: 44 })
  const backShop = pane([0, 17, -220], { normal: [0, 0, 1], width: 44 })
  viewLight.show({}, [...fill15, frontShop, backShop])
  const viewSpots = emit(viewLight, { eyeX: 0, eyeY: 20, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1 })
  assert.ok(viewSpots.some((s) => s.at[2] > 200), 'on-screen shop ahead beats behind-camera shop at equal distance')
  assert.ok(!viewSpots.some((s) => s.at[2] < -200), 'behind-camera shop is shed first')

  // Equidistant tied ring still emits strictly SHOP_MAX_EMITTERS (never 0, never > 16).
  const ringLight = createShopLight()
  const ring = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 24) * Math.PI * 2
    return pane([Math.cos(a) * 150, 17, Math.sin(a) * 150], { normal: [-Math.cos(a), 0, -Math.sin(a)], width: 44 })
  })
  ringLight.show({}, ring)
  const ringSpots = emit(ringLight, { eyeX: 0, eyeY: 17, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 0 })
  assert.equal(ringSpots.length, SHOP_MAX_EMITTERS, 'equidistant ring emits exactly 16 spots')
})

await ok('priority is strictly below neon signs, street lamps, and headlights under light-budget shedding', async () => {
  const { device, encoder, writes, last } = makeStubDevice()
  const lights = createLocalLights(device)
  await lights.initClustered()
  const view = { eye: [0, 40, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }

  // Build 12 neon signs (at x = +70), 16 shopfronts (at x = -70), 30 street lamps (at x = ±90) along the same block,
  // plus the player's car, so every class competes at comparable distances under light-budget shedding.
  const signs = createSignLight()
  const cream = { bg: '#f3efe6', ink: '#222428', accent: '#b07d52', trim: '#000000', font: 'clean', glow: true }
  signs.show({}, Array.from({ length: 12 }, (_, i) => ({
    kind: 'fascia',
    at: [70, 55, 80 + i * 28],
    hu: [20, 0, 0],
    hv: [0, 3, 0],
    normal: [-1, 0, 0],
    style: cream,
  })))
  const shops = createShopLight()
  shops.show({}, Array.from({ length: 16 }, (_, i) => pane([-70, 17, 80 + i * 28], {
    normal: [1, 0, 0],
    width: 48,
  })))
  const lamps = []
  for (let i = 0; i < 30; i++) lamps.push(i % 2 ? 90 : -90, 80, 80 + i * 16)

  const stageUnder = (steps) => {
    setLightBudget(lightBudgetFor({ giFarLean: false, lightsBudget: false, restirOff: false, giOff: false, ...steps }))
    writes.length = 0
    lights.beginFrame(view, 0, 0, 0, 'high', 1, 0.8)
    lights.addVehicle(0, 0, 20, 0, 0, 1, 1, 0, 0, 0, 1, 0, 20, 9, 14, 1, 0, 0, 0, 0, true)
    lights.addStreetLamps(lamps, undefined, 1, false)
    signs.lights(lights)
    shops.lights(lights)
    lights.finishFrame()
    writes.length = 0
    lights.dispatchCluster(encoder, view, 1.7)
    const staged = new Float32Array(last(/^lights-cluster-lights$/).bytes)
    let signKept = 0, shopKept = 0, lampKept = 0, carKept = 0
    for (let i = 0; i < lights.clusterCount; i++) {
      const x = staged[i * 16]
      if (Math.abs(x) < 25) carKept++
      else if (Math.abs(Math.abs(x) - 90) < 2) lampKept++
      else if (x > 55 && x < 75) signKept++
      else if (x < -55 && x > -75) shopKept++
    }
    return { total: lights.clusterCount, carKept, lampKept, signKept, shopKept }
  }

  try {
    const full = stageUnder({})
    assert.equal(full.signKept, 12, 'unshed: all 12 neon signs staged')
    assert.equal(full.shopKept, 16, 'unshed: all 16 shop emitters staged')

    // Under lightsBudget (48 cluster lights): 4 car + 30 lamps + 12 signs = 46 higher-priority lights.
    // All 4 car lights, all 30 lamps, and all 12 neon signs MUST survive while shop lights shed to <= 2!
    const lean = stageUnder({ lightsBudget: true })
    assert.equal(lean.total, LEAN.clusterLights)
    assert.equal(lean.carKept, 4, `player car beams preserved: ${lean.carKept}`)
    assert.equal(lean.lampKept, 30, `all 30 street lamps preserved: ${lean.lampKept}`)
    assert.equal(lean.signKept, 12, `all 12 neon signs preserved above shop lights: ${lean.signKept}`)
    assert.ok(lean.shopKept <= 2, `shop lights shed first under tight budget: ${lean.shopKept}`)
  } finally {
    setLightBudget(FULL_LIGHT_BUDGET)
  }
})

await ok('collector preserves warm amber reach/strength and anchor-relative precision at SF UTM coordinates', () => {
  const { device, writes, last } = makeStubDevice()
  const lights = createLocalLights(device)
  const ancX = 520_960, ancY = 64, ancZ = 667_968
  const view = { eye: [521_000, 120, 668_120], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.6 }
  const shops = createShopLight()
  shops.show({}, joineryFront(10, 50))
  const [wanted] = emit(shops, { eyeX: view.eye[0], eyeY: view.eye[1], eyeZ: view.eye[2], fwdX: 0, fwdY: 0, fwdZ: -1 })

  writes.length = 0
  lights.beginFrame(view, ancX, ancY, ancZ, 'high', 1, 0.8)
  shops.lights(lights)
  lights.finishFrame()
  assert.equal(lights.count, 1)

  const f = new Float32Array(last(/^local lights$/).bytes)
  const o = 8 + 128
  const relX = f[o + 0], relY = f[o + 1], relZ = f[o + 2]
  const range = 1 / Math.sqrt(f[o + 3])
  const red = f[o + 8], green = f[o + 9], blue = f[o + 10]
  assert.ok(Math.abs(wanted.at[2] - 668_006.8) < 1e-4, `f64 world z preserved in shop-light: ${wanted.at[2]}`)
  assert.ok(Math.abs(relX - (wanted.at[0] - ancX)) < 0.1, `anchor-relative x: ${relX}`)
  assert.ok(Math.abs(relY - (wanted.at[1] - ancY)) < 0.1, `anchor-relative y: ${relY}`)
  assert.ok(Math.abs(relZ - (wanted.at[2] - ancZ)) < 0.1, `anchor-relative z: ${relZ}`)
  assert.ok(Math.abs(range - SHOP_RANGE) < 1, `full reach preserved (not traffic-signal clamped): ${range.toFixed(1)}`)
  assert.ok(Math.abs(red - wanted.rgb[0]) < 1e-3 && Math.abs(green - wanted.rgb[1]) < 1e-3 && Math.abs(blue - wanted.rgb[2]) < 1e-3,
    `full warm amber RGB preserved: ${[red, green, blue]} vs ${wanted.rgb}`)
})

await ok('zero NaN/Inf under hostile inputs and deterministic output across repeated calls', () => {
  const light = createShopLight()
  light.show({}, [
    pane([NaN, 17, 100]),
    pane([0, Infinity, 100]),
    pane([0, 17, 100], { normal: [0, 1, 0] }),
    pane([0, 17, 100], { width: -5 }),
    pane([0, 17, 100], { width: NaN }),
    pane([0, 17, 100], { luminance: Infinity }),
    pane([0, 17, 100], { rgb: [NaN, 0.5, 0.2] }),
    pane([0, 17, 100], { rgb: [0, 0, 0] }),
    pane([20, 17, 120], { normal: [0, 0, -1], width: 44 }),
    pane([-30, 17, 180], { normal: [1, 0, 0], width: 52 }),
  ])
  assert.equal(light.count, 3, 'invalid panes dropped; valid panes (and partially sanitized rgb) kept safely')
  // Corrupt sink values emit nothing and never throw or produce NaN.
  assert.equal(emit(light, { dark: NaN }).length, 0)
  assert.equal(emit(light, { eyeX: NaN }).length, 0)

  const a = emit(light, { eyeX: 0, eyeY: 20, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1, dark: 1 })
  const b = emit(light, { eyeX: 0, eyeY: 20, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1, dark: 1 })
  assert.deepEqual(a, b, 'deterministic output across frames')
  for (const s of a) {
    for (const v of [...s.at, ...s.dir, ...s.rgb, s.range, s.dHalf, s.cosOuter, s.cosInner, s.priority]) {
      assert.ok(Number.isFinite(v), `finite value expected, got ${v}`)
    }
  }
})

await ok('storefront-signs.ts and sf/main/local-lights.ts are wired cleanly end-to-end', async () => {
  const signsPass = readFileSync(new URL('../page/storefront-signs.ts', import.meta.url), 'utf8')
  assert.match(signsPass, /if \(march\) shopLight\.show\(self, panels\)/, 'storefront-signs.ts publishes panels to shopLight')
  assert.match(signsPass, /shopLight\.drop\(self\)/, 'storefront-signs.ts drops shopLight on clear()')

  const { createLocalLights: createSfLocalLights } = await import('../../games/voxels-world/places/sf/main/local-lights.ts')
  const runFrame = ({ dark = 1, podium = false, fastShade = false } = {}) => {
    const spots = []
    const localSink = {
      dark: 0, quality: 'high', eyeX: 0, eyeY: 0, eyeZ: 0, fwdX: 0, fwdY: 0, fwdZ: 1, clustered: null,
      beginFrame(v, _x, _y, _z, quality, lights) {
        this.quality = quality; this.dark = lights
        ;[this.eyeX, this.eyeY, this.eyeZ] = v.eye
        ;[this.fwdX, this.fwdY, this.fwdZ] = v.forward
      },
      addSpot: (...a) => spots.push(a),
      addPoint() {},
      addStreetLamps() {},
      finishFrame() {},
      clear() {},
    }
    const none = () => null
    createSfLocalLights({
      core: { world_kind: () => 0 }, pose: { x: 0, y: 20, z: 0 }, off: new Set(), started: 0, features: { lights() {} },
      march: { lights: dark, rain: 1, day: 1 - dark, localLights: localSink },
      getActiveFeatures: () => ({ fastShade, gi: !fastShade }), getActiveSpec: () => ({ gi: !fastShade }),
      getPodiumActive: () => podium, getClusterLightsEnabled: () => false,
      getPlayHooks: none, getStreetLife: none, getFalling: none, getSmoke: none, getPillars: none,
    }).updateLocalLights({ eye: [0, 20, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }, 0)
    return spots.length
  }

  const without = runFrame()
  const owner = {}
  shopLight.show(owner, [pane([0, 17, 120])])
  try {
    assert.equal(runFrame({ dark: 1 }), without + 1, 'lit shopfront adds 1 spot at night via sf/main/local-lights.ts')
    assert.equal(runFrame({ dark: 0 }), without, '0 shopfront spots by day')
    assert.equal(runFrame({ dark: 1, fastShade: true }), without, '0 shopfront spots on fastShade/min')
    assert.equal(runFrame({ dark: 1, podium: true }), without, '0 shopfront spots in podium showroom')
  } finally {
    shopLight.drop(owner)
  }
  assert.equal(runFrame({ dark: 1 }), without, '0 spots once dropped')
})

console.log(`shop-light: ${n} passed`)
