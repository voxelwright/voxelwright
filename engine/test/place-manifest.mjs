// Automated verification for Wave 3A (#1506):
//   - `PlaceManifest` (`place.json`) schema & runtime validator (`engine/page/runtime/place-manifest.ts`):
//     both `bbox` and `corridor` shapes, `drivingSide` (`right`/`left`), `speedUnit` (`mph`/`kmh`),
//     composable `naturalBiome` + `builtBiome`, `activityProfile` presets & custom ranges,
//     geo projection & IANA timezone validation, pluggable global weather adapters, safe pack URIs,
//     invalid manifest rejection, and zero San Francisco / outer-layer leakage in `engine/page/runtime/`.
//
//   node engine/test/place-manifest.mjs

import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACTIVITY_PRESETS,
  PLACE_MANIFEST_SCHEMA_VERSION,
  PlaceManifestError,
  createStaticWeatherAdapter,
  createWeatherAdapterRegistry,
  drivingSideSign,
  getCorridorLengthM,
  getPlaceLocalBounds,
  isBboxPlace,
  isCorridorPlace,
  parsePlaceManifest,
  speedFromMps,
  validatePlaceManifest,
} from '../page/runtime/place-manifest.ts'

const failures = []
let checks = 0
const check = async (what, fn) => {
  checks++
  try {
    await fn()
    console.log(`  ok   ${what}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.log(`  FAIL ${what}: ${msg}`)
    failures.push(what)
  }
}

function makeBboxCityManifest(overrides = {}) {
  return {
    schemaVersion: PLACE_MANIFEST_SCHEMA_VERSION,
    id: 'harbor-metro',
    name: 'Harbor Metro',
    shape: 'bbox',
    bounds: { minX: -2400, maxX: 2400, minZ: -1800, maxZ: 2200, minY: -20, maxY: 320 },
    origin: {
      local: [0, 0, 0],
      geo: { lat: 46.4825, lon: 30.7233, elevationM: 42 },
      projection: { kind: 'utm', zone: 36, hemisphere: 'N', offsetM: [325000, 5150000], datum: 'WGS84' },
      cellSizeM: 0.1,
    },
    timezone: 'Europe/Kyiv',
    weather: {
      kind: 'http-observation',
      endpoint: 'https://weather.example.org/v1/harbor',
      pollIntervalSec: 300,
      stationId: 'UKOO',
      fallback: 'clear',
    },
    drivingSide: 'right',
    speedUnit: 'kmh',
    naturalBiome: 'coastal-steppe',
    builtBiome: 'port-masonry-urban',
    secondaryBiomes: {
      natural: ['sea-cliff-scrub'],
      built: ['industrial-dockyard', 'historic-boulevard'],
    },
    activityProfile: { ...ACTIVITY_PRESETS.city, loops: [...ACTIVITY_PRESETS.city.loops] },
    packs: {
      world: { uri: 'packs/world/tiles.json', format: 'voxel-tiles-v1', integrity: 'sha256-abc123' },
      far: { uri: 'packs/far/horizon.bin', format: 'far-rings-v1' },
      roads: { uri: 'packs/roads/graph.json', format: 'junction-graph-v1' },
      landmarks: { uri: 'packs/landmarks/index.json' },
      furniture: { uri: 'packs/furniture/props.bin' },
      audio: { uri: 'packs/audio/ambience.json' },
      extra: {
        transit: { uri: 'packs/transit/trams.json', format: 'json' },
      },
    },
    spawns: [
      { id: 'central-plaza', name: 'Central Plaza', position: [12, 0.5, -40], yawRad: 0.25, kind: 'arrival' },
      { id: 'port-garage', position: [-320, 0, 180], yawRad: Math.PI, kind: 'garage' },
    ],
    intro: {
      enabled: true,
      scriptId: 'harbor-opening',
      spawnId: 'central-plaza',
      startHour: 7.5,
      weather: 'clear',
    },
    extensions: {
      radioPreset: 'coastal-fm',
    },
    ...overrides,
  }
}

function makeCorridorManifest(overrides = {}) {
  return {
    schemaVersion: PLACE_MANIFEST_SCHEMA_VERSION,
    id: 'highland-pass',
    name: 'Highland Scenic Pass',
    shape: 'corridor',
    corridor: {
      centerline: [
        [0, 0],
        [300, 400],
        [900, 400],
        [900, 1200],
      ],
      playableHalfWidthM: 150,
      vistaRadiusM: 45_000,
      floatingOriginChunkM: 1024,
      minY: 0,
      maxY: 1600,
    },
    origin: {
      local: [0, 0, 0],
      geo: { lat: 57.1497, lon: -4.2247, elevationM: 120 },
      projection: { kind: 'local-tangent', datum: 'WGS84' },
      cellSizeM: 0.1,
    },
    timezone: 'Europe/London',
    weather: {
      kind: 'custom',
      adapterId: 'open-meteo',
      fallback: 'overcast',
      params: { refreshSec: 600, includeGusts: true, model: 'ukmo' },
    },
    drivingSide: 'left',
    speedUnit: 'mph',
    naturalBiome: 'highland-moor',
    builtBiome: 'stone-village-highway',
    activityProfile: {
      preset: 'scenic-highway',
      trafficDensity: 0.2,
      pedestrianDensity: 0.04,
      policePresence: 0.15,
      parkedVehicleDensity: 0.08,
      loops: ['free-roam', 'scenic-cruise', 'street-dares'],
    },
    packs: {
      world: { uri: './packs/corridor-world.bin', format: 'voxel-corridor-v1' },
      far: { uri: 'https://cdn.example.org/highland/far.bin' },
    },
    ...overrides,
  }
}

function makeSyntheticCanaryManifest(overrides = {}) {
  return {
    schemaVersion: PLACE_MANIFEST_SCHEMA_VERSION,
    id: 'canary-left-kmh',
    name: 'Synthetic Left-Drive Test Block',
    shape: 'bbox',
    bounds: { minX: -128, maxX: 128, minZ: -128, maxZ: 128 },
    origin: {
      local: [0, 0, 0],
      geo: { lat: 35.6762, lon: 139.6503 },
      projection: { kind: 'synthetic', metersPerUnit: 1 },
    },
    timezone: 'Asia/Tokyo',
    weather: { kind: 'static', condition: 'fog', hour: 6.25, temperatureC: 14, windSpeedMps: 3.5, windDirDeg: 180 },
    drivingSide: 'left',
    speedUnit: 'kmh',
    naturalBiome: 'synthetic-flat',
    builtBiome: 'synthetic-grid',
    activityProfile: {
      preset: 'custom',
      trafficDensity: 0.4,
      pedestrianDensity: 0.25,
      policePresence: 0,
      loops: ['free-roam'],
    },
    packs: {
      world: { uri: 'http://127.0.0.1:8787/packs/world.bin' },
    },
    ...overrides,
  }
}

await check('validates full bbox city manifest (right-hand drive, kmh, UTM, http-observation weather)', () => {
  const raw = makeBboxCityManifest()
  const res = validatePlaceManifest(raw)
  assert.equal(res.ok, true)
  assert.deepEqual(res.issues, [])
  assert.equal(isBboxPlace(res.value), true)
  assert.equal(isCorridorPlace(res.value), false)
  assert.equal(res.value.drivingSide, 'right')
  assert.equal(res.value.speedUnit, 'kmh')
  assert.equal(res.value.naturalBiome, 'coastal-steppe')
  assert.equal(res.value.builtBiome, 'port-masonry-urban')
  assert.deepEqual(getPlaceLocalBounds(res.value), raw.bounds)

  // Round-trip via JSON string using parsePlaceManifest
  const parsed = parsePlaceManifest(JSON.stringify(raw))
  assert.deepEqual(parsed, res.value)
})

await check('validates corridor scenic highway manifest (left-hand drive, mph, local-tangent, custom weather)', () => {
  const raw = makeCorridorManifest()
  const parsed = parsePlaceManifest(raw)
  assert.equal(isCorridorPlace(parsed), true)
  assert.equal(isBboxPlace(parsed), false)
  assert.equal(parsed.drivingSide, 'left')
  assert.equal(parsed.speedUnit, 'mph')
  assert.equal(parsed.corridor.floatingOriginChunkM, 1024)
  assert.equal(parsed.weather.kind, 'custom')
  assert.equal(parsed.weather.adapterId, 'open-meteo')

  // Polyline length: hypot(300, 400)=500 + 600 + 800 = 1900 m
  assert.equal(getCorridorLengthM(parsed.corridor), 1900)
  // Inflated local bounds: [0..900] +/- 150 on X, [0..1200] +/- 150 on Z
  assert.deepEqual(getPlaceLocalBounds(parsed), {
    minX: -150,
    maxX: 1050,
    minZ: -150,
    maxZ: 1350,
    minY: 0,
    maxY: 1600,
  })
})

await check('validates minimal synthetic canary manifest and applies default cellSizeM and elevationM', () => {
  const parsed = parsePlaceManifest(makeSyntheticCanaryManifest())
  assert.equal(parsed.origin.cellSizeM, 0.1)
  assert.equal(parsed.origin.geo.elevationM, 0)
  assert.equal(parsed.origin.projection.kind, 'synthetic')
  assert.equal(parsed.drivingSide, 'left')
  assert.equal(parsed.speedUnit, 'kmh')
  assert.equal(parsed.weather.kind, 'static')
  assert.equal(parsed.weather.hour, 6.25)
})

await check('validates web-mercator projection and every canonical ACTIVITY_PRESETS entry', () => {
  for (const [presetName, profile] of Object.entries(ACTIVITY_PRESETS)) {
    const raw = makeSyntheticCanaryManifest({
      id: `place-${presetName}`,
      origin: {
        local: [0, 0, 0],
        geo: { lat: 51.5074, lon: -0.1278, elevationM: 11 },
        projection: { kind: 'web-mercator', offsetM: [-14226, 6711542], datum: 'WGS84' },
      },
      activityProfile: { ...profile, loops: [...profile.loops] },
    })
    const res = validatePlaceManifest(raw)
    assert.equal(res.ok, true, `preset ${presetName} failed: ${JSON.stringify(res.issues)}`)
    assert.equal(res.value.activityProfile.preset, presetName)
  }
})

await check('defensively clones validated manifest so mutating raw input cannot corrupt it', () => {
  const raw = makeBboxCityManifest()
  const res = validatePlaceManifest(raw)
  assert.equal(res.ok, true)
  raw.origin.local[0] = 99999
  raw.activityProfile.loops.push('mutated-loop')
  raw.packs.world.uri = 'mutated.bin'
  raw.spawns[0].position[1] = -500
  assert.deepEqual(res.value.origin.local, [0, 0, 0])
  assert.equal(res.value.activityProfile.loops.includes('mutated-loop'), false)
  assert.equal(res.value.packs.world.uri, 'packs/world/tiles.json')
  assert.equal(res.value.spawns?.[0].position[1], 0.5)
})

await check('drivingSideSign, speedFromMps, static weather adapter, and weather adapter registry work as specified', async () => {
  assert.equal(drivingSideSign('right'), 1)
  assert.equal(drivingSideSign('left'), -1)
  assert.equal(speedFromMps(10, 'kmh'), 36)
  assert.ok(Math.abs(speedFromMps(10, 'mph') - 22.369362920544) < 1e-9)
  assert.equal(speedFromMps(Number.NaN, 'mph'), 0)
  assert.equal(speedFromMps(Number.POSITIVE_INFINITY, 'kmh'), 0)

  const staticAdapter = createStaticWeatherAdapter(
    { kind: 'static', condition: 'rain', temperatureC: 11, windSpeedMps: 6, windDirDeg: 240 },
    'local-rain',
  )
  const obs = await staticAdapter.fetch({
    placeId: 'highland-pass',
    lat: 57.15,
    lon: -4.22,
    timezone: 'Europe/London',
    nowMs: 1_700_000_000_000,
  })
  assert.equal(obs.condition, 'rain')
  assert.equal(obs.precipitation, 1)
  assert.equal(obs.cloudCover, 1)
  assert.equal(obs.fogDensity, 0)
  assert.equal(obs.temperatureC, 11)
  assert.equal(obs.source, 'local-rain')

  const registry = createWeatherAdapterRegistry([staticAdapter])
  assert.equal(registry.has('local-rain'), true)
  assert.equal(registry.get('local-rain'), staticAdapter)
  assert.deepEqual(registry.list(), ['local-rain'])
  assert.throws(
    () => registry.register({ id: 'Invalid ID!', async fetch() { return obs } }),
    /lowercase slug/,
  )
})

await check('rejects non-object roots, malformed JSON, wrong schemaVersion, and unknown top-level keys', () => {
  for (const bad of [null, undefined, 42, 'text', []]) {
    const res = validatePlaceManifest(bad)
    assert.equal(res.ok, false)
    assert.equal(res.issues[0].path, '$')
  }
  assert.throws(() => parsePlaceManifest('{not-json'), PlaceManifestError)

  const badVersionAndTypo = makeSyntheticCanaryManifest({
    schemaVersion: 2,
    driving_side: 'left',
  })
  const res = validatePlaceManifest(badVersionAndTypo)
  assert.equal(res.ok, false)
  const paths = new Set(res.issues.map((i) => i.path))
  assert.equal(paths.has('schemaVersion'), true)
  assert.equal(paths.has('driving_side'), true)
})

await check('rejects conflicting shape/bounds/corridor combinations and degenerate geometry', () => {
  // bbox with extra corridor
  const bboxWithCorridor = makeBboxCityManifest({
    corridor: { centerline: [[0, 0], [10, 0]], playableHalfWidthM: 20, vistaRadiusM: 100 },
  })
  let res = validatePlaceManifest(bboxWithCorridor)
  assert.equal(res.ok, false)
  assert.ok(res.issues.some((i) => i.path === 'corridor'))

  // corridor with extra bounds
  const corridorWithBounds = makeCorridorManifest({
    bounds: { minX: -10, maxX: 10, minZ: -10, maxZ: 10 },
  })
  res = validatePlaceManifest(corridorWithBounds)
  assert.equal(res.ok, false)
  assert.ok(res.issues.some((i) => i.path === 'bounds'))

  // inverted bbox & elevation bounds
  res = validatePlaceManifest(
    makeBboxCityManifest({
      bounds: { minX: 100, maxX: 100, minZ: 50, maxZ: 10, minY: 20, maxY: 10 },
    }),
  )
  assert.equal(res.ok, false)
  assert.ok(res.issues.some((i) => i.path === 'bounds.maxX'))
  assert.ok(res.issues.some((i) => i.path === 'bounds.maxZ'))
  assert.ok(res.issues.some((i) => i.path === 'bounds.maxY'))

  // degenerate corridor: zero-length centerline + vista < playableHalfWidthM + bad floatingOriginChunkM
  res = validatePlaceManifest(
    makeCorridorManifest({
      corridor: {
        centerline: [[5, 5], [5, 5]],
        playableHalfWidthM: 200,
        vistaRadiusM: 100,
        floatingOriginChunkM: 0,
      },
    }),
  )
  assert.equal(res.ok, false)
  assert.ok(res.issues.some((i) => i.path === 'corridor.centerline'))
  assert.ok(res.issues.some((i) => i.path === 'corridor.vistaRadiusM'))
  assert.ok(res.issues.some((i) => i.path === 'corridor.floatingOriginChunkM'))
})

await check('rejects invalid origin, projection, IANA timezone, drivingSide, speedUnit, and biome slugs', () => {
  const bad = makeBboxCityManifest({
    id: 'Bad ID',
    name: '   ',
    origin: {
      local: [0, Number.NaN, 0],
      geo: { lat: 91, lon: -181, elevationM: Number.POSITIVE_INFINITY },
      projection: { kind: 'utm', zone: 61, hemisphere: 'E', offsetM: [0] },
      cellSizeM: 0,
    },
    timezone: 'Mars/Olympus',
    drivingSide: 'center',
    speedUnit: 'knots',
    naturalBiome: 'UPPER_INVALID',
    builtBiome: '',
    secondaryBiomes: { natural: ['dup', 'dup'] },
  })
  const res = validatePlaceManifest(bad)
  assert.equal(res.ok, false)
  const paths = new Set(res.issues.map((i) => i.path))
  for (const expected of [
    'id',
    'name',
    'origin.local',
    'origin.geo.lat',
    'origin.geo.lon',
    'origin.geo.elevationM',
    'origin.projection.zone',
    'origin.projection.hemisphere',
    'origin.projection.offsetM',
    'origin.cellSizeM',
    'timezone',
    'drivingSide',
    'speedUnit',
    'naturalBiome',
    'builtBiome',
    'secondaryBiomes.natural[1]',
  ]) {
    assert.equal(paths.has(expected), true, `expected validation issue at "${expected}", got: ${[...paths].join(', ')}`)
  }
})

await check('rejects invalid activityProfile ranges, duplicate loops, unsafe pack URIs, and dangling intro.spawnId', () => {
  const bad = makeBboxCityManifest({
    activityProfile: {
      preset: 'megalopolis',
      trafficDensity: -0.1,
      pedestrianDensity: 2.5,
      policePresence: Number.NaN,
      parkedVehicleDensity: 3,
      loops: ['free-roam', 'free-roam', 'Bad Loop'],
    },
    packs: {
      world: { uri: '../escape/world.bin' },
      far: { uri: 'javascript:alert(1)' },
      roads: { uri: 'http://example.com/unencrypted.json' },
      landmarks: { uri: '//protocol-relative.example/l.bin' },
      unknownPack: { uri: 'packs/x.bin' },
    },
    spawns: [
      { id: 'dup-spawn', position: [0, 0, 0], yawRad: 0 },
      { id: 'dup-spawn', position: [1, 0, 0], yawRad: Number.NaN },
    ],
    intro: {
      enabled: true,
      spawnId: 'missing-spawn',
      startHour: 24,
      weather: 'acid-rain',
    },
  })
  const res = validatePlaceManifest(bad)
  assert.equal(res.ok, false)
  const paths = new Set(res.issues.map((i) => i.path))
  for (const expected of [
    'activityProfile.preset',
    'activityProfile.trafficDensity',
    'activityProfile.pedestrianDensity',
    'activityProfile.policePresence',
    'activityProfile.parkedVehicleDensity',
    'activityProfile.loops[1]',
    'activityProfile.loops[2]',
    'packs.world.uri',
    'packs.far.uri',
    'packs.roads.uri',
    'packs.landmarks.uri',
    'packs.unknownPack',
    'spawns[1].id',
    'spawns[1].yawRad',
    'intro.spawnId',
    'intro.startHour',
    'intro.weather',
  ]) {
    assert.equal(paths.has(expected), true, `expected validation issue at "${expected}", got: ${[...paths].join(', ')}`)
  }

  // parsePlaceManifest throws PlaceManifestError containing all issues
  assert.throws(
    () => parsePlaceManifest(bad),
    (err) => err instanceof PlaceManifestError && err.issues.length === res.issues.length && err.message.includes('intro.spawnId'),
  )
})

await check('regression: rejects backslash/encoded traversal URIs, numeric UTC offsets, dangling intro.spawnId without spawns, and deeply clones/validates extensions', () => {
  // Backslashes, mixed host separators, percent-encoded dots/slashes in packs & weather endpoints
  const badUris = makeBboxCityManifest({
    weather: {
      kind: 'http-observation',
      endpoint: '/\\evil.example/weather',
      pollIntervalSec: 60,
      fallback: 'clear',
    },
    packs: {
      world: { uri: 'packs/%2e%2e/secret.bin' },
      far: { uri: 'packs\\far.bin' },
      roads: { uri: 'packs/%2f/roads.bin' },
    },
    timezone: '+05:30',
    spawns: undefined,
    intro: { enabled: true, spawnId: 'orphan-spawn' },
  })
  const res = validatePlaceManifest(badUris)
  assert.equal(res.ok, false)
  const paths = new Set(res.issues.map((i) => i.path))
  for (const expected of ['weather.endpoint', 'packs.world.uri', 'packs.far.uri', 'packs.roads.uri', 'timezone', 'intro.spawnId']) {
    assert.equal(paths.has(expected), true, `expected validation issue at "${expected}", got: ${[...paths].join(', ')}`)
  }

  // Also reject negative UTC offset
  const negOffset = validatePlaceManifest(makeSyntheticCanaryManifest({ timezone: '-08:00' }))
  assert.equal(negOffset.ok, false)
  assert.ok(negOffset.issues.some((i) => i.path === 'timezone'))

  // Nested extensions are deeply cloned
  const nestedExt = { nested: { list: [1, { tag: 'a' }] } }
  const clonedRes = validatePlaceManifest(makeSyntheticCanaryManifest({ extensions: nestedExt }))
  assert.equal(clonedRes.ok, true)
  nestedExt.nested.list[0] = 999
  nestedExt.nested.list[1].tag = 'mutated'
  assert.equal(clonedRes.value.extensions.nested.list[0], 1)
  assert.equal(clonedRes.value.extensions.nested.list[1].tag, 'a')

  // Non-JSON extension values & circular references are reported through issues
  const circular = { self: null }
  circular.self = circular
  const badExt = validatePlaceManifest(
    makeSyntheticCanaryManifest({
      extensions: {
        badNum: Number.NaN,
        badFn: () => {},
        badUndef: undefined,
        loop: circular,
      },
    }),
  )
  assert.equal(badExt.ok, false)
  const extPaths = new Set(badExt.issues.map((i) => i.path))
  assert.equal(extPaths.has('extensions.badNum'), true)
  assert.equal(extPaths.has('extensions.badFn'), true)
  assert.equal(extPaths.has('extensions.badUndef'), true)
  assert.equal(extPaths.has('extensions.loop.self'), true)
})

await check('architectural boundary: engine/page/runtime/ has zero SF hardcoding and zero outer-layer imports', () => {
  const runtimeDir = fileURLToPath(new URL('../page/runtime', import.meta.url))
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (name.endsWith('.ts')) files.push(full)
    }
  }
  walk(runtimeDir)
  assert.ok(files.length >= 5, `expected runtime modules, found ${files.length}`)

  const forbidden = [
    { label: 'San Francisco name', re: /san\s+francisco/i },
    { label: 'Golden Gate name', re: /golden\s+gate/i },
    { label: 'SF latitude', re: /37\.77\d*/ },
    { label: 'SF longitude', re: /-122\.41\d*/ },
    { label: 'America/Los_Angeles', re: /America\/Los_Angeles/ },
    { label: 'globalThis.engine service locator', re: /globalThis\.engine/ },
    { label: 'outer-layer relative import', re: /\bfrom\s+['"]\.\.\// },
  ]

  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    for (const rule of forbidden) {
      assert.equal(
        rule.re.test(src),
        false,
        `forbidden ${rule.label} found in ${file}`,
      )
    }
  }
})

console.log(`\nplace-manifest: ${checks - failures.length}/${checks} passed`)
if (failures.length) {
  console.error(`FAILURES: ${failures.join(', ')}`)
  process.exit(1)
}
