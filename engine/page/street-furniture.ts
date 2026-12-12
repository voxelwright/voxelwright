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
import type { Blade } from './street-names.ts'
import type { FurnitureView } from './street-furniture-view.ts'
import type { SparksView } from './street-sparks.ts'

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
  top: number
  high: number
  /** Its turn about the upright, from +x: sin and cos of half of it. */
  turnY: number
  turnW: number
  /** Known only by the solver's word that it fell, its tile yet to come: how high it was is a guess until then. */
  guess: boolean
  /** Its own number, 0 to 1, from where it stands. */
  readonly own: number
  /** A stop sign where every way stops: its plaque. */
  allWay: boolean
  /** The plates with the streets' names over a stop sign: none yet asked for, or none there. */
  blades: readonly Blade[] | null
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
  /** What brought it down, in the core's numbers (knock.rs): 1 a car, 2 a blast or a crash beside it, 4 a cut. */
  readonly how: number
  /** Where it was drawn the frame before, for its motion. */
  readonly was: { pos: V3; rot: Quat; set: boolean }
  headHit: boolean
  headY: number
  /** Where its top was when its lines were last hung. */
  top: V3
}

/** What the solver says as a thing falls (told.ts `felled`). */
export interface Felled { id: number; what: number; at: V3; toward: [number, number]; how: number }

/** A place that arcs: the pops of it, worked out when it starts, and how bright it is now. */
interface Arc {
  readonly thing: Thing
  readonly on: () => V3
  /** Where the bolt jumps to while the `n`th pop burns. */
  readonly to: (n: number) => V3
  readonly away: V3
  readonly from: number
  readonly pops: readonly { at: number; size: number; sparks: number }[]
  readonly colour: V3
  next: number
  glow: number
  /** The light of the sparks that are still in the air. */
  ember: number
}
/** One pop of an arc, for street-sparks.ts: where and when (this clock), which way it throws, how strong, and the ground it bounces on (height, and its slope along x and z). */
export interface Pop {
  readonly on: V3
  readonly away: V3
  readonly born: number
  readonly size: number
  readonly sparks: number
  readonly seed: number
  readonly ground: V3
  readonly colour: V3
}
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
/** Seconds a pop's own flash takes to go, and the light of what it threw. */
const FLASH = 0.075, EMBER = 0.5
/** Seconds after which a pop's last spark is out (street-sparks.ts). */
const OUT = 2.1
/** How many tiles' things are kept (a tile is 250 m): past it the farthest from the one that came goes, to be told again. */
const TILES = 400

