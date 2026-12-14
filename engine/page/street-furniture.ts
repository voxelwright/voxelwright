// San Francisco's street lamps, stop signs and poles on the page (#1450): which stand where, which have been knocked
// down and how their bodies lie, what light they give, and the electricity that arcs out of one that has gone.
//
// Who owns what. The solver owns their cells: it decides that one falls, as one body, and says so (`FELLED`, told.ts).
// The cores that make the drawn world leave those cells out (worker.ts) and list each thing of a tile once. This keeps
// that list and the fallen, and street-furniture-view.ts draws the true shapes from it. What it shows of itself (the
// arcs, the sparks, the light) is worked out from the thing's own place and the world's clock, so two players who see
// one lamp fall see the same arcs.
import { BLADES_AT, insulator, LAMP_FOOT, LAMP_LIGHT, SIGN_AT, SIGN_HALF } from './street-furniture-mesh.ts'
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'
import { type Outlined, within } from './outline.ts'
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
  /** What its post was made of when it was last seen to stand, 0 before that. */
  post: number
  /** Furniture clock (seconds) when this item was first heard, for 0.25 s Bayer screen-door fade-in (#1613). */
  bornAt: number
  /** Owning tile name (`tx_tz`) for accurate visual-collision lockstep gating (#1613). */
  tile?: string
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
  /** Whether it was seen to fall, not found lying there. */
  readonly live: boolean
  /** Where it was drawn the frame before, for its motion. */
  readonly was: { pos: V3; rot: Quat; set: boolean }
  headHit: boolean
  headY: number
  /** Where its top was when its lines were last hung. */
  top: V3
}

/** What the solver says as a thing falls (told.ts `felled`). */
export interface Felled { id: number; what: number; at: V3; toward: [number, number]; how: number }

