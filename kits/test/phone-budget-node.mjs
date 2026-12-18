// Phone memory budget regression checks (#255, Node):
//   - B3 & N4: phone 16 MB audio LRU never evicts the newly admitted buffer or any playing buffer,
//     evicts idle buffers oldest-first, and preloads the next radio track only when it fits alongside playing audio.
//   - B4 & N5: phone 6-vehicle cap counts and retires ONLY ambient traffic/parked vehicles (never kept, summoned,
//     or owned cars, and never one the player is in or near); desktop maxLiving remains unbounded.
//   - S3, N1, N2: tier budget single-owner checks (`BUDGETS`).
//
//   node ../kits/test/phone-budget-node.mjs
import { strict as assert } from 'node:assert'

// Emulate phone device before importing page modules so `bay.ts` selects `TIER === 'phone'` (`BUDGETS.phone`).
Object.defineProperty(globalThis, 'navigator', {
  value: { maxTouchPoints: 5, userAgent: 'iPhone' },
  configurable: true,
})
globalThis.screen = { width: 440, height: 755 }
globalThis.innerWidth = 440
globalThis.innerHeight = 755
globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
const makeEl = () => ({
  style: { setProperty() {}, removeProperty() {} },
  dataset: {},
  className: '',
  textContent: '',
  hidden: false,
  classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
  addEventListener() {},
  removeEventListener() {},
  append() {},
  appendChild(c) { return c },
  replaceChildren() {},
  remove() {},
  setAttribute() {},
  querySelector: () => makeEl(),
  firstChild: { data: '' },
  querySelectorAll: () => Array.from({ length: 16 }, () => makeEl()),
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
})
globalThis.document = {
  documentElement: makeEl(),
  head: makeEl(),
  body: makeEl(),
  hidden: false,
  createElement: () => makeEl(),
  createElementNS: () => makeEl(),
  getElementById: () => null,
  querySelector: () => makeEl(),
  firstChild: { data: '' },
  addEventListener() {},
  removeEventListener() {},
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }

const { BUDGET, BUDGETS, DEVICE, TIER } = await import('../../engine/page/bay.ts')
const { sharedLent } = await import('../../engine/page/lent.ts')
const { SET, BUS } = await import('../../engine/page/sound/dsp.ts')
const { createAiAudio } = await import('../../engine/page/sound/ai.ts')
const { farBandReserve, planFarFetches, planVisibleFinerReclaim } = await import('../../engine/page/far.ts')
const { living } = await import('../vehicles/living/controller.ts')
const { car } = await import('../../engine/page/living.ts')
const { TRAFFIC_DRAWN, TRAFFIC_DRIVEN, farSquaresToEvict, overlapsLiveVehicle, slotKey, street } = await import('../open-world/street/index.ts')

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

check(TIER === 'phone' && DEVICE === 'phone', `phone tier active in Node probe (TIER=${TIER}, DEVICE=${DEVICE})`)

