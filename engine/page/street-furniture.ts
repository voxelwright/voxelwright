// San Francisco's street lamps, stop signs and poles on the page (#1450): which stand where, which have been knocked
// down and how their bodies lie, what light they give, and the electricity that arcs out of one that has gone.
//
// Who owns what. The solver owns their cells: it decides that one falls, as one body, and says so (`FELLED`, told.ts).
// The cores that make the drawn world leave those cells out (worker.ts) and list each thing of a tile once. This keeps
// that list and the fallen, and street-furniture-view.ts draws the true shapes from it. What it shows of itself (the
// arcs, the sparks, the light) is worked out from the thing's own place and the world's clock, so two players who see
// one lamp fall see the same arcs.
import { LAMP_FOOT, LAMP_LIGHT } from './street-furniture-mesh.ts'
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'
import type { Piece } from './pieces.ts'
import type { SparkOptions } from './crumbs.ts'
import type { FurnitureView } from './street-furniture-view.ts'

type V3 = [number, number, number]
type Quat = [number, number, number, number]

/** The core's names for them (core/src/bay/furniture.rs). */
export const LAMP = 1, STOP = 2, POLE = 3, STEEL_POLE = 4
const WORDS = 8

/** One thing that stands, or stood: its foot in the world's cells, and how it is turned. */
export interface Thing {
  readonly what: number
  readonly x: number
  readonly y: number
  readonly z: number
  /** The pavement's top round its foot, in cells. */
  readonly top: number
  readonly high: number
  /** Its turn about the upright, from +x: sin and cos of half of it. */
  readonly turnY: number
  readonly turnW: number
  /** Its own number, 0 to 1, from where it stands. */
  readonly own: number
  /** A stop sign where every way stops: its plaque. */
  allWay: boolean
  /** Whether its cells are gone, and since when by this clock (seconds) as the solver said. */
  down: boolean
  downAt: number
}

/** Something that fell: the body it goes as, and where in that body its foot was. */
export interface Fallen {
  readonly id: number
  readonly thing: Thing
  readonly piece: Piece
  /** From the body's middle to the thing's foot, as it was born. */
  readonly foot: V3
  readonly from: number
  /** Where it was drawn the frame before, for its motion. */
  readonly was: { pos: V3; rot: Quat; set: boolean }
  headHit: boolean
  headY: number
}

/** What the solver says as a thing falls (told.ts `felled`). */
export interface Felled { id: number; what: number; at: V3; toward: [number, number]; how: number }

/** A place that arcs: the pops of it, worked out when it starts. */
interface Arc {
  readonly on: () => V3
  readonly away: V3
  readonly from: number
  readonly pops: readonly { at: number; size: number; sparks: number }[]
  readonly colour: V3
  next: number
  glow: number
  readonly falls: boolean
}

export interface Sparkler { spark(at: V3, count?: number, options?: SparkOptions): void }
/** What each moment of it sounds like, for whoever makes sounds. */
export type Crackle = (at: V3, size: number, kind: 'arc' | 'glass') => void

export const rotate = (q: readonly number[], v: readonly number[]): V3 => {
  const tx = 2 * (q[1] * v[2] - q[2] * v[1]), ty = 2 * (q[2] * v[0] - q[0] * v[2]), tz = 2 * (q[0] * v[1] - q[1] * v[0])
  return [v[0] + q[3] * tx + q[1] * tz - q[2] * ty, v[1] + q[3] * ty + q[2] * tx - q[0] * tz, v[2] + q[3] * tz + q[0] * ty - q[1] * tx]
}
export const times = (a: readonly number[], b: readonly number[]): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
]
const hash = (x: number, z: number, k: number): number => {
  let h = (Math.imul(x | 0, 73856093) ^ Math.imul(z | 0, 83492791) ^ Math.imul(k + 1, 2654435761)) >>> 0
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296
}
const keyOf = (x: number, z: number) => `${x},${z}`

/** Copper and aluminium burning in the arc: a blue-white flash, greener the more copper. */
const ARC_BLUE: V3 = [0.5, 0.78, 1.0], ARC_GREEN: V3 = [0.42, 1.0, 0.82]
/** How far off a fallen thing still arcs and is lit for (cells). */
const SEEN = 1800
/** How many tiles' things are kept, the last told longest. */
const TILES = 400

