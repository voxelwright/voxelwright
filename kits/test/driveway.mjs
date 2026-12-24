// A headless stretch of street for checks: `street.ts` with a real `core.wasm`, one car and some walks (#738, #1405).
import { readFile } from 'node:fs/promises'
import { street } from '../open-world/street/index.ts'
import { countReads } from '../../engine/test/lib/reads.mjs'

const wasmPath = new URL('../../engine/page/core.wasm', import.meta.url)
const wasmBytes = await readFile(wasmPath)
export async function freshCore() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  return instance.exports
}

export function applyRuns(core, runs) {
  const words = [1, runs.length]
  for (const r of runs) words.push(r[0], r[1], r[2], r[3], r[4])
  const ptr = core.edits_room(words.length)
  new Int32Array(core.memory.buffer, ptr, words.length).set(words)
  core.world_edit(-1)
}

// ── Shared Headless `street.ts` + Real `core.wasm` Driveway Harness ─────────
/**
 * `more`: further options of the street's own, given the core and the ground. `crowd`: false for a core that does not move
 * crowds. `roads` and `models` (by id): for a street with traffic on it, which `street.frame` drives.
 */
export async function runDrivewaySim({ cx = 700, cz = 4070, walks, roads = [], models = {}, wallRuns = [], makeCar, more, crowd = true }, fn) {
  const core = await freshCore()
  const fy = core.feet_at(cx, cz)
  if (wallRuns.length) {
    applyRuns(core, wallRuns(fy))
    core.nav_bake_area(cx, cz, 3, 64)
  }
  const origFetch = globalThis.fetch
  const origWorker = globalThis.Worker
  const origMatchMedia = globalThis.matchMedia
  const origDocument = globalThis.document
  const sq = { walk: walks, roads, roadTags: {}, park: [], rail: [], heads: [] }

  globalThis.Worker = class { postMessage() {} terminate() {} }
  globalThis.matchMedia = () => ({ matches: false })
  globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify({ life: { '500.0_4250.0': { path: 'sq.json' } } }), { status: 200 })
    if (s.endsWith('life/sq.json')) return new Response(JSON.stringify(sq), { status: 200 })
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: Object.entries(models).map(([id, m]) => ({ id, kind: m.kind })) }), { status: 200 })
    const model = models[s.match(/cars\/(\w+)\.json$/)?.[1]]
    if (model) return new Response(JSON.stringify(model), { status: 200 })
    return new Response('{}', { status: 404 })
  }

  const loaded = countReads()
  let clockSec = 1000
  const car = makeCar(fy)
  const noopPieces = { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} }
  const noopAlive = {
    things: [car],
    riding: car,
    where: (th) => th._where ?? null,
    spawn: async () => ({ alive: false }),
    place() {},
    kick() {},
    vanish() {},
    hit() {},
    mount() {},
  }
  const noopHud = { cue: () => ({ remove() {} }), notice() {} }
  const noopInput = { held: () => false, always: () => () => {}, push: () => () => {} }

  try {
    const st = street({
      life: new URL('http://local/life/'),
      cars: new URL('http://local/cars/'),
      land: crowd ? core : { ...core, crowd_step: undefined },
      hour: () => 13,
      rain: () => 0,
      clock: () => clockSec,
      shocks: [],
      bodies: () => [],
      settled: () => [],
      feet: () => null,
      pieces: noopPieces,
      alive: noopAlive,
      vehicleRagdolls: true,
      hud: noopHud,
      input: noopInput,
      ...more?.(core, fy),
    })
    const view = { eye: [cx, fy + 18, cz], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.7 }
    st.warmAt(cx, cz)
    await loaded(80)
    let simSec = 0
    const step = (dt = 1 / 60) => {
      simSec += dt
      clockSec += dt
      return st.folk(view, simSec)
    }
    await fn({ core, car, fy, step, view, alive: noopAlive, street: st, getSimSec: () => simSec })
  } finally {
    globalThis.fetch = origFetch
    globalThis.Worker = origWorker
    globalThis.matchMedia = origMatchMedia
    globalThis.document = origDocument
  }
}

// Helper: quaternion for yaw around +Y when car local +X points along `(fx, fz)`.
export function yawQuat(fx, fz) {
  const ang = Math.atan2(-fz, fx)
  return [0, Math.sin(ang * 0.5), 0, Math.cos(ang * 0.5)]
}