// ── B3 & N4: Phone audio LRU & conditional radio preload ────────────────────────────────────────────────────────────
console.log('\n1. B3 & N4: Phone 16 MB audio LRU and conditional radio track preload')
{
  const sr = 48_000
  const durations = {
    'music/town.mp3': 27.64,   // ~10.1 MB stereo float32 @ 48 kHz
    'beds/rain.mp3': 11.4,     // ~4.2 MB
    'beds/wind.mp3': 11.4,     // ~4.2 MB -> total 18.5 MB > 16 MB phone cap
    'beds/engine.mp3': 7.55,   // ~2.8 MB
    'beds/engine_high.mp3': 7.55, // ~2.8 MB
    'beds/road.mp3': 9.4,      // ~3.5 MB -> town + drive beds > 16 MB phone cap
    'sfx/boom.mp3': 6.8,       // ~2.5 MB -> 14.3 + 2.5 = 16.8 MB > 16 MB phone cap
    'sfx/hit_brick.mp3': 0.52,
    'sfx/hit_concrete.mp3': 0.56,
    'sfx/car_door.mp3': 0.6,
    'sfx/cold_hit.mp3': 0.45,
    'radio/fillmore.mp3': 169.91, // ~62 MB > 16 MB phone cap
    'radio/short_a.mp3': 5.0,  // ~1.83 MB
    'radio/short_b.mp3': 5.0,  // ~1.83 MB -> fits alongside short_a in 16 MB
    'radio/long_a.mp3': 30.0,  // ~10.99 MB
    'radio/long_b.mp3': 30.0,  // ~10.99 MB -> 22 MB > 16 MB, must NOT preload
  }
  const manifest = {
    version: 1,
    music: { town: { file: 'music/town.mp3', duration: durations['music/town.mp3'], loop: true } },
    radio: {
      fillmore: { file: 'radio/fillmore.mp3', duration: durations['radio/fillmore.mp3'], loop: true },
      short_fm: {
        file: 'radio/short_a.mp3',
        duration: 5.0,
        tracks: [
          { id: 'sa', file: 'radio/short_a.mp3', duration: 5.0 },
          { id: 'sb', file: 'radio/short_b.mp3', duration: 5.0 },
        ],
      },
      long_fm: {
        file: 'radio/long_a.mp3',
        duration: 30.0,
        tracks: [
          { id: 'la', file: 'radio/long_a.mp3', duration: 30.0 },
          { id: 'lb', file: 'radio/long_b.mp3', duration: 30.0 },
        ],
      },
    },
    beds: {
      rain: { file: 'beds/rain.mp3', duration: durations['beds/rain.mp3'] },
      wind: { file: 'beds/wind.mp3', duration: durations['beds/wind.mp3'] },
      engine: { file: 'beds/engine.mp3', duration: durations['beds/engine.mp3'] },
      engine_high: { file: 'beds/engine_high.mp3', duration: durations['beds/engine_high.mp3'] },
      road: { file: 'beds/road.mp3', duration: durations['beds/road.mp3'] },
    },
    sfx: {
      world_boom: { files: ['sfx/boom.mp3'], duration: durations['sfx/boom.mp3'] },
      hit_brick: { files: ['sfx/hit_brick.mp3'], duration: durations['sfx/hit_brick.mp3'] },
      hit_concrete: { files: ['sfx/hit_concrete.mp3'], duration: durations['sfx/hit_concrete.mp3'] },
      world_car_door: { files: ['sfx/car_door.mp3'], duration: durations['sfx/car_door.mp3'] },
      cold_hit: { files: ['sfx/cold_hit.mp3'], duration: durations['sfx/cold_hit.mp3'] },
    },
  }

  const decodes = new Map()
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('manifest.json')) {
      return { ok: true, json: async () => manifest }
    }
    const rel = Object.keys(durations).find((k) => s.endsWith(k))
    if (!rel) return { ok: false }
    const bytes = enc.encode(rel)
    return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }
  }

  const fakeParam = (v = 0) => ({
    value: v,
    setValueAtTime() {},
    linearRampToValueAtTime() {},
    setTargetAtTime() {},
    cancelScheduledValues() {},
  })
  const fakeNode = () => ({
    gain: fakeParam(1),
    frequency: fakeParam(20000),
    Q: fakeParam(0.707),
    pan: fakeParam(0),
    playbackRate: fakeParam(1),
    type: 'lowpass',
    buffer: null,
    loop: false,
    onended: null,
    connect() {},
    disconnect() {},
    start() {},
    stop() {},
  })
  const fakeCtx = {
    state: 'running',
    sampleRate: sr,
    currentTime: 0,
    addEventListener() {},
    createGain: fakeNode,
    createBiquadFilter: fakeNode,
    createStereoPanner: fakeNode,
    createBufferSource: fakeNode,
    async decodeAudioData(ab) {
      const rel = dec.decode(new Uint8Array(ab))
      decodes.set(rel, (decodes.get(rel) ?? 0) + 1)
      const secs = durations[rel] ?? 1
      return { rel, length: Math.round(secs * sr), numberOfChannels: 2, duration: secs }
    },
  }

  const flush = () => new Promise((r) => setTimeout(r, 15))
  try {
    const ai = createAiAudio(fakeCtx, { manifestUrl: 'http://local.test/ai/manifest.json' })
    const ok = await ai.ready
    assert.equal(ok, true)

    // Start town music (10.1 MB) + rain bed (4.2 MB) = 14.3 MB playing (fills 16 MB cap).
    ai.playTrack('music', 'town')
    await flush()
    ai.set(SET.rain, 0.8)
    await flush()
    check(ai.stats.activeTracks.includes('town') && ai.stats.activeBeds.includes('rain'),
      `town music + rain bed playing (${JSON.stringify({ tracks: ai.stats.activeTracks, beds: ai.stats.activeBeds })})`)

    // Now request wind bed (4.2 MB -> 18.5 MB > 16 MB cap) across 10 ticks, mirroring audio-probe.mjs.
    for (let tick = 0; tick < 10; tick++) {
      ai.set(SET.wind, 0.7)
      await flush()
    }
    const windDecodes = decodes.get('beds/wind.mp3') ?? 0
    check(ai.stats.activeBeds.includes('wind') && windDecodes === 1,
      `B3: wind bed starts even when playing audio fills the 16 MB phone cap (activeBeds=${JSON.stringify(ai.stats.activeBeds)}, windDecodes=${windDecodes})`)

    // Warmed SFX stays resident in the dedicated SFX pool (never evicted by over-cap music+beds), so zero re-decodes occur.
    const boomBefore = decodes.get('sfx/boom.mp3') ?? 0
    ai.playSfx('world_boom', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
    await flush()
    const sfxOk = ai.playSfx('world_boom', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
    const boomTotal = decodes.get('sfx/boom.mp3') ?? 0
    check(sfxOk && boomTotal === 1 && boomTotal === boomBefore,
      `B3: warmed SFX stays in dedicated SFX pool over the 16 MB stream cap with zero re-decodes (played=${sfxOk}, totalDecodes=${boomTotal})`)

    // Hush music and check N4 conditional radio preload:
    // Short station (2 x 1.83 MB) fits alongside active beds? Stop beds by starting fresh ai instance for clean N4 check.
    const aiRadio = createAiAudio(fakeCtx, { manifestUrl: 'http://local.test/ai/manifest.json' })
    await aiRadio.ready
    decodes.clear()
    aiRadio.playTrack('radio', 'short_fm')
    await flush()
    check((decodes.get('radio/short_b.mp3') ?? 0) === 1,
      `N4: phone preloads next radio track when it fits the 16 MB budget (short_b decodes=${decodes.get('radio/short_b.mp3') ?? 0})`)

    aiRadio.hushMusic(0)
    decodes.clear()
    aiRadio.playTrack('radio', 'long_fm')
    await flush()
    check((decodes.get('radio/long_b.mp3') ?? 0) === 0,
      `N4: phone skips preloading next radio track when current + next exceed 16 MB (long_b decodes=${decodes.get('radio/long_b.mp3') ?? 0})`)

    // N-B1: alternating 2 and 3 SFX cues 20 times over-cap under weather, drive, and radio must never thrash.
    for (const mode of ['weather', 'drive', 'radio']) {
      for (const cues of [['hit_brick', 'hit_concrete'], ['hit_brick', 'hit_concrete', 'world_car_door']]) {
        decodes.clear()
        const aiMode = createAiAudio(fakeCtx, { manifestUrl: 'http://local.test/ai/manifest.json' })
        await aiMode.ready
        if (mode === 'radio') { aiMode.playTrack('radio', 'fillmore'); await flush() }
        else { aiMode.playTrack('music', 'town'); await flush() }
        for (let t = 0; t < 4; t++) {
          if (mode === 'weather') { aiMode.set(SET.rain, 0.8); aiMode.set(SET.wind, 0.7) }
          if (mode === 'drive') { aiMode.set(SET.engineRpm, 0.5); aiMode.set(SET.engineLoad, 0.5); aiMode.set(SET.roadRoll, 0.6) }
          await flush()
        }
        const sfx0 = aiMode.stats.sfxPlayed
        let returnedTrue = 0
        for (let i = 0; i < 20; i++) {
          const cue = cues[i % cues.length]
          if (aiMode.playSfx(cue, { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })) returnedTrue++
          await flush()
        }
        const actualPlayed = aiMode.stats.sfxPlayed - sfx0
        const cueDecodes = cues.map((c) => decodes.get(manifest.sfx[c].files[0]) ?? 0)
        const maxDecode = Math.max(...cueDecodes)
        check(returnedTrue >= 18 && actualPlayed >= 18 && maxDecode === 1,
          `N-B1 (${mode}, ${cues.length} cues): alternating SFX never thrashes (returned=${returnedTrue}/20, played=${actualPlayed}/20, decodes=${JSON.stringify(cueDecodes)})`)
      }
    }

    // S3 (#255): playSfx returns false while decoding (so sound.ts plays synth fallback immediately), never double-plays
    // late after decode finishes (whether fast or >350 ms), and plays AI audio on subsequent hits once decoded.
    {
      for (const delayMs of [10, 420]) {
        const delayedCtx = {
          ...fakeCtx,
          async decodeAudioData(ab) {
            await new Promise((r) => setTimeout(r, delayMs))
            const rel = dec.decode(new Uint8Array(ab))
            const secs = durations[rel] ?? 1
            return { rel, length: Math.round(secs * sr), numberOfChannels: 2, duration: secs }
          },
        }
        const aiS3 = createAiAudio(delayedCtx, { manifestUrl: 'http://local.test/ai/manifest.json' })
        await aiS3.ready
        const firstHit = aiS3.playSfx('cold_hit', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
        check(firstHit === false, `S3 (${delayMs}ms decode): cold playSfx returns false so synth fallback plays immediately`)
        await new Promise((r) => setTimeout(r, delayMs + 40))
        check(aiS3.stats.sfxPlayed === 0, `S3 (${delayMs}ms decode): decoded sample does NOT double-play late after synth fallback (sfxPlayed=${aiS3.stats.sfxPlayed})`)
        const secondHit = aiS3.playSfx('cold_hit', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
        check(secondHit === true && aiS3.stats.sfxPlayed === 1, `S3 (${delayMs}ms decode): warmed second hit plays AI sample immediately (returned=${secondHit}, sfxPlayed=${aiS3.stats.sfxPlayed})`)
      }
    }
  } finally {
    globalThis.fetch = origFetch
  }
}

// ── B4 & N5: Ambient-only vehicle cap; saloon & summoned cars never deleted ─────────────────────────────────────────
console.log('\n2. B4 & N5: Vehicle cap counts and retires only ambient traffic (keeps saloon & summoned cars)')
{
  let nextId = 1
  const vanished = []
  const posById = new Map()
  const pose = { x: 0, y: 2, z: 0, yaw: 0, pitch: 0 }
  const alive = living({
    send(ask) {
      if (ask.vanish !== undefined) vanished.push(ask.vanish)
    },
    wake() {},
    piece(id) {
      const at = posById.get(id)
      if (!at) return undefined
      return { pos: [...at], rot: [0, 0, 0, 1], cell: 1, destroy() { posById.delete(id) } }
    },
    input: { held: () => false, push: () => () => {} },
    hud: { card() {}, cue() { return { remove() {} } }, note() {}, notice() {}, panel: () => makeEl() },
    pose,
    ground: () => 0,
  })

  const emptyTold = { born: [], moves: [], gone: [], broke: [], live: [], struck: [], dust: [], bursts: [], poses: [], figures: [] }
  const spawnOne = async (name, at, opts = {}) => {
    const base = car([Math.round(at[0]), Math.round(at[1]), Math.round(at[2])])
    const p = alive.spawn({ ...base, name, ...opts })
    const id = nextId++
    posById.set(id, [...at])
    alive.heard({ words: new Uint32Array(0), ms: 0, bodies: 1, tried: 0, released: false, burning: 0, flowing: false, spawned: id }, emptyTold)
    return p
  }

  // Exact review sequence: kept saloon + summoned car (driven) + 4 thrown traffic cars + 1 more = 7 total.
  const saloon = await spawnOne('blue saloon', [1000, 10, 0])
  const summoned = await spawnOne('summoned coupe', [10, 10, 0])
  alive.mount(summoned)
  const traffic = []
  for (let i = 0; i < 4; i++) traffic.push(await spawnOne(`traffic-${i}`, [2000 + i * 100, 10, 0], { ambient: true }))
  const traffic5 = await spawnOne('traffic-4', [2500, 10, 0], { ambient: true })
  traffic.push(traffic5)

  check(saloon.alive && alive.things.includes(saloon) && !vanished.includes(saloon.id),
    `B4 review sequence (saloon + summoned + 4 traffic + 1 more): kept saloon survives (alive=${saloon.alive}, vanished=${JSON.stringify(vanished)})`)
  check(summoned.alive && alive.riding === summoned,
    'B4 review sequence: ridden summoned car survives')

  // Now push PAST the 6-ambient cap, including one ambient car right next to the player (within 25 m).
  const nearCar = await spawnOne('traffic-near', [50, 10, 0], { ambient: true }) // 5 m from player at (0, 0)
  const traffic7 = await spawnOne('traffic-6', [3000, 10, 0], { ambient: true })
  const traffic8 = await spawnOne('traffic-7', [3100, 10, 0], { ambient: true })
  void traffic7; void traffic8

  const ambientCount = alive.things.filter((t) => t.ambient).length
  check(saloon.alive && summoned.alive && nearCar.alive,
    `B4 past ambient cap: saloon, summoned, and near-player car all survive (saloon=${saloon.alive}, summoned=${summoned.alive}, near=${nearCar.alive})`)
  check(ambientCount <= BUDGET.maxLiving && !traffic[0].alive && traffic[0].retired === true,
    `B4 past ambient cap: oldest distant ambient car retired cleanly (ambientCount=${ambientCount}/${BUDGET.maxLiving}, traffic0.alive=${traffic[0].alive}, retired=${traffic[0].retired})`)
  check(BUDGETS.desktop.maxLiving === Infinity, `N5: desktop maxLiving is unchanged (Infinity, got ${BUDGETS.desktop.maxLiving})`)
  // (Desktop and ultra are what one thread of the mover steps in real time, #1924: no graphics card raises it.)
  check(BUDGETS.ultra.maxBodies === 240 && BUDGETS.desktop.maxBodies === 240 && BUDGETS.tablet.maxBodies === 240 && BUDGETS.phone.maxBodies === 48,
    `N2: BUDGETS owns per-tier maxBodies (phone=${BUDGETS.phone.maxBodies}, tablet=${BUDGETS.tablet.maxBodies}, desktop=${BUDGETS.desktop.maxBodies}, ultra=${BUDGETS.ultra.maxBodies})`)
  check(BUDGETS.phone.streetRadius === 4_500 && BUDGETS.phone.maxStreetSquares === 6,
    `N1: phone street radius (450 m = 4500 cells) matches 6-square cap`)

  // N1: squares behind the player (> 600 m = 6000 cells) must be evicted while driving even before exceeding cap 6.
  const dropBehind = farSquaresToEvict(
    [
      { name: 'near_a', d: 0 },
      { name: 'near_b', d: 3200 },
      { name: 'behind_1km', d: 8500 },
      { name: 'behind_2km', d: 18500 },
    ],
    { cap: BUDGETS.phone.maxStreetSquares, keepMargin: BUDGETS.phone.streetRadius + 1500, minEvictDist: 4100 },
  )
  check(dropBehind.includes('behind_1km') && dropBehind.includes('behind_2km') && !dropBehind.includes('near_a') && !dropBehind.includes('near_b'),
    `N1: street-life squares behind the player (>600 m) are evicted during plain driving (evicted=${JSON.stringify(dropBehind)})`)

  // N-S1: a driven ambient street car stays protected while ridden or within 25 m, then counts toward the cap once abandoned far away.
  const drivenStreet = await spawnOne('driven-street-car', [0, 10, 0], { ambient: true })
  alive.mount(drivenStreet)
  check(drivenStreet.ambient === true, `N-S1: mounting an ambient street car preserves its ambient origin tag (ambient=${drivenStreet.ambient})`)
  // While riding it, spawning 6 distant ambient cars must NOT retire it.
  for (let i = 0; i < 6; i++) await spawnOne(`while-riding-${i}`, [4000 + i * 100, 10, 0], { ambient: true })
  check(drivenStreet.alive && alive.riding === drivenStreet, 'N-S1: ambient street car is never retired while player is riding it')
  // Dismount right beside it (< 25 m): spawning more ambient cars must still protect it.
  alive.mount(null)
  posById.set(drivenStreet.id, [pose.x * 10 + 80, 10, pose.z * 10]) // 8 m away (< 25 m)
  for (let i = 0; i < 6; i++) await spawnOne(`while-near-${i}`, [5000 + i * 100, 10, 0], { ambient: true })
  check(drivenStreet.alive, 'N-S1: dismounted ambient street car within 25 m is protected from retirement')
  // Walk far away (> 25 m): now it counts toward the cap again and gets retired when new ambient cars wake.
  pose.x = 600 // 600 m away from drivenStreet
  for (let i = 0; i < 7; i++) await spawnOne(`after-leaving-${i}`, [6000 + i * 100, 10, 0], { ambient: true })
  check(!drivenStreet.alive && drivenStreet.retired === true,
    `N-S1: abandoned driven street car far from player is retired under cap (alive=${drivenStreet.alive}, retired=${drivenStreet.retired})`)
  check(saloon.alive && summoned.alive,
    `N-S1: kept saloon and summoned car still survive after car-hopping (saloon=${saloon.alive}, summoned=${summoned.alive})`)
}

// ── N-S2 & N-S3: Real street() eviction, taken-slot persistence, overlap guard, and in-flight wake cancellation ─────
console.log('\n3. N-S2 & N-S3: Real street() eviction + reload (no duplicates, no overlaps, no ghost wakes)')
{
  // First verify the pure 2D OBB overlap helper directly.
  const slotA = { x: 1000, z: 1000, yaw: 0, long: 44, wide: 20 }
  check(overlapsLiveVehicle(slotA, [{ x: 1000, z: 1000, fx: 1, fz: 0, halfL: 22, halfW: 10 }]) === true,
    'N-S2 helper: car parked on exact same kerb slot is detected as overlapping')
  check(overlapsLiveVehicle(slotA, [{ x: 1005, z: 1005, fx: 0, fz: 1, halfL: 22, halfW: 10 }]) === true,
    'N-S2 helper: perpendicular car parked across slot is detected as overlapping')
  check(overlapsLiveVehicle(slotA, [{ x: 1070, z: 1000, fx: 1, fz: 0, halfL: 22, halfW: 10 }]) === false,
    'N-S2 helper: adjacent kerb car 7 m away is NOT falsely flagged as overlapping')

  // Build a minimal real street() instance with two 1 km squares 2 km apart:
  //   500_4249 -> x in [0, 10000], z in [0, 10000]
  //   502_4249 -> x in [20000, 30000], z in [0, 10000]
  // Find deterministic kerb coordinates inside each square whose `chance(mix(x, z), 3) < 0.5` so `park()` always fills them.
  const { chance } = await import('../../engine/page/residents.ts')
  const mix = (a, b) => { let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263)) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return (h ^ (h >>> 16)) >>> 0 }
  const pickSlot = (x0, z0, skip = []) => {
    for (let dx = 0; dx < 500; dx += 5) {
      const x = x0 + dx, z = z0
      if (skip.some(([sx, sz]) => Math.hypot(x - sx, z - sz) < 120)) continue
      if (chance(mix(x, z), 3) < 0.5) return [x, z]
    }
    throw new Error('no fillable slot found')
  }
  const [ax1, az1] = pickSlot(5000, 5000)
  const [ax2, az2] = pickSlot(5000, 5000, [[ax1, az1]])
  const [bx1, bz1] = pickSlot(25000, 5000)

  // Tiny 4x4x4 RLE-encoded car model (`runs`: count=64, entry=1 => base64 'QAE=').
  const oneCellRuns = Buffer.from([64, 1]).toString('base64')
  const testCarModel = {
    name: 'Test Sedan',
    kind: 'car',
    size: [4, 4, 4],
    body: { palette: [0, 12], runs: oneCellRuns },
    motor: { front: 0, grip: 1, power: 1, top: 300, steer: 0.6, hover: 0, lift: 0, upright: 1, turns: 1, jump: 0, tough: 100, feet: [] },
    controls: 'drive',
    looks: [{ size: [16, 16, 16], per: 4, low: [0, 0, 0], palette: [0, 12], runs: oneCellRuns }],
    variants: [{ name: 'blue', body: [0, 12], looks: [[0, 12]] }],
  }
  const sqA = { walk: [], roads: [[9001, 1, 2, 1, 0x30, [], 0, 5200, 5400, 5800, 5400]], park: [ax1, az1, 0, 1, ax2, az2, 0, 1], rail: [], heads: [] }
  const sqB = { walk: [], roads: [], park: [bx1, bz1, 0, 1], rail: [], heads: [] }
  const lifeIndex = { life: { '500_4249': { path: '500_4249.json' }, '502_4249': { path: '502_4249.json' } } }
  const carsIndex = { cars: [{ id: 'sedan', kind: 'car' }] }

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('/life/index.json')) return { ok: true, json: async () => lifeIndex }
    if (s.endsWith('/life/500_4249.json')) return { ok: true, json: async () => sqA }
    if (s.endsWith('/life/502_4249.json')) return { ok: true, json: async () => sqB }
    if (s.endsWith('/cars/index.json')) return { ok: true, json: async () => carsIndex }
    if (s.endsWith('/cars/sedan.json')) return { ok: true, json: async () => testCarModel }
    return { ok: false }
  }

  try {
    const activePieces = new Set()
    const pieces = {
      add(born) {
        const p = { born: born ?? { com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() { activePieces.delete(p) } }
        activePieces.add(p)
        return p
      },
    }
    let nextBodyId = 100
    const thingPos = new Map()
    const things = []
    let ridingThing = null
    let holdNextSpawn = null
    const heldSpawns = []
    const fakeAlive = {
      things,
      get riding() { return ridingThing },
      mount(t) { ridingThing = t },
      where(t) {
        const p = thingPos.get(t.id)
        return p ? { at: [...p], rot: [0, 0, 0, 1], front: [1, 0, 0] } : null
      },
      spawn(m) {
        const make = () => {
          const id = nextBodyId++
          const t = { ...m, id, alive: true }
          things.push(t)
          thingPos.set(id, [m.low[0] + m.size[0] / 2, m.low[1], m.low[2] + m.size[2] / 2])
          return t
        }
        if (holdNextSpawn) {
          const tag = holdNextSpawn
          holdNextSpawn = null
          return new Promise((resolve) => heldSpawns.push({ tag, resolve: () => resolve(make()) }))
        }
        return Promise.resolve(make())
      },
      place(t, at) { thingPos.set(t.id, [...at]) },
      kick() {},
      vanish(t) {
        t.alive = false
        const i = things.indexOf(t)
        if (i >= 0) things.splice(i, 1)
        thingPos.delete(t.id)
        if (ridingThing === t) ridingThing = null
      },
      carved: () => false,
      hit() {},
      struck: [],
    }
    const facePool = {
      attach({ onMessage }) {
        return {
          get() {
            return {
              postMessage(msg) {
                queueMicrotask(() => {
                  if (msg.cells) onMessage({ data: { key: msg.key, cells: new Uint16Array(16 * 16 * 16) } })
                  else onMessage({ data: { key: msg.key, faces: new Uint32Array(0), smooth: new Uint32Array(0), filled: 1 } })
                })
              },
            }
          },
          rest() {},
          end() {},
        }
      },
    }
    const land = {
      feet_at: () => 0,
      ground_at: () => 0,
      world_kind: () => 0,
    }
    const eyeRef = [ax1, 20, az1]
    const feetRef = [ax1, 0, az1]
    const makeView = (e) => ({ eye: e, forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.6, aspect: 1 })
    const shocks = []
    const st = street({
      life: new URL('http://local.test/life/'),
      cars: new URL('http://local.test/cars/'),
      land,
      hour: () => 12,
      rain: () => 0,
      clock: () => 0,
      shocks,
      bodies: () => [],
      feet: () => feetRef,
      pieces,
      alive: fakeAlive,
      hud: { card() {}, cue() { return { remove() {} } }, note() {}, notice() {}, panel: () => makeEl() },
      input: { held: () => false, push: () => () => {} },
      robotaxis: Promise.resolve([]),
      facePool,
    })

    const tick = async (n = 8, ms = 10) => {
      for (let i = 0; i < n; i++) {
        st.frame(0.05, makeView(eyeRef))
        await new Promise((r) => setTimeout(r, ms))
      }
    }

    // Step A: Load sqA (`500_4249`), wait for both kerb cars at (ax1, az1) and (ax2, az2) to park and wake nearby car1.
    st.warmAt(ax1, az1)
    await tick(12, 12)
    const carsA0 = st.cars(ax1, az1, 800).filter((c) => c.kind === 'parked')
    check(carsA0.length === 2, `N-S2 setup: sqA loaded 2 parked cars at kerbs (${carsA0.length})`)
    const car1Living = things.find((t) => {
      const w = fakeAlive.where(t)
      return w && Math.hypot(w.at[0] - ax1, w.at[2] - az1) < 30
    })
    check(!!car1Living, 'N-S2 setup: near parked car at (ax1, az1) woke on foot')

    // Mount and drive car1 2 km east to sqB (25000, 5000) so sqA is evicted!
    if (car1Living) {
      fakeAlive.mount(car1Living)
      thingPos.set(car1Living.id, [ax1 + 100, 0, az1]) // moved > 25 cells off its kerb
      await tick(4, 10)
      // Also park a stationary kept car right on top of slot2 (ax2, az2) to test overlap rejection on reload!
      const keptCar = await fakeAlive.spawn({ name: 'kept saloon', size: [44, 16, 20], low: [ax2 - 22, 0, az2 - 10], motor: testCarModel.motor, cells: new Int32Array(0) })
      thingPos.set(keptCar.id, [ax2, 0, az2])

      // Blast the road in sqA so blockedRoads and craters are populated, then verify evictFarSquares clears both (#379).
      shocks.push({ at: [5500, 0, 5400], radius: 30, time: 0 })
      for (let i = 0; i < 36; i++) st.frame(0.05, makeView(eyeRef))
      const beforeEvictCnt = st.count(makeView(eyeRef))
      check(
        beforeEvictCnt.blockedRoads >= 1 && beforeEvictCnt.craters >= 1,
        `N-S2 setup: blast on sqA road registers blockedRoads & craters (blocked=${beforeEvictCnt.blockedRoads}, craters=${beforeEvictCnt.craters})`,
      )

      // Move 2 km east to sqB: triggers real evictFarSquares of sqA (`500_4249`)!
      thingPos.set(car1Living.id, [bx1, 0, bz1])
      eyeRef[0] = bx1; eyeRef[2] = bz1
      feetRef[0] = bx1; feetRef[2] = bz1
      await tick(12, 12)
      const afterEvictCnt = st.count(makeView(eyeRef))
      check(st.debug.heldSquares.includes('502_4249') && !st.debug.heldSquares.includes('500_4249'),
        `N-S2 real eviction: driving 2 km east evicted sqA and loaded sqB (held=${JSON.stringify(st.debug.heldSquares)})`)
      check(
        afterEvictCnt.blockedRoads === 0 && afterEvictCnt.craters === 0,
        `N-S2 eviction cleanup (#379): evicting sqA cleared its blockedRoads & craters (blocked=${afterEvictCnt.blockedRoads}, craters=${afterEvictCnt.craters})`,
      )

      // Now dismount car1 at sqB and drive/move 2 km BACK to sqA (ax1, az1)!
      fakeAlive.mount(null)
      eyeRef[0] = ax1; eyeRef[2] = az1
      feetRef[0] = ax1; feetRef[2] = az1
      // Wait > 260 ms so park() throttle allows immediate re-park after reload.
      await new Promise((r) => setTimeout(r, 270))
      await tick(14, 15)
      check(st.debug.heldSquares.includes('500_4249') && !st.debug.heldSquares.includes('502_4249'),
        `N-S2 real reload: returning 2 km west reloaded sqA and evicted sqB (held=${JSON.stringify(st.debug.heldSquares)})`)
      check(!car1Living.alive, `N-S1 real street(): dismounted driven car left 2 km behind at sqB was put to sleep (alive=${car1Living.alive})`)

      const parkedBack = st.cars(ax1, az1, 800).filter((c) => c.kind === 'parked')
      const dupAtSlot1 = parkedBack.some((c) => Math.hypot(c.x - ax1, c.z - az1) < 30)
      const overlapAtSlot2 = parkedBack.some((c) => Math.hypot(c.x - ax2, c.z - az2) < 30)
      check(!dupAtSlot1, `N-S2: taken slot (${slotKey(ax1, az1)}) did NOT respawn a duplicate car after eviction & reload (parked=${JSON.stringify(parkedBack.map((c) => [c.x, c.z]))})`)
      check(!overlapAtSlot2, `N-S2: reloaded sqA did NOT stand a parked car overlapping kept car at (${slotKey(ax2, az2)})`)
      fakeAlive.vanish(keptCar)
    }

    // N-S3 (standalone street instance): Evict sqA while a parked car in sqA has an IN-FLIGHT wake, load sqB, then resolve the wake!
    {
      const n3Pieces = new Set()
      const n3Things = []
      const n3Pos = new Map()
      let n3NextId = 500
      let n3Hold = true
      let n3Resolve = null
      const n3Alive = {
        things: n3Things,
        get riding() { return null },
        mount() {},
        where(t) { const p = n3Pos.get(t.id); return p ? { at: [...p], rot: [0, 0, 0, 1], front: [1, 0, 0] } : null },
        spawn(m) {
          const make = () => {
            const id = n3NextId++
            const t = { ...m, id, alive: true }
            n3Things.push(t)
            n3Pos.set(id, [m.low[0] + m.size[0] / 2, m.low[1], m.low[2] + m.size[2] / 2])
            return t
          }
          if (n3Hold) { n3Hold = false; return new Promise((r) => { n3Resolve = () => r(make()) }) }
          return Promise.resolve(make())
        },
        place(t, at) { n3Pos.set(t.id, [...at]) },
        kick() {},
        vanish(t) { t.alive = false; const i = n3Things.indexOf(t); if (i >= 0) n3Things.splice(i, 1); n3Pos.delete(t.id) },
        carved: () => false,
        hit() {},
        struck: [],
      }
      const n3Eye = [ax1, 20, az1], n3Feet = [ax1, 0, az1]
      const st3 = street({
        life: new URL('http://local.test/life/'),
        cars: new URL('http://local.test/cars/'),
        land,
        hour: () => 12,
        rain: () => 0,
        clock: () => 0,
        shocks: [],
        bodies: () => [],
        feet: () => n3Feet,
        pieces: {
          add(born) {
            const p = { born: born ?? { com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() { n3Pieces.delete(p) } }
            n3Pieces.add(p)
            return p
          },
        },
        alive: n3Alive,
        hud: { card() {}, cue() { return { remove() {} } }, note() {}, notice() {}, panel: () => makeEl() },
        input: { held: () => false, push: () => () => {} },
        robotaxis: Promise.resolve([]),
        facePool,
      })
      const tick3 = async (n = 8, ms = 10) => {
        for (let i = 0; i < n; i++) {
          st3.frame(0.05, makeView(n3Eye))
          await new Promise((r) => setTimeout(r, ms))
        }
      }
      st3.warmAt(ax1, az1)
      await tick3(12, 12)
      check(!!n3Resolve, 'N-S3 setup: captured in-flight wake for sqA slot 0')

      // Evict sqA and load sqB while sqA's wake is still in flight; stand 22 m west of sqB's car so it is drawn (not woken).
      n3Eye[0] = bx1 - 220; n3Eye[2] = bz1
      n3Feet[0] = bx1 - 220; n3Feet[2] = bz1
      await new Promise((r) => setTimeout(r, 270))
      await tick3(12, 12)
      const bBefore = st3.cars(bx1, bz1, 400).filter((c) => c.kind === 'parked')
      check(bBefore.length === 1 && n3Pieces.size === 0 && st3.debug.drawn === 1, `N-S3: sqB has 1 parked car drawn before held wake resolves (parked=${bBefore.length}, pieces=${n3Pieces.size})`)

      // Resolve sqA's evicted wake: flush microtasks, then simulate the leaked body moving/breaking (as on a slope or crash)
      // BEFORE the next frame so reachable() runs its `gone.add(c.slot); parked.delete(c.slot)` path if the wake wasn't cancelled!
      n3Resolve?.()
      await new Promise((r) => setTimeout(r, 10))
      const leakedCount = n3Things.length
      for (const t of n3Things) {
        const w = n3Pos.get(t.id)
        if (w) n3Pos.set(t.id, [w[0] + 100, w[1], w[2]])
      }
      await tick3(6, 12)
      const bAfter = st3.cars(bx1, bz1, 400).filter((c) => c.kind === 'parked')
      check(leakedCount === 0 && n3Things.length === 0, `N-S3: evicted in-flight wake did NOT leak a stray living body (afterResolve=${leakedCount}, afterTick=${n3Things.length})`)
      check(bAfter.length === 1 && bBefore[0]?.id === bAfter[0].id && n3Pieces.size === 0 && st3.debug.drawn === 1 && (st3.debug.orphanedDrawn ?? 0) === 0,
        `N-S3: evicted in-flight wake left NO ghost car and did NOT clobber sqB's parked slot (bParked=${bAfter.length}, pieces=${n3Pieces.size}, orphanedDrawn=${st3.debug.orphanedDrawn ?? 0})`)
    }

    // N-S4 (#332): a parked car woken and cut where it stands is let go of its slot: put back to sleep in it, the slot
    // drew the whole car there again over the cut one.
    {
      const n4Pieces = new Set()
      const n4Things = []
      const n4Pos = new Map()
      const n4Carved = new Set()
      let n4NextId = 700
      const n4Alive = {
        things: n4Things,
        get riding() { return null },
        mount() {},
        where(t) { const p = n4Pos.get(t.id); return p ? { at: [...p], rot: [0, 0, 0, 1], front: [1, 0, 0] } : null },
        spawn(m) {
          const id = n4NextId++
          const t = { ...m, id, alive: true }
          n4Things.push(t)
          n4Pos.set(id, [m.low[0] + m.size[0] / 2, m.low[1], m.low[2] + m.size[2] / 2])
          return Promise.resolve(t)
        },
        place(t, at) { n4Pos.set(t.id, [...at]) },
        kick() {},
        vanish(t) { t.alive = false; const i = n4Things.indexOf(t); if (i >= 0) n4Things.splice(i, 1); n4Pos.delete(t.id) },
        carved: (t) => n4Carved.has(t.id),
        hit() {},
        struck: [],
      }
      const n4Eye = [ax1, 20, az1], n4Feet = [ax1, 0, az1]
      const st5 = street({
        life: new URL('http://local.test/life/'),
        cars: new URL('http://local.test/cars/'),
        land,
        hour: () => 12,
        rain: () => 0,
        clock: () => 0,
        shocks: [],
        bodies: () => [],
        feet: () => n4Feet,
        pieces: {
          add(born) {
            const p = { born: born ?? { com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() { n4Pieces.delete(p) } }
            n4Pieces.add(p)
            return p
          },
        },
        alive: n4Alive,
        hud: { card() {}, cue() { return { remove() {} } }, note() {}, notice() {}, panel: () => makeEl() },
        input: { held: () => false, push: () => () => {} },
        robotaxis: Promise.resolve([]),
        facePool,
      })
      const tick5 = async (n = 8, ms = 10) => {
        for (let i = 0; i < n; i++) {
          st5.frame(0.05, makeView(n4Eye))
          await new Promise((r) => setTimeout(r, ms))
        }
      }
      st5.warmAt(ax1, az1)
      await tick5(12, 12)
      const woke = n4Things.find((t) => { const w = n4Alive.where(t); return w && Math.hypot(w.at[0] - ax1, w.at[2] - az1) < 30 })
      check(!!woke, 'N-S4 setup: the parked car beside the feet woke')
      if (woke) {
        // Cut where it stands, then walked away from: not moved, it would be put back to sleep in its slot.
        n4Carved.add(woke.id)
        n4Feet[0] = ax1 + 300; n4Eye[0] = ax1 + 300
        await tick5(8, 12)
        const slotDrawn = st5.cars(ax1, az1, 30).filter((c) => c.kind === 'parked')
        check(slotDrawn.length === 0, `N-S4: the cut car's slot is let go and draws no whole car over it (parked at its slot: ${slotDrawn.length}, its body alive: ${woke.alive})`)
      }
    }

    // S4 (#255): On phones, moving traffic stays inside nearMain's ±200 m L1 ground window, and any vehicle crossing
    // unloaded ground (`ground_at <= -25` / `BED = -30`) holds its last good height instead of sinking to `-29` or popping.
    console.log('\n6. S4: Phone moving traffic ground bounds and unloaded-ground height hold')
    {
      check(TRAFFIC_DRIVEN <= 2000 && TRAFFIC_DRAWN <= 2000,
        `S4: phone moving traffic bounds stay within ±200 m loaded ground (TRAFFIC_DRIVEN=${TRAFFIC_DRIVEN}, TRAFFIC_DRAWN=${TRAFFIC_DRAWN})`)

      const roadY = 120
      const rx0 = 5200, rz0 = 5200
      // Long eastbound road segment (0..350 m from eye) + loop back so traffic spawns and drives across 200 m boundary.
      const sqRoad = {
        walk: [],
        roads: [
          [9001, 1, 2, 2, 0x30, [9002, 3], 0, rx0, rz0, rx0 + 1800, rz0],
          [9002, 2, 3, 2, 0x30, [9003, 4], 0, rx0 + 1800, rz0, rx0 + 3600, rz0],
          [9003, 3, 4, 2, 0x30, [9004, 1], 0, rx0 + 3600, rz0, rx0 + 3600, rz0 + 200],
          [9004, 4, 1, 2, 0x30, [9001, 2], 0, rx0 + 3600, rz0 + 200, rx0, rz0 + 200],
        ],
        park: [],
        rail: [],
        heads: [],
      }
      const origFetchS4 = globalThis.fetch
      globalThis.fetch = async (url) => {
        const s = String(url)
        if (s.endsWith('/life/index.json')) return { ok: true, json: async () => ({ life: { '500_4249': { path: '500_4249.json' } } }) }
        if (s.endsWith('/life/500_4249.json')) return { ok: true, json: async () => sqRoad }
        if (s.endsWith('/cars/index.json')) return { ok: true, json: async () => carsIndex }
        if (s.endsWith('/cars/sedan.json')) return { ok: true, json: async () => testCarModel }
        return { ok: false }
      }
      try {
        let groundCutX = rx0 + 2000 // loaded ground ends at +200 m east of eye
        const s4Land = {
          ground_at: (x) => (x <= groundCutX ? roadY : -30),
          feet_at: (x) => (x <= groundCutX ? roadY + 1 : -29),
          world_kind: () => 0,
        }
        const s4Pieces = new Set()
        const s4Eye = [rx0 + 200, roadY + 20, rz0]
        const s4Feet = [rx0 + 200, roadY, rz0]
        const st4 = street({
          life: new URL('http://local.test/life/'),
          cars: new URL('http://local.test/cars/'),
          land: s4Land,
          hour: () => 12,
          rain: () => 0,
          clock: () => 0,
          shocks: [],
          bodies: () => [],
          feet: () => s4Feet,
          pieces: {
            add(born) {
              const p = { born: born ?? { com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() { s4Pieces.delete(p) } }
              s4Pieces.add(p)
              return p
            },
          },
          alive: {
            things: [],
            get riding() { return null },
            mount() {},
            where: () => null,
            spawn: async () => ({ id: 999, alive: true }),
            place() {},
            kick() {},
            vanish() {},
            carved: () => false,
            hit() {},
            struck: [],
          },
          hud: { card() {}, cue() { return { remove() {} } }, note() {}, notice() {}, panel: () => makeEl() },
          input: { held: () => false, push: () => () => {} },
          robotaxis: Promise.resolve([]),
          facePool,
        })
        st4.warmAt(s4Eye[0], s4Eye[2])
        for (let i = 0; i < 25; i++) {
          st4.frame(0.1, makeView(s4Eye))
          await new Promise((r) => setTimeout(r, 12))
        }
        const trafficBefore = st4.cars(s4Eye[0], s4Eye[2], 5000).filter((c) => c.kind === 'traffic')
        const maxDistBefore = trafficBefore.reduce((m, c) => Math.max(m, Math.hypot(c.x - s4Eye[0], c.z - s4Eye[2])), 0)
        const minYBefore = trafficBefore.reduce((m, c) => Math.min(m, c.y), Infinity)
        check(trafficBefore.length > 0 && maxDistBefore <= TRAFFIC_DRAWN + 10 && minYBefore > roadY - 5,
          `S4: phone traffic spawns inside ±200 m on loaded ground (count=${trafficBefore.length}, maxDist=${maxDistBefore.toFixed(0)}, minY=${minYBefore.toFixed(1)})`)

        // Suddenly drop main-core ground under all active traffic (`ground_at = -30`, `feet_at = -29`) while vehicles drive.
        groundCutX = rx0 - 1000
        for (let i = 0; i < 10; i++) {
          st4.frame(0.1, makeView(s4Eye))
          await new Promise((r) => setTimeout(r, 8))
        }
        const trafficAfter = st4.cars(s4Eye[0], s4Eye[2], 5000).filter((c) => c.kind === 'traffic')
        const minYAfter = trafficAfter.reduce((m, c) => Math.min(m, c.y), Infinity)
        const minPieceY = [...s4Pieces].reduce((m, p) => Math.min(m, p.pos[1]), Infinity)
        check(trafficAfter.length > 0 && minYAfter > roadY - 5 && minPieceY > roadY - 10,
          `S4: moving traffic holds last good height across unloaded ground without sinking to -29 (count=${trafficAfter.length}, minY=${minYAfter.toFixed(1)}, minPieceY=${minPieceY.toFixed(1)})`)
      } finally {
        globalThis.fetch = origFetchS4
      }
    }
  } finally {
    globalThis.fetch = origFetch
  }
}

// ── S1 & S2: Far model fetch-gate / whole consistency and unseen band-0 thrash guard ───────────────────────────────
console.log('\n7. S1 & S2: Far model finer-band estimate parity and unseen band-0 budget cap')
{
  const budget = BUDGETS.phone.faces // 1_500_000 faces
  // S1: A visible finer band whose 1x size (80k faces) fits inside remaining budget (100k faces),
  // but whose 3x reservation (240k faces) exceeds remaining budget: must NOT be admitted AND must NOT leave `whole=false`.
  const finerBytes = 80_000 * 20
  const held = budget - 100_000
  const finerEst = farBandReserve(1, finerBytes)
  const s1Blocked = planFarFetches(
    [{ band: 1, seen: 0.25, bytes: finerBytes }],
    held,
    0,
    0,
    budget,
    false,
    false,
    finerEst,
  )
  check(s1Blocked.admit.length === 0 && s1Blocked.canFitFiner === false && s1Blocked.whole === true,
    `S1: finer band that fits at 1x (80k) but not 3x (${finerEst}) is skipped and sets whole=true (admit=${s1Blocked.admit.length}, canFitFiner=${s1Blocked.canFitFiner}, whole=${s1Blocked.whole})`)

  // S1 converse: When a visible finer band DOES fit at 3x but concurrency is saturated (comingCount=6), whole must stay false.
  const s1Wait = planFarFetches(
    [{ band: 1, seen: 0.25, bytes: finerBytes }],
    budget - 300_000,
    0,
    6,
    budget,
    false,
    false,
    finerEst,
  )
  check(s1Wait.admit.length === 0 && s1Wait.canFitFiner === true && s1Wait.whole === false,
    `S1: finer band fitting at 3x while coming=6 keeps whole=false (canFitFiner=${s1Wait.canFitFiner}, whole=${s1Wait.whole})`)

  // S2: After `left()`, when held exceeds phone BUDGET (or was just trimmed from >1.15x BUDGET down to ~BUDGET),
  // unseen band-0 tiles must NOT be re-fetched, while visible band-0 tiles still fetch unconditionally.
  const unseenTileBytes = 50_000 * 20
  const seenTileBytes = 40_000 * 20
  const s2Over = planFarFetches(
    [
      { band: 0, seen: 0.1, bytes: seenTileBytes, id: 'seen0' },
      { band: 0, seen: 0, bytes: unseenTileBytes, id: 'unseen0' },
      { band: 0, seen: 0, bytes: unseenTileBytes, id: 'unseen1' },
    ],
    budget + 50_000,
    0,
    0,
    budget,
    true,
    false,
    Infinity,
  )
  check(s2Over.admit.length === 1 && s2Over.admit[0].id === 'seen0',
    `S2: over phone BUDGET, visible band-0 still fetches while unseen band-0 prefetch is suppressed (admitted=${JSON.stringify(s2Over.admit.map((x) => x.id))})`)

  // S2 steady-state simulation: start at 1.2x BUDGET (visible 0.95x + unseen 0.25x), trim unseen down to <= BUDGET,
  // then run 20 frames of planFarFetches + trim; dropped unseen tiles must never re-enter a drop/refetch loop.
  let simHeld = budget * 1.20
  const unseenDropped = [
    { band: 0, seen: 0, bytes: 150_000 * 20, id: 'uA' },
    { band: 0, seen: 0, bytes: 150_000 * 20, id: 'uB' },
    { band: 0, seen: 0, bytes: 75_000 * 20, id: 'uC' },
  ]
  // Trim unseen band 0 above 1.15x down to <= BUDGET (mirrors far.ts:1066-1073).
  const dropped = []
  for (const t of unseenDropped) {
    if (simHeld <= budget) break
    simHeld -= t.bytes / 20
    dropped.push(t)
  }
  let refetches = 0, reDrops = 0
  for (let f = 0; f < 20; f++) {
    const p = planFarFetches(dropped, simHeld, 0, 0, budget, false, false, Infinity)
    for (const a of p.admit) {
      refetches++
      simHeld += a.bytes / 20
      const idx = dropped.indexOf(a)
      if (idx >= 0) dropped.splice(idx, 1)
    }
    if (simHeld > budget * 1.15) {
      reDrops++
    }
  }
  check(reDrops === 0 && simHeld <= budget,
    `S2: unseen band-0 never re-triggers the 1.15x trim loop after trimming (refetches=${refetches}, reDrops=${reDrops}, simHeld=${Math.round(simHeld)}/${budget})`)

  // S3 (#431): Returning to a viewpoint on a phone where unseen/stale bands from the previous area sit below BUDGET
  // must reclaim unseen/stale bands so visible finer bands are admitted instead of being starved indefinitely.
  const visFiner = { band: 1, seen: 0.35, bytes: 100_000 * 20, id: 'vis1' }
  const visEst = farBandReserve(1, visFiner.bytes) // 300_000 faces
  const heldReturn = budget - 100_000 // 1_400_000 (below BUDGET, so over-budget trim never runs)
  const evictPool = [
    { tier: 2, band: 0, dist: 9000, used: 90, faces: 180_000, id: 'unseen0-far' },
    { tier: 1, band: 2, dist: 4000, used: 95, faces: 140_000, id: 'unseen2' },
    { tier: 0, band: 1, dist: 3000, used: 10, faces: 90_000, id: 'stale1' },
  ]
  const reclaimed = planVisibleFinerReclaim([visFiner], evictPool, heldReturn, 0, 0, budget)
  const freedFaces = reclaimed.reduce((sum, e) => sum + e.faces, 0)
  const afterHeld = heldReturn - freedFaces
  const s3Plan = planFarFetches([visFiner], afterHeld, 0, 0, budget, false, false, visEst)
  check(
    reclaimed.map((e) => e.id).join(',') === 'stale1,unseen2' &&
      s3Plan.admit.length === 1 &&
      s3Plan.admit[0].id === 'vis1' &&
      s3Plan.whole === false,
    `S3: returning under BUDGET reclaims stale then unseen finer bands (${reclaimed.map((e) => e.id).join(',')}) and admits visible finer band (whole=${s3Plan.whole})`,
  )

  // S3 converse: if evictable unseen bands cannot cover the deficit, evict nothing (no pointless churn).
  const tooSmall = [{ tier: 1, band: 1, dist: 5000, used: 50, faces: 100_000, id: 'tiny-unseen' }]
  const noReclaim = planVisibleFinerReclaim([visFiner], tooSmall, heldReturn, 0, 0, budget)
  check(noReclaim.length === 0, `S3: insufficient evictable headroom drops nothing (${noReclaim.length})`)

  // S3 + S1 parity: when all held faces are currently visible (evictable=[]), nothing is dropped and whole=true.
  const noEvict = planVisibleFinerReclaim([visFiner], [], heldReturn, 0, 0, budget)
  const s3Blocked = planFarFetches([visFiner], heldReturn, 0, 0, budget, false, false, visEst)
  check(noEvict.length === 0 && s3Blocked.admit.length === 0 && s3Blocked.whole === true,
    `S3: all-visible held set preserves S1 (evicted=${noEvict.length}, whole=${s3Blocked.whole})`)

  // S3 edge cases: concurrency saturated (comingCount >= maxComing) still reclaims for 1 visible finer band so
  // `canFitFiner` stays true; visible band-0 consumes a slot + 1x reserve ahead of finer bands; tier 2 evicts
  // furthest unseen coarse tiles when tiers 0 & 1 are absent.
  const satReclaim = planVisibleFinerReclaim([visFiner], evictPool, heldReturn, 0, 6, budget)
  check(satReclaim.map((e) => e.id).join(',') === 'stale1,unseen2',
    `S3: saturated concurrency (comingCount=6) still reclaims for top visible finer band (${satReclaim.map((e) => e.id).join(',')})`)

  const visBase = { band: 0, seen: 0.4, bytes: 100_000 * 20, id: 'vis0' }
  const tier2Pool = [
    { tier: 2, band: 0, dist: 5000, used: 80, faces: 180_000, id: 'u-near' },
    { tier: 2, band: 0, dist: 11000, used: 90, faces: 200_000, id: 'u-far' },
  ]
  const basePlusFiner = planVisibleFinerReclaim([visBase, visFiner], tier2Pool, heldReturn, 0, 0, budget)
  check(basePlusFiner.map((e) => e.id).join(',') === 'u-far,u-near',
    `S3: visible band-0 accounts for 1x reserve ahead of finer band and evicts furthest tier-2 coarse first (${basePlusFiner.map((e) => e.id).join(',')})`)

  // #544 Gap #1a: Unseen prefetch hysteresis (`unseenBudget = 0.72 * budget`) prevents the
  // `planVisibleFinerReclaim` (3x reserve) <-> `planFarFetches` (1x actual completion) oscillation loop.
  let oscHeld = budget - 150_000 // 1_350_000
  const oscUnseen = { band: 0, seen: 0, bytes: 200_000 * 20, id: 'u-osc' }
  const oscVisFiner = { band: 1, seen: 0.3, bytes: 100_000 * 20, id: 'v-osc' }
  const oscReclaim = planVisibleFinerReclaim(
    [oscVisFiner],
    [{ tier: 2, band: 0, dist: 6000, used: 90, faces: 200_000, id: 'u-osc' }],
    oscHeld,
    0,
    0,
    budget,
  )
  oscHeld -= oscReclaim.reduce((s, e) => s + e.faces, 0) // 1_150_000
  // Visible finer band finishes at 1x actual size (+100_000 -> 1_250_000 < 1_500_000).
  oscHeld += oscVisFiner.bytes / 20
  const phoneUnseenCap = Math.floor(budget * 0.72)
  const oscNext = planFarFetches([oscUnseen], oscHeld, 0, 0, budget, false, false, Infinity, 6, phoneUnseenCap)
  check(
    oscReclaim.length === 1 && oscNext.admit.length === 0,
    `#544 far hysteresis: evicted unseen band-0 is NOT re-fetched into the [72%..100%] visible-finer headroom zone (reclaimed=${oscReclaim.length}, reAdmitted=${oscNext.admit.length}, held=${oscHeld}/${budget})`,
  )
}

// ── #544 Gap #2: street.ts heavyCap self-eviction & lent streetfaces worker settle termination ──────────────────────
console.log('\n8. #544 Gap #2: street.ts heavyCap prevents self-eviction loop and lets streetfaces worker terminate at settle')
{
  const oneCellRuns = Buffer.from([64, 1]).toString('base64')
  const variants = Array.from({ length: 18 }, (_, i) => ({
    name: `paint${i}`,
    body: [0, 12],
    looks: [[0, 12], [0, 12]],
  }))
  const twoLodModel = {
    name: 'Test Heavy Sedan',
    kind: 'car',
    size: [4, 4, 4],
    body: { palette: [0, 12], runs: oneCellRuns },
    motor: { front: 0, grip: 1, power: 1, top: 300, steer: 0.6, hover: 0, lift: 0, upright: 1, turns: 1, jump: 0, tough: 100, feet: [] },
    controls: 'drive',
    looks: [
      { size: [4, 4, 4], per: 1, low: [0, 0, 0], palette: [0, 12], runs: oneCellRuns },
      { size: [8, 8, 8], per: 2, low: [0, 0, 0], palette: [0, 12], runs: oneCellRuns },
    ],
    variants,
  }
  const ex0 = 500_000 + 2000
  const ez0 = 500_000 + 2000
  // 36 parked cars right in front of the stationary camera (d = 100..420 cells < 450 medDist) across 2 models x 18 paints,
  // guaranteeing >16 distinct heavy (model, paint, lod=1) keys simultaneously visible (> phone heavyCap=12).
  const parkSlots = []
  for (let i = 0; i < 36; i++) {
    parkSlots.push(ex0 + 90 + (i % 6) * 52, ez0 - 130 + Math.floor(i / 6) * 52, 0, 1)
  }
  const sqDense = { walk: [], roads: [[9101, 1, 2, 1, 0x30, [], 0, ex0 - 200, ez0 - 200, ex0 + 600, ez0 - 200]], park: parkSlots, rail: [], heads: [] }
  const origFetch8 = globalThis.fetch
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('/life/index.json')) return { ok: true, json: async () => ({ life: { '550_4200': { path: '550_4200.json' } } }) }
    if (s.endsWith('/life/550_4200.json')) return { ok: true, json: async () => sqDense }
    if (s.endsWith('/cars/index.json')) return { ok: true, json: async () => ({ cars: [{ id: 'hsedan', kind: 'car' }, { id: 'hsuv', kind: 'car' }] }) }
    if (s.endsWith('/cars/hsedan.json') || s.endsWith('/cars/hsuv.json')) return { ok: true, json: async () => twoLodModel }
    return { ok: false }
  }
  let liveWorkers = 0
  let terminatedWorkers = 0
  const keyHits = new Map()
  let totalAsks = 0
  const heavyFacesBuf = new Uint32Array(25_000 * 2) // 200 KB
  const heavySmoothBuf = new Uint32Array(25_000 * 4) // 400 KB -> 600 KB total (>= 262 KB heavy threshold)
  const lightFacesBuf = new Uint32Array(64 * 2)
  const lightSmoothBuf = new Uint32Array(64 * 4)
  const pool8 = sharedLent(() => {
    liveWorkers++
    const w = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(msg) {
        totalAsks++
        keyHits.set(msg.key, (keyHits.get(msg.key) ?? 0) + 1)
        const isHeavyLod = typeof msg.key === 'string' && msg.key.endsWith('/1')
        const faces = isHeavyLod ? heavyFacesBuf.slice() : lightFacesBuf.slice()
        const smooth = isHeavyLod ? heavySmoothBuf.slice() : lightSmoothBuf.slice()
        setTimeout(() => {
          if (w._dead) return
          w.onmessage?.({ data: { key: msg.key, faces, smooth, filled: 64 } })
        }, 2)
      },
      terminate() {
        if (!w._dead) {
          w._dead = true
          liveWorkers--
          terminatedWorkers++
        }
      },
      _dead: false,
    }
    return w
  }, 80)

  try {
    const pieces8 = new Set()
    const st8 = street({
      life: new URL('http://local.test/life/'),
      cars: new URL('http://local.test/cars/'),
      land: { ground_at: () => 10, feet_at: () => 10, world_kind: () => 0 },
      hour: () => 12,
      rain: () => 0,
      clock: () => 0,
      shocks: [],
      bodies: () => [],
      feet: () => null,
      pieces: {
        add(born) {
          const p = { born: born ?? { com: [0, 0, 0] }, pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, destroy() { pieces8.delete(p) } }
          pieces8.add(p)
          return p
        },
      },
      alive: {
        things: [],
        get riding() { return null },
        mount() {},
        where: () => null,
        spawn: async () => ({ id: 999, alive: true }),
        place() {},
        kick() {},
        vanish() {},
        carved: () => false,
        hit() {},
        struck: [],
      },
      hud: { card() {}, cue() { return { remove() {} } }, note() {}, notice() {}, panel: () => makeEl() },
      input: { held: () => false, push: () => () => {} },
      robotaxis: Promise.resolve([]),
      facePool: pool8,
    })
    const eye8 = [ex0, 30, ez0]
    const view8 = { eye: eye8, forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    // Polygon traffic no longer requests voxel faces. Start the shared worker as a peer would.
    const peer = pool8.attach({ busy: () => false, onMessage() {} })
    peer.get()
    peer.rest()
    st8.warmAt(ex0, ez0)
    // Run 45 frames while stationary (mirrors settle): heavyCap=12 saturates with >12 distinct paints visible.
    for (let f = 0; f < 45; f++) {
      st8.frame(0.05, view8)
      await new Promise((r) => setTimeout(r, 10))
    }
    // Let the 80 ms lent idle timer fire while continuing to draw stationary frames.
    for (let f = 0; f < 10; f++) {
      st8.frame(0.05, view8)
      await new Promise((r) => setTimeout(r, 25))
    }
    const maxKeyRepeats = Math.max(0, ...keyHits.values())
    check(
      maxKeyRepeats <= 2 && totalAsks <= 60,
      `#544 streetfaces thrash guard: >12 visible heavy paints never enter a self-eviction re-ask loop (maxRepeats=${maxKeyRepeats}, totalAsks=${totalAsks}, drawn=${st8.debug.drawn})`,
    )
    check(
      st8.debug.asking === 0 && liveWorkers === 0 && terminatedWorkers >= 1,
      `#544 streetfaces settle: lent worker idles out and terminates cleanly at settle (asking=${st8.debug.asking}, liveWorkers=${liveWorkers}, terminated=${terminatedWorkers})`,
    )
    check(
      st8.debug.drawn >= 24,
      `#544 streetfaces fallback: excess cars past heavyCap still render via coarse light LOD (drawn=${st8.debug.drawn}/36)`,
    )
  } finally {
    globalThis.fetch = origFetch8
  }
}

// ── 9. #544 jsPageBacking: VXPK eviction releases ArrayBuffer safely + wheel-well bitset parity ───────────────────────
console.log('\n9. #544 jsPageBacking: VXPK pack eviction detaches backing buffers and wheel carving uses 1-bit mask')
{
  const { isPackCached, readPackedBytes, readPackedJson, setPackBudget } = await import('../../engine/page/pack.ts')
  const { filterCarvedSurface } = await import('../../engine/page/wheels.ts')
  const { outsideAir } = await import('../../engine/page/car-sculpt.ts')

  const buildVxpk = (entries) => {
    const enc = new TextEncoder()
    const dir = {}
    let off = 0
    const chunks = []
    for (const [name, data] of Object.entries(entries)) {
      const bytes = typeof data === 'string' ? enc.encode(data) : data
      dir[name] = [off, bytes.byteLength]
      off += bytes.byteLength
      chunks.push(bytes)
    }
    const head = enc.encode(JSON.stringify(dir))
    const total = 8 + head.byteLength + off
    const buf = new ArrayBuffer(total)
    const u8 = new Uint8Array(buf)
    u8.set([0x56, 0x58, 0x50, 0x4b], 0)
    new DataView(buf).setUint32(4, head.byteLength, true)
    u8.set(head, 8)
    let pos = 8 + head.byteLength
    for (const c of chunks) { u8.set(c, pos); pos += c.byteLength }
    return buf
  }

  const origFetch9 = globalThis.fetch
  const buffersByUrl = new Map()
  // Large JSON member (> 32 KB) so `readPackedJson` hits `await scheduleParse()` while another pack evicts it.
  const bigJson = JSON.stringify({ items: Array.from({ length: 1200 }, (_, i) => ({ id: i, tag: 'street-pad-value-0123456789' })) })
  try {
    setPackBudget(1, 1 << 20)
    globalThis.fetch = async (url) => {
      const key = String(url)
      const buf = key.includes('packA')
        ? buildVxpk({ 'a.json': bigJson, 'a.bin': new Uint8Array([1, 2, 3, 4]) })
        : buildVxpk({ 'b.bin': new Uint8Array([5, 6, 7, 8]) })
      buffersByUrl.set(key, buf)
      return { ok: true, arrayBuffer: async () => buf }
    }
    // Start reading big JSON from packA (awaits scheduleParse), then immediately fetch packB to evict packA mid-read.
    const pJson = readPackedJson('http://local.test/packA.pack', 'a.json')
    const pBin = readPackedBytes('http://local.test/packB.pack', 'b.bin')
    const [parsed, binB] = await Promise.all([pJson, pBin])
    const bufA = buffersByUrl.get('http://local.test/packA.pack')
    const bufB = buffersByUrl.get('http://local.test/packB.pack')
    check(
      parsed?.items?.length === 1200 && binB?.length === 4,
      `#544 pack reader safety: evicted packA still completes in-flight scheduleParse JSON decode cleanly (items=${parsed?.items?.length})`,
    )
    check(
      bufA && bufA.byteLength === 0,
      `#544 pack eviction release: evicted packA ArrayBuffer detached immediately once readers finish (byteLength=${bufA?.byteLength})`,
    )
    check(
      isPackCached('http://local.test/packB.pack') && !isPackCached('http://local.test/packA.pack') && bufB && bufB.byteLength > 0,
      `#544 pack cache status: isPackCached reports live packB (byteLength=${bufB?.byteLength}) and excludes evicted packA`,
    )
  } finally {
    globalThis.fetch = origFetch9
    setPackBudget(BUDGET.packCache, BUDGET.packBytes)
  }

  // Verify packed 1-bit carvedMask produces identical results to legacy byte mask in filterCarvedSurface.
  const dims = [6, 4, 5]
  const totalCells = dims[0] * dims[1] * dims[2]
  const byteMask = new Uint8Array(totalCells)
  const bitMask = new Uint8Array((totalCells + 7) >> 3)
  for (const idx of [0, 7, 13, 42, 95, totalCells - 1]) {
    byteMask[idx] = 1
    bitMask[idx >> 3] |= 1 << (idx & 7)
  }
  const cw = dims[0] + 1, cd = dims[2] + 1
  const surfPairs = []
  for (let cy = 0; cy <= dims[1]; cy++) {
    for (let cz = 0; cz <= dims[2]; cz++) {
      for (let cx = 0; cx <= dims[0]; cx++) {
        surfPairs.push((cy * cd + cz) * cw + cx, (cx + cy * 13 + cz * 7) >>> 0)
      }
    }
  }
  const surf = new Uint32Array(surfPairs)
  const outByte = filterCarvedSurface(surf, dims, byteMask)
  const outBit = filterCarvedSurface(surf, dims, bitMask)
  const sameSurf = outByte.length === outBit.length && outByte.every((v, i) => v === outBit[i])
  check(
    sameSurf && outBit.length > 0 && outBit.length < surf.length,
    `#544 wheels bitset mask: packed 1-bit carvedMask matches byte mask identically (${outBit.length / 2}/${surf.length / 2} corners kept)`,
  )
  // Verify outsideAir flood-fill remains accurate after releasing its BFS queue buffer.
  const box = new Uint16Array(5 * 5 * 5)
  for (let y = 1; y <= 3; y++) for (let z = 1; z <= 3; z++) for (let x = 1; x <= 3; x++) {
    if (x === 2 && y === 2 && z === 2) continue
    box[x + 5 * (z + 5 * y)] = 12
  }
  const outAir = outsideAir(box, [5, 5, 5])
  check(
    outAir[0] === 1 && outAir[2 + 5 * (2 + 5 * 2)] === 0,
    `#544 outsideAir queue release: sealed hollow interior remains 0 while exterior air is 1`,
  )

  // Verify sortFarWants defines a strict weak ordering across mixed seen/unseen, band-0/band-1+, hot/cold packs
  // (permutations of the desktop/tablet unseen cycle case must sort to the exact same order).
  const { sortFarWants } = await import('../../engine/page/far.ts')
  const cycleItems = [
    { id: 'A', seen: 0, band: 0, packUrl: 'far0-0_0.pack', packHot: 1, d: 5000 },
    { id: 'B', seen: 0, band: 1, packUrl: null, packHot: 0, d: 2000 },
    { id: 'C', seen: 0, band: 0, packUrl: 'far0-1_0.pack', packHot: 0, d: 1000 },
    { id: 'D', seen: 0, band: 0, packUrl: 'far0-0_0.pack', packHot: 1, d: 9000 },
    { id: 'E', seen: 0, band: 0, packUrl: null, packHot: 0, d: 500 },
    { id: 'F', seen: 400, band: 0, packUrl: 'far0-1_0.pack', packHot: 0, d: 3000 },
    { id: 'G', seen: 100, band: 0, packUrl: 'far0-0_0.pack', packHot: 1, d: 4000 },
  ]
  const expectedOrder = sortFarWants([...cycleItems]).map((x) => x.id).join(',')
  const reversedOrder = sortFarWants([...cycleItems].reverse()).map((x) => x.id).join(',')
  const rotatedOrder = sortFarWants([...cycleItems.slice(3), ...cycleItems.slice(0, 3)]).map((x) => x.id).join(',')
  check(
    expectedOrder === 'G,F,A,D,E,C,B' && reversedOrder === expectedOrder && rotatedOrder === expectedOrder,
    `#544 sortFarWants strict weak ordering: permutation-invariant pack batching (${expectedOrder})`,
  )
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nphone-budget-node: ok')