export function createFurniture() {
  const tiles = new Map<string, Thing[]>()
  const placed = new Map<string, Thing>()
  const fallen = new Map<number, Fallen>()
  let arcs: Arc[] = [], pops: Pop[] = []
  let clock = 0, revision = 0, checkAt = Infinity, stir = 0, told = 0
  const lampScratch: number[] = []
  let hung: readonly number[] = []
  let forget: (tile: string) => void = () => {}

  const make = (w: ArrayLike<number>, o: number): Thing => {
    const x = w[o + 1], z = w[o + 3], turn = Math.atan2(-w[o + 6], w[o + 5])
    return { what: w[o], x, y: w[o + 2], z, high: w[o + 4], top: w[o + 7] / 10, turnY: Math.sin(turn / 2), turnW: Math.cos(turn / 2), own: hash(x, z, 0), guess: false, allWay: false, blades: null, down: false, downAt: -Infinity }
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

  const arc = (from: number, thing: Thing, k: number, on: () => V3, to: (n: number) => V3, away: V3, o: { lasts: number; colour: V3; big: number }) => {
    const list: { at: number; size: number; sparks: number }[] = [{ at: 0, size: 1, sparks: Math.round(120 * o.big) }]
    // A spit of small ones, and a bright one no oftener than two or three a second: more is a strobe.
    let t = 0.09, loud = 0
    for (let i = 0; t < o.lasts && i < 64; i++) {
      const r = hash(thing.x, thing.z, k * 100 + i * 2), q = hash(thing.x, thing.z, k * 100 + i * 2 + 1), left = 1 - t / o.lasts
      const bright = t - loud > 0.42 && r < 0.3 + 0.45 * left
      if (bright) loud = t
      const size = (bright ? 0.6 + 0.4 * q : 0.14 + 0.16 * q) * (0.5 + 0.5 * left)
      list.push({ at: t, size, sparks: Math.round((bright ? 60 + 50 * q : 6 + 10 * q) * o.big * (0.5 + 0.5 * left)) })
      t += (0.05 + 0.17 * r) * (1 + 1.6 * (1 - left)) + (q > 0.86 ? 0.3 : 0)
    }
    arcs.push({ thing, on, to, away, from, pops: list, colour: o.colour, next: 0, glow: 0, ember: 0 })
    if (arcs.length > 8) arcs.shift()
  }

  return {
    /** A tile's things as a maker of sectors lists them (the core's `bay_furniture`): taken once a tile. */
    hear(tile: string, words: Int32Array): void {
      if (tiles.has(tile)) return
      const list: Thing[] = []
      for (let o = 0; o + WORDS <= words.length; o += WORDS) {
        const t = make(words, o), key = keyOf(t.x, t.z), known = placed.get(key)
        if (known?.guess) {
          // It fell before its tile came, as for whoever joins late: now how high it was is known, and its line can be tied.
          for (const f of fallen.values()) if (f.thing === known) f.foot[1] += t.top - known.top
          known.top = t.top; known.high = t.high; known.turnY = t.turnY; known.turnW = t.turnW; known.guess = false
          told++
          stir++
        }
        if (known) { list.push(known); continue }
        placed.set(key, t)
        list.push(t)
        if (t.what === POLE || t.what === STEEL_POLE) told++
      }
      tiles.set(tile, list)
      if (tiles.size > TILES) {
        const place = (name: string) => name.split('_').map(Number), [x, z] = place(tile)
        let far = '', most = -1
        for (const name of tiles.keys()) { const [a, b] = place(name), d = Math.max(Math.abs(a - x), Math.abs(b - z)); if (d > most) { most = d; far = name } }
        for (const t of tiles.get(far)!) if (!t.down) placed.delete(keyOf(t.x, t.z))
        tiles.delete(far)
        forget(far)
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
        t.guess = true
        placed.set(key, t)
        told++
      }
      t.down = true
      t.downAt = clock
      revision++
      stir++
      if (!piece) return
      piece.meshDrawn = true
      piece.unlit = true
      const low = piece.born.low, com = piece.born.com, thing = t
      const body: Fallen = {
        id: f.id, thing, piece, foot: [f.at[0] - low[0] - com[0], thing.top - low[1] - com[1], f.at[2] - low[2] - com[2]],
        from: clock, how: f.how, was: { pos: [0, 0, 0], rot: [0, 0, 0, 1], set: false }, headHit: !live, headY: Infinity, top: [0, 0, 0],
      }
      fallen.set(f.id, body)
      if (!live) return
      const stand: V3 = [thing.x + LAMP_FOOT[0], thing.top + LAMP_FOOT[1], thing.z + LAMP_FOOT[2]]
      const way = rotate([0, thing.turnY, 0, thing.turnW], [1, 0, 0])
      if (thing.what === LAMP) {
        // From the wires left in its foot to the mast while that is near, and to the pavement round it after.
        arc(clock, thing, 1, () => stand, (n) => {
          const mast = fallen.get(body.id) ? at(body, [0, 0.4, 0]) : stand, far = Math.hypot(mast[0] - stand[0], mast[1] - stand[1], mast[2] - stand[2])
          if (far > 1.5 && far < 15) return mast
          const a = hash(thing.x, thing.z, 500 + n) * Math.PI * 2, wide = 3 + 5 * hash(thing.x, thing.z, 600 + n)
          return [stand[0] + Math.cos(a) * wide, thing.top + 0.2, stand[2] + Math.sin(a) * wide]
        }, [-way[0] * 0.3, 0.9, -way[2] * 0.3], { lasts: 3.4, colour: ARC_BLUE, big: 1 })
      } else if (thing.what === POLE || thing.what === STEEL_POLE) {
        // Its lines tear and touch, up where they hang: the sparks rain from there while it goes down.
        const high = thing.high - 7
        arc(clock + 0.12, thing, 2, () => at(body, [0, high, 4]), (n) => at(body, [1 - 2 * hash(thing.x, thing.z, 500 + n), high - 1 + 2 * hash(thing.x, thing.z, 600 + n), n & 1 ? 10 : -3]), [0, 0.05, 0], { lasts: 4.2, colour: ARC_GREEN, big: 1.3 })
      }
    },
    /** A body of that number was born again, broke or went: it is cells to look at from here on. Whether it was one that fell. */
    gone(id: number): boolean {
      const f = fallen.get(id)
      if (!f) return false
      f.piece.meshDrawn = false
      fallen.delete(id)
      stir++
      return true
    },
    /** Every body is gone (the solver's worker was lost, or the world put back): nothing lies about and nothing arcs. */
    bodiless(): void {
      for (const f of fallen.values()) f.piece.meshDrawn = false
      fallen.clear()
      arcs = []
      pops = []
      revision++
      stir++
      checkAt = Math.min(checkAt, clock)
    },
    /** The world is as it was made: everything stands, until its cells say otherwise. */
    clear(): void {
      for (const t of placed.values()) { t.down = false; t.downAt = -Infinity }
      this.bodiless()
    },
    /** Cells of the world changed: what stands is asked about again. */
    changed(): void { checkAt = Math.min(checkAt, clock + 0.1) },
    /**
     * Moves what arcs on by `dt` seconds of the world, and asks of the things near the eye whether they still stand.
     * `kind` is what the world's cell is made of, `held` whether this core knows the ground there, `ground` how high it is.
     */
    step(dt: number, eye: readonly number[], kind: (x: number, y: number, z: number) => number, held: (x: number, z: number) => boolean, ground: (x: number, z: number) => number, crackle: Crackle | null): void {
      clock += dt
      if (clock >= checkAt) {
        checkAt = Infinity
        for (const t of placed.values()) {
          if (Math.abs(t.x - eye[0]) > 2200 || Math.abs(t.z - eye[2]) > 2200 || !held(t.x, t.z)) continue
          const stands = kind(t.x, t.y + 10, t.z) !== 0
          // The word that it fell may come before its cells have gone from this core.
          if (stands && t.down && clock - t.downAt < 2) { checkAt = clock + 0.5; continue }
          if (stands === t.down) { t.down = !stands; revision++; stir++ }
        }
      }
      // What a pop throws bounces on the ground under it, and SF's ground has a slope.
      const pop = (on: V3, away: V3, size: number, sparks: number, colour: V3, low: number, seed: number, born = clock): void => {
        const x = Math.round(on[0]), z = Math.round(on[2]), lean = (a: number, b: number) => Math.max(-0.35, Math.min(0.35, (a - b) / 24))
        const rise = held(x, z) ? [lean(ground(x + 12, z), ground(x - 12, z)), lean(ground(x, z + 12), ground(x, z - 12))] : [0, 0]
        pops.push({ on: [on[0], on[1], on[2]], away, born, size, sparks, seed, ground: [low, rise[0], rise[1]], colour })
      }
      pops = pops.filter((p) => clock - p.born < OUT)
      for (const a of arcs) {
        a.glow *= Math.exp(-dt / FLASH)
        a.ember *= Math.exp(-dt / EMBER)
        const since = clock - a.from
        while (a.next < a.pops.length && since >= a.pops[a.next].at) {
          // When it was, and not when this frame came to it: one long frame would throw the sparks of many at once.
          const p = a.pops[a.next], on = a.on(), late = since - p.at
          a.glow = Math.max(a.glow, p.size * Math.exp(-late / FLASH))
          a.ember = Math.min(1, a.ember + (p.sparks / 130) * Math.exp(-late / EMBER))
          a.next++
          if (Math.hypot(on[0] - eye[0], on[2] - eye[2]) > SEEN) continue
          pop(on, a.away, p.size, p.sparks, a.colour, a.thing.top, hash(a.thing.x, a.thing.z, 300 + a.next), a.from + p.at)
          if (crackle && (p.size > 0.2 || a.next % 4 === 0)) crackle(on, p.size, 'arc')
        }
      }
      arcs = arcs.filter((a) => a.next < a.pops.length || a.glow > 0.01 || a.ember > 0.02)
      for (const f of fallen.values()) {
        if (f.thing.what === POLE || f.thing.what === STEEL_POLE) {
          const top = at(f, [0, f.thing.high, 0])
          if (Math.hypot(top[0] - f.top[0], top[1] - f.top[1], top[2] - f.top[2]) > 0.25) { f.top = top; stir++ }
        }
        if (f.headHit || f.thing.what !== LAMP) continue
        // Its glass breaks when the head stops falling: lower than it was, and no longer going down.
        const head = at(f, LAMP_LIGHT)
        if (head[1] >= f.headY - 0.02 && head[1] < f.thing.top + 45) {
          f.headHit = true
          pop(head, [0, 0.6, 0], 0.45, 46, [1, 0.8, 0.5], Math.min(f.thing.top, head[1] - 0.4), hash(f.thing.x, f.thing.z, 400))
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
        if (a.glow < 0.02 && a.ember < 0.02) continue
        // Over the pavement by a lamp's width, or its light would only graze it. What is in the air lights it warm.
        const p = a.on(), dark = 0.3 + 0.7 * night, flash = a.glow * a.glow * 52 * dark, warm = a.ember * 7 * dark, up = p[1] > a.thing.top + 20 ? -2 : 8
        sink.addPoint(p[0], p[1] + up, p[2], a.colour[0] * flash + warm, a.colour[1] * flash + warm * 0.5, a.colour[2] * flash + warm * 0.14, 340, 42, 1.0, 120, LIGHT_EXTRA)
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
    /** The bolts that jump now: from where to where, how bright, their own number (new every few hundredths of a second), colour and the ground under them. */
    bolts(put: (a: V3, b: V3, glow: number, seed: number, colour: V3, floor: number) => void): void {
      for (const a of arcs) if (a.glow > 0.06) put(a.on(), a.to(a.next), a.glow, hash(a.thing.x, a.thing.z, 2000 + Math.floor(clock * 38)), a.colour, Math.min(a.thing.top, a.on()[1] - 0.5))
    },
    /**
     * The overhead lines (`tieWires`, eight numbers a span) as they hang once poles are down: an end that was tied
     * to one goes with it and hangs by its own length, and a line too short to reach has torn and lies from the far pole
     * to the ground. The same list when none is down.
     */
    slack(spans: readonly number[]): readonly number[] {
      const poles: { thing: Thing; body: Fallen | undefined }[] = []
      for (const thing of placed.values()) if (thing.down && (thing.what === POLE || thing.what === STEEL_POLE)) poles.push({ thing, body: [...fallen.values()].find((f) => f.thing === thing) })
      hung = spans
      if (!poles.length) return spans
      const out = spans.slice()
      for (let o = 0; o + 8 <= out.length; o += 8) {
        const whole = Math.hypot(out[o] - out[o + 3], out[o + 1] - out[o + 4], out[o + 2] - out[o + 5]), long = whole + (8 * out[o + 6] ** 2) / (3 * Math.max(1, whole))
        let tied = false, low = 0
        for (const end of [0, 3]) for (const { thing, body } of poles) {
          const p: V3 = [out[o + end] - thing.x, out[o + end + 1] - thing.top, out[o + end + 2] - thing.z]
          if (Math.hypot(p[0], p[2]) > 14 || p[1] < thing.high * 0.5 || p[1] > thing.high + 12) continue
          // (its place in the pole's own frame, and where that is now)
          const now = body ? at(body, rotate([0, -thing.turnY, 0, thing.turnW], p)) : [thing.x, thing.top + 1, thing.z], other = 3 - end
          const far: V3 = [out[o + other], out[o + other + 1], out[o + other + 2]], gap = Math.hypot(now[0] - far[0], now[1] - far[1], now[2] - far[2])
          tied = true
          low = thing.top + 0.6
          if (gap <= long * 1.03 && now[1] > low + 1) { for (let k = 0; k < 3; k++) out[o + end + k] = now[k]; break }
          // Torn: what is left hangs from the far pole and lies where it comes down.
          const level = Math.hypot(now[0] - far[0], now[2] - far[2]) || 1, reach = Math.min(level, Math.sqrt(Math.max(0, long * long - (far[1] - low) ** 2)) * 0.8)
          out[o + end] = far[0] + ((now[0] - far[0]) / level) * reach
          out[o + end + 1] = low
          out[o + end + 2] = far[2] + ((now[2] - far[2]) / level) * reach
          break
        }
        if (!tied) continue
        const gap = Math.hypot(out[o] - out[o + 3], out[o + 1] - out[o + 4], out[o + 2] - out[o + 5])
        // A line's length over its gap is how deep it hangs, until its lowest point lies on the road. That point is
        // nearer its lower end: a line from `a` to `b` over the road touches it at a sag of (√a + √b)² / 4.
        const a = Math.max(0, out[o + 1] - low), b = Math.max(0, out[o + 4] - low)
        out[o + 6] = Math.min(Math.sqrt(Math.max(0, 3 * gap * (long - gap)) / 8), (Math.sqrt(a) + Math.sqrt(b)) ** 2 / 4)
      }
      return (hung = out)
    },
    /** The lines as `slack` last answered: the ones that are drawn. */
    get hung() { return hung },
    /** The poles within `within` of there, standing or down. */
    poles(x: number, z: number, within: number): Thing[] {
      return [...placed.values()].filter((t) => (t.what === POLE || t.what === STEEL_POLE) && Math.abs(t.x - x) < within && Math.abs(t.z - z) < within)
    },
    /** A number that changes whenever there are poles not told of before: their lines are to be tied again (wire-ties.ts). */
    get told() { return told },
    /** Whether the makers have told of any yet. */
    get known() { return placed.size > 0 },
    /** Who tells the makers to list a tile again when they next come to it. */
    set onForget(say: (tile: string) => void) { forget = say },
    /** A number that changes whenever `slack` would answer otherwise. */
    get stir() { return stir },
    /** The pops whose sparks are still in the air. */
    get pops(): readonly Pop[] { return pops },
    /** The stop signs within reach that carry the streets' names and have not been told them: most do, as in the city. */
    unnamed(x: number, z: number, within: number): Thing[] {
      const out: Thing[] = []
      for (const t of placed.values()) if (t.what === STOP && !t.blades && t.own > 0.25 && Math.hypot(t.x - x, t.z - z) < within) out.push(t)
      return out.sort((a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z))
    },
    named(): void { revision++ },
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
let thrown: SparksView | null = null
export const furnitureView = (): FurnitureView | null => drawn
export const sparksView = (): SparksView | null => thrown
export const setFurnitureView = (view: FurnitureView | null, sparks: SparksView | null = null): void => { drawn = view; thrown = sparks }
