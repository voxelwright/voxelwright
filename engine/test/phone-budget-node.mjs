// Phone memory budget regression checks (#255, Node):
//   - B3 & N4: phone 16 MB audio LRU never evicts the newly admitted buffer or any playing buffer,
//     evicts idle buffers oldest-first, and preloads the next radio track only when it fits alongside playing audio.
//   - B4 & N5: phone 6-vehicle cap counts and retires ONLY ambient traffic/parked vehicles (never kept, summoned,
//     or owned cars, and never one the player is in or near); desktop maxLiving remains unbounded.
//   - S3, N1, N2: tier budget single-owner checks (`BUDGETS`).
//
//   node test/phone-budget-node.mjs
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
  addEventListener() {},
  removeEventListener() {},
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }

const { BUDGET, BUDGETS, DEVICE, TIER } = await import('../page/bay.ts')
const { SET, BUS } = await import('../page/sound/dsp.ts')
const { createAiAudio } = await import('../page/sound/ai.ts')
const { car, living } = await import('../page/living.ts')
const { farSquaresToEvict, overlapsLiveVehicle, slotKey, street } = await import('../page/street.ts')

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

  const emptyTold = { born: [], moves: [], gone: [], broke: [], live: [], struck: [], dust: [], bursts: [], poses: [] }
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
  check(BUDGETS.desktop.maxBodies === 320 && BUDGETS.tablet.maxBodies === 240 && BUDGETS.phone.maxBodies === 48,
    `N2: BUDGETS owns per-tier maxBodies (phone=${BUDGETS.phone.maxBodies}, tablet=${BUDGETS.tablet.maxBodies}, desktop=${BUDGETS.desktop.maxBodies})`)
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
  const { chance } = await import('../page/residents.ts')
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
  const sqA = { walk: [], roads: [], park: [ax1, az1, 0, 1, ax2, az2, 0, 1], rail: [], heads: [] }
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
    const st = street({
      life: new URL('http://local.test/life/'),
      cars: new URL('http://local.test/cars/'),
      land,
      hour: () => 12,
      rain: () => 0,
      clock: () => 0,
      shocks: [],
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

      // Move 2 km east to sqB: triggers real evictFarSquares of sqA (`500_4249`)!
      thingPos.set(car1Living.id, [bx1, 0, bz1])
      eyeRef[0] = bx1; eyeRef[2] = bz1
      feetRef[0] = bx1; feetRef[2] = bz1
      await tick(12, 12)
      check(st.debug.heldSquares.includes('502_4249') && !st.debug.heldSquares.includes('500_4249'),
        `N-S2 real eviction: driving 2 km east evicted sqA and loaded sqB (held=${JSON.stringify(st.debug.heldSquares)})`)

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
      check(bBefore.length === 1 && n3Pieces.size === 1, `N-S3: sqB has 1 parked car drawn before held wake resolves (parked=${bBefore.length}, pieces=${n3Pieces.size})`)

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
      check(bAfter.length === 1 && n3Pieces.size === 1 && (st3.debug.orphanedDrawn ?? 0) === 0,
        `N-S3: evicted in-flight wake left NO ghost car and did NOT clobber sqB's parked slot (bParked=${bAfter.length}, pieces=${n3Pieces.size}, orphanedDrawn=${st3.debug.orphanedDrawn ?? 0})`)
    }
  } finally {
    globalThis.fetch = origFetch
  }
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nphone-budget-node: ok')
