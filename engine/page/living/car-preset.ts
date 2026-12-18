// Built-in procedural coupe/car preset & async fine-look loader (#1500).
import { sculptCoupe } from "../car-sculpt.ts"
import { fitCabin } from "./cabin.ts"
import { POLISHED } from "../spells.ts"
import { CURB } from "./motor.ts"
import type { Bare, Fine, Foot, Making } from "./types.ts"

const kind = (m: number, c = 0) => m + 256 * c

const STEEL = 12, GLASS = 11, LAMP = 15, hue = (h: number, tone: number) => 16 + (h % 24) * 10 + (tone % 10)

/** The hand-written car's coarse physics body (10 cm cells). */
function carBody(low: [number, number, number]): Making {
  const size: [number, number, number] = [42, 10, 18], cells = new Int32Array(size[0] * size[1] * size[2])
  const set = (x: number, y: number, z: number, k: number) => { cells[x + size[0] * (z + size[2] * y)] = k }
  const paint = kind(STEEL, hue(0, 4)), dark = kind(STEEL, 13), glass = kind(GLASS)
  for (let y = 2; y < 10; y++) for (let z = 1; z < 17; z++) for (let x = 0; x < 42; x++) {
    const cabin = y >= 6, inX = cabin ? x >= 10 && x < 31 : true
    if (!inX) continue
    const x0 = cabin ? 10 : 0, x1 = cabin ? 30 : 41, y0 = cabin ? 6 : 2, y1 = cabin ? 9 : 5
    const shell = x === x0 || x === x1 || z === 1 || z === 16 || y === y0 || y === y1
    if (!shell) continue
    // A cabin's walls are glass under a steel roof; the floor of the cabin is the body's top.
    set(x, y, z, cabin && y < 9 && y > 6 ? glass : paint)
  }
  // Lamps in front, and four wheels that stand a cell proud of the body.
  for (const z of [3, 4, 13, 14]) for (const y of [3, 4]) set(41, y, z, kind(LAMP))
  for (const x0 of [4, 32]) for (const z of [0, 17]) for (let x = x0; x < x0 + 6; x++) for (let y = 0; y < 6; y++) {
    const round = (x === x0 || x === x0 + 5) && (y === 0 || y === 5)
    if (!round) set(x, y, z, dark)
  }
  const foot = (x: number, z: number, front: boolean): Foot => ({ at: [x, 3, z], reach: 6, steers: front, drives: !front })
  return {
    name: 'car', cells, size, low, controls: 'drive',
    motor: { front: 0, grip: 1.3, power: 60, top: 200, steer: 0.55, hover: 0, lift: 0, upright: 0, turns: 0, jump: 0, tough: 120, mass: { mass: CURB.coupe.mass }, feet: [foot(7, 1, false), foot(7, 17, false), foot(35, 1, true), foot(35, 17, true)] },
  }
}

/** Default 2.5 cm coupe spec worn by `car()` / `fineCar()` (#39, #61, #255). */
export const FINE_CAR_SPEC = { L: 4.2, H: 1.3, W: 1.8, per: 4, wheels: [0.7, 3.5] as [number, number], wheelY: 0.3, wheelR: 0.3, tyreW: 0.22, eye: [1.9, 1.0, 0.55] as [number, number, number], paint: kind(STEEL, hue(0, 4)) | POLISHED }
const FINE_CAR_TIMEOUT_MS = 10_000
let cachedFineCar: { cells: Uint16Array; size: [number, number, number] } | null = null
let fineCarLoader: (() => Promise<{ cells: Uint16Array; size: [number, number, number] }>) | null = null
let fineCarPending: Promise<Fine[]> | null = null
let fineCarTimeoutMs = FINE_CAR_TIMEOUT_MS

/** Caches a pre-sculpted `fineCar` look built off the main thread (#255). */
export function adoptFineCarLook(cells: Uint16Array, size: [number, number, number]): void {
  cachedFineCar = { cells, size }
  fineCarPending = null
}

