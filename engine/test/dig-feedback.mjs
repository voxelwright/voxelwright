// Underground headlamp/worklight & stratum excavation rubble/audio feedback checks (#2540 Slice 2).
// Pure CPU check (zero WebGPU device, zero Rust rebuild):
//   node engine/test/dig-feedback.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

globalThis.GPUBufferUsage ??= { UNIFORM: 0x40, COPY_DST: 0x08, STORAGE: 0x80, COPY_SRC: 0x04 }

import { createLocalLights as createGpuLocalLights, LIGHT_EXTRA } from '../page/lights.ts'
import { EXCAVATION_STRATA, emitExcavationBurst } from '../page/crumbs.ts'
import {
  DEFAULT_BEDROCK_Y,
  DRILL_REACH,
  RESOURCES,
  classifyStratum,
  drill,
  isDiggingActive,
  resetDigToolState,
  stratumForMaterial,
} from '../page/dig-tool.ts'
import { cueOf } from '../page/sound/ai.ts'
import { hearing } from '../page/sound/world.ts'
import { createLocalLights, UNDERGROUND_HEADLAMP_DEPTH } from '../../games/voxels-world/places/sf/main/local-lights.ts'

let passed = 0
const check = (cond, msg) => {
  assert.ok(cond, msg)
  passed++
}

const makeView = (eye, forward = [0, 0, -1]) => ({
  eye,
  forward,
  right: [1, 0, 0],
  up: [0, 1, 0],
  tanHalf: 0.7,
})

const makeMockGpuLights = () => {
  const device = {
    createBuffer: () => ({ destroy() {} }),
    queue: { writeBuffer() {} },
  }
  return createGpuLocalLights(device)
}

const makeController = ({
  groundAt = () => 100,
  worldKind = () => 0,
  pose = { x: 0, y: 11.6, z: 0 },
  day = 1,
  lights = 0,
  podium = false,
  quality = 'high',
  isDigToolActive,
} = {}) => {
  const gpuLights = makeMockGpuLights()
  const spots = []
  const points = []
  const origSpot = gpuLights.addSpot.bind(gpuLights)
  const origPoint = gpuLights.addPoint.bind(gpuLights)
  gpuLights.addSpot = (...args) => {
    spots.push(args)
    return origSpot(...args)
  }
  gpuLights.addPoint = (...args) => {
    points.push(args)
    return origPoint(...args)
  }
  const ctrl = createLocalLights({
    core: { world_kind: worldKind, ground_at: groundAt },
    pose,
    march: { lights, rain: 0, day, localLights: gpuLights },
    off: new Set(),
    started: 0,
    features: { lights() {} },
    isDigToolActive,
    getPlayHooks: () => null,
    getActiveFeatures: () => ({ fastShade: quality === 'low', gi: quality === 'high' }),
    getActiveSpec: () => ({ gi: quality === 'high' }),
    getPodiumActive: () => podium,
    getStreetLife: () => null,
    getFalling: () => null,
    getSmoke: () => null,
    getPillars: () => null,
    getClusterLightsEnabled: () => false,
  })
  return { ctrl, gpuLights, spots, points }
}

// ── 1. Underground headlamp & worklight activation and open-daylight silence ──
resetDigToolState()
{
  const { ctrl, gpuLights, spots, points } = makeController({ groundAt: () => 100 })
  ctrl.updateLocalLights(makeView([0, 116, 0]), 0)
  check(!ctrl.headlampActive, 'headlamp stays off in open daylight above ground')
  check(spots.length === 0 && points.length === 0, 'zero headlamp/worklight emitters in open daylight')
  check(gpuLights.count === 0, 'localLights.count stays 0 in open daylight so daytime shader stays off')

  // Boundary: exactly ground_at - 8 is not yet strictly below ground_at - 8.
  ctrl.updateLocalLights(makeView([0, 100 - UNDERGROUND_HEADLAMP_DEPTH, 0]), 0)
  check(!ctrl.headlampActive && gpuLights.count === 0, 'eye.y === ground_at - 8 stays off')

  // Below ground_at - 8 during bright noon daylight activates headlamp + warm worklight.
  const fwd = [0, -0.3, -0.953939]
  ctrl.updateLocalLights(makeView([10, 100 - UNDERGROUND_HEADLAMP_DEPTH - 1, 20], fwd), 0)
  check(ctrl.headlampActive, 'headlamp activates underground (eye.y < ground_at - 8) even in daylight')
  check(spots.length === 1 && points.length === 1, 'underground emits 1 headlamp spot + 1 close warm worklight point')
  check(gpuLights.count === 2, 'localLights.count === 2 underground triggers daytime hasLocal shading')
  const spot = spots[0]
  check(
    Math.abs(spot[3] - fwd[0]) < 1e-5 && Math.abs(spot[4] - fwd[1]) < 1e-5 && Math.abs(spot[5] - fwd[2]) < 1e-5,
    'headlamp spot aligns with view forward',
  )
  check(spot[17] === LIGHT_EXTRA && points[0][10] === LIGHT_EXTRA, 'headlamp and worklight use LIGHT_EXTRA kind')
  check(points[0][3] > points[0][5], 'worklight is warmer than blue (R > B)')
}

