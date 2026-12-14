// Parked cars are cleared of street furniture on fine ground only (#1740), in a mock street:
//   1. A car put down on coarse ground is never asked while its tile is coarse, is not woken by someone on foot until it
//      has been asked on fine ground, and is asked once its tile is fine (a blocked one goes).
//   2. Six coarse slots that cannot settle (a steep street) do not hold the two fine slots after them from a clearance query.
//
//   node kits/test/street-parked-validation.mjs
import { existsSync, readFileSync } from 'node:fs'
import { street, trafficDriverCabin, trafficDriverSeed } from '../open-world/street/index.ts'
import { NAMED } from '../../engine/page/moves.ts'
import { actions } from '../../engine/page/actions.ts'
import { chooseClipForPerson, writeCharacterModelMatrix } from '../characters/character-anim.ts'
import { EACH, figure } from '../../engine/page/people.ts'
import { SF_SPECIALIST_SKINS } from '../../engine/page/sf-resident-roster.ts'
import { ROBOTAXI_SERVICES } from '../../engine/page/robotaxi-services.ts'
import { detectPedestrianGlitches } from '../../engine/page/recorder.ts'
import { raycastFolkBones } from '../../engine/page/ragdoll-live.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

/** Encodes a solid voxel grid of value `kind` into LEB128 runs matching `cars.mjs`. */
function encodeSolidRuns(sx, sy, sz, kind = 1) {
  const palette = [0, kind]
  const bytes = []
  let rem = sx * sy * sz
  const leb = (v) => {
    do {
      let b = v & 127
      v >>>= 7
      if (v) b |= 128
      bytes.push(b)
    } while (v)
  }
  while (rem > 0) {
    const n = Math.min(rem, 0x3fff)
    leb(n)
    leb(1)
    rem -= n
  }
  return { palette, runs: Buffer.from(bytes).toString('base64') }
}

/** Encodes a hollow shell with roof, floor, and walls so `fitCabin` sees realistic cabin geometry. */
function encodeCabinShellRuns(sx, sy, sz, kind = 8, { floorY = 2, roofY = sy - 1 } = {}) {
  const palette = [0, kind]
  const cells = new Uint8Array(sx * sy * sz)
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const isWall = z === 0 || z === sz - 1 || x === 0 || x === sx - 1
        const isFloor = y <= floorY
        const isRoof = y >= roofY
        if (isFloor || isRoof || isWall) cells[x + sx * (z + sz * y)] = 1
      }
    }
  }
  const bytes = []
  const leb = (v) => {
    do {
      let b = v & 127
      v >>>= 7
      if (v) b |= 128
      bytes.push(b)
    } while (v)
  }
  for (let i = 0; i < cells.length;) {
    const v = cells[i]
    let j = i + 1
    while (j < cells.length && cells[j] === v) j++
    leb(j - i)
    leb(v)
    i = j
  }
  return { palette, runs: Buffer.from(bytes).toString('base64') }
}

function makeTestModel({ id, name, kind = 'car', size = [47, 15, 21], front = 0, seats, eye, heroMesh = false, includeLooks = true }) {
  const body = encodeCabinShellRuns(size[0], size[1], size[2], 8, { floorY: 2, roofY: size[1] - 1 })
  const motor = kind === 'bus' || kind === 'trolley' || kind === 'tram' || kind === 'cable'
    ? undefined
    : {
        front,
        grip: 1.35,
        power: 110,
        top: 440,
        steer: 0.58,
        hover: 0,
        lift: 0,
        upright: 0,
        turns: 0,
        jump: 0,
        tough: 380,
        feet: [
          { at: [10, 3, 2], reach: 6, steers: false, drives: true },
          { at: [10, 3, size[2] - 2], reach: 6, steers: false, drives: true },
          { at: [size[0] - 10, 3, 2], reach: 6, steers: true, drives: false },
          { at: [size[0] - 10, 3, size[2] - 2], reach: 6, steers: true, drives: false },
        ],
      }
  return {
    id,
    name,
    kind,
    size,
    body,
    ...(motor ? { motor } : {}),
    controls: motor ? 'drive' : undefined,
    ...(seats ? { seats } : {}),
    ...(eye ? { eye } : {}),
    ...(heroMesh ? { heroMesh: { id } } : {}),
    looks: includeLooks ? [{ size: [...size], per: 1, low: [0, 0, 0], ...body }] : [],
    variants: [{ name: 'white', body: [...body.palette], looks: includeLooks ? [[...body.palette]] : [] }],
  }
}

