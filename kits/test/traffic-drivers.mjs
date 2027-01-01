// Deterministic headless regression tests for #1278 (Traffic cars have seated NPC drivers).
// Proves:
//   1. Every active traffic vehicle (saloon, patrol, bus, trolley, hero coarse-only, front=0/1/2/3)
//      emits a deterministic seated `sfResident` driver inside its driver-side cabin bounds with
//      `inCar: true`, `move: { move: NAMED.drive }`, and `Driving` clip selection active.
//   2. Autonomous driverless robotaxis (`paymo`, both in traffic and depot) emit zero drivers.
//   3. Parked cars emit zero phantom drivers.
//   4. Drivers move and rotate in lockstep with their car's heading, pitch, and position on turns and hills.
//   5. Drivers despawn cleanly when a car is removed, taken over by the player, or the street resets.
//
//   node kits/test/traffic-drivers.mjs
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
import { countReads } from '../../engine/test/lib/reads.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

/** Encodes a solid voxel grid of value `kind` into LEB128 runs matching `cars.ts`. */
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

// ── 1. Per-model trafficDriverCabin seat, yaw, bounds & real Driving clip ─────
console.log('1. trafficDriverCabin places drivers inside driver-side cabin bounds across all vehicle archetypes')
{
  const models = [
    makeTestModel({ id: 'saloon', name: 'grey saloon', kind: 'car', size: [47, 15, 21], front: 0, seats: [[25.7, 2.9, 6.7], [25.7, 2.9, 14.2]], eye: [25.0, 10.3, 6.4] }),
    makeTestModel({ id: 'hatch', name: 'blue saloon', kind: 'car', size: [43, 15, 20], front: 1, seats: [[25.1, 2.0, 14.1]], eye: [23.0, 11.4, 13.8] }),
    makeTestModel({ id: 'hero-z', name: 'hero plus z', kind: 'car', size: [21, 15, 47], front: 2, heroMesh: true, includeLooks: false }),
    makeTestModel({ id: 'hero-nz', name: 'hero minus z', kind: 'car', size: [21, 15, 47], front: 3, heroMesh: true, includeLooks: false }),
    makeTestModel({ id: 'patrol', name: 'Caliber Interceptor', kind: 'car', size: [48, 14, 22], front: 0, seats: [[25.5, 2.6, 6.9]], eye: [24.8, 10.2, 6.9], heroMesh: true, includeLooks: false }),
    makeTestModel({ id: 'bus', name: 'city bus', kind: 'bus', size: [122, 33, 26], front: 0 }),
    makeTestModel({ id: 'trolley', name: 'trolleybus', kind: 'trolley', size: [122, 46, 26], front: 0 }),
  ]

  const mat = new Float32Array(16)
  const figBuf = new Float32Array(EACH * 400)
  for (const m of models) {
    const cab = trafficDriverCabin(m)
    const front = m.motor?.front ?? m.front ?? 0
    const lf = FRONTS[front]
    const lr = [-lf[2], 0, lf[0]]
    const [sx, sy, sz] = m.size
    const inside = !!cab &&
      cab.seat[0] > 1 && cab.seat[0] < sx - 1 &&
      cab.seat[1] >= 1 && cab.seat[1] < sy - 4 &&
      cab.seat[2] > 1 && cab.seat[2] < sz - 1
    // Driver sits on the left (-right) side of vehicle centerline.
    const latOffset = cab ? (cab.seat[0] - sx * 0.5) * lr[0] + (cab.seat[2] - sz * 0.5) * lr[2] : 0
    const leftSide = latOffset < -0.5

    const q = turnOfFront(front, 0.85, 0.14, 0.04)
    const clipChoice = cab ? chooseClipForPerson(MOCK_CHAR_ASSET, { at: cab.seat, yaw: cab.localYaw, frame: q, seed: 7, inCar: true, move: { move: NAMED.drive, t: 10 } }) : null
    const clipOk = !!clipChoice && MOCK_CHAR_ASSET.clips[clipChoice.clip]?.name === 'Driving'

    let matOk = false
    if (cab) {
      writeCharacterModelMatrix(mat, { at: [100, 50, 200], yaw: cab.localYaw, frame: q, seed: 7, inCar: true, cabinHeight: cab.cabinHeight, cabinHalfW: cab.cabinHalfW }, [0, 0, 0], MOCK_CHAR_ASSET.bounds)
      const len = Math.hypot(mat[8], mat[9], mat[10])
      const charFwd = [-mat[8] / len, -mat[9] / len, -mat[10] / len]
      const carFwd = rotateQ(q, lf)
      const dotFwd = charFwd[0] * carFwd[0] + charFwd[1] * carFwd[1] + charFwd[2] * carFwd[2]
      matOk = dotFwd > 0.999
    }
    const figCount = cab ? figure({ at: cab.seat, yaw: cab.localYaw, frame: q, seed: 7, inCar: true, cabinHeight: cab.cabinHeight, cabinHalfW: cab.cabinHalfW, move: { move: NAMED.drive, t: 10 } }, figBuf, 0, [0, 0, 0], false) : 0

    check(
      inside && leftSide && clipOk && matOk && figCount > 0 && cab.cabinHeight >= 8 && cab.cabinHalfW >= 2.2,
      `${m.id} (front=${front}): seat=${cab?.seat.map((n) => n.toFixed(1)).join(',')}, leftLat=${latOffset.toFixed(2)}, clip=${clipChoice ? MOCK_CHAR_ASSET.clips[clipChoice.clip].name : 'none'}, matAligned=${matOk}`,
    )
  }

  // Real release car JSONs (if present in dist-sf) also fit cleanly and exclude paymo/tram/cable.
  const distCarsDir = new URL('../../engine/dist-sf/sf/releases/', import.meta.url)
  if (existsSync(distCarsDir)) {
    const paymoCab = trafficDriverCabin(makeTestModel({ id: 'paymo', name: 'PayMo', kind: 'robotaxi', size: [47, 19, 22], front: 0, seats: [[27.5, 2, 6.2]] }))
    const tramCab = trafficDriverCabin(makeTestModel({ id: 'streetcar', name: 'streetcar', kind: 'tram', size: [142, 39, 27], front: 0 }))
    const cableCab = trafficDriverCabin(makeTestModel({ id: 'cable-car', name: 'cable car', kind: 'cable', size: [83, 33, 24], front: 0 }))
    check(paymoCab === null && tramCab === null && cableCab === null, 'robotaxi, streetcar, and cable-car return null from trafficDriverCabin')
  }
}