// ── 2. Room (`inRoom()`) and dig-tool headlamp triggers + podium suppression ──
{
  // Closed room around (0, 116, 0): ceiling at y=130, walls at x=±20 and z=±20.
  const inBox = (x, y, z) => (y === 130) || Math.abs(x) === 20 || Math.abs(z) === 20 ? 7 : 0
  const pose = { x: 0, y: 11.6, z: 0 }
  const { ctrl, gpuLights, spots, points } = makeController({ groundAt: () => 100, worldKind: inBox, pose })
  ctrl.updateLocalLights(makeView([0, 116, 0]), 0)
  check(ctrl.inRoom() && ctrl.headlampActive && spots.length === 1 && points.length === 1 && gpuLights.count === 2,
    'headlamp + worklight activate automatically inside an enclosed room')

  // Dig tool active above ground in open daylight activates headlamp + worklight, then turns off when holstered.
  let digActive = true
  const digCtrl = makeController({ groundAt: () => 100, isDigToolActive: () => digActive })
  digCtrl.ctrl.updateLocalLights(makeView([0, 116, 0]), 0)
  check(digCtrl.ctrl.headlampActive && digCtrl.gpuLights.count === 2, 'headlamp activates while dig tool is active above ground')
  digActive = false
  digCtrl.ctrl.updateLocalLights(makeView([0, 116, 0]), 0)
  check(!digCtrl.ctrl.headlampActive && digCtrl.gpuLights.count === 0, 'headlamp turns off cleanly once dig tool is put away above ground')

  // Podium suppresses headlamp even underground.
  const pod = makeController({ groundAt: () => 100, podium: true })
  pod.ctrl.updateLocalLights(makeView([0, 50, 0]), 0)
  check(!pod.ctrl.headlampActive && pod.gpuLights.count === 0, 'podium suppresses headlamp and worklight')
}

// ── 3. Zero regression to local-lights tier budgets across low/medium/high ──
{
  const limits = { low: { max: 12, extra: 3 }, medium: { max: 28, extra: 8 }, high: { max: 48, extra: 14 } }
  for (const quality of ['low', 'medium', 'high']) {
    const gpuLights = makeMockGpuLights()
    const ctrl = createLocalLights({
      core: { world_kind: () => 0, ground_at: () => 100 },
      pose: { x: 0, y: 5, z: 0 },
      march: { lights: 0, rain: 0, day: 1, localLights: gpuLights },
      off: new Set(),
      started: 0,
      features: {
        lights(sink) {
          // Compete with 20 lower-priority extra lights in view.
          for (let i = 0; i < 20; i++) {
            sink.addPoint(i * 4 - 40, 50, -30 - i * 3, 1, 0.8, 0.5, 80, 25, 0.5, 40 + i, LIGHT_EXTRA)
          }
        },
      },
      getPlayHooks: () => null,
      getActiveFeatures: () => ({ fastShade: quality === 'low', gi: quality === 'high' }),
      getActiveSpec: () => ({ gi: quality === 'high' }),
      getPodiumActive: () => false,
      getStreetLife: () => null,
      getFalling: () => null,
      getSmoke: () => null,
      getPillars: () => null,
      getClusterLightsEnabled: () => false,
    })
    ctrl.updateLocalLights(makeView([0, 50, 0]), 0)
    check(ctrl.headlampActive, `${quality}: headlamp active underground under heavy light competition`)
    check(gpuLights.stats.total <= limits[quality].max, `${quality}: total lights (${gpuLights.stats.total}) stays within tier max (${limits[quality].max})`)
    check(gpuLights.stats.extra <= limits[quality].extra, `${quality}: extra lights (${gpuLights.stats.extra}) stays within tier maxExtra (${limits[quality].extra})`)
    check(gpuLights.stats.extra >= 2, `${quality}: headlamp + worklight survive priority selection (${gpuLights.stats.extra})`)
  }
}