export function createFurniture() {
  const tiles = new Map<string, Thing[]>()
  const placed = new Map<string, Thing>()
  const fallen = new Map<number, Fallen>()
  let arcs: Arc[] = []
  let clock = 0, revision = 0, checkAt = Infinity
  const lampScratch: number[] = []

  const make = (w: ArrayLike<number>, o: number): Thing => {
    const x = w[o + 1], z = w[o + 3], turn = Math.atan2(-w[o + 6], w[o + 5])
    return { what: w[o], x, y: w[o + 2], z, high: w[o + 4], top: w[o + 7] / 10, turnY: Math.sin(turn / 2), turnW: Math.cos(turn / 2), own: hash(x, z, 0), allWay: false, down: false, downAt: -Infinity }
  }
  /** Three signs or more about one crossing: every way stops there. */
  const plaques = (near: readonly Thing[]) => {
    const signs = [...tiles.values()].flat().filter((t) => t.what === STOP)
    for (const a of near) if (a.what === STOP) {
      let n = 0
      for (const b of signs) if (Math.hypot(a.x - b.x, a.z - b.z) < 300) n++
      for (const b of signs) if (Math.hypot(a.x - b.x, a.z - b.z) < 300) b.allWay ||= n >= 3
      a.allWay ||= n >= 3
    }
  }

  const footOf = (f: Fallen): V3 => { const o = rotate(f.piece.rot, f.foot); return [f.piece.pos[0] + o[0], f.piece.pos[1] + o[1], f.piece.pos[2] + o[2]] }
  const turnOf = (f: Fallen): Quat => times(f.piece.rot, [0, f.thing.turnY, 0, f.thing.turnW])
  /** Where a point of its own frame is now. */
  const at = (f: Fallen, p: V3): V3 => { const foot = footOf(f), o = rotate(turnOf(f), p); return [foot[0] + o[0], foot[1] + o[1], foot[2] + o[2]] }

  const arc = (from: number, on: () => V3, away: V3, seed: Thing, k: number, o: { lasts: number; colour: V3; big: number; falls?: boolean }) => {
    const pops: { at: number; size: number; sparks: number }[] = [{ at: 0, size: 1, sparks: Math.round(54 * o.big) }]
    // A spit of small ones, and a bright one no oftener than two or three a second: more is a strobe.
    let t = 0.09, loud = 0
    for (let i = 0; t < o.lasts && i < 64; i++) {
      const r = hash(seed.x, seed.z, k * 100 + i * 2), q = hash(seed.x, seed.z, k * 100 + i * 2 + 1), left = 1 - t / o.lasts
      const bright = t - loud > 0.42 && r < 0.2 + 0.45 * left
      if (bright) loud = t
      const size = (bright ? 0.55 + 0.4 * q : 0.1 + 0.14 * q) * (0.45 + 0.55 * left)
      pops.push({ at: t, size, sparks: Math.round((bright ? 24 + 18 * q : 3 + 5 * q) * o.big * (0.5 + 0.5 * left)) })
      t += (0.05 + 0.17 * r) * (1 + 1.6 * (1 - left)) + (q > 0.86 ? 0.3 : 0)
    }
    arcs.push({ on, away, from, pops, colour: o.colour, next: 0, glow: 0, falls: !!o.falls })
    if (arcs.length > 12) arcs.shift()
  }

  return {
    /** A tile's things as a maker of sectors lists them (the core's `bay_furniture`): taken once a tile. */
    hear(tile: string, words: Int32Array): void {
      if (tiles.has(tile)) return
      const list: Thing[] = []
      for (let o = 0; o + WORDS <= words.length; o += WORDS) {
        const t = make(words, o), key = keyOf(t.x, t.z), known = placed.get(key)
        if (known) { list.push(known); continue }
        placed.set(key, t)
        list.push(t)
      }
      tiles.set(tile, list)
      if (tiles.size > TILES) {
        const [old, things] = tiles.entries().next().value!
        tiles.delete(old)
        for (const t of things) if (!t.down) placed.delete(keyOf(t.x, t.z))
      }
      plaques(list)
      revision++
      checkAt = 0
    },
    /** The solver felled one: its body is drawn as it, and it arcs if there was a current in it. */
    felled(f: Felled, piece: Piece | undefined, live: boolean): void {
      const key = keyOf(f.at[0], f.at[2])
      let t = placed.get(key)
      if (!t) {
        t = make([f.what, ...f.at, f.what === LAMP ? 83 : f.what === STOP ? 27 : 96, f.toward[0] * 1000, f.toward[1] * 1000, (f.at[1] + 1) * 10], 0)
        placed.set(key, t)
      }
      t.down = true
      t.downAt = clock
      revision++
      if (!piece) return
      piece.meshDrawn = true
      const low = piece.born.low, com = piece.born.com, thing = t
      const body: Fallen = {
        id: f.id, thing, piece, foot: [f.at[0] - low[0] - com[0], thing.top - low[1] - com[1], f.at[2] - low[2] - com[2]],
        from: clock, was: { pos: [0, 0, 0], rot: [0, 0, 0, 1], set: false }, headHit: !live, headY: Infinity,
      }
      fallen.set(f.id, body)
      if (!live) return
      const stand: V3 = [thing.x + LAMP_FOOT[0], thing.top + LAMP_FOOT[1], thing.z + LAMP_FOOT[2]]
      const to = rotate([0, thing.turnY, 0, thing.turnW], [1, 0, 0])
      if (thing.what === LAMP) arc(clock, () => stand, [-to[0] * 0.3, 0.8, -to[2] * 0.3], thing, 1, { lasts: 3.4, colour: ARC_BLUE, big: 1 })
      else if (thing.what === POLE || thing.what === STEEL_POLE) {
        // Its lines tear and touch, up where they hang: the sparks rain from there while it goes down.
        const line: V3 = [0, thing.high - 7, 0]
        arc(clock + 0.12, () => at(body, line), [0, -0.2, 0], thing, 2, { lasts: 4.2, colour: ARC_GREEN, big: 1.5, falls: true })
      }
    },
    /** A body of that number was born again, broke or went: it is cells to look at from here on. */
    gone(id: number): void {
      const f = fallen.get(id)
      if (!f) return
      f.piece.meshDrawn = false
      fallen.delete(id)
    },
    /** Cells of the world changed: what stands is asked about again. */
    changed(): void { checkAt = Math.min(checkAt, clock + 0.1) },
    /**
     * Moves what arcs on by `dt` seconds of the world, and asks of the things near the eye whether they still stand.
     * `kind` is what the world's cell is made of, `held` whether this core knows the ground there.
     */
    step(dt: number, eye: readonly number[], kind: (x: number, y: number, z: number) => number, held: (x: number, z: number) => boolean, sparks: Sparkler | null, crackle: Crackle | null): void {
      clock += dt
      if (clock >= checkAt) {
        checkAt = Infinity
        for (const t of placed.values()) {
          if (Math.abs(t.x - eye[0]) > 2200 || Math.abs(t.z - eye[2]) > 2200 || !held(t.x, t.z)) continue
          const stands = kind(t.x, t.y + 10, t.z) !== 0
          // The word that it fell may come before its cells have gone from this core.
          if (stands && t.down && clock - t.downAt < 2) { checkAt = clock + 0.5; continue }
          if (stands === t.down) { t.down = !stands; revision++ }
        }
      }
      for (const a of arcs) {
        a.glow *= Math.exp(-dt / 0.055)
        const since = clock - a.from
        while (a.next < a.pops.length && since >= a.pops[a.next].at) {
          const pop = a.pops[a.next++], on = a.on()
          a.glow = Math.max(a.glow, pop.size)
          if (Math.hypot(on[0] - eye[0], on[2] - eye[2]) > SEEN) continue
          if (sparks && pop.sparks) {
            // The flash's own white needles, and drops of burning metal that fall, bounce and go out on the road.
            const needles = Math.ceil(pop.sparks * 0.45)
            sparks.spark(on, needles, { dir: a.away, spread: 1.25, speed: 95 + 95 * pop.size, colour: [0.82, 0.94, 1.0], lasts: 0.34, size: 0.12 })
            sparks.spark(on, pop.sparks - needles, { dir: a.falls ? [a.away[0], 0.1, a.away[2]] : a.away, spread: 1.1, speed: 48 + 60 * pop.size, colour: [1.0, 0.62, 0.2], lasts: a.falls ? 1.5 : 0.95, size: 0.16, plasma: true })
          }
          if (crackle && (pop.size > 0.2 || a.next % 4 === 0)) crackle(on, pop.size, 'arc')
        }
      }
      arcs = arcs.filter((a) => a.next < a.pops.length || a.glow > 0.01)
      for (const f of fallen.values()) {
        if (f.headHit || f.thing.what !== LAMP) continue
        // Its glass breaks when the head stops falling: lower than it was, and no longer going down.
        const head = at(f, LAMP_LIGHT)
        if (head[1] >= f.headY - 0.02 && head[1] < f.thing.top + 45) {
          f.headHit = true
          sparks?.spark(head, 26, { spread: 1.2, speed: 70, colour: [1.0, 0.72, 0.34], lasts: 0.7, size: 0.14 })
          crackle?.(head, 0.8, 'glass')
        }
        f.headY = head[1]
      }
    },
    /** How bright a fallen lamp's own glass still is: it stutters as its wires part, and is out within half a second. */
    dying(f: Fallen): number {
      const t = clock - f.from
      if (t > 0.55) return 0
      return (hash(f.thing.x, f.thing.z, 900 + Math.floor(t / 0.07)) > 0.42 ? 1 : 0.12) * (1 - t / 0.55)
    },
    /** What lights the street: the arcs as they flash, and a lamp that is going out. Lamps that stand are `lamps`. */
    lights(sink: LocalLightSink, night: number): void {
      for (const a of arcs) {
        if (a.glow < 0.02) continue
        const p = a.on(), g = a.glow * a.glow * (0.35 + 0.65 * night) * 15
        sink.addPoint(p[0], p[1] + (a.falls ? -1 : 2.2), p[2], a.colour[0] * g, a.colour[1] * g, a.colour[2] * g, a.falls ? 260 : 170, 24, 1.0, 120, LIGHT_EXTRA)
      }
      for (const f of fallen.values()) {
        const g = f.thing.what === LAMP ? this.dying(f) * night : 0
        if (g < 0.03) continue
        const p = at(f, LAMP_LIGHT)
        sink.addPoint(p[0], p[1], p[2], 2.6 * g, 1.6 * g, 0.8 * g, 120, 26, 0.5, 90, LIGHT_EXTRA)
      }
    },
    /** Where the lamps that stand shine from, within `radius` of a column: `[x, y, z, ...]`, as `streetLamps` gives them. */
    lamps(x: number, z: number, radius: number): readonly number[] {
      lampScratch.length = 0
      for (const t of placed.values()) {
        if (t.what !== LAMP || t.down || Math.abs(t.x - x) > radius || Math.abs(t.z - z) > radius || Math.hypot(t.x - x, t.z - z) > radius) continue
        const o = rotate([0, t.turnY, 0, t.turnW], LAMP_LIGHT)
        lampScratch.push(t.x + o[0], t.top + o[1], t.z + o[2])
      }
      return lampScratch
    },
    /** The lines that hang from a pole that fell go with its top, and those that hung tight hang loose. */
    foot: footOf,
    turn: turnOf,
    at,
    get things(): IterableIterator<Thing> { return placed.values() },
    get fallen(): ReadonlyMap<number, Fallen> { return fallen },
    get revision() { return revision },
    get clock() { return clock },
    get arcing() { return arcs.length },
    /** How bright it arcs now, 0 to 1. */
    get glow() { return arcs.reduce((g, a) => Math.max(g, a.glow), 0) },
  }
}
export type Furniture = ReturnType<typeof createFurniture>

/** The page's own: one world, one list. */
export const furniture: Furniture = createFurniture()
/** What draws it, once its shaders are made (street-furniture-view.ts, opened by main/pipelines.ts). */
let drawn: FurnitureView | null = null
export const furnitureView = (): FurnitureView | null => drawn
export const setFurnitureView = (view: FurnitureView | null): void => { drawn = view }
