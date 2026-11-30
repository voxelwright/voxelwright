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
const { farSquaresToEvict } = await import('../page/street.ts')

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
    'sfx/boom.mp3': 6.8,       // ~2.5 MB -> 14.3 + 2.5 = 16.8 MB > 16 MB phone cap
    'radio/short_a.mp3': 5.0,  // ~1.83 MB
    'radio/short_b.mp3': 5.0,  // ~1.83 MB -> fits alongside short_a in 16 MB
    'radio/long_a.mp3': 30.0,  // ~10.99 MB
    'radio/long_b.mp3': 30.0,  // ~10.99 MB -> 22 MB > 16 MB, must NOT preload
  }
  const manifest = {
    version: 1,
    music: { town: { file: 'music/town.mp3', duration: durations['music/town.mp3'], loop: true } },
    radio: {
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
    },
    sfx: {
      world_boom: { files: ['sfx/boom.mp3'], duration: durations['sfx/boom.mp3'] },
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

    // SFX must also admit and play instead of being evicted immediately (idle warmed copy was evicted first).
    const boomBefore = decodes.get('sfx/boom.mp3') ?? 0
    ai.playSfx('world_boom', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
    await flush()
    const sfxOk = ai.playSfx('world_boom', { gain: 1, pan: 0, lp: 20000, when: 0, bus: BUS.world, size: 1, force: 1 })
    const boomAdded = (decodes.get('sfx/boom.mp3') ?? 0) - boomBefore
    check(sfxOk && boomAdded === 1,
      `B3: SFX stays admitted and plays over the 16 MB cap (played=${sfxOk}, addedDecodes=${boomAdded})`)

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
}

if (failures.length) {
  console.error(`\nFAILED (${failures.length}):\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nphone-budget-node: ok')