// ── 4. Stratum-colored rubble/spark bursts and drill feedback per stratum + bedrock ──
{
  const makeDebrisSpy = () => {
    const bursts = []
    const sparks = []
    return {
      bursts,
      sparks,
      burst(at, radius, count, colour, edge, lasts, fast, shard) {
        bursts.push({ at, radius, count, colour, edge, lasts, fast, shard })
      },
      spark(at, count, options) {
        sparks.push({ at, count, options })
      },
    }
  }

  // Verify each stratum emits distinct primary colours and appropriate spark profiles.
  const seenColours = new Set()
  for (const stratum of Object.keys(EXCAVATION_STRATA)) {
    const spy = makeDebrisSpy()
    emitExcavationBurst(spy, [10, 20, 30], stratum, { radius: 5, dir: [0, 1, 0], amount: 220 })
    check(spy.bursts.length >= 1, `${stratum}: emits rubble burst`)
    const colKey = EXCAVATION_STRATA[stratum].primary.map((v) => v.toFixed(3)).join(',')
    seenColours.add(colKey)
    if (stratum === 'bedrock' || stratum === 'mineral ore' || stratum === 'sandstone') {
      check(spy.sparks.length === 1 && spy.sparks[0].count > 0, `${stratum}: emits sparks`)
    } else {
      check(spy.sparks.length === 0, `${stratum}: soft/masonry stratum emits rubble without sparks`)
    }
  }
  check(seenColours.size === Object.keys(EXCAVATION_STRATA).length, 'every excavation stratum has a distinct linear RGB primary colour')

  // Verify mineral ore takes priority when mixed with sandstone in a single dig haul.
  const mixedHaul = { 'asphalt rubble': 0, gravel: 0, clay: 0, sandstone: 240, 'scrap brick': 0, 'mineral ore': 18 }
  check(classifyStratum(mixedHaul) === 'mineral ore', 'mineral ore takes priority over sandstone when vein is struck')

  // Wire a fake DigCore in linear memory to exercise drill() end to end across strata & bedrock.
  const mem = new WebAssembly.Memory({ initial: 1 })
  const RUNS_BYTE = 64
  const YIELD_BYTE = 1024
  let nextYield = [0, 0, 0, 0, 0, 0]
  let nextRunsCount = 1
  const fakeCore = {
    memory: mem,
    world_bedrock_y: () => DEFAULT_BEDROCK_Y,
    world_dig_sphere(cx, cy, cz) {
      if (cy <= DEFAULT_BEDROCK_Y || nextRunsCount === 0) return 0
      const runs = new Int32Array(mem.buffer, RUNS_BYTE, 5)
      runs.set([cx - 2, cx + 3, cy, cz, 0])
      const yields = new Uint32Array(mem.buffer, YIELD_BYTE, RESOURCES.length)
      yields.set(nextYield)
      return 1
    },
    dig_runs_words: () => RUNS_BYTE,
    dig_yield_words: () => YIELD_BYTE,
  }

  const spyDebris = makeDebrisSpy()
  const audioEvents = []
  const edits = []
  const d = drill(
    () => fakeCore,
    (edit, at) => edits.push({ edit, at }),
    {
      debris: spyDebris,
      ears: { excavate: (stratum, at, intensity) => audioEvents.push({ stratum, at, intensity }) },
    },
  )

  const cases = [
    { name: 'asphalt', yields: [180, 40, 0, 0, 0, 0] },
    { name: 'gravel', yields: [0, 210, 20, 0, 0, 0] },
    { name: 'clay', yields: [0, 0, 250, 0, 0, 0] },
    { name: 'sandstone', yields: [0, 0, 0, 260, 0, 0] },
    { name: 'scrap brick', yields: [0, 0, 10, 0, 190, 0] },
    { name: 'mineral ore', yields: [0, 0, 0, 200, 0, 24] },
  ]
  for (const c of cases) {
    spyDebris.bursts.length = 0
    spyDebris.sparks.length = 0
    audioEvents.length = 0
    nextRunsCount = 1
    nextYield = c.yields
    const res = d.dig([0, 120, 0], [0, -1, 0], 12)
    check(res !== null && res.stratum === c.name, `drill classifies ${c.name}`)
    check(spyDebris.bursts.length === 2, `drill emits primary + accent rubble bursts for ${c.name}`)
    check(
      audioEvents.length === 1 && audioEvents[0].stratum === c.name,
      `drill triggers ${c.name} audio cue`,
    )
    check(isDiggingActive(), 'digging marks dig tool active for headlamp hold')
  }
  check(edits.length === cases.length, 'every successful dig submits a world edit')
  check(d.tally['mineral ore'] === 24 && d.tally['asphalt rubble'] === 180, 'resource tally accumulates across digs')

  // Bedrock rejection: aiming down into y <= BEDROCK_Y returns null, submits no edit, emits bounce sparks & bedrock clang.
  spyDebris.bursts.length = 0
  spyDebris.sparks.length = 0
  audioEvents.length = 0
  const editsBefore = edits.length
  const bedrockRes = d.dig([0, DEFAULT_BEDROCK_Y + 10, 0], [0, -1, 0], 10)
  check(bedrockRes === null, 'bedrock dig returns null')
  check(edits.length === editsBefore, 'bedrock dig submits no world edit')
  check(spyDebris.sparks.length === 1 && spyDebris.sparks[0].count >= 20, 'bedrock bounce emits hot metallic spark shower')
  check(spyDebris.sparks[0].at[1] >= DEFAULT_BEDROCK_Y + 0.5, 'bedrock sparks spawn above the bedrock face, not buried inside it')
  check(audioEvents.length === 1 && audioEvents[0].stratum === 'bedrock', 'bedrock rejection triggers metallic bedrock audio cue')

  // Above-ground rejected hit (e.g., building wall) and out-of-reach hit emit zero bedrock sparks or audio.
  spyDebris.bursts.length = 0
  spyDebris.sparks.length = 0
  audioEvents.length = 0
  nextRunsCount = 0
  check(d.dig([0, 300, 0], [0, 0, -1], 10) === null, 'non-diggable wall above bedrock returns null')
  check(spyDebris.sparks.length === 0 && spyDebris.bursts.length === 0 && audioEvents.length === 0, 'non-bedrock rejection emits no bedrock bounce')
  check(d.dig([0, DEFAULT_BEDROCK_Y + 10, 0], [0, -1, 0], DRILL_REACH + 5) === null, 'out-of-reach dig returns null')
  check(spyDebris.sparks.length === 0 && audioEvents.length === 0, 'out-of-reach dig emits no feedback')
}

