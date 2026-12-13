// Canary 2 CI Verification (`games/voxels-world/places/synthetic-left/`, #1509):
// Proves `games/voxels-world/src/` boots and simulates a non-SF Place (`drivingSide: "left"`,
// `speedUnit: "kmh"`, local `[0, 0, 0]` origin, custom timezone `Asia/Tokyo`, custom weather adapter,
// minimal `activityProfile` with `policePresence: 0` and `intro.enabled: false`) with ZERO
// `if (place === 'sf')` code paths and ZERO SF coordinate/import leakage.
//
//   node --test games/voxels-world/second-place.test.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createWeatherAdapterRegistry } from '../../engine/runtime/index.ts'
import { getDefaultSpeedUnit } from '../../engine/page/hud-shell.ts'
import { bootVoxelsWorldPlace, bootVoxelsWorldRuntime, placeHasLoop } from './src/index.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const SYNTH_DIR = join(HERE, 'places', 'synthetic-left')
const SF_DIR = join(HERE, 'places', 'sf')

test('games/voxels-world/src/ contains zero hardcoded SF branches or SF coordinate literals', () => {
  const srcDir = join(HERE, 'src')
  const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'))
  assert.ok(files.length >= 2, 'expected TypeScript runtime modules under games/voxels-world/src/')
  const forbidden = [
    /\bplace(?:\??\.(?:id|name))?\s*===?\s*['"]sf['"]/,
    /37\.7[789]\d*/,
    /-122\.[34]\d*/,
    /America\/Los_Angeles/,
    /places\/sf/,
  ]
  for (const file of files) {
    const src = readFileSync(join(srcDir, file), 'utf8')
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*)/.test(line))
      .join('\n')
    for (const re of forbidden) {
      assert.equal(re.test(src), false, `games/voxels-world/src/${file} leaked SF-specific pattern ${re}`)
    }
  }
})

test('synthetic-left 2nd-Place fixture boots on Voxels.World runtime with left-hand lanes, kmh HUD, and custom weather', async () => {
  const placeRaw = JSON.parse(readFileSync(join(SYNTH_DIR, 'place.json'), 'utf8'))
  const roadGrid = JSON.parse(readFileSync(join(SYNTH_DIR, 'road-grid.json'), 'utf8'))

  const weatherQueries = []
  const weatherRegistry = createWeatherAdapterRegistry()
  weatherRegistry.register({
    id: 'synthetic-drizzle',
    async fetch(query) {
      weatherQueries.push(query)
      return {
        condition: 'rain',
        observedAtMs: query.nowMs,
        visibilityM: 3200,
        precipitation: 0.45,
        source: 'synthetic-drizzle-test',
      }
    },
  })

  // 2026-12-13T00:00:00Z = 09:00 Asia/Tokyo (UTC+9), vs 16:00 previous day America/Los_Angeles (UTC-8).
  const fixedNowMs = Date.parse('2026-12-13T00:00:00Z')
  const session = await bootVoxelsWorldPlace({
    place: { manifest: placeRaw },
    roadGrid,
    weatherRegistry,
    nowMs: fixedNowMs,
  })

  try {
    assert.equal(session.engine.state, 'running')
    assert.equal(session.place.id, 'synthetic-left')
    assert.deepEqual(session.place.origin.local, [0, 0, 0])
    assert.equal(session.place.drivingSide, 'left')
    assert.equal(session.place.speedUnit, 'kmh')
    assert.equal(session.place.timezone, 'Asia/Tokyo')

    const openWorld = session.services.openWorld
    assert.ok(openWorld, 'kit:open-world must initialize services.openWorld')
    assert.equal(openWorld.placeConfig.drivingSide, 'left')
    assert.equal(openWorld.placeConfig.drivingSign, -1, 'left-hand driving must resolve drivingSign === -1')
    assert.equal(openWorld.placeConfig.speedUnit, 'kmh')
    assert.equal(getDefaultSpeedUnit(), 'kmh', 'HUD default speed unit must honor PlaceManifest.speedUnit ("kmh")')

    // Custom timezone verification: 00:00 UTC is ~9.0 in Asia/Tokyo (not ~16.0 in SF).
    assert.ok(
      Math.abs(openWorld.localHourAtBoot - 9.0) < 0.05,
      `expected Asia/Tokyo local hour ~9.0, got ${openWorld.localHourAtBoot}`,
    )

    // Custom weather adapter verification.
    assert.equal(weatherQueries.length, 1)
    assert.equal(weatherQueries[0].placeId, 'synthetic-left')
    assert.equal(weatherQueries[0].timezone, 'Asia/Tokyo')
    assert.equal(openWorld.weatherObservation?.condition, 'rain')
    assert.equal(openWorld.weatherObservation?.visibilityM, 3200)

    // Biome & activityProfile verification (`policePresence: 0`, `intro.enabled: false`, only `free-roam`).
    assert.equal(session.services.biomes?.natural.id, 'temperate-island')
    assert.equal(session.services.biomes?.built.id, 'compact-left-grid')
    assert.equal(session.services.introEnabled, false)
    assert.equal(placeHasLoop(session.place, 'free-roam'), true)
    assert.equal(placeHasLoop(session.place, 'police-pursuit'), false)
    assert.ok((session.services.fleet?.length ?? 0) > 0)
    assert.equal(
      session.services.fleet?.some((v) => v.role === 'emergency'),
      false,
      'policePresence=0 must exclude emergency patrol cruisers from the active fleet',
    )

    // Left-hand traffic lane orientation on the 1-block road grid:
    // On `south-eastbound` ((-40, 40) -> (40, 40)), forward is (+1, 0), right normal is (0, +1).
    // Left-hand driving (`drivingSign = -1`) must place vehicles on the NORTH (left) side: z < 40 (lateralOffsetM = -1.55 m).
    const sim = session.services.roadGridSim
    assert.ok(sim && sim.agents.length === 4, `expected 4 traffic agents (1 per edge at density 0.5), got ${sim?.agents.length}`)
    for (const agent of sim.agents) {
      assert.ok(agent.lateralOffsetM < 0, `left-hand agent ${agent.id} must have negative lateralOffsetM, got ${agent.lateralOffsetM}`)
      assert.ok(Math.abs(agent.lateralOffsetM + 1.55) < 1e-6, `expected -1.55 m offset for 3.1 m lane, got ${agent.lateralOffsetM}`)
      assert.match(agent.hudSpeed, /\bkm\/h$/, `HUD speed must display km/h, got "${agent.hudSpeed}"`)
      assert.equal(agent.hudSpeed, '40 km/h', `11.11 m/s speed limit must display as "40 km/h", got "${agent.hudSpeed}"`)
      assert.notEqual(agent.role, 'emergency')
    }
    const southEastAgent = sim.agents.find((a) => a.edgeId === 'south-eastbound')
    assert.ok(southEastAgent && southEastAgent.z < 40, `south-eastbound left-hand lane must sit at z < 40 (got ${southEastAgent?.z})`)

    // Step simulation & verify dynamic player HUD speed display in km/h.
    const xBefore = southEastAgent.x
    session.services.vehicle?.setInput({ throttle: 1, brake: 0, steer: 0 })
    for (let i = 0; i < 60; i++) {
      session.engine.tick(1 / 60, (i + 1) * 16.666)
    }
    const southEastAfter = sim.agents.find((a) => a.edgeId === 'south-eastbound')
    assert.ok(southEastAfter && southEastAfter.x > xBefore + 5, 'traffic agent must advance along left-hand lane')
    assert.match(session.services.hudSpeedText ?? '', /^\d+ km\/h$/, `player HUD speed must format in km/h, got "${session.services.hudSpeedText}"`)
  } finally {
    await session.teardown()
  }
})

