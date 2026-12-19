// The trial `?introTrial=core` (#1972): the police seal Fremont Street at the bottom of the ramp, and the Blueprint Core
// in the car prints a way over them, once, out of cells. Nobody explains it. With the switch off this piece is never made
// (trial.ts `coreTrial`; main/play-features.ts adds it), so nothing here is laid, spawned or said.
//
//   'sealed'   the five cruisers stand across the street
//   'print'    the first row is laid
//   'printed'  the last row is
import { POLICE_LIVERY, M } from './chase.ts'
import { AX, AZ, LAMP, STEEL, alongOf, editOf, grey, hue, kindOf, placeOf, rightOf, turned } from './fremont.ts'
import type { StageFrame, StagePiece } from './stage.ts'

/** The bridge, metres along Fremont from the ramp's end: foot, start and end of its level top, far foot; half its width. */
export const BRIDGE = { s0: 28, up: 57, over: 66, s1: 104, half: 3 } as const
/** The police line, metres along; each cruiser's place right of the route, metres, and its turn off square across (radians). */
export const LINE = { s: 62, cars: [{ t: -9, turn: 0.2 }, { t: -4.5, turn: -0.15 }, { t: 0, turn: 0.1 }, { t: 4.5, turn: -0.2 }, { t: 9, turn: 0.15 }] } as const
/** The top of the bridge over the road under the line (cells): a cruiser with its light bar (18), the deck, and room. */
export const OVER = 26
const DECK = 3
export const PRINT_S = 1.5, BATCHES = 15
/** The street is asked to be clear again this long after the car has come down, seconds. */
const FADE_S = 2.5

const body = kindOf(STEEL, grey(11)), cyan = kindOf(LAMP, hue(12, 4)), gold = kindOf(LAMP, hue(4, 4))
const ease = (u: number) => { const v = Math.max(0, Math.min(1, u)); return v * v * (3 - 2 * v) }

/** The bridge's top at `s`, cells, given the road's height at its two feet and under the line. */
export function bridgeTop(s: number, foot: number, line: number, far: number): number {
  const { s0, up, over, s1 } = BRIDGE, high = line + OVER
  if (s < up) return foot + (high - foot) * ease((s - s0) / (up - s0))
  if (s < over) return high
  return far + (high - far) * (1 - ease((s - over) / (s1 - over)))
}

/** The road's height under the near foot, the police line and the far foot: read once, before the bridge is over it. */
export type Feet = readonly [foot: number, line: number, far: number]
export const feetOf = (top: (x: number, z: number) => number): Feet =>
  [BRIDGE.s0, LINE.s, BRIDGE.s1].map((s) => top(...placeOf(s, 0).map(Math.round) as [number, number])) as unknown as Feet

/** The rows from `a` to `b` metres along. Where the bridge is low it is filled to the road; the rest is a deck. */
export function bridgeRows(a: number, b: number, top: (x: number, z: number) => number, [foot, line, far]: Feet): number[] {
  return turned(a, b, BRIDGE.half * -1, BRIDGE.half, (s, t, x, z, put) => {
    const y = Math.round(bridgeTop(s, foot, line, far)), ground = top(x, z), edge = Math.abs(t) > BRIDGE.half - 0.4
    if (y <= ground) return
    const low = y - ground <= 9 ? ground : y - DECK
    // Gold edges to steer by, and cyan rungs across, every two metres.
    const colour = edge ? gold : (s - BRIDGE.s0) % 2 < 0.3 ? cyan : body
    put(low, y - 1, edge ? cyan : body)
    put(Math.max(low, y - 1), y, colour)
    if (edge && s > BRIDGE.s0 + 8 && s < BRIDGE.s1 - 8) put(y, y + 3, gold)
  })
}

export function corePrint(): StagePiece & { readonly rows: number } {
  let world: StageFrame['world'] | null = null, sealed = false, rows = 0, started = -1, past = -1, spent = false
  let laid: number[][] = [], feet: Feet = [0, 0, 0]
  const unprint = () => { if (world) for (const r of laid) if (r.length) world.lay(editOf(r, 0)); laid = [] }
  return {
    get rows() { return rows },
    ownsCutoff: () => true,
    step(f) {
      world = f.world
      const { at, speed } = f.car, s = alongOf(at[0], at[2]), t = rightOf(at[0], at[2]), top = (x: number, z: number) => f.world.roadTop(x, z, 0)
      if (!sealed && !spent && s > -60 && s < BRIDGE.s0 && Math.abs(t) < 70) {
        const spots = LINE.cars.map((c) => ({ at: placeOf(LINE.s, c.t), turn: c.turn }))
        if (spots.every((p) => f.world.ready(p.at[0], p.at[1]))) {
          sealed = true
          for (const { at: [x, z], turn } of spots) {
            const made = f.street.spawnDriven({ at: [x, top(Math.round(x), Math.round(z)), z], heading: Math.atan2(AX, -AZ) + turn, model: f.street.policeModel(), variant: POLICE_LIVERY, emergency: 'police' })
            if (made) f.adopt(made.id)
          }
          f.emit('sealed')
        }
      }
      // It starts as the car comes round onto the street, and keeps ahead of it.
      if (sealed && started < 0 && s > -12 && Math.abs(t) < 20) { started = f.clock; feet = feetOf(top); f.emit('print') }
      if (started >= 0 && rows < BATCHES) {
        const step = (BRIDGE.s1 - BRIDGE.s0) / BATCHES
        const due = Math.max((f.clock - started) / PRINT_S, (s + 0.8 * speed / M - BRIDGE.s0) / (BRIDGE.s1 - BRIDGE.s0))
        // One batch a tick at most, two when late: rows a frame can carry.
        for (let n = 0; n < 2 && rows < BATCHES && rows <= due * BATCHES; n++, rows++) {
          const list = bridgeRows(BRIDGE.s0 + rows * step, BRIDGE.s0 + (rows + 1) * step, top, feet)
          if (list.length) f.world.lay(editOf(list))
          laid.push(list)
        }
        if (rows === BATCHES) f.emit('printed')
      }
      // Gone as it came once the car is down the far side: the street is the street again, and the police are behind it.
      if (rows === BATCHES && !spent) {
        if (s > BRIDGE.s1 + 4 || s < BRIDGE.s1 && Math.abs(t) > 30) { if (past < 0) past = f.clock } else past = -1
        if (past >= 0 && f.clock - past > FADE_S) { unprint(); spent = true }
      }
    },
    reset() { unprint(); sealed = false; rows = 0; started = past = -1; spent = false },
  }
}