// ── 5. Excavation audio cues in sound/world.ts (distinct cues + valid manifest IDs + live handoff) ──
{
  const manifest = JSON.parse(readFileSync(new URL('../page/sound/ai/manifest.json', import.meta.url), 'utf8'))
  const played = []
  const fakeVoice = {
    context: { currentTime: 1 },
    running: true,
    play(patch, how) {
      played.push({ patch, cue: cueOf(patch), how })
      return true
    },
    hold: () => 0,
    release() {},
    glide() {},
    place() {},
    set() {},
    flush() {},
    hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0 }),
    listen() {},
    forget() {},
  }
  const fakeScene = {
    ground: () => 100,
    paving: () => 0,
    rain: () => 0,
    under: () => false,
    flames: () => new Float32Array(),
    bodies: () => 0,
    hour: () => 12,
    making: () => false,
    kind: () => 0,
  }
  const ears = hearing(fakeVoice, fakeScene, { music: false })

  const signatures = new Map()
  for (const stratum of Object.keys(EXCAVATION_STRATA)) {
    played.length = 0
    ears.excavate(stratum, [0, 50, 0], 0.9)
    check(played.length >= 2, `audio cue for ${stratum} plays layered impact`)
    const cues = played.map((p) => p.cue)
    for (const cue of cues) {
      check(typeof cue === 'string' && Object.hasOwn(manifest.sfx, cue), `cue ${cue} for ${stratum} exists in ai/manifest.json`)
    }
    signatures.set(stratum, cues.join('+'))
  }
  check(signatures.get('asphalt') === 'hit_asphalt+break_concrete', 'asphalt plays asphalt crack + concrete break')
  check(signatures.get('gravel') === 'hit_sand+world_step_loose', 'gravel plays granular sand hit + loose gravel scrape')
  check(signatures.get('clay') === 'hit_earth+break_earth', 'clay plays earth thud + break')
  check(signatures.get('sandstone') === 'hit_rock+break_rock', 'sandstone plays rock hit + chip')
  check(signatures.get('mineral ore') === 'hit_rock+break_rock+combat_parry_sparks', 'mineral ore adds crystalline/metallic spark glint')
  check(signatures.get('bedrock') === 'hit_steel+combat_ricochet', 'bedrock plays metallic steel clang + ricochet')
  check(new Set(signatures.values()).size === Object.keys(EXCAVATION_STRATA).length, 'every stratum has a distinct audio cue signature')

  // Live-game handoff: drill() without explicit ears queues pending audio consumed by hearing.used('Drill', hit | null).
  resetDigToolState()
  const mem = new WebAssembly.Memory({ initial: 1 })
  const fakeCore = {
    memory: mem,
    world_bedrock_y: () => DEFAULT_BEDROCK_Y,
    world_dig_sphere(cx, cy, cz) {
      if (cy <= DEFAULT_BEDROCK_Y) return 0
      new Int32Array(mem.buffer, 64, 5).set([cx, cx + 1, cy, cz, 0])
      new Uint32Array(mem.buffer, 1024, RESOURCES.length).set([0, 0, 0, 120, 0, 12])
      return 1
    },
    dig_runs_words: () => 64,
    dig_yield_words: () => 1024,
  }
  const liveDrill = drill(() => fakeCore, () => {}, { debris: null })

  // Ore dig handoff -> hearing.used('Drill', hit) consumes pending 'mineral ore' even though raw hit.material is rock (2).
  played.length = 0
  const oreDig = liveDrill.dig([0, 80, 0], [0, -1, 0], 10)
  check(oreDig?.stratum === 'mineral ore', 'live drill digs mineral ore')
  ears.used('Drill', { at: oreDig.at, material: 2 })
  check(played.map((p) => p.cue).join('+') === 'hit_rock+break_rock+combat_parry_sparks', 'hearing.used("Drill", hit) plays queued mineral ore cue')

  // Bedrock rejection handoff -> hearing.used('Drill', null) still plays bedrock clang!
  played.length = 0
  const bedDig = liveDrill.dig([0, DEFAULT_BEDROCK_Y + 8, 0], [0, -1, 0], 8)
  check(bedDig === null, 'live drill rejects bedrock')
  ears.used('Drill', null)
  check(played.map((p) => p.cue).join('+') === 'hit_steel+combat_ricochet', 'hearing.used("Drill", null) plays queued bedrock clang')

  // Standalone hearing.used('Drill', hit) without prior dig() maps material directly.
  played.length = 0
  ears.used('Drill', { at: [0, 100, 0], material: 6 })
  check(played.map((p) => p.cue).join('+') === 'hit_asphalt+break_concrete', 'standalone used("Drill", asphalt) falls back via stratumForMaterial')
  check(stratumForMaterial(6) === 'asphalt' && stratumForMaterial(4) === 'gravel' && stratumForMaterial(1) === 'clay' && stratumForMaterial(2) === 'sandstone', 'stratumForMaterial maps core materials')

  // Paused audio suppresses excavation cues.
  played.length = 0
  ears.setPaused(true)
  ears.excavate('bedrock', [0, -12, 0], 1)
  check(played.length === 0, 'paused hearing suppresses excavation audio cues')
}

resetDigToolState()
console.log(`dig-feedback: ${passed} checks passed`)
