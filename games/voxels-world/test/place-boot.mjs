// Verification suite for #1506 Phase 2 (Wave 3C):
//   1. Static architectural gates:
//      - Zero `if (place === 'sf')` / `place?.id === 'sf'` / `LOCAL?.id === 'sf'` branches in engine/shared runtime.
//      - `games/voxels-world/places/sf/main.ts` boots via `createEngine` + `engine.use(...)` with zero `Tier2Slots` / 30-slot callback bag.
//      - Zero raw `globalThis.engine` accesses in `games/voxels-world/places/sf/main.ts` or `games/voxels-world/places/sf/main/*.ts` outside `compat-global.ts`.
//      - Zero hardcoded SF pier coordinates in `games/voxels-world/places/sf/main/pipelines.ts`.
//   2. San Francisco Place #1 (`places/sf/place.json`) manifest load, HTTP observation weather adapter,
//      `createEngine(config)` + `engine.use(...)` full lifecycle (`boot` -> `fixedUpdate` -> `frame` -> `render` -> `teardown`),
//      and `createCompatHarness()` single-owner facade behavior.
//   3. Synthetic non-SF Place manifest (`kyoto-coastal` corridor, `drivingSide: "left"`, `speedUnit: "kmh"`,
//      `Asia/Tokyo`, `policePresence: 0`, static weather adapter, `intro.enabled: false`) booting cleanly with zero SF leaks.
//   4. Failure paths: path-traversal `?place=` rejection, malformed inline manifest throwing `PlaceManifestError`,
//      and HTTP weather errors rejecting rather than turning failures into successes.
//
//   node games/voxels-world/test/place-boot.mjs
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as almanac from '../places/sf/almanac.ts'
import { localHour } from '../places/sf/almanac.ts'
import { getDefaultSpeedUnit, loadSpeedUnit, setDefaultSpeedUnit } from '../../../engine/page/hud-shell.ts'
import { WebGpuUnavailable } from '../../../engine/probe/gpu.ts'
import { bootWorldAndConfig, openGpuAndCore, requirePagedCore, sfBrickmapMode } from '../places/sf/main/boot.ts'
import { createCompatHarness } from '../places/sf/main/compat-global.ts'
import { buildCompatHarnessPlugin } from '../places/sf/main/compat-plugin.ts'
import { dismissFailCard, handleBootFailure } from '../places/sf/main/fail-card.ts'
import { modes } from '../../../engine/page/modes.ts'
import {
  PlaceManifestError,
  createEngine,
  isValidPlaceSlug,
  loadPlaceManifest,
  placeHasLoop,
  readInlinePlaceManifest,
  readPlaceArrivalExt,
  readPlaceAtmosphereExt,
  readPlaceRoutesExt,
  resolvePlaceWeatherAdapter,
} from '../../../engine/runtime/index.ts'
import { resolveStreetPlaceConfig } from '../../../kits/open-world/street/types.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE = join(HERE, '../../../engine')
const REPO = dirname(ENGINE)
const PAGE = join(HERE, '../places/sf')

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

function walkTs(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkTs(full, out)
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

function stripLineComments(src) {
  return src
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\*)/.test(line))
    .join('\n')
}

// ── 1. Static architectural gates ──
await check('SF and generated town unconditionally use paged SBV, legacy/live switches are removed, and missing pagedCore fails loudly', () => {
  for (const brickmap of [undefined, 'paged', 'live', 'legacy', 'off', '0']) {
    const q = brickmap ? new URLSearchParams({ brickmap }) : new URLSearchParams()
    assert.equal(sfBrickmapMode(q, true, 0), 'paged')
    assert.equal(sfBrickmapMode(q, false, 0), 'paged')
  }
  for (const fine of [1, 2]) {
    assert.equal(sfBrickmapMode(new URLSearchParams(), true, fine), 'paged')
    assert.equal(sfBrickmapMode(new URLSearchParams(), false, fine), 'paged')
  }
  // Missing pagedCore throws an explicit boot error instead of silently falling back to legacy.
  assert.throws(() => requirePagedCore(null), /Paged world requires a compiled core\.wasm module/)
  assert.throws(() => requirePagedCore(undefined), /Paged world requires a compiled core\.wasm module/)
  const fakeMod = {}
  assert.equal(requirePagedCore(fakeMod), fakeMod)
})