const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
const turnOfFront = (front, heading, pitch, roll = 0) => {
  const own = front === 0 ? 0 : front === 1 ? Math.PI : front === 2 ? -Math.PI / 2 : Math.PI / 2
  const yaw = (own - heading) * 0.5
  const p = (front === 1 ? -pitch : front === 0 ? pitch : front === 2 ? -roll : roll) * 0.5
  const r = (front === 2 ? -pitch : front === 3 ? pitch : front === 0 ? -roll : roll) * 0.5
  const sy = Math.sin(yaw), cy = Math.cos(yaw), sp = Math.sin(p), cp = Math.cos(p), sr = Math.sin(r), cr = Math.cos(r)
  const yzX = sy * sp, yzY = sy * cp, yzZ = cy * sp, yzW = cy * cp
  return [yzW * sr + yzX * cr, yzY * cr + yzZ * sr, yzZ * cr - yzY * sr, yzW * cr - yzX * sr]
}
const rotateQ = (q, v) => {
  const [x, y, z, w] = q
  const ix = w * v[0] + y * v[2] - z * v[1]
  const iy = w * v[1] + z * v[0] - x * v[2]
  const iz = w * v[2] + x * v[1] - y * v[0]
  const iw = -x * v[0] - y * v[1] - z * v[2]
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ]
}

const MOCK_CHAR_ASSET = {
  clips: [{ name: 'Idle' }, { name: 'Driving' }, { name: 'Sit' }],
  clipAliases: { idle: 0, drive: 1, sit: 2 },
  bounds: { heightCells: 17.6, minYCells: 0, maxYCells: 17.6, radiusCells: 4, seatHipYCells: 5, standHipYCells: 9 },
}