/** Registers the browser's off-thread worker sculptor for `car()` / `fineCar()` (#255). */
export function setFineCarLoader(
  loader: (() => Promise<{ cells: Uint16Array; size: [number, number, number] }>) | null,
  opts?: { timeoutMs?: number; clearCache?: boolean },
): void {
  fineCarLoader = loader
  if (opts?.timeoutMs !== undefined) fineCarTimeoutMs = Math.max(1, opts.timeoutMs)
  else if (!loader) fineCarTimeoutMs = FINE_CAR_TIMEOUT_MS
  if (!loader || opts?.clearCache) {
    fineCarPending = null
    if (opts?.clearCache) cachedFineCar = null
  }
}

function sculptFineCarSync(): Fine[] {
  const { cells, size } = cachedFineCar ?? sculptCoupe(FINE_CAR_SPEC)
  cachedFineCar = { cells, size }
  return [{ size, per: 4, low: [0, 0, 0], cells }]
}

/**
 * The hand-written car (#245, #61): every car wears a 2.5 cm sculpted coupe look (car-sculpt.ts, #39) at 4.2 m by
 * 1.3 m by 1.8 m, its wheels on `carBody`'s feet, polished paint (spells.ts `POLISHED`), seats, dash and steering
 * wheel inside (V from the seat), so every car dents. About 150,000 filled cells of 630,000.
 *
 * When a browser worker loader is registered (`setFineCarLoader`), `car()` never blocks the main thread with a
 * synchronous WASM sculpt: it reuses the cached off-thread coupe if ready, or spawns the coarse stand-in body at once
 * and swaps in the sculpted look as soon as the worker finishes (falling back to synchronous sculpt on worker error or
 * timeout, #255).
 */
export function car(low: [number, number, number]): Making {
  const body = carBody(low)
  // The driver's eye over the left front seat, in the body's cells: 1 m over the ground, a little behind the wheel. A seat is where a
  // sitting rider's feet are drawn: low, 22 cm under the tyres' line (the feet are in the footwell, under the floor's paint), so that
  // with the driver leant back (moves.ts `drive`) the tallest head is under the roof's liner (test/driver-headroom.mjs).
  const seats: [number, number, number][] = [[19.5, -2.2, 5.5], [19.5, -2.2, 12.5]]
  const eye: [number, number, number] = [19, 10, 5.5]
  // Cut, it is drawn as `carBody`'s own cells, 3 cells lower than its look (1.0 m to 1.3 m): its riders and the eye
  // go down with it, the eye under its roof, looking out through its glass (#332).
  const bare: Bare = { seats: seats.map(([x, y, z]) => [x, y - 3, z]), eye: [eye[0], eye[1] - 3, eye[2]] }
  if (cachedFineCar) {
    return { ...body, name: 'car', fine: [{ size: cachedFineCar.size, per: 4, low: [0, 0, 0], cells: cachedFineCar.cells }], seats, eye, bare }
  }
  if (fineCarLoader) {
    if (!fineCarPending) {
      const loader = fineCarLoader
      const timeoutMs = fineCarTimeoutMs
      fineCarPending = new Promise<{ cells: Uint16Array; size: [number, number, number] }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fineCar loader timed out after ${timeoutMs} ms`)), timeoutMs)
        let run: Promise<{ cells: Uint16Array; size: [number, number, number] }>
        try { run = Promise.resolve(loader()) } catch (err) { clearTimeout(timer); reject(err); return }
        run.then(
          (res) => { clearTimeout(timer); if (res?.cells?.length && res?.size?.length === 3) resolve(res); else reject(new Error('invalid fineCar sculpt result')) },
          (err) => { clearTimeout(timer); reject(err) },
        )
      }).then(({ cells, size }) => {
        cachedFineCar = { cells, size }
        fineCarPending = null
        return [{ size, per: 4, low: [0, 0, 0] as [number, number, number], cells }]
      }).catch(() => {
        fineCarPending = null
        return sculptFineCarSync()
      })
    }
    return { ...body, name: 'car', finePending: fineCarPending, seats, eye, bare }
  }
  return { ...body, name: 'car', fine: sculptFineCarSync(), seats, eye, bare }
}

/** Alias kept for callers and `?living=finecar` (#61: every car wears a fine look). */
export const fineCar = car