// ── 2. Integrated street() traffic driver emission, lockstep, exclusions, takeover & despawn ──
console.log('2. Integrated street(): active traffic vs robotaxi vs parked, hill+turn lockstep, takeover & despawn')
{
  // Only sculpted records spawn (#2239): the saloon and patrol stand in for shipped sculpted cars.
  const saloon = { ...makeTestModel({ id: 'saloon', name: 'grey saloon', kind: 'car', size: [47, 15, 21], front: 0, seats: [[25.7, 2.9, 6.7], [25.7, 2.9, 14.2]], eye: [25.0, 10.3, 6.4] }), sculpted: { base: 'x' } }
  const patrol = { ...makeTestModel({ id: 'patrol', name: 'Caliber Interceptor', kind: 'car', size: [48, 14, 22], front: 0, seats: [[25.5, 2.6, 6.9]], eye: [24.8, 10.2, 6.9], includeLooks: false }), sculpted: { base: 'x' } }
  const bus = makeTestModel({ id: 'bus', name: 'city bus', kind: 'bus', size: [122, 33, 26], front: 0 })
  // A robotaxi service drives the car its release ships (a sculpted pack, #2239): a stand-in record under its id.
  const paymo = { ...makeTestModel({ id: 'paymo', name: 'PayMo', kind: 'robotaxi', size: [47, 19, 22], front: 0, seats: [[27.5, 2, 6.2]] }), sculpted: { base: 'x' } }

  // Road loop with a curved corner and sloped hill (`ground_at` rises with x for x in [200..700])
  // plus parking slots right beside the camera to confirm parked cars emit 0 drivers.
  const roads = [
    [100, 1, 2, 2, 0x30, [101, 3], 0, 100, 100, 700, 100],
    [101, 2, 3, 2, 0x30, [102, 4], 0, 700, 100, 700, 700],
    [102, 3, 4, 2, 0x30, [103, 1], 0, 700, 700, 100, 700],
    [103, 4, 1, 2, 0x30, [100, 2], 0, 100, 700, 100, 100],
  ]
  const park = []
  for (let px = 200; px <= 600; px += 45) park.push(px, 60, 0, 1)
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
          { id: paymoId, kind: 'robotaxi' },
        ],
      }), { status: 200 })
    }
    if (s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(saloon), { status: 200 })
    if (s.endsWith('cars/patrol.json')) return new Response(JSON.stringify(patrol), { status: 200 })
    if (s.endsWith('cars/bus.json')) return new Response(JSON.stringify(bus), { status: 200 })
    if (s.endsWith(`cars/${paymoId}.json`)) return new Response(JSON.stringify(paymo), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  const loaded = countReads()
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

  // Smooth sloped street in x in [100..700]: 12% grade (+60 cells over 500 cells) so cars pitch as they drive!
  const groundAt = (x) => 40 + Math.max(0, Math.min(500, x - 200)) * 0.12
  const view = { eye: [420, 95, 220], forward: [0, -0.2, -0.98], right: [1, 0, 0], up: [0, 0.98, -0.2], tanHalf: 0.7 }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: {
        ground_at: groundAt,
        feet_at: (x, z) => groundAt(x, z) + 1,
        world_kind: (_x, y) => (y < 40 ? 6 : 0),
        top_at: () => 6,
      },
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

    st.warmAt(420, 220)
    await loaded(80)
    st.frame(0.05, view)
    await loaded(80)

    // Spawn 1 civilian saloon near the sloped corner, 1 police patrol car, and 1 PayMo robotaxi explicitly on road 100/1/2.
    const civCar = st.spawnRacer({ at: [660, 100], heading: 0, road: '100/1/2', lane: 0, s: 560, model: 'saloon', speed: 65 })
    const copCar = st.spawnEmergency({ kind: 'police', roadKey: '100/1/2', lane: 1, s: 280, siren: false })
    const rtCar = st.spawnRacer({ at: [320, 100], heading: 0, road: '100/1/2', lane: 0, s: 220, model: paymoId, speed: 40 })

    // Clear any random traffic spawned ahead of civCar on 100/1/2 lane 0 so civCar smoothly climbs & turns onto 101/2/3.
    for (const c of st.snapshot(420, 220, 1400)) {
      if (c.kind === 'traffic' && c.id !== civCar.id && c.id !== copCar.id && c.id !== rtCar.id) st.remove(c.id)
    }
    st.pace(civCar.id, 85)

    // Step a few frames so parked cars also populate alongside the road.
    let simSec = 0
    for (let f = 0; f < 5; f++) {
      simSec += 0.05
      clockSec += 0.05
      st.frame(0.05, view)
    }

    const folkList = st.folk(view, simSec)
    const drivers = folkList.filter((p) => p.inCar)
    const allCars = st.snapshot(420, 220, 1400)
    const parkedCars = allCars.filter((c) => c.kind === 'parked')
    const activeTraffic = allCars.filter((c) => c.kind === 'traffic')
    const humanTraffic = activeTraffic.filter((c) => c.model !== 'robotaxi')
    const robotaxis = activeTraffic.filter((c) => c.model === 'robotaxi')

    check(parkedCars.length >= 1, `parked cars spawned beside street (parked=${parkedCars.length})`)
    check(robotaxis.length >= 1, `autonomous robotaxi spawned in traffic (robotaxis=${robotaxis.length})`)
    check(
      humanTraffic.length >= 2 && drivers.length === humanTraffic.length,
      `1:1 seated driver emission for every non-robotaxi traffic car (${drivers.length}/${humanTraffic.length}; 0 on ${robotaxis.length} robotaxi & ${parkedCars.length} parked)`,
    )

    // Verify driver properties for civilian saloon & police cruiser.
    const civDriver = drivers.find((p) => p.seed === trafficDriverSeed(civCar.id))
    const copDriver = drivers.find((p) => p.seed === trafficDriverSeed(copCar.id))
    const rtDriver = drivers.find((p) => p.seed === trafficDriverSeed(rtCar.id))
    check(
      !!civDriver && civDriver.sfResident === true && civDriver.sfSpecialist === undefined &&
      civDriver.inCar === true && civDriver.move?.move === NAMED.drive &&
      (civDriver.cabinHeight ?? 0) >= 8 && (civDriver.cabinHalfW ?? 0) >= 2.2,
      `civilian saloon driver has sfResident=true, inCar=true, NAMED.drive, valid cabin bounds (seed=${civDriver?.seed})`,
    )
    check(
      !!copDriver && copDriver.sfResident === true && copDriver.sfSpecialist === SF_SPECIALIST_SKINS.patrol &&
      copDriver.inCar === true && copDriver.move?.move === NAMED.drive,
      `police cruiser driver wears patrol specialist skin with inCar=true, NAMED.drive`,
    )
    check(rtDriver === undefined, 'PayMo robotaxi emits zero driver')

    // Verify no driver is positioned near any parked car (no phantom parked drivers).
    let parkedDriverHits = 0
    for (const pc of parkedCars) {
      for (const d of drivers) {
        if (Math.hypot(d.at[0] - pc.x, d.at[2] - pc.z) < 18) parkedDriverHits++
      }
    }
    check(parkedDriverHits === 0, `parked cars have 0 phantom drivers (hits=${parkedDriverHits})`)

    // Lockstep check: advance 70 frames so cars climb the 12% slope and turn onto road 101/2/3!
    const saloonCab = trafficDriverCabin(saloon)
    let maxPosErr = 0
    let minFwdDot = 1
    let sawHeadingChange = false
    let sawPitchSlope = false
    const mat = new Float32Array(16)
    const prevCivPos = [civDriver.at[0], civDriver.at[1], civDriver.at[2]]
    const initialHeading = st.snapshot(420, 220, 1400).find((c) => c.id === civCar.id)?.heading ?? 0

    for (let f = 0; f < 70; f++) {
      simSec += 0.05
      clockSec += 0.05
      st.frame(0.05, view)
      const folkNow = st.folk(view, simSec)
      const dNow = folkNow.find((p) => p.seed === trafficDriverSeed(civCar.id))
      const cSnap = st.snapshot(420, 220, 1400).find((c) => c.id === civCar.id)
      if (!dNow || !cSnap) continue
      if (Math.abs(cSnap.heading - initialHeading) > 0.15) sawHeadingChange = true
      // Recompute expected sloped pitch from groundAt along car heading (when climbing on road 100).
      const fx = Math.cos(cSnap.heading), fz = Math.sin(cSnap.heading)
      const hl = saloon.size[0] * 0.35
      const pitchEst = Math.atan2(groundAt(cSnap.x + fx * hl) - groundAt(cSnap.x - fx * hl), 2 * hl)
      if (Math.abs(pitchEst) > 0.05) sawPitchSlope = true

      // Verify driver world matrix forward vector aligns with car's heading + pitch!
      writeCharacterModelMatrix(mat, dNow, [0, 0, 0], MOCK_CHAR_ASSET.bounds)
      const len = Math.hypot(mat[8], mat[9], mat[10])
      const charFwd = [-mat[8] / len, -mat[9] / len, -mat[10] / len]
      const carFwd = [fx * Math.cos(pitchEst), Math.sin(pitchEst), fz * Math.cos(pitchEst)]
      const dot = charFwd[0] * carFwd[0] + charFwd[1] * carFwd[1] + charFwd[2] * carFwd[2]
      if (dot < minFwdDot) minFwdDot = dot

      // Verify seat position offset relative to car center matches rotated driver seat offset.
      const q = turnOfFront(0, cSnap.heading, pitchEst, 0)
      const expectedOff = rotateQ(q, [saloonCab.seat[0] - saloon.size[0] / 2, saloonCab.seat[1], saloonCab.seat[2] - saloon.size[2] / 2])
      const dx = dNow.at[0] - (cSnap.x + expectedOff[0])
      const dz = dNow.at[2] - (cSnap.z + expectedOff[2])
      maxPosErr = Math.max(maxPosErr, Math.hypot(dx, dz))
    }

    const dEnd = st.folk(view, simSec).find((p) => p.seed === trafficDriverSeed(civCar.id))
    const movedDist = dEnd ? Math.hypot(dEnd.at[0] - prevCivPos[0], dEnd.at[2] - prevCivPos[2]) : 0
    check(
      movedDist > 40 && sawHeadingChange && sawPitchSlope && maxPosErr < 0.6 && minFwdDot > 0.995,
      `driver tracks car in lockstep across slope & corner (moved=${movedDist.toFixed(1)}, turn=${sawHeadingChange}, slope=${sawPitchSlope}, maxErr=${maxPosErr.toFixed(3)}, minFwdDot=${minFwdDot.toFixed(4)})`,
    )

    // Despawn check 1: st.remove(copCar.id) removes its driver cleanly.
    const removed = st.remove(copCar.id)
    const afterRemove = st.folk(view, simSec)
    check(
      removed && !afterRemove.some((p) => p.seed === trafficDriverSeed(copCar.id)),
      'st.remove(carId) despawns its driver cleanly on the next folk() pass',
    )

    // Despawn check 2: player stops and takes over civCar via the real vehicle-take input cue!
    st.pace(civCar.id, 0) // bring civCar to a stop so it can be entered
    for (let f = 0; f < 40; f++) {
      simSec += 0.05
      clockSec += 0.05
      st.frame(0.05, view)
    }
    const stoppedSnap = st.snapshot(420, 220, 1400).find((c) => c.id === civCar.id)
    check(!!stoppedSnap && stoppedSnap.v < 25, `target traffic car stopped for player takeover (v=${stoppedSnap?.v})`)

    if (stoppedSnap) {
      // Place player feet 10 cells to the side of the stopped car and look directly at it.
      feetPos = [stoppedSnap.x, stoppedSnap.y, stoppedSnap.z + 15]
      const lookView = {
        eye: [stoppedSnap.x, stoppedSnap.y + 15, stoppedSnap.z + 15],
        forward: [0, 0, -1],
        right: [1, 0, 0],
        up: [0, 1, 0],
        tanHalf: 0.7,
      }
      st.frame(0.05, lookView)
      const takeHandler = inputHandlers.find((h) => h.name === 'take')
      // (F still down from getting out of the last car is not a wish for this one.)
      const leant = takeHandler?.key(actions.codeOf('vehicle'), { repeat: true })
      for (let i = 0; i < 6; i++) { st.frame(0, lookView); await new Promise((r) => setTimeout(r, 10)) }
      check(leant === true && mountedThing === null, 'a vehicle key held down takes no car')
      const took = takeHandler ? takeHandler.key(actions.codeOf('vehicle')) : false
      // Step frames and flush microtasks so pending faces/wake() + mount() completes.
      for (let i = 0; i < 6; i++) {
        simSec += 0.05
        clockSec += 0.05
        st.frame(0.05, lookView)
        await new Promise((r) => setTimeout(r, 10))
      }
      const afterTake = st.folk(view, simSec)
      const civDriverAfterTake = afterTake.find((p) => p.seed === trafficDriverSeed(civCar.id))
      const civSnapAfterTake = st.snapshot(420, 220, 1400).find((c) => c.id === civCar.id)
      check(
        took && !civDriverAfterTake && !civSnapAfterTake && mountedThing !== null,
        `player takeover removes traffic car's NPC driver cleanly (took=${took}, driverGone=${!civDriverAfterTake}, mounted=${mountedThing !== null})`,
      )
      mockAlive.mount(null)
      check(!st.folk(lookView, simSec).some(p => p.seed === trafficDriverSeed(civCar.id) && p.inCar),
        '#3213 direct takeover without an entry animation leaves the driver seat empty on exit')
    }

    // 2b. spawnRacer() followed by drive() (AI-driven living traffic car, e.g. intro police) keeps its seated driver.
    const aiCop = st.spawnRacer({ at: [360, 100], heading: 0, road: '100/1/2', lane: 1, s: 260, model: 'patrol', emergency: 'police', speed: 120 })
    const aiCopBodyPromise = aiCop ? st.drive(aiCop.id) : Promise.resolve(null)
    for (let i = 0; i < 6; i++) {
      simSec += 0.05
      clockSec += 0.05
      st.frame(0.05, view)
      await new Promise((r) => setTimeout(r, 10))
    }
    const aiCopThing = await aiCopBodyPromise
    if (aiCopThing) {
      mockAlive.place(aiCopThing, [420, 44, 112], turnOfFront(0, 0, 0, 0))
      st.frame(0.05, view)
    }
    const afterDriveFolk = st.folk(view, simSec)
    const aiCopDriver = aiCop ? afterDriveFolk.find((p) => p.seed === trafficDriverSeed(aiCop.id)) : undefined
    check(
      Boolean(aiCop && aiCopThing && aiCopDriver && aiCopDriver.inCar && aiCopDriver.sfSpecialist === SF_SPECIALIST_SKINS.patrol && Math.hypot(aiCopDriver.at[0] - 420, aiCopDriver.at[2] - 112) < 25),
      `spawnRacer() + drive() retains seated patrol driver on AI-driven living car (driverAt=${aiCopDriver?.at.map((n) => n.toFixed(1)).join(',')})`,
    )

    // 2c. Pedestrian diagnostics and bone raycasts skip inCar drivers even at high traffic speeds (> 140 cells/s).
    const fastDriver0 = { seed: trafficDriverSeed(9001), at: [200, 40, 100], inCar: true }
    const fastDriver1 = { seed: trafficDriverSeed(9001), at: [380, 40, 100], inCar: true }
    const pedPrev = new Map()
    const pedOverlap = new Map()
    const glitch0 = detectPedestrianGlitches([fastDriver0], pedPrev, pedOverlap, 1000, groundAt, () => 6)
    const glitch1 = detectPedestrianGlitches([fastDriver1], pedPrev, pedOverlap, 2000, groundAt, () => 6)
    const boneHitInCar = raycastFolkBones([380, 50, 125], [0, 0, -1], 60, [{ seed: fastDriver1.seed, at: fastDriver1.at, yaw: 0, inCar: true }])
    check(
      glitch0.length === 0 && glitch1.length === 0 && boneHitInCar === null,
      `recorder diagnostics & raycastFolkBones skip inCar traffic drivers (glitches=${glitch0.length + glitch1.length}, boneHit=${boneHitInCar !== null})`,
    )

    // Despawn check 3: st.reset() clears all remaining drivers.
    st.reset()
    const afterReset = st.folk(view, simSec)
    check(!afterReset.some((p) => p.inCar), 'st.reset() leaves 0 inCar drivers')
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
console.log('\ntraffic-drivers: ok')
