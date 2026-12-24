// Regression: a kinematic traffic Paymo (or any traffic car) overtaking around a crashed car or driving on a bridge
// beside a concrete Jersey barrier (CONCRETE = 7) must not steer or clip its corners into the barrier.
//
//   node kits/test/traffic-barrier.mjs
import { street } from '../open-world/street/index.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

const runs = (n) => {
  const b = []
  let v = n
  do { let c = v & 127; v >>>= 7; if (v) c |= 128; b.push(c) } while (v)
  b.push(0)
  return Buffer.from(b).toString('base64')
}

const paymoModel = {
  name: 'Paymo',
  kind: 'robotaxi',
  size: [47, 19, 22],
  body: { palette: [0, 12], runs: runs(47 * 19 * 22) },
  motor: { front: 0, power: 108, top: 440, grip: 1.52, steer: 0.58, feet: [] },
  looks: [{ size: [47, 19, 22], per: 1, low: [0, 0, 0], palette: [0, 12], runs: runs(47 * 19 * 22) }],
  variants: [{ name: 'white', body: [0, 12], looks: [[0, 12]] }],
  sculpted: { base: 'x' },
}

const X0 = 517000
const Z0 = 664000
const FIRST = '551.7_4183.5'

async function runScenario({ label, isBarrier, road, crashed, bridgeY = null, steps = 420 }) {
  const kept = { fetch: globalThis.fetch, Worker: globalThis.Worker, matchMedia: globalThis.matchMedia, document: globalThis.document, random: Math.random }
  let state = 1
  Math.random = () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  const files = {
    'life/index.json': { life: { [FIRST]: { path: 'first.json' } } },
    'life/first.json': { walk: [], roads: [road], park: [], rail: [], heads: [], roadTags: {} },
    'cars/index.json': { cars: [{ id: 'paymo', kind: 'robotaxi' }] },
    'cars/paymo.json': paymoModel,
  }
  globalThis.fetch = async (url) => {
    const name = Object.keys(files).find((f) => String(url).endsWith(f))
    return name ? new Response(JSON.stringify(files[name])) : new Response('{}', { status: 404 })
  }
  const deckY = bridgeY ?? 40
  const land = {
    ground_at: () => 40,
    feet_at: (x, z) => (isBarrier(x, z) ? deckY + 10 : deckY + 1),
    world_kind: (x, y, z) => (y < deckY + 1 ? 6 : isBarrier(x, z) && y <= deckY + 9 ? 7 : 0),
    top_at: (x, z) => (isBarrier(x, z) ? 7 : 6),
    ...(bridgeY !== null ? { bay_bridge_y: () => bridgeY } : {}),
  }
  let clock = 1000
  const view = { eye: [X0 + 1300, deckY + 30, Z0 + 60], forward: [0, -0.5, -0.86], right: [1, 0, 0], up: [0, 0.86, -0.5], tanHalf: 0.55 }
  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land,
      hour: () => 13,
      rain: () => 0,
      clock: () => clock,
      shocks: [],
      cuts: [],
      bodies: () => [],
      feet: () => null,
      pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
      alive: { things: crashed ? [crashed] : [], riding: null, where: (t) => t.where, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
      hud: { cue: () => ({ remove() {} }), notice() {} },
      input: { held: () => false, always: () => () => {}, push: () => () => {} },
    })
    for (let i = 0; i < 30; i++) { clock += 0.05; st.frame(0.05, view); await new Promise((r) => setTimeout(r, 4)) }
    let seen = 0
    let barrierHits = 0
    for (let f = 0; f < steps; f++) {
      clock += 1 / 30
      st.frame(1 / 30, view)
      const cars = st.snapshot(X0 + 1350, Z0, 2200).filter((c) => c.kind === 'traffic')
      seen = Math.max(seen, cars.length)
      for (const c of cars) {
        const fx = Math.cos(c.heading), fz = Math.sin(c.heading), rx = -fz, rz = fx
        for (const [dl, dw] of [[23.0, -10.5], [23.0, 10.5], [23.0, 0], [0, -10.5], [0, 10.5], [-23.0, -10.5], [-23.0, 10.5]]) {
          const px = c.x + fx * dl + rx * dw
          const pz = c.z + fz * dl + rz * dw
          if (isBarrier(px, pz)) barrierHits++
        }
      }
    }
    check(seen > 0, `${label}: Paymo traffic spawned (${seen})`)
    check(barrierHits === 0, `${label}: zero Paymo corner overlaps with concrete barrier (${barrierHits})`)
  } finally {
    globalThis.fetch = kept.fetch
    globalThis.Worker = kept.Worker
    globalThis.matchMedia = kept.matchMedia
    globalThis.document = kept.document
    Math.random = kept.random
  }
}

console.log('1. Paymo overtaking a crashed car beside a concrete median barrier stays clear of the barrier')
await runScenario({
  label: 'surface median overtake',
  isBarrier: (_x, z) => z >= Z0 - 3 && z <= Z0 + 3,
  road: [500, 1001, 1002, 1, 2 * 16 + 0, [], 0, X0, Z0, X0 + 2000, Z0],
  crashed: { id: 9001, alive: true, size: [47, 15, 22], motor: { front: 0 }, strobes: null, where: { at: [X0 + 1350, 45, Z0 + 16.5], front: [1, 0, 0] } },
})

console.log('2. Paymo on an elevated bridge deck stops before a concrete barrier jutting into its lane corner')
await runScenario({
  label: 'bridge corner barrier',
  // Concrete barrier jutting across the left half of the driving lane at x in [X0+1340..X0+1360]
  isBarrier: (x, z) => (z >= Z0 - 3 && z <= Z0 + 3) || (x >= X0 + 1340 && x <= X0 + 1360 && z >= Z0 - 3 && z <= Z0 + 15),
  road: [501, 1003, 1004, 1, 2 * 16 + 0, [], 0, X0, Z0, X0 + 2000, Z0],
  crashed: null,
  bridgeY: 120,
  steps: 360,
})

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`)
  process.exit(1)
}
console.log('\nall traffic-barrier checks passed')