/** A car that a falling thing may land on: its body, where its last step left it, and where it is drawn this frame. */
export interface Near { readonly born: Outlined; readonly pos: readonly number[]; readonly rot: readonly number[]; readonly onPos: readonly number[]; readonly onRot: readonly number[] }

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
  /** Whether what it burns on is not there just now: its pops go by unseen. */
  mute: boolean
}
/** The end of an overhead line that tore off a pole: where it parted, where it comes to lie, and where it is now. */
interface Torn {
  readonly thing: Thing
  /** Where on the pole it was tied, in the pole's own frame. */
  readonly tie: V3
  readonly from: V3
  readonly rest: V3
  since: number
  /** Seconds it falls for. */
  readonly falls: number
  readonly thick: number
  readonly own: number
  /** How much of its free end curls, as wire does that has lain on a reel (cells), how far round (radians). */
  readonly loose: number
  readonly round: number
  /** Where its other end is, the pole it still hangs from as a rule, and how long it is from there to its loose end. */
  readonly far: V3
  readonly long: number
  /** How steeply it went up to its pole as it parted: the sine of it. */
  readonly up: number
  /** Whether it is too short to reach the road, and hangs straight down from the far pole. */
  readonly short: boolean
  /** Whether the ground and the walls where it comes down were not known yet: it is laid again once they are. */
  readonly blind: boolean
  /** Which end of which span it is, and when that was last strung. */
  key: string
  had: number
  /** Where the line that hangs from the far pole comes to, and the loose end from there to its tip. */
  end: V3
  tail: V3[]
  /** The arc that jumps from it, if it is the live one. */
  arc: Arc | null
}
/** An end of a span at a pole that is down. */
interface Off {
  readonly thing: Thing
  readonly body: Fallen | undefined
  readonly key: string
  /** Where it was strung to, where on the pole that is in the pole's own frame, and where that is now. */
  readonly place: V3
  readonly tie: V3
  readonly now: V3
  readonly own: number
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
const steps = (from: number, to: number, by: number): V3[] => Array.from({ length: Math.floor((to - from) / by) + 1 }, (_, k) => [0, from + k * by, 0])
/** Places all over a thing, in its own frame: what is asked for when it is asked whether any of it is in a car. */
const skinOf = (t: Thing): V3[] => {
  if (t.what === LAMP) return [...steps(2, t.high, 4), ...[4, 8, 12, 15.9].map((x): V3 => [x, 84.5, 0])]
  if (t.what !== STOP) return [...steps(2, t.high, 4), ...[-11, -6, 6, 11].map((x): V3 => { const p = insulator(t.high, x); return [x, p[1] - 1.45, 0] })]
  const face = [0, 1, 2, 3, 4, 5, 6, 7].map((k): V3 => [0.46, SIGN_AT + SIGN_HALF * Math.sin((k * Math.PI) / 4), SIGN_HALF * Math.cos((k * Math.PI) / 4)])
  const names = t.blades?.length ? [...steps(BLADES_AT[0], BLADES_AT[1] + 4, 2), ...BLADES_AT.flatMap((y): V3[] => [[0, y + 1.5, 3.8], [0, y + 1.5, -3.8], [3.8, y + 1.5, 0], [-3.8, y + 1.5, 0]])] : []
  return [...steps(2, t.high, 2), [0.46, SIGN_AT, 0], ...face, ...names]
}

/** Copper and aluminium burning in the arc: a blue-white flash, greener the more copper. */
const ARC_BLUE: V3 = [0.5, 0.78, 1.0], ARC_GREEN: V3 = [0.42, 1.0, 0.82]
/** How far off a fallen thing still arcs and is lit for (cells). */
const SEEN = 1800
/** Seconds a pop's own flash takes to go, and the light of what it threw. */
const FLASH = 0.075, EMBER = 0.5
/** Seconds after which a pop's last spark is out (street-sparks.ts). */
const OUT = 2.1
/** How far a pole's top pulls a line before its tie lets go (cells): that at least, and up to as much again and more. Each has its own. */
const GIVES = 9, MORE = 22
/** How high over the ground the middle of a line is that lies on it (cells). */
const LIES = 0.4
/** In how many straight pieces the loose end of a torn line is drawn. */
const CURL = 12
/** How much farther to one side a line is tried that would come down through a wall (cells). */
const ASIDE = [0, 12, -12, 24, -24, 38, -38, 54, -54, 72, -72]
/** How far from a wall it comes down at the least, where there is room (cells). */
const CLEAR = 4
/** What a line hangs through, of the materials a cell can be (core/src/kinds.rs). */
const LEAVES = 13, WOOD = 10, STEEL = 12
/** How high the plates with the streets' names reach over a sign's foot (cells). */
const PLATES_TOP = 34.6
/** What things fall by (cells a second a second). */
const FALL = 98
/** How far a torn end goes on past where it landed, as it hops and settles (seconds). */
const SETTLES = 0.5
/** How many tiles' things are kept (a tile is 250 m): past it the farthest from the one that came goes, to be told again. */
const TILES = 400

export function createFurniture() {
  const tiles = new Map<string, Thing[]>()
  const placed = new Map<string, Thing>()
  const fallen = new Map<number, Fallen>()
  let arcs: Arc[] = [], pops: Pop[] = []
  let clock = 0, revision = 0, checkAt = Infinity, stir = 0, told = 0
  /** Things not asked about since the world about them last changed: they are far off, or the page's core has not their ground yet. */
  const unasked = new Set<Thing>()
  /** Whether that is all of them: cells changed, hundreds of times a second as a house comes down. */
  let changed = false
  /** Whether nothing draws their shapes, and they are cells, fallen as standing. */
  let cellsOnly = false
  const lampScratch: number[] = []
  let hung: readonly number[] = [], strung: readonly number[] = []
  const torn = new Map<string, Torn>()
  /** Those of the lines that were last hung: the ones that are drawn. */
  let loose: readonly Torn[] = []
  /** How high the ground's surface is, as the last step was told. */
  let floor: (x: number, z: number) => number = () => -Infinity
  /** The ground there, which from a pole to where its line comes down goes up or down by metres in SF; `by` where none is known. */
  const road = (x: number, z: number, by: number): number => { const at = floor(x, z); return Math.abs(at - by) < 250 ? at : by }
  /** Whether something is there that a line does not go through. */
  let walls: (x: number, y: number, z: number) => boolean = () => false
  /** Where a line lies that has come down there. */
  const lying = (x: number, z: number, by: number): number => road(x, z, by) + LIES
  /** Tiles whose visual instances have been uploaded to the GPU (`markUploaded`, #1613). */
  const uploadedTiles = new Set<string>()
  let forget: (tile: string) => void = () => {}
  let onUploadedCb: (tx: number, tz: number, ready: boolean) => void = () => {}
  let onCellsOnlyCb: () => void = () => {}
  const parseTileCoords = (name: string): [number, number] | null => {
    const u = name.indexOf('_')
    if (u <= 0) return null
    const tx = Number(name.slice(0, u)), tz = Number(name.slice(u + 1))
    return Number.isFinite(tx) && Number.isFinite(tz) ? [tx, tz] : null
  }

  const make = (w: ArrayLike<number>, o: number): Thing => {
    const x = w[o + 1], z = w[o + 3], turn = Math.atan2(-w[o + 6], w[o + 5])
    return { what: w[o], x, y: w[o + 2], z, high: w[o + 4], top: w[o + 7] / 10, turnY: Math.sin(turn / 2), turnW: Math.cos(turn / 2), own: hash(x, z, 0), guess: false, allWay: false, blades: null, down: false, downAt: -Infinity, post: 0, bornAt: clock }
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

  /** A sign's body ends at its face, and the streets' names are over that. One that comes down on its head stands on them: it is drawn that much higher. */
  const footOf = (f: Fallen): V3 => {
    const o = rotate(f.piece.rot, f.foot), foot: V3 = [f.piece.pos[0] + o[0], f.piece.pos[1] + o[1], f.piece.pos[2] + o[2]]
    if (f.thing.what !== STOP || !f.thing.blades?.length) return foot
    const tip = rotate(turnOf(f), [0, PLATES_TOP, 0]), deep = floor(foot[0] + tip[0], foot[2] + tip[2]) - foot[1] - tip[1]
    if (deep > 0 && deep < 15) foot[1] += deep
    return foot
  }
  const turnOf = (f: Fallen): Quat => times(f.piece.rot, [0, f.thing.turnY, 0, f.thing.turnW])
  /** Where a point of its own frame is now. */
  const at = (f: Fallen, p: V3): V3 => { const foot = footOf(f), o = rotate(turnOf(f), p); return [foot[0] + o[0], foot[1] + o[1], foot[2] + o[2]] }

  /** Whether an end of a line is tied to this pole: near its top, by its arm. */
  const tiedTo = (t: Thing, spans: readonly number[], o: number) => Math.hypot(spans[o] - t.x, spans[o + 2] - t.z) <= 14 && spans[o + 1] - t.top >= t.high * 0.5 && spans[o + 1] - t.top <= t.high + 12
  const arc = (from: number, thing: Thing, k: number, on: () => V3, to: (n: number) => V3, away: V3, o: { lasts: number; colour: V3; big: number }, first = 1): Arc => {
    const list: { at: number; size: number; sparks: number }[] = [{ at: 0, size: first, sparks: Math.round(120 * o.big) }]
    // A spit of small ones, and a bright one no oftener than two or three a second: more is a strobe.
    let t = 0.09, loud = 0
    for (let i = 0; t < o.lasts && i < 64; i++) {
      const r = hash(thing.x, thing.z, k * 100 + i * 2), q = hash(thing.x, thing.z, k * 100 + i * 2 + 1), left = 1 - t / o.lasts
      const bright = first === 1 && t - loud > 0.42 && r < 0.3 + 0.45 * left
      if (bright) loud = t
      const size = (bright ? 0.6 + 0.4 * q : 0.14 + 0.16 * q) * (0.5 + 0.5 * left)
      list.push({ at: t, size, sparks: Math.round((bright ? 60 + 50 * q : 6 + 10 * q) * o.big * (0.5 + 0.5 * left)) })
      t += (0.05 + 0.17 * r) * (1 + 1.6 * (1 - left)) + (q > 0.86 ? 0.3 : 0)
    }
    const made: Arc = { thing, on, to, away, from, pops: list, colour: o.colour, next: 0, glow: 0, ember: 0, mute: false }
    arcs.push(made)
    if (arcs.length > 8) arcs.shift()
    return made
  }
  /**
   * How deep a line of that length hangs between two places: what its length is over their distance, until it lies on
   * the road somewhere. That is nearer its lower end: a line from `a` to `b` over the road, level or not, touches it at
   * a sag of (√a + √b)² / 4.
   */
  const hangs = (from: V3, to: V3, long: number, by: number): number => {
    const gap = Math.hypot(from[0] - to[0], from[1] - to[1], from[2] - to[2])
    const a = Math.max(0, from[1] - lying(from[0], from[2], by)), b = Math.max(0, to[1] - lying(to[0], to[2], by))
    return Math.min(Math.sqrt(Math.max(0, 3 * gap * (long - gap)) / 8), (Math.sqrt(a) + Math.sqrt(b)) ** 2 / 4)
  }
  /**
   * A torn line from `out[o]` to the place after it, hanging so deep: in one piece, or where the street comes up through it
   * (both its ends down, and a crest between them) in as many as lie on that.
   */
  const lay = (out: number[], o: number, deep: number, by: number): void => {
    const [x0, y0, z0, x1, y1, z1, , thick] = out.slice(o, o + 8), parts = Math.max(1, Math.min(40, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 12)))
    out[o + 6] = deep
    let through = false
    const on = Array.from({ length: parts + 1 }, (_, k): V3 => {
      const t = k / parts, x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t, y = y0 + (y1 - y0) * t - 4 * deep * t * (1 - t), at = floor(x, z)
      if (k === 0 || k === parts || Math.abs(at - by) >= 250 || y > at + LIES - 0.5) return [x, y, z]
      through = true
      return [x, at + LIES, z]
    })
    if (!through) return
    out.splice(o + 3, 4, ...on[1], 0)
    for (let k = 1; k < parts; k++) out.push(...on[k], ...on[k + 1], 0, thick)
  }
  /** A torn end is no more, and nothing burns at it. */
  const hush = (key: string, t: Torn): void => { torn.delete(key); if (t.arc) t.arc.next = t.arc.pops.length }
  /** In how many places a line that came down so is in a wall: no more are counted than `most`. */
  const buried = (t: Torn, most: number): number => {
    const deep = hangs(t.far, t.end, t.long, t.thing.top), wide = Math.hypot(t.end[0] - t.far[0], t.end[2] - t.far[2]), parts = Math.ceil(wide / 3)
    let n = 0
    // (Half a metre up, over the pavement that is higher some cells on where a street is steep; and clear of the trim on a
    // house's front, which stands out from its cells.)
    const ask = (x: number, y: number, z: number) => {
      const up = Math.max(y, road(x, z, t.thing.top) + 5)
      if (walls(x, up, z) || walls(x + CLEAR, up, z) || walls(x - CLEAR, up, z) || walls(x, up, z + CLEAR) || walls(x, up, z - CLEAR)) n++
    }
    for (let k = 1; k <= parts && n < most; k++) {
      const on = k / parts
      if (on * wide > 12) ask(t.far[0] + (t.end[0] - t.far[0]) * on, t.far[1] + (t.end[1] - t.far[1]) * on - 4 * deep * on * (1 - on), t.far[2] + (t.end[2] - t.far[2]) * on)
    }
    for (const p of t.tail) if (n < most) ask(p[0], p[1], p[2])
    return n
  }
  /**
   * An end of a line parts from its pole and falls to where the length that is left of it reaches: on the street, and
   * beside a house, not in it. That is worked out from where it was strung, so that it lies in the same place for who
   * saw it fall and who comes later. `far` is where its other end is or comes to lie, `farNow` where that is now; `was`
   * the same end before its other end changed, which it goes on from.
   */
  const tear = ({ thing, body, key, place, tie, now, own }: Off, far: V3, farNow: V3, long: number, thick: number, hangsOn: boolean, was: Torn | undefined): Torn => {
    // (An arm that is far from where the line was strung has let go of it before.)
    const pulled = Math.hypot(now[0] - place[0], now[1] - place[1], now[2] - place[2]), seen = (body ? body.live && clock - thing.downAt < 4 : clock - thing.downAt < 2) && pulled < 90
    const side = hash(thing.x, thing.z, 700 + Math.round(own * 997)), loose = Math.min(0.25 * long, 42 + 30 * side), left = long - loose
    const level = Math.hypot(place[0] - far[0], place[2] - far[2]) || 1, way = [(place[0] - far[0]) / level, (place[2] - far[2]) / level]
    // Its loose end begins so far back along the curve it hung in.
    const back = 1 - loose / long, deep = 4 * hangs(farNow, now, long, thing.top) * back * (1 - back)
    const start = was ? (was.short ? was.end : was.from) : [0, 1, 2].map((k) => farNow[k] + (now[k] - farNow[k]) * back - (k === 1 ? deep : 0)) as V3
    const up = was ? (was.short ? (was.tail[0][1] - was.end[1]) / (was.loose / CURL) : was.up) : (now[1] - start[1]) / (Math.hypot(now[0] - start[0], now[1] - start[1], now[2] - start[2]) || 1)
    const round = (2.4 + 3.4 * own) * (side < 0.5 ? -1 : 1), known = (p: V3) => floor(p[0], p[2]) > -Infinity
    let best: Torn | null = null, least = Infinity
    for (const more of ASIDE) for (const turned of [1, -1]) {
      if (least === 0) break
      const rest: V3 = [place[0], lying(place[0], place[2], thing.top), place[2]]
      let reaches = true
      // (How far it reaches is by how low it comes to lie, and that by where. One too short for the road reaches nowhere: it hangs.)
      for (let i = 0; i < 3; i++) {
        if (hangsOn) rest[1] = Math.max(rest[1], far[1] - left)
        const most = Math.sqrt(Math.max(0, left ** 2 - (far[1] - rest[1]) ** 2)), reach = Math.min(Math.max(0, level - loose * 0.5), most * (0.9 + 0.07 * own))
        const wide = Math.sqrt(most * most - reach * reach), aside = Math.max(-wide, Math.min(wide, (side - 0.5) * 34)) + more
        reaches = !more || Math.abs(aside) <= wide
        rest[0] = far[0] + way[0] * reach - way[1] * aside
        rest[2] = far[2] + way[1] * reach + way[0] * aside
        rest[1] = lying(rest[0], rest[2], thing.top)
      }
      if (!reaches) continue
      const short = hangsOn && rest[1] < far[1] - left
      if (short) rest[1] = far[1] - left
      const t: Torn = {
        thing, tie, key, from: [...start], rest, since: -Infinity, falls: Math.sqrt((2 * Math.max(1, start[1] - rest[1])) / FALL), thick, own,
        loose, round: round * turned, far: [...far], long: left, short, up, blind: !known(rest) || !known(far), had: clock, end: [...start], tail: [], arc: null,
      }
      drop(t)
      const n = buried(t, least)
      if (n < least) { best = t; least = n }
    }
    let t = best!
    t.since = was && !was.short ? was.since : seen || (was && clock - was.had < 2) ? clock : -Infinity
    if (was) { torn.delete(was.key); t = Object.assign(was, t, { arc: was.arc }) }
    torn.set(key, t)
    drop(t)
    if (!was && seen && body && ![...torn.values()].some((o) => o.thing === thing && o.arc)) {
      // The first to part is the live one: what burned between the lines burns at its end now, and goes down with it.
      for (const a of arcs) if (a.thing === thing) a.next = a.pops.length
      const tip = (): V3 => t.tail[CURL - 1]
      t.arc = arc(clock, thing, 3, tip, (n) => {
        const a = hash(thing.x, thing.z, 500 + n) * Math.PI * 2, wide = 2.5 + 5 * hash(thing.x, thing.z, 600 + n), end = tip(), low = lying(end[0], end[2], thing.top), up = end[1] - low
        const arm = at(body, tie), near = Math.hypot(arm[0] - end[0], arm[1] - end[1], arm[2] - end[2])
        if (up > 8) return near > 1.5 && near < 22 ? arm : [end[0] + Math.cos(a) * wide, end[1] - wide * 0.8, end[2] + Math.sin(a) * wide]
        return [end[0] + Math.cos(a) * wide, low - 0.2, end[2] + Math.sin(a) * wide]
      }, [-way[0] * 0.25, 0.35, -way[1] * 0.25], { lasts: 4, colour: ARC_GREEN, big: 1.2 })
    }
    return t
  }
  /**
   * Where a torn end is by now: it drops as anything does, drawn in by the line it hangs from, and its loose end curls up
   * as it goes, lies in a loop on the road, and hops while it is live.
   */
  const drop = (t: Torn): void => {
    const age = Math.min(clock - t.since, 60), s = Math.min(1, age / t.falls), ease = s * s * (3 - 2 * s), after = t.short ? 0 : Math.max(0, age - t.falls)
    const x = t.from[0] + (t.rest[0] - t.from[0]) * ease, z = t.from[2] + (t.rest[2] - t.from[2]) * ease, low = Math.max(lying(x, z, t.thing.top), t.short ? t.rest[1] : -Infinity)
    const y = s < 1 ? t.from[1] - 0.5 * FALL * age * age : low + Math.max(0, 16 * after - 0.5 * FALL * after * after)
    t.end = [x, Math.max(low, y), z]
    const hop = t.arc ? t.arc.glow * 5 * hash(t.thing.x, t.thing.z, 800 + t.arc.next) : 0
    // On from the line the way that comes to its end; wound round by the time it has landed, the more the nearer its tip.
    const wound = Math.min(1, age / (t.falls + SETTLES * 0.7)), turned = t.round * wound * Math.sqrt(wound), way = Math.atan2(z - t.far[2], x - t.far[0])
    const steep = (t.end[1] - t.far[1] + 4 * hangs(t.far, t.end, t.long, t.thing.top)) / Math.max(1, Math.hypot(x - t.far[0], z - t.far[2]))
    // (As it parts it still points to where it was tied.)
    const slope = t.up + (steep / Math.hypot(1, steep) - t.up) * Math.min(1, s * 5), flung = Math.sin(Math.PI * s) * 0.55, piece = t.loose / CURL
    const p: V3 = [...t.end]
    t.tail = Array.from({ length: CURL }, (_, k) => {
      const on = (k + 0.5) / CURL, heading = way + turned * on ** 1.3, rises = Math.max(-0.95, Math.min(0.95, slope * (t.short ? 1 : 1 - 0.5 * on * Math.min(1, s * 5)) + flung * on)), flat = Math.sqrt(1 - rises * rises)
      p[0] += Math.cos(heading) * flat * piece
      p[1] += rises * piece
      p[2] += Math.sin(heading) * flat * piece
      // Wire that was wound keeps a little of it: the loop does not lie flat all round.
      const lies = lying(p[0], p[2], t.thing.top) + 1.6 * t.own * Math.sin(Math.PI * on * 2) ** 2 * wound
      if ((s === 1 && !t.short) || p[1] < lies) p[1] = Math.max(lies, Math.min(p[1], lies + (t.end[1] - low)))
      return [p[0], p[1] + hop * on * on, p[2]] as V3
    })
  }
  /** How far under the ground any of a fallen thing would be drawn, its body being there (cells). */
  const under = (f: Fallen, pos: readonly number[], rot: readonly number[]): number => {
    const t = f.thing, q = times(rot, [0, t.turnY, 0, t.turnW]), foot = rotate(rot, f.foot)
    const tips: V3[] = t.what === LAMP ? [[15.9, 85, 1.4], [15.9, 85, -1.4], [0, t.high, 0]] : t.what === STOP ? [[0.5, 28, 3], [0.5, 28, -3]] : [[0, t.high, 0], insulator(t.high, 12), insulator(t.high, -12)]
    let deep = 0
    for (const p of [...tips, [0, 0.5, 0] as V3, [0, t.high / 2, 0] as V3]) {
      const o = rotate(q, p), x = pos[0] + foot[0] + o[0], y = pos[1] + foot[1] + o[1], z = pos[2] + foot[2] + o[2], d = floor(x, z) - y
      // (Far under it is a roof that it leans on, not the street.)
      if (d < 25) deep = Math.max(deep, d)
    }
    return deep
  }

  /** The cars there are, where each is drawn now (physics-bridge.ts says). */
  let cars: () => readonly Near[] = () => []
  /** How deep in a car any of a fallen thing would be, the two being there (cells). */
  const into = (f: Fallen, car: Near, carPos: readonly number[], carRot: readonly number[], pos: readonly number[], rot: readonly number[]): number => {
    if (Math.hypot(pos[0] - carPos[0], pos[1] - carPos[1], pos[2] - carPos[2]) > f.thing.high + 40) return 0
    const back = [-carRot[0], -carRot[1], -carRot[2], carRot[3]], foot = rotate(rot, f.foot), q = times(rot, [0, f.thing.turnY, 0, f.thing.turnW])
    const from = rotate(back, [pos[0] + foot[0] - carPos[0], pos[1] + foot[1] - carPos[1], pos[2] + foot[2] - carPos[2]]), turned = times(back, q)
    let deep = 0
    for (const p of skinOf(f.thing)) { const o = rotate(turned, p); deep = Math.max(deep, within(car.born, from[0] + o[0], from[1] + o[1], from[2] + o[2])) }
    return deep
  }
  /** Brings a pose that was drawn on (`onPos`, `onRot`) back towards one that is right, no further than it has to go. */
  const bring = (pos: readonly number[], rot: readonly number[], onPos: V3, onRot: Quat, fits: (p: readonly number[], q: readonly number[]) => boolean): boolean => {
    if (fits(onPos, onRot)) return false
    const side = rot[0] * onRot[0] + rot[1] * onRot[1] + rot[2] * onRot[2] + rot[3] * onRot[3] < 0 ? -1 : 1
    const part = (s: number): { p: V3; q: Quat } => {
      const q = rot.map((v, k) => v * side + (onRot[k] - v * side) * s), size = Math.hypot(...q) || 1
      return { p: [0, 1, 2].map((k) => pos[k] + (onPos[k] - pos[k]) * s) as V3, q: q.map((v) => v / size) as Quat }
    }
    let lo = 0, hi = 1
    for (let i = 0; i < 6; i++) { const s = (lo + hi) / 2, { p, q } = part(s); if (fits(p, q)) lo = s; else hi = s }
    const { p, q } = part(lo)
    for (let k = 0; k < 3; k++) onPos[k] = p[k]
    for (let k = 0; k < 4; k++) onRot[k] = q[k]
    return true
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
        if (known) { known.tile = tile; list.push(known); continue }
        t.tile = tile
        placed.set(key, t)
        list.push(t)
        if (t.what === POLE || t.what === STEEL_POLE) told++
      }
      tiles.set(tile, list)
      if (tiles.size > TILES) {
        const place = (name: string) => name.split('_').map(Number), [x, z] = place(tile)
        let far = '', most = -1
        for (const name of tiles.keys()) { const [a, b] = place(name), d = Math.max(Math.abs(a - x), Math.abs(b - z)); if (d > most) { most = d; far = name } }
        for (const t of tiles.get(far)!) if (!t.down) { placed.delete(keyOf(t.x, t.z)); unasked.delete(t) }
        tiles.delete(far)
        if (uploadedTiles.delete(far)) {
          const coords = parseTileCoords(far)
          if (coords) onUploadedCb(coords[0], coords[1], false)
        }
        forget(far)
      }
      plaques(list)
      revision++
      for (const t of list) unasked.add(t)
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
      piece.meshDrawn = !cellsOnly
      piece.unlit = true
      const low = piece.born.low, com = piece.born.com, thing = t
      const body: Fallen = {
        id: f.id, thing, piece, foot: [f.at[0] - low[0] - com[0], thing.top - low[1] - com[1], f.at[2] - low[2] - com[2]],
        from: clock, how: f.how, live, was: { pos: [0, 0, 0], rot: [0, 0, 0, 1], set: false }, headHit: !live, headY: Infinity, top: [0, 0, 0],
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
        // Its lines slap together up at the arm. Once one parts, that is what burns (`tear`); with none tied to it, its own gear does.
        const tied = strung.some((_, o) => o % 8 === 0 && (tiedTo(thing, strung, o) || tiedTo(thing, strung, o + 3)))
        arc(clock + 0.12, thing, 2, () => at(body, insulator(thing.high, 11)), (n) => at(body, insulator(thing.high, n & 1 ? 3.4 : 7.4)), [0, 0.05, 0], { lasts: tied ? 0.4 : 4, colour: ARC_GREEN, big: tied ? 0.5 : 1.2 }, tied ? 0.45 : 1)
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
      changed = true
      checkAt = Math.min(checkAt, clock)
    },
    /** There is nothing to draw their shapes with: what has fallen is seen as its cells, and so is what falls from here on. */
    asCells(): void {
      cellsOnly = true
      for (const f of fallen.values()) f.piece.meshDrawn = false
      onCellsOnlyCb()
    },
    get isCellsOnly(): boolean { return cellsOnly },
    /**
     * Called by `street-furniture-view.ts` right after uploading GPU instances so collision lockstep unlocks
     * ONLY tiles whose standing poles were actually uploaded without being clipped by `reach` or `MOST` (#1613).
     * When `truncatedTiles` is provided, tiles in `truncatedTiles` stay locked (or are re-locked if previously ready).
     */
    markUploaded(truncatedTiles?: ReadonlySet<string>, activeTiles?: ReadonlySet<string>): void {
      for (const tile of tiles.keys()) {
        const ready = (!truncatedTiles || !truncatedTiles.has(tile)) && (!activeTiles || activeTiles.has(tile) || (tiles.get(tile)?.length ?? 0) === 0)
        if (ready) {
          if (uploadedTiles.has(tile)) continue
          uploadedTiles.add(tile)
          const coords = parseTileCoords(tile)
          if (coords) onUploadedCb(coords[0], coords[1], true)
        } else if (uploadedTiles.delete(tile)) {
          const coords = parseTileCoords(tile)
          if (coords) onUploadedCb(coords[0], coords[1], false)
        }
      }
    },
    /** Whether the L0 tile containing world cell `(x, z)` has visually uploaded its street furniture to the GPU (#1613). */
    isTileUploaded(x: number, z: number, tileSize: number): boolean {
      if (cellsOnly) return true
      const tx = Math.floor(x / tileSize), tz = Math.floor(z / tileSize)
      return uploadedTiles.has(`${tx}_${tz}`)
    },
    /** Coordinates `[tx, tz]` of all currently GPU-uploaded furniture tiles (for mover rehire replay, #1613). */
    uploadedTileCoords(): [number, number][] {
      const out: [number, number][] = []
      for (const tile of uploadedTiles) {
        const coords = parseTileCoords(tile)
        if (coords) out.push(coords)
      }
      return out
    },
    set onUploaded(cb: (tx: number, tz: number, ready: boolean) => void) { onUploadedCb = cb },
    set onCellsOnly(cb: () => void) { onCellsOnlyCb = cb },
    /** The world is as it was made: everything stands, until its cells say otherwise. */
    clear(): void {
      torn.clear()
      loose = []
      for (const t of placed.values()) { t.down = false; t.downAt = -Infinity }
      this.bodiless()
    },
    /** Cells of the world changed: what stands is asked about again. */
    changed(): void {
      changed = true
      checkAt = Math.min(checkAt, clock + 0.1)
    },
    /**
     * Moves what arcs on by `dt` seconds of the world, and asks of the things near the eye whether they still stand.
     * `kind` is what the world's cell is made of, `held` whether this core knows the ground there, `ground` how high its surface is (not its top cell, which is under that by one).
     */
    step(dt: number, eye: readonly number[], kind: (x: number, y: number, z: number) => number, held: (x: number, z: number) => boolean, ground: (x: number, z: number) => number, crackle: Crackle | null): void {
      clock += dt
      floor = (x, z) => (held(Math.round(x), Math.round(z)) ? ground(x, z) : -Infinity)
      walls = (x, y, z) => { const of = held(Math.round(x), Math.round(z)) ? kind(Math.floor(x), Math.floor(y), Math.floor(z)) : 0; return of !== 0 && (of & 15) !== LEAVES }
      for (const [key, t] of torn) if (t.blind && floor(t.rest[0], t.rest[2]) > -Infinity && floor(t.far[0], t.far[2]) > -Infinity) { hush(key, t); stir++ }
      if (clock >= checkAt) {
        if (changed) for (const t of placed.values()) unasked.add(t)
        changed = false
        for (const t of unasked) {
          if (Math.abs(t.x - eye[0]) > 2200 || Math.abs(t.z - eye[2]) > 2200 || !held(t.x, t.z)) continue
          // (Something else built where it fell is not it, as the solver judges: bodies/knock.rs `tend_the_fallen`.)
          const is = kind(t.x, t.y + 10, t.z), stands = is !== 0 && (!t.down || (t.post ? is === t.post : (is & 15) === (t.what === POLE ? WOOD : STEEL)))
          if (stands && !t.down) t.post = is
          // The word that it fell may come before its cells have gone from this core.
          if (stands && t.down && clock - t.downAt < 2) continue
          unasked.delete(t)
          if (stands === t.down) {
            t.down = !stands
            if (stands) for (const [key, o] of torn) if (o.thing === t) hush(key, o)
            revision++
            stir++
          }
        }
        // (A maker lists a tile before this core has it, and the eye comes back to what changed while it was away.)
        checkAt = unasked.size ? clock + 0.5 : Infinity
      }
      // What a pop throws bounces on the ground under it, and SF's ground has a slope.
      const pop = (on: V3, away: V3, size: number, sparks: number, colour: V3, by: number, seed: number, born = clock): void => {
        const x = Math.round(on[0]), z = Math.round(on[2]), lean = (a: number, b: number) => Math.max(-0.35, Math.min(0.35, (a - b) / 24))
        const rise = held(x, z) ? [lean(ground(x + 12, z), ground(x - 12, z)), lean(ground(x, z + 12), ground(x, z - 12))] : [0, 0]
        pops.push({ on: [on[0], on[1], on[2]], away, born, size, sparks, seed, ground: [Math.min(road(on[0], on[2], by), on[1] - 0.4), rise[0], rise[1]], colour })
      }
      pops = pops.filter((p) => clock - p.born < OUT)
      for (const a of arcs) {
        a.glow *= Math.exp(-dt / FLASH)
        a.ember *= Math.exp(-dt / EMBER)
        const since = clock - a.from
        while (a.next < a.pops.length && since >= a.pops[a.next].at) {
          // When it was, and not when this frame came to it: one long frame would throw the sparks of many at once.
          const p = a.pops[a.next], on = a.on(), late = since - p.at
          // (Its flash is whole in the first picture that has it: at ten frames a second most would fall between two.)
          a.glow = Math.max(a.glow, p.size * Math.exp(-Math.max(0, late - dt) / FLASH))
          a.ember = Math.min(1, a.ember + (p.sparks / 130) * Math.exp(-late / EMBER))
          a.next++
          if (a.mute) { a.glow = a.ember = 0; continue }
          if (Math.hypot(on[0] - eye[0], on[2] - eye[2]) > SEEN) continue
          pop(on, a.away, p.size, p.sparks, a.colour, a.thing.top, hash(a.thing.x, a.thing.z, 300 + a.next), a.from + p.at)
          if (crackle && (p.size > 0.2 || a.next % 4 === 0)) crackle(on, p.size, 'arc')
        }
      }
      arcs = arcs.filter((a) => a.next < a.pops.length || a.glow > 0.01 || a.ember > 0.02)
      for (const t of loose) {
        if (t.arc && !arcs.includes(t.arc)) t.arc = null
        const was = t.end, tip = t.tail[CURL - 1]
        drop(t)
        if ([0, 1, 2].some((k) => Math.abs(t.end[k] - was[k]) > 0.02 || Math.abs(t.tail[CURL - 1][k] - tip[k]) > 0.02)) stir++
      }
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
          pop(head, [0, 0.6, 0], 0.45, 46, [1, 0.8, 0.5], f.thing.top, hash(f.thing.x, f.thing.z, 400))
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
        const p = a.on(), dark = 0.08 + 0.92 * night, flash = a.glow * a.glow * 46 * dark, warm = a.ember * 4.5 * dark, up = p[1] > road(p[0], p[2], a.thing.top) + 20 ? -2 : 8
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
      for (const a of arcs) {
        if (a.glow <= 0.06) continue
        const on = a.on()
        put(on, a.to(a.next), a.glow, hash(a.thing.x, a.thing.z, 2000 + Math.floor(clock * 38)), a.colour, Math.min(road(on[0], on[2], a.thing.top), on[1] - 0.5))
      }
    },
    /**
     * The overhead lines (`tieWires`, eight numbers a span) as they hang once poles are down: an end that was tied to
     * one goes with it a little way, and then its tie lets go. It falls to the road, the line lies from the far pole to
     * there with its last few metres in a loop, and a short end hangs on at the insulator. The same list when no pole is down.
     */
    slack(spans: readonly number[]): readonly number[] {
      const poles: { thing: Thing; body: Fallen | undefined }[] = []
      for (const thing of placed.values()) if (thing.down && (thing.what === POLE || thing.what === STEEL_POLE)) poles.push({ thing, body: [...fallen.values()].find((f) => f.thing === thing) })
      hung = strung = spans
      loose = []
      if (!poles.length) return spans
      const out = spans.slice(), ends = new Set<Torn>()
      const place = (o: number): V3 => [spans[o], spans[o + 1], spans[o + 2]]
      for (let o = 0; o + 8 <= spans.length; o += 8) {
        const whole = Math.hypot(out[o] - out[o + 3], out[o + 1] - out[o + 4], out[o + 2] - out[o + 5]), full = whole + (8 * out[o + 6] ** 2) / (3 * Math.max(1, whole))
        const two = [0, 3].map((end): Off | null => {
          const pole = poles.find(({ thing }) => tiedTo(thing, spans, o + end))
          if (!pole) return null
          const { thing, body } = pole, on = place(o + end), tie = rotate([0, -thing.turnY, 0, thing.turnW], [on[0] - thing.x, on[1] - thing.top, on[2] - thing.z])
          return { thing, body, key: [...on, ...place(o + 3 - end)].map(Math.round).join(), place: on, tie, now: body ? at(body, tie) : on, own: hash(Math.round(on[0] * 8), Math.round(on[2] * 8), o % 64 + end) }
        })
        if (!two[0] && !two[1]) continue
        // Which of its two ends has parted: its pole went too far with it, or is not there at all.
        const off = two.map((e, k) => {
          if (!e || torn.has(e.key)) return !!e
          const other = two[1 - k], far = (other && torn.get(other.key)?.end) ?? place(o + 3 - 3 * k), { now, body, thing, own } = e
          const pulled = Math.hypot(now[0] - e.place[0], now[1] - e.place[1], now[2] - e.place[2]), gap = Math.hypot(now[0] - far[0], now[1] - far[1], now[2] - far[2])
          return !(body?.live && pulled < GIVES + MORE * own && gap <= full * 1.03 && now[1] > lying(now[0], now[2], thing.top) + 1)
        })
        let by = 0, long = full
        // (The end that came down first is laid first: the other lies by where it does.)
        const first = two[1] && torn.has(two[1].key) && !(two[0] && torn.has(two[0].key)) ? [1, 0] : [0, 1]
        for (const k of first) {
          const e = two[k], other = two[1 - k], end = o + 3 * k
          if (!e) continue
          by = e.thing.top
          if (!off[k]) { for (let a = 0; a < 3; a++) out[end + a] = e.now[a]; continue }
          let t = torn.get(e.key)
          if (!t || (t.short && other && off[1 - k])) {
            const on = place(o + 3 - 3 * k), there = other && off[1 - k] ? torn.get(other.key) : undefined, down = !!other && off[1 - k]
            const far: V3 = there && !there.short ? there.rest : down ? [on[0], lying(on[0], on[2], other.thing.top), on[2]] : on
            // (Its neighbour's tile came, say, and it is strung to another place there: the same end of it, all the same.)
            const alike = (b: Torn) => b.thing === e.thing && !ends.has(b) && clock - b.had < 2 && Math.hypot(b.tie[0] - e.tie[0], b.tie[1] - e.tie[1], b.tie[2] - e.tie[2]) < 3
              && (b.far[0] - e.place[0]) * (on[0] - e.place[0]) + (b.far[2] - e.place[2]) * (on[2] - e.place[2]) > 0
            const was = t ?? [...torn.values()].find(alike)
            t = tear(e, far, [out[o + 3 - 3 * k], out[o + 4 - 3 * k], out[o + 5 - 3 * k]], there ? full - there.loose : full, spans[o + 7], !down, was)
          }
          ends.add(t)
          for (let a = 0; a < 3; a++) out[end + a] = t.end[a]
          long -= t.loose
        }
        lay(out, o, hangs([out[o], out[o + 1], out[o + 2]], [out[o + 3], out[o + 4], out[o + 5]], long, by), by)
      }
      // A line that is strung otherwise now or not at all has no end that lies about. It may be back in a moment, and goes on then.
      for (const [key, t] of torn) {
        if (t.arc) t.arc.mute = !ends.has(t)
        if (ends.has(t)) t.had = clock
        else if (clock - t.had > 2) hush(key, t)
      }
      loose = [...ends]
      for (const t of loose) {
        for (let k = 0, at = t.end; k < CURL; at = t.tail[k++]) out.push(...at, ...t.tail[k], 0, t.thick)
        const body = poles.find((p) => p.thing === t.thing)?.body
        if (!body) continue
        // What stayed at the insulator: a short end that hangs, and lies once the arm does.
        const a = at(body, t.tie), long = 5 + 9 * t.own, down = Math.max(0, Math.min(long * 0.96, a[1] - lying(a[0], a[2], t.thing.top))), out2 = Math.sqrt(long * long - down * down), way = Math.atan2(t.rest[2] - t.from[2], t.rest[0] - t.from[0])
        const x = a[0] + Math.cos(way) * out2, z = a[2] + Math.sin(way) * out2
        out.push(a[0], a[1], a[2], x, Math.max(a[1] - down, Math.min(a[1], lying(x, z, t.thing.top))), z, 0, t.thick)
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
    get known() { return tiles.size > 0 },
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
    /** How far under the ground any of it is drawn now (cells). */
    under: (f: Fallen): number => { const tip = at(f, [0, f.thing.blades?.length ? PLATES_TOP : 0.5, 0]); return Math.max(under(f, f.piece.pos, f.piece.rot), Math.min(25, floor(tip[0], tip[2]) - tip[1])) },
    /** Who says which cars there are. */
    among(say: () => readonly Near[]): void { cars = say },
    /** How deep in a car any of it is drawn now (cells). */
    within: (f: Fallen): number => cars().reduce((deep, c) => Math.max(deep, into(f, c, c.onPos, c.onRot, f.piece.pos, f.piece.rot)), 0),
    /** How deep in a car a place in the world is (cells): where a post stands, for the checks. */
    inCar: (at: readonly number[]): number => cars().reduce((deep, c) => {
      const p = rotate([-c.onRot[0], -c.onRot[1], -c.onRot[2], c.onRot[3]], [at[0] - c.onPos[0], at[1] - c.onPos[1], at[2] - c.onPos[2]])
      return Math.max(deep, within(c.born, p[0], p[1], p[2]))
    }, 0),
    /**
     * A falling thing is drawn on from its last step to the time of the frame (physics-bridge.ts `drawAhead`), and a step
     * before it lands that is through the pavement, or through the roof of the car it lands on, which is drawn on by
     * its own way. This brings the drawn pose back to where it meets them, if it is past.
     */
    meet(piece: Piece, pos: readonly number[], rot: readonly number[], onPos: V3, onRot: Quat, near: readonly Near[] = cars()): void {
      let f: Fallen | undefined
      for (const o of fallen.values()) if (o.piece === piece) f = o
      if (!f) return
      const it = f, may = Math.max(0.3, under(it, pos, rot))
      bring(pos, rot, onPos, onRot, (p, q) => under(it, p, q) <= may)
      // (What one car put right the next, or the street, may have undone: each is asked again, once.)
      for (let round = 0, moved = true; round < 2 && moved; round++) {
        moved = false
        for (const c of near) {
          // Where it would be had it gone on with the car: as the solver left the two, which is as deep as they may be.
          const deep = Math.max(0.3, into(it, c, c.pos, c.rot, pos, rot)), turn = times(c.onRot, [-c.rot[0], -c.rot[1], -c.rot[2], c.rot[3]])
          const o = rotate(turn, [pos[0] - c.pos[0], pos[1] - c.pos[1], pos[2] - c.pos[2]])
          if (bring([c.onPos[0] + o[0], c.onPos[1] + o[1], c.onPos[2] + o[2]], times(turn, rot), onPos, onRot, (p, q) => into(it, c, c.onPos, c.onRot, p, q) <= deep + 0.01)) moved = true
        }
        // Straight up out of the street: that is the last word, for a car hides what is in it and the street does not.
        if (moved) onPos[1] += Math.max(0, under(it, onPos, onRot) - may)
      }
    },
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

/** How long what draws it is waited for, ms: longer than its compile takes, shorter than the boot's cover stays (boot-gate.ts). */
const PATIENCE = 25_000

/**
 * Opens what draws it, and what draws its sparks once that is there. One that fails, or that has not come within
 * `patience`, is given up: `cells` has the makers put the things' cells back in the picture, for they are as solid
 * unseen. That is for good, as a world keeps its cells once it has them, so no second one is asked for (#1461): it
 * would only wait for the same compile slots, behind the first. Answered once the things are seen one way or the
 * other; nothing waits for the sparks.
 */
export async function openFurniture(o: { view: () => Promise<FurnitureView>; sparks: () => Promise<SparksView>; cells: () => void; lost: () => boolean; patience?: number }, of: Furniture = furniture): Promise<void> {
  if (o.lost()) return
  const began = performance.now()
  let late: ReturnType<typeof setTimeout> | undefined, why: unknown = 'no answer'
  try {
    const coming = o.view()
    const view = await Promise.race([coming, new Promise<null>((done) => { late = setTimeout(done, o.patience ?? PATIENCE, null) })])
    if (view) {
      if (o.lost()) { view.destroy(); return }
      setFurnitureView(view)
      void o.sparks().then((sparks) => {
        if (drawn === view && !o.lost()) setFurnitureView(view, sparks)
        else sparks.destroy()
      }, (e: unknown) => { console.error('street sparks failed to open:', e) })
      return
    }
    // (One that comes after all keeps none of the GPU's memory.)
    void coming.then((after) => after.destroy(), () => {})
  } catch (e) {
    why = e
  } finally { clearTimeout(late) }
  if (o.lost()) return
  // A warning and not an error: the street is whole again, in cells.
  console.warn(`street furniture is drawn as cells: no renderer after ${((performance.now() - began) / 1000).toFixed(1)} s:`, why)
  of.asCells()
  o.cells()
}