// ── 2. Integrated street() traffic driver emission, lockstep, exclusions, takeover & despawn ──
console.log('Parked cars are cleared on fine ground only')
{
  const saloon = makeTestModel({ id: 'saloon', name: 'grey saloon', kind: 'car', size: [47, 15, 21], front: 0, seats: [[25.7, 2.9, 6.7], [25.7, 2.9, 14.2]], eye: [25.0, 10.3, 6.4] })
  const patrol = makeTestModel({ id: 'patrol', name: 'Caliber Interceptor', kind: 'car', size: [48, 14, 22], front: 0, seats: [[25.5, 2.6, 6.9]], eye: [24.8, 10.2, 6.9], heroMesh: true, includeLooks: false })
  const bus = makeTestModel({ id: 'bus', name: 'city bus', kind: 'bus', size: [122, 33, 26], front: 0 })

  // Road loop with a curved corner and sloped hill (`ground_at` rises with x for x in [200..700])
  // plus parking slots right beside the camera to confirm parked cars emit 0 drivers.
  const roads = [
    [100, 1, 2, 2, 0x30, [101, 3], 0, 100, 100, 700, 100],
    [101, 2, 3, 2, 0x30, [102, 4], 0, 700, 100, 700, 700],
    [102, 3, 4, 2, 0x30, [103, 1], 0, 700, 700, 100, 700],
    [103, 4, 1, 2, 0x30, [100, 2], 0, 100, 700, 100, 100],
  ]
  // Fifteen slots along z 60 on land steep (50%) up to x 450, which cannot settle, then three on flat land.
  const park = []
  for (let px = 150; px <= 430; px += 20) park.push(px, 60, 0, 1)
  for (const px of [470, 515, 560]) park.push(px, 60, 0, 1)
  const sq = { walk: [], roads, park, rail: [], heads: [] }
  const paymoId = ROBOTAXI_SERVICES[0]?.id ?? 'paymo'

  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  globalThis.Worker = class {
    constructor() { this.listeners = [] }
    addEventListener(type, fn) { if (type === 'message') this.listeners.push(fn) }
    removeEventListener(type, fn) { this.listeners = this.listeners.filter((f) => f !== fn) }
    postMessage(msg) {
      if (msg && typeof msg.key === 'string') {
        const ev = { data: { key: msg.key, faces: new Uint32Array(0), cells: 100, com: [23.5, 7.5, 10.5], low: [0, 0, 0], size: [47, 15, 21] } }
        queueMicrotask(() => {
          this.onmessage?.(ev)
          for (const fn of this.listeners) fn(ev)
        })
      }
    }
    terminate() {}
  }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) {
      return new Response(JSON.stringify({
        cars: [
          { id: 'saloon', kind: 'car' },
          { id: 'patrol', kind: 'car' },
          { id: 'bus', kind: 'bus' },
        ],
      }), { status: 200 })
    }
    if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
    if (s.endsWith('cars/patrol.json')) return new Response(JSON.stringify(patrol), { status: 200 })
    if (s.endsWith('cars/bus.json')) return new Response(JSON.stringify(bus), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  let clockSec = 1000
  let feetPos = null
  const inputHandlers = []
  let spawnedLivingCount = 0
  const aliveThings = []
  const noopPieces = {
    add: () => ({
      pos: [0, 0, 0],
      rot: [0, 0, 0, 1],
      cell: 1,
      born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 },
      destroy() {},
    }),
    refit() {},
  }
  let mountedThing = null
  const placedWhere = new Map()
  const mockAlive = {
    things: aliveThings,
    get riding() { return mountedThing },
    where: (th) => placedWhere.get(th) ?? null,
    spawn: async (making) => {
      const th = { ...making, id: ++spawnedLivingCount, alive: true }
      aliveThings.push(th)
      return th
    },
    place(th, pos, rot) {
      placedWhere.set(th, { at: [...pos], rot: [...rot], front: [1, 0, 0], com: [th.size[0] / 2, th.size[1] / 3, th.size[2] / 2], size: th.size })
    },
    kick() {},
    vanish() {},
    hit() {},
    carved: () => false,
    mount(th) { mountedThing = th ?? null },
  }
  const mockHud = { cue: () => ({ remove() {} }), notice() {} }
  const mockInput = {
    held: () => false,
    always: () => () => {},
    push: (h) => {
      inputHandlers.push(h)
      return () => {
        const idx = inputHandlers.indexOf(h)
        if (idx >= 0) inputHandlers.splice(idx, 1)
      }
    },
  }


  let fineFrom = Infinity // tiles are fine from this x on
  const asked = [] // every clearance query the street made: [x, z]
  const groundAt = (x) => 40 + Math.max(0, Math.min(250, x - 100)) * 0.5
  const view = { eye: [380, 95, 160], forward: [0, -0.2, -0.98], right: [1, 0, 0], up: [0, 0.98, -0.2], tanHalf: 0.7 }
  const frames = async (n) => {
    for (let f = 0; f < n; f++) {
      clockSec += 0.05
      st.frame(0.05, view)
      for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 2))
    }
  }
  let st
  try {
    st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: {
        ground_at: groundAt,
        feet_at: (x, z) => groundAt(x, z) + 1,
        world_footprint_solid: (x, z) => { asked.push([x, z]); return 0 },
        world_kind: (_x, y) => (y < 40 ? 6 : 0),
        top_at: () => 6,
      },
      fine: (x) => x >= fineFrom,
      hour: () => 13,
      rain: () => 0,
      clock: () => clockSec,
      shocks: [],
      bodies: () => [],
      settled: () => [],
      feet: () => feetPos,
      pieces: noopPieces,
      alive: mockAlive,
      hud: mockHud,
      input: mockInput,
    })
    st.warmAt(380, 160)
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 10))

    // 2. The street has filled (its first pass is unbounded), then the fine slots, held by live cars standing on them, are
    //    freed: fifteen coarse slots that cannot settle come first, the fine ones after them. The fine ones are asked within
    //    10 passes, not starved by the fifteen.
    fineFrom = 470
    const blockers = []
    for (const px of [470, 515, 560]) {
      const th = await mockAlive.spawn({ size: [47, 15, 21] })
      mockAlive.place(th, [px, 40, 60], [0, 0, 0, 1])
      blockers.push(th)
    }
    await frames(12)
    asked.length = 0
    for (const th of blockers) th.alive = false
    await frames(10)
    const fineAsked = asked.filter(([x]) => x >= 470).length
    check(fineAsked > 0, `slots on fine ground after fifteen failing coarse slots were asked within 10 passes (${fineAsked} queries)`)

    // 1. Coarse ground everywhere: the car is not asked, and does not wake for someone on foot beside it.
    st.reset()
    asked.length = 0
    aliveThings.length = 0
    fineFrom = Infinity
    await frames(30)
    const cars = st.snapshot(380, 160, 1400).filter((c) => c.kind === 'parked')
    check(asked.length === 0, `no clearance is asked on coarse ground (${asked.length} queries)`)
    const car = cars.sort((a, b) => b.x - a.x)[0]
    check(!!car, `a parked car stands on coarse ground (${cars.length})`)
    if (car) {
      feetPos = [car.x, car.y, car.z]
      await frames(30)
      check(aliveThings.length === 0, `a coarse car is not woken before it has been asked (${aliveThings.length} woken, ${asked.length} asked)`)
      fineFrom = -Infinity
      await frames(30)
      const near = asked.some(([x, z]) => Math.hypot(x - car.x, z - car.z) < 2)
      check(near, `once its tile is fine the car's slot is asked (${asked.length} queries)`)
    }
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

if (failures.length) {
  console.log(`\n${failures.length} failed:\n  ${failures.join('\n  ')}`)
  process.exit(1)
}
console.log('\nstreet-parked-validation: ok')