await check('zero place === "sf" or LOCAL?.id === "sf" branches in engine runtime, main/, far.ts, and street/', () => {
  const files = [
    ...walkTs(join(ENGINE, 'runtime')),
    join(PAGE, 'main.ts'),
    ...walkTs(join(PAGE, 'main')),
    join(ENGINE, 'page/far.ts'),
    ...walkTs(join(REPO, 'kits/open-world/street')),
  ]
  const forbidden = [
    { label: "place === 'sf' branch", re: /\bplace(?:\??\.(?:id|name))?\s*===?\s*['"]sf['"]/ },
    { label: "LOCAL?.id === 'sf' branch", re: /\bLOCAL\??\.id\s*===?\s*['"]sf['"]/ },
    { label: "placeId === 'sf' branch", re: /\bplaceId\s*===?\s*['"]sf['"]/ },
  ]
  const hits = []
  for (const file of files) {
    const code = stripLineComments(readFileSync(file, 'utf8'))
    const rel = relative(REPO, file)
    for (const rule of forbidden) {
      if (rule.re.test(code)) hits.push(`${rel}: ${rule.label}`)
    }
  }
  assert.deepEqual(hits, [], `Hardcoded SF place branches found:\n  ${hits.join('\n  ')}`)
})

await check('main.ts boots via createEngine + engine.use(...) with zero Tier2Slots callback bag', () => {
  const mainSrc = readFileSync(join(PAGE, 'main.ts'), 'utf8')
  const tier2Src = readFileSync(join(PAGE, 'main', 'tier2.ts'), 'utf8')
  assert.ok(mainSrc.includes('bootVoxelsWorldRuntime<GameServices>('), 'main.ts must use the shared game runtime')
  assert.ok(mainSrc.includes('.use(buildCoreGpuShellPlugin())'), 'main.ts must register plugins via engine.use(...)')
  const runtime = readFileSync(join(HERE, '../src/runtime.ts'), 'utf8')
  assert.match(runtime, /await loadPlaceManifest\(source\)/)
  assert.match(runtime, /await engine\.boot\(\)/)
  assert.ok(mainSrc.includes('engine.start()'), 'main.ts must start the loop via engine.start()')
  assert.equal(/\bconst slots\s*=\s*\{/.test(mainSrc), false, '30-slot late-bound `slots` bag must be retired from main.ts')
  assert.equal(/\binterface Tier2Slots\b/.test(tier2Src), false, '`Tier2Slots` must be retired from main/tier2.ts')
  assert.equal(/\bbootTier2\(ctx: EngineContext<GameServices>, gameplay: Gameplay\)/.test(tier2Src), true, 'tier2.ts must accept EngineContext<GameServices>')
})

await check('zero raw globalThis.engine accesses in main.ts or main/*.ts outside compat-global.ts', () => {
  const files = [join(PAGE, 'main.ts'), ...walkTs(join(PAGE, 'main'))]
  const hits = []
  for (const file of files) {
    if (file.endsWith('compat-global.ts')) continue
    const code = stripLineComments(readFileSync(file, 'utf8'))
    const rel = relative(REPO, file)
    if (/\bglobalThis\b[^\n]*\bengine\b/.test(code) || /\bwindow\.engine\b/.test(code)) {
      hits.push(rel)
    }
  }
  assert.deepEqual(hits, [], `Raw globalThis.engine access found outside compat-global.ts: ${hits.join(', ')}`)
})

await check('pipelines.ts reads marine piers from PlaceManifest instead of hardcoding SF lat/lon', () => {
  const pipeSrc = readFileSync(join(PAGE, 'main', 'pipelines.ts'), 'utf8')
  // The sound hears the piers, so it is held to the same rule.
  for (const src of [pipeSrc, readFileSync(join(PAGE, 'main', 'deferred-sound.ts'), 'utf8')]) {
    assert.equal(src.includes('37.79553'), false, 'Ferry Building lat must live in places/sf/place.json, not the pipelines or sound module')
    assert.equal(src.includes('-122.39344'), false, 'Ferry Building lon must live in places/sf/place.json, not the pipelines or sound module')
  }
  assert.ok(pipeSrc.includes('readPlaceAtmosphereExt'), 'pipelines.ts must read marine piers and bayHorizon from PlaceManifest extensions')
})

// ── 2. San Francisco Place #1 (`games/voxels-world/places/sf/place.json`) full lifecycle & capabilities ──
const sfManifestPath = join(REPO, 'games', 'voxels-world', 'places', 'sf', 'place.json')
assert.equal(existsSync(sfManifestPath), true, 'games/voxels-world/places/sf/place.json must exist')
const sfRaw = JSON.parse(readFileSync(sfManifestPath, 'utf8'))

await check('places/sf/place.json loads via direct, inline <script id="place-manifest">, and ?place=sf', async () => {
  const direct = await loadPlaceManifest({ manifest: sfRaw })
  assert.ok(direct)
  assert.equal(direct.id, 'sf')
  assert.equal(direct.timezone, 'America/Los_Angeles')
  assert.equal(direct.drivingSide, 'right')
  assert.equal(direct.speedUnit, 'mph')
  assert.equal(direct.weather.kind, 'http-observation')
  assert.equal(direct.activityProfile.preset, 'metropolis')
  assert.equal(direct.intro?.enabled, true)
  assert.equal(direct.intro?.scriptId, 'sf-bay-bridge-chase')
  assert.ok((direct.spawns?.length ?? 0) >= 4, 'SF manifest should declare player, arrival, meet, and delivery spawns')

  const atmo = readPlaceAtmosphereExt(direct)
  assert.equal(atmo.bayHorizon, true)
  assert.equal(atmo.marinePiers.length, 10)

  const arrival = readPlaceArrivalExt(direct)
  assert.equal(arrival.atCells?.length, 3)
  assert.equal(arrival.fallbackStartCells?.length, 2)

  const routes = readPlaceRoutesExt(direct)
  assert.ok(routes.delivery?.startM)
  assert.equal(direct.intro?.startHour, 6.48)
  assert.equal(routes.intro?.haze, 0.28)

  // Inline `<script id="place-manifest">`
  const mockDoc = {
    getElementById: (id) => (id === 'place-manifest' ? { textContent: JSON.stringify(sfRaw) } : null),
  }
  const inline = readInlinePlaceManifest(mockDoc)
  assert.equal(inline?.id, 'sf')

  // `?place=sf` query route
  let requestedUrl = ''
  const fetched = await loadPlaceManifest({
    query: new URLSearchParams('place=sf'),
    baseUrl: 'http://127.0.0.1:5740/city',
    fetch: async (url) => {
      requestedUrl = String(url)
      return new Response(JSON.stringify(sfRaw), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  assert.equal(requestedUrl, 'http://127.0.0.1:5740/places/sf/place.json')
  assert.equal(fetched?.id, 'sf')
})

await check('SF Place #1 boots cleanly on createEngine + plugins with HTTP weather adapter & compat facade', async () => {
  const sfPlace = await loadPlaceManifest({ manifest: sfRaw })
  assert.ok(sfPlace)
  const fixedNow = Date.parse('2026-11-25T04:45:00Z')
  const weatherAdapter = resolvePlaceWeatherAdapter(sfPlace, {
    baseUrl: 'https://voxels.world/sf/index.html',
    fetch: async () =>
      new Response(
        JSON.stringify({
          observed: {
            time: new Date(fixedNow - 300_000).toISOString(),
            present: ['-RA'],
            clouds: ['OVC'],
            visibility: 4000,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
  })
  assert.ok(weatherAdapter)
  const obs = await weatherAdapter.fetch({
    placeId: sfPlace.id,
    lat: sfPlace.origin.geo.lat,
    lon: sfPlace.origin.geo.lon,
    timezone: sfPlace.timezone,
    nowMs: fixedNow,
  })
  assert.equal(obs.condition, 'rain')

  // Failure path: HTTP 502 must reject, never turn into a fake clear success.
  const failingAdapter = resolvePlaceWeatherAdapter(sfPlace, {
    baseUrl: 'https://voxels.world/sf/index.html',
    fetch: async () => new Response('upstream error', { status: 502 }),
  })
  assert.ok(failingAdapter)
  await assert.rejects(
    failingAdapter.fetch({
      placeId: sfPlace.id,
      lat: sfPlace.origin.geo.lat,
      lon: sfPlace.origin.geo.lon,
      timezone: sfPlace.timezone,
      nowMs: fixedNow,
    }),
    /HTTP 502/,
  )

  const events = []
  let lastWallNowMs = 0
  const compat = createCompatHarness()
  const services = { compat, rendered: 0 }
  const engine = createEngine({
    place: sfPlace,
    weather: weatherAdapter,
    services,
    hsm: { attach: false },
    scheduler: null,
  })

  engine
    .use({
      id: 'place-runtime',
      order: 10,
      boot(ctx) {
        events.push(`boot:${ctx.place?.id}`)
        if (ctx.place) setDefaultSpeedUnit(ctx.place.speedUnit)
      },
      teardown() {
        events.push('teardown:place-runtime')
      },
    })
    .use({
      id: 'compat-harness',
      order: 20,
      requires: ['place-runtime'],
      boot(ctx) {
        events.push('boot:compat-harness')
        ctx.services.compat.mount()
        ctx.services.compat.define({
          get runtime() { return ctx.engine },
          get place() { return ctx.place },
        })
      },
      fixedUpdate(_ctx, step) {
        events.push(`fixed:${step.stepIndex}`)
      },
      frame(_ctx, info) {
        lastWallNowMs = info.wallNowMs
        events.push(`frame:${info.frameIndex}`)
      },
      render(ctx, info) {
        assert.equal(info.wallNowMs, lastWallNowMs)
        ctx.services.rendered++
        events.push(`render:${info.frameIndex}`)
      },
      teardown(ctx) {
        events.push('teardown:compat-harness')
        ctx.services.compat.detach()
      },
    })

  await engine.boot()
  const mountedObj = globalThis.engine
  assert.ok(mountedObj, 'compat-harness must mount single facade onto globalThis.engine')
  assert.equal(mountedObj.runtime, engine)
  assert.equal(mountedObj.place?.id, 'sf')
  // Attaching Tier-2 properties must preserve the exact facade identity (never overwrite globalThis.engine)
  // and safely override getter-only Tier-1 properties without throwing TypeError (regression for Tier-2 shaders/pace hydration).
  compat.define({ get shaders() { return { count: 1 } }, get pace() { return { status: 'tier1' } } })
  compat.attach({ extraFlag: 42, shaders: { count: 2 }, pace: { status: 'tier2' } })
  assert.equal(globalThis.engine, mountedObj)
  assert.equal(mountedObj.extraFlag, 42)
  assert.deepEqual(mountedObj.shaders, { count: 2 })
  assert.deepEqual(mountedObj.pace, { status: 'tier2' })

  const tickRes = engine.tick(1 / 60, 1234.5)
  assert.equal(tickRes.executed, true)
  assert.equal(tickRes.fixedSteps, 1)
  assert.equal(tickRes.rendered, true)
  assert.equal(lastWallNowMs, 1234.5)
  assert.equal(services.rendered, 1)

  const streetCfg = resolveStreetPlaceConfig(sfPlace)
  assert.equal(streetCfg.drivingSide, 'right')
  assert.equal(streetCfg.drivingSign, 1)
  assert.equal(streetCfg.speedUnit, 'mph')
  assert.equal(placeHasLoop(sfPlace, 'police-pursuit'), true)
  assert.equal(placeHasLoop(sfPlace, 'deliveries'), true)

  await engine.teardown()
  assert.equal(globalThis.engine, undefined, 'compat-harness teardown must cleanly detach globalThis.engine')
  assert.deepEqual(events, [
    'boot:sf',
    'boot:compat-harness',
    'fixed:0',
    'frame:1',
    'render:1',
    'teardown:compat-harness',
    'teardown:place-runtime',
  ])
})

await check('Tier-1 facade controls reach their services and survive the Tier-2 redefinition (#3024)', () => {
  const camera = { fov: 25.05, rests: true, pose: {}, view: () => ({}), first: null }
  const atmos = { hour: null, setHour(h) { this.hour = h } }
  const march = { rain: 0 }
  const env = { flags: 1, controls: {}, over: {}, seen: { first: 1 }, off: new Set(), pacing: { governor: { pin() {} } }, canvas: { width: 960, height: 540 } }
  const compat = createCompatHarness()
  const ctx = { engine: {}, place: null, services: { env, compat, camera: { controller: camera }, gpu: { atmos, pipelines: { march }, graphics: { scale: 1 } } } }
  const plugin = buildCompatHarnessPlugin()
  plugin.boot(ctx)
  try {
    const e = globalThis.engine
    assert.deepEqual([e.fov, e.hour, e.flags, e.rain, e.rests], [25.05, null, 1, 0, true], 'Tier 1 reads the live services')
    const asked = { fov: 70, hour: 12.5, flags: 0, rain: 0.25, rests: false }
    Object.assign(e, asked)
    const backing = () => ({ fov: camera.fov, hour: atmos.hour, flags: env.flags, rain: march.rain, rests: camera.rests })
    assert.deepEqual(backing(), asked, 'a write before Tier 2 reaches the service, not a dead property of the facade')

    // What local-ui.ts and tools-api.ts do to the same object once Tier 2 has loaded.
    Object.defineProperties(e, Object.getOwnPropertyDescriptors({
      get fov() { return camera.fov }, set fov(v) { camera.fov = v },
      get rests() { return camera.rests }, set rests(on) { camera.rests = on },
      get hour() { return atmos.hour }, set hour(h) { atmos.setHour(h) },
      get rain() { return march.rain }, set rain(v) { march.rain = v },
      get flags() { return env.flags }, set flags(v) { env.flags = v },
    }))
    assert.equal(globalThis.engine, e)
    assert.deepEqual({ fov: e.fov, hour: e.hour, flags: e.flags, rain: e.rain, rests: e.rests }, asked, 'Tier 2 keeps what was asked in Tier 1')
    e.fov = 55
    assert.equal(camera.fov, 55, 'Tier 2 setters still work')
  } finally {
    plugin.teardown(ctx)
  }
  assert.equal(globalThis.engine, undefined)
})

// ── 3. Synthetic non-SF Place manifest boot test ──
await check('synthetic non-SF corridor Place (left-hand, kmh, Asia/Tokyo, no police, static rain) boots with zero SF leaks', async () => {
  const prevDefaultUnit = getDefaultSpeedUnit()
  try {
    const kyotoRaw = {
      schemaVersion: 1,
      id: 'kyoto-coastal',
      name: 'Kyoto Coastal Highway',
      shape: 'corridor',
      origin: {
        local: [0, 0, 0],
        geo: { lat: 35.0116, lon: 135.7681, elevationM: 12 },
        projection: { kind: 'local-tangent', datum: 'WGS84' },
        cellSizeM: 0.1,
      },
      corridor: {
        centerline: [[0, 0], [0, -1500], [800, -3000]],
        playableHalfWidthM: 60,
        vistaRadiusM: 1200,
        floatingOriginChunkM: 1000,
      },
      timezone: 'Asia/Tokyo',
      weather: {
        kind: 'static',
        condition: 'rain',
        hour: 20,
      },
      drivingSide: 'left',
      speedUnit: 'kmh',
      naturalBiome: 'temperate-coastal-forest',
      builtBiome: 'japanese-rural-highway',
      activityProfile: {
        preset: 'scenic-highway',
        trafficDensity: 0.35,
        pedestrianDensity: 0.1,
        policePresence: 0,
        parkedVehicleDensity: 0.15,
        loops: ['free-roam', 'scenic-cruise'],
      },
      packs: {
        world: { uri: 'kyoto/world.json', format: 'brickmap-v1' },
      },
      spawns: [
        { id: 'trailhead', name: 'Coastal Overlook', position: [0, 2, 0], yawRad: 0, kind: 'player' },
      ],
      intro: {
        enabled: false,
      },
      extensions: {
        atmosphere: {
          bayHorizon: false,
          marinePiers: [],
        },
      },
    }

    const kyoto = await loadPlaceManifest({ manifest: kyotoRaw })
    assert.ok(kyoto)
    assert.equal(kyoto.id, 'kyoto-coastal')
    assert.equal(kyoto.shape, 'corridor')

    const weather = resolvePlaceWeatherAdapter(kyoto)
    assert.ok(weather)
    assert.equal(weather.id, 'static')

    const engine = createEngine({
      place: kyoto,
      weather,
      hsm: { attach: false },
      scheduler: null,
    })

    let bootSeenPlaceId = null
    engine.use({
      id: 'kyoto-place-runtime',
      boot(ctx) {
        bootSeenPlaceId = ctx.place?.id ?? null
        if (ctx.place) setDefaultSpeedUnit(ctx.place.speedUnit)
      },
    })

    await engine.boot()
    assert.equal(bootSeenPlaceId, 'kyoto-coastal')
    assert.equal(engine.state, 'running')

    // Speed unit defaults to Place's `kmh` when storage has no saved override, yet honors explicit player choice.
    const emptyStorage = { getItem: () => null }
    const explicitMphStorage = { getItem: (k) => (k === 'vw.speedUnit' ? 'mph' : null) }
    assert.equal(loadSpeedUnit(emptyStorage), 'kmh')
    assert.equal(loadSpeedUnit(explicitMphStorage), 'mph')

    // Street config respects left-hand driving, km/h, and activityProfile scaling.
    const streetCfg = resolveStreetPlaceConfig(kyoto)
    assert.equal(streetCfg.drivingSide, 'left')
    assert.equal(streetCfg.drivingSign, -1)
    assert.equal(streetCfg.speedUnit, 'kmh')
    assert.equal(streetCfg.trafficDensity, 0.35)
    assert.equal(streetCfg.pedestrianDensity, 0.1)
    assert.equal(streetCfg.policePresence, 0)

    // Activity loop gating disables SF-only loops automatically.
    assert.equal(placeHasLoop(kyoto, 'free-roam'), true)
    assert.equal(placeHasLoop(kyoto, 'scenic-cruise'), true)
    assert.equal(placeHasLoop(kyoto, 'police-pursuit'), false)
    assert.equal(placeHasLoop(kyoto, 'deliveries'), false)
    assert.equal(placeHasLoop(kyoto, 'garages'), false)
    assert.equal(placeHasLoop(kyoto, 'auto-stores'), false)

    // Atmosphere extension reports no bay horizon and zero piers.
    const atmo = readPlaceAtmosphereExt(kyoto)
    assert.equal(atmo.bayHorizon, false)
    assert.deepEqual(atmo.marinePiers, [])

    // Timezone helper computes Asia/Tokyo (UTC+9) cleanly.
    const utcMorning = Date.parse('2026-11-25T00:30:00Z')
    assert.equal(localHour(utcMorning, kyoto.timezone), 9.5)

    // Modes uses the Place's timezone, geo coordinates, and static weather adapter without hitting /weather.
    let skyHour = null
    let setSkyHour = null
    let weatherSet = 'clear'
    const m = modes({
      almanac,
      sky: {
        get weather() { return weatherSet },
        set(w) { weatherSet = w },
        get hour() { return skyHour },
        glide(h) { skyHour = h },
        get moving() { return false },
        step() {},
      },
      hour: () => skyHour,
      setHour(h) { skyHour = h },
      setSky(h) { setSkyHour = h; skyHour = h; return true },
      pinned: false,
      weather: 'http://should-not-be-fetched.invalid/weather',
      place: kyoto,
      weatherAdapter: engine.weather,
      now: () => utcMorning,
    })
    m.choose('sf')
    // Allow microtask for static weather adapter promise resolution.
    await Promise.resolve()
    await Promise.resolve()
    m.step(0.5)
    assert.equal(setSkyHour, 9.5, 'live sky must compute local hour from Kyoto Asia/Tokyo timezone')
    assert.equal(weatherSet, 'rain', 'live sky must apply static rain from Kyoto WeatherAdapter')

    await engine.teardown()
  } finally {
    setDefaultSpeedUnit(prevDefaultUnit)
  }
})

// ── 4. Input validation & failure paths ──
await check('invalid ?place= traversal slugs and malformed inline manifests fail loudly', async () => {
  assert.equal(isValidPlaceSlug('sf'), true)
  assert.equal(isValidPlaceSlug('kyoto-coastal'), true)
  assert.equal(isValidPlaceSlug('../etc'), false)
  assert.equal(isValidPlaceSlug('SF_UPPER'), false)

  await assert.rejects(
    loadPlaceManifest({ query: new URLSearchParams('place=../secret') }),
    /invalid \?place=/,
  )

  const badDoc = {
    getElementById: (id) => (id === 'place-manifest' ? { textContent: JSON.stringify({ id: 'broken' }) } : null),
  }
  assert.throws(() => readInlinePlaceManifest(badDoc), PlaceManifestError)
})

// ── 5. Regressions from pre-push review (rewind/freeze clock, burst non-double-step, non-SF gating) ──
await check('rewind freeze and backward rewind under createEngine keep simTime frozen and move worldCursor strictly backwards', async () => {
  let rewindState = 'live'
  let rewindClock = 0
  let prevClock = null
  const engine = createEngine({
    hsm: { attach: false },
    scheduler: null,
  })
  engine.use({
    id: 'rewind-clock-bridge',
    frame(ctx, info) {
      if (rewindState === 'live') {
        rewindClock += info.rawDt
      } else if (rewindState === 'rewinding') {
        rewindClock = Math.max(0, rewindClock - 0.05)
      }
      if (prevClock !== null) {
        ctx.clock.applyRewindDelta(rewindClock - prevClock, info.rawDt, info.wallNowMs, true)
      }
      prevClock = rewindClock
    },
  })
  await engine.boot()

  // Live for 5 frames @ 0.1s each -> simTime = 0.5, worldCursor = 0.5.
  for (let i = 1; i <= 5; i++) engine.tick(0.1, i * 100)
  const frozenSimTime = engine.clock.simTime
  const frozenWorldCursor = engine.clock.worldCursor
  assert.ok(Math.abs(frozenSimTime - 0.5) < 1e-9, `expected ~0.5 live simTime, got ${frozenSimTime}`)
  assert.ok(Math.abs(frozenWorldCursor - 0.5) < 1e-9, `expected ~0.5 live worldCursor, got ${frozenWorldCursor}`)

  // Freeze for 10 ticks without touching clock rate: simTime and worldCursor must stay bit-for-bit frozen.
  rewindState = 'frozen'
  for (let i = 6; i <= 15; i++) {
    engine.tick(0.1, i * 100)
    assert.equal(engine.clock.simTime, frozenSimTime, `simTime drifted on frozen tick ${i}`)
    assert.equal(engine.clock.worldCursor, frozenWorldCursor, `worldCursor drifted on frozen tick ${i}`)
  }

  // Rewind backwards by 0.05s for 4 ticks: worldCursor must move strictly backwards by -0.20s, simTime stays frozen.
  rewindState = 'rewinding'
  for (let i = 16; i <= 19; i++) {
    engine.tick(0.1, i * 100)
    assert.equal(engine.clock.simTime, frozenSimTime, `simTime advanced during rewind tick ${i}`)
  }
  assert.ok(
    Math.abs(engine.clock.worldCursor - (frozenWorldCursor - 0.2)) < 1e-9,
    `expected worldCursor ~${frozenWorldCursor - 0.2}, got ${engine.clock.worldCursor}`,
  )

  await engine.teardown()
})

await check('stopping external engine scheduler during burst prevents double-stepping simClock', async () => {
  let scheduled = null
  let rafTicks = 0
  const scheduler = {
    requestFrame(cb) { scheduled = cb; return 1 },
    cancelFrame() { scheduled = null },
  }
  const engine = createEngine({
    hsm: { attach: false },
    scheduler,
  })
  engine.use({
    id: 'burst-probe',
    frame() { rafTicks++ },
  })
  await engine.boot()
  engine.start()
  assert.ok(scheduled, 'engine.start() must schedule rAF')

  // Simulate burst: stop engine loop, step clock once per burst frame, resume engine loop.
  engine.stop()
  assert.equal(scheduled, null, 'engine.stop() must cancel pending rAF during burst')
  const before = engine.clock.simTime
  for (let i = 0; i < 4; i++) engine.clock.step(0.05, 1000 + i * 50)
  assert.equal(rafTicks, 0, 'no external rAF ticks may fire during burst')
  assert.ok(Math.abs(engine.clock.simTime - (before + 0.2)) < 1e-9, 'burst must advance simClock strictly once per burst frame')

  engine.start()
  assert.ok(scheduled, 'engine.start() must resume rAF after burst')
  await engine.teardown()
})

await check('missing PlaceManifest defaults bayHorizon to false and non-SF intro scriptId does not trigger SF intro', () => {
  assert.equal(readPlaceAtmosphereExt(null).bayHorizon, false)
  const bootSrc = readFileSync(join(REPO, 'games/voxels-world/places/sf/main/boot.ts'), 'utf8')
  const playSrc = readFileSync(join(REPO, 'games/voxels-world/places/sf/main/play-features.ts'), 'utf8')
  const mainSrc = readFileSync(join(REPO, 'games/voxels-world/places/sf/main.ts'), 'utf8')
  const farSrc = readFileSync(join(REPO, 'engine/page/far.ts'), 'utf8')
  const pipeSrc = readFileSync(join(REPO, 'games/voxels-world/places/sf/main/pipelines.ts'), 'utf8')
  assert.match(bootSrc, /SUPPORTED_INTRO_SCRIPTS\s*=\s*new Set\(\['sf-bay-bridge-chase'\]\)/)
  assert.match(playSrc, /hasSupportedIntroScript\(/)
  assert.match(mainSrc, /hasSupportedIntroScript\(/)
  assert.equal(/bayHorizon\s*\?\?\s*Boolean\(LOCAL\?\.far\)/.test(farSrc), false, 'far.ts must default bayHorizon to false')
  assert.equal(/atmosphereExt\.bayHorizon\s*:\s*Boolean\(LOCAL\?\.far\)/.test(pipeSrc), false, 'pipelines.ts must default bayHorizon to false when place is null')
})

// ── 6. Boot recovery, resource cleanup, failure diagnostics, and repeated restart (#1669) ──
await check('openGpuAndCore destroys acquired GPUDevice if core.wasm fails to load', async () => {
  let destroyed = false
  const fakeGpu = {
    device: { destroy() { destroyed = true } },
    adapter: { limits: {} },
    format: 'bgra8unorm',
    sceneFormat: 'rgba16float',
    canF16: false,
    canAstc: false,
    canBc: false,
    canTime: false,
    faults: [],
    ledger: { snapshot: () => ({}) },
    pipelines: {},
    onLost: () => {},
  }
  await assert.rejects(
    openGpuAndCore({
      openGpuFn: async () => fakeGpu,
      openCoreFn: async () => { throw new Error('core.wasm HTTP 500') },
    }),
    /core\.wasm HTTP 500/,
  )
  assert.equal(destroyed, true, 'GPUDevice must be destroyed when parallel WASM core initialization fails')
})

await check('bootWorldAndConfig throws WebGpuUnavailable when canvas.getContext("webgpu") returns null', async () => {
  const fakeGpu = {
    device: { limits: { maxStorageBufferBindingSize: 128 << 20, maxBufferSize: 256 << 20 }, destroy() {} },
    adapter: { limits: { maxTextureDimension2D: 8192, maxBufferSize: 256 << 20, maxStorageBufferBindingSize: 128 << 20 } },
    format: 'bgra8unorm',
    sceneFormat: 'rgba16float',
    canF16: false,
    canAstc: false,
    canBc: false,
    canTime: false,
    faults: [],
    ledger: { snapshot: () => ({}) },
    pipelines: {},
    onLost: () => {},
  }
  await assert.rejects(
    bootWorldAndConfig({
      gpu: fakeGpu,
      innerInit: {},
      query: new URLSearchParams(),
      canvas: { getContext: () => null },
      laid: { w: 1280, h: 720 },
      phone: false,
      stageWorkbench: false,
      podiumActive: false,
      report: { env: {} },
      isLost: () => false,
      place: null,
    }),
    (err) => err instanceof WebGpuUnavailable && /Canvas WebGPU context unavailable/.test(err.message),
  )
})

await check('handleBootFailure preserves first root-cause failure and dismissFailCard resets recovery state', async () => {
  dismissFailCard()
  const statuses = []
  const notes = []
  const posts = []
  const deps = {
    over: { status: (s) => statuses.push(s) },
    report: { notes },
    post: async (stage) => { posts.push(stage); return true },
  }
  const origErr = console.error
  console.error = () => {}
  try {
    await handleBootFailure(new Error('root-cause: core.wasm missing'), deps)
    await handleBootFailure(new Error('secondary cascading error'), deps)
    assert.equal(statuses.length, 1, 'cascading secondary error must not clobber the first root-cause failure status')
    assert.match(statuses[0], /root-cause: core\.wasm missing/)
    assert.equal(posts.length, 1, 'post("error") fires once for the primary failure')
    assert.equal(notes.length, 2, 'both primary and secondary errors are still recorded in report.notes for diagnostics')

    // After dismissFailCard() (e.g. user clicked Try again), a subsequent failure reports freshly.
    dismissFailCard()
    await handleBootFailure(new Error('retry attempt failed'), deps)
    assert.equal(statuses.length, 2)
    assert.match(statuses[1], /retry attempt failed/)
    assert.equal(posts.length, 2)
  } finally {
    console.error = origErr
    dismissFailCard()
  }
})

await check('SF Place #1 survives 3 repeated boot -> tick -> teardown restart cycles cleanly', async () => {
  const sfPlace = await loadPlaceManifest({ manifest: sfRaw })
  assert.ok(sfPlace)
  for (let cycle = 1; cycle <= 3; cycle++) {
    const compat = createCompatHarness()
    const events = []
    const engine = createEngine({
      place: sfPlace,
      services: { compat, cycle },
      hsm: { attach: false },
      scheduler: null,
    })
    engine.use({
      id: 'sf-cycle-plugin',
      boot(ctx) {
        events.push(`boot:${cycle}`)
        ctx.services.compat.mount()
        ctx.services.compat.define({ get cycle() { return cycle }, get runtime() { return ctx.engine } })
      },
      frame() { events.push(`frame:${cycle}`) },
      teardown(ctx) {
        events.push(`teardown:${cycle}`)
        ctx.services.compat.detach()
      },
    })
    await engine.boot()
    assert.equal(engine.state, 'running')
    assert.equal(globalThis.engine?.cycle, cycle)
    const tick = engine.tick(1 / 60, cycle * 100)
    assert.equal(tick.executed, true)
    await engine.teardown()
    assert.equal(engine.state, 'stopped')
    assert.equal(globalThis.engine, undefined, `cycle ${cycle}: globalThis.engine must detach cleanly on teardown`)
    assert.deepEqual(events, [`boot:${cycle}`, `frame:${cycle}`, `teardown:${cycle}`])
  }
})

console.log(`PASS: place-boot (${passed} checks)`)