test('Place #1 (SF) and Place #2 (synthetic-left) both boot cleanly through the same games/voxels-world/src/ runtime', async () => {
  const sfRaw = JSON.parse(readFileSync(join(SF_DIR, 'place.json'), 'utf8'))
  const roadGrid = JSON.parse(readFileSync(join(SYNTH_DIR, 'road-grid.json'), 'utf8'))

  const sfSession = await bootVoxelsWorldPlace({
    place: { manifest: sfRaw },
    roadGrid,
    weather: {
      id: 'sf-stub',
      async fetch(q) {
        return { condition: 'clear', observedAtMs: q.nowMs, source: 'test' }
      },
    },
    nowMs: Date.parse('2026-12-13T18:00:00Z'),
  })

  try {
    assert.equal(sfSession.place.id, 'sf')
    assert.equal(sfSession.services.openWorld?.placeConfig.drivingSide, 'right')
    assert.equal(sfSession.services.openWorld?.placeConfig.drivingSign, 1)
    assert.equal(sfSession.services.openWorld?.placeConfig.speedUnit, 'mph')
    assert.equal(getDefaultSpeedUnit(), 'mph')
    assert.equal(sfSession.services.introEnabled, true)
    assert.equal(sfSession.services.fleet?.some((v) => v.role === 'emergency'), true)

    const southEastAgent = sfSession.services.roadGridSim?.agents.find((a) => a.edgeId === 'south-eastbound')
    assert.ok(southEastAgent && southEastAgent.lateralOffsetM > 0, 'right-hand SF driving must place vehicles on positive lateral offset')
    assert.ok(southEastAgent.z > 40, `right-hand south-eastbound lane must sit at z > 40 (got ${southEastAgent.z})`)
    assert.match(southEastAgent.hudSpeed, /\bmph$/, `SF HUD speed must display mph, got "${southEastAgent.hudSpeed}"`)
  } finally {
    await sfSession.teardown()
  }
})

test('the page host boots plugins with the inline SF manifest and rejects invalid inline data before setup', async () => {
  const inline = (textContent) => ({
    document: { getElementById: id => id === 'place-manifest' ? { textContent } : null },
    baseUrl: 'https://example.test/',
  })
  const services = {}
  const engine = await bootVoxelsWorldRuntime(
    inline(readFileSync(join(SF_DIR, 'place.json'), 'utf8')),
    place => {
      assert.equal(place.id, 'sf')
      return { services, scheduler: null, hsm: { attach: false } }
    },
    host => host.use({
      id: 'page-probe',
      boot(ctx) {
        assert.equal(ctx.place.id, 'sf')
        assert.match(ctx.weather.id, /^http-observation:/)
        ctx.services.unit = ctx.place.speedUnit
      },
    }),
  )
  try {
    assert.equal(engine.state, 'running')
    assert.equal(services.unit, 'mph')
  } finally {
    await engine.teardown()
  }
  await assert.rejects(
    bootVoxelsWorldRuntime(inline('{}'), assert.fail, assert.fail),
    { name: 'PlaceManifestError' },
  )
})
