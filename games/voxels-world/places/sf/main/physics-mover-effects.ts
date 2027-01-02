// Mover answer presentation & collision helpers extracted from `physics-bridge.ts` (#1883):
// invisible-hit audit, fast projectile-vs-street-car collision, settled/dust particle bursts, and GPU piece rebinding.
import { FURNITURE_ON } from '../../../../../engine/page/bay.ts'
import type { Crumbs } from '../../../../../engine/page/crumbs.ts'
import { HERO_SOOT } from '../../../../../engine/page/hero-constants.ts'
import { fallenTrees } from '../../../../../engine/page/fallen-trees.ts'
import { fallenFittings } from '../../../../../engine/page/fitting-wire.ts'
import type { Link } from '../../../../../engine/page/link.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import type { Went } from '../../../../../engine/page/main/types.ts'
import type { Ask } from '../../../../../engine/page/mover.ts'
import type { Piece, Pieces } from '../../../../../engine/page/pieces.ts'
import type { Puffs } from '../../../../../engine/page/puffs.ts'
import type { Recorder } from '../../../../../engine/page/recorder.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { furniture } from '../../../../../engine/page/street-furniture.ts'
import type { Struck, Told } from '../../../../../engine/page/told.ts'
import type { PoliceFeature } from '../features/police.ts'
import type { StrikePort } from './local-strike.ts'
import type { FellStats, MoverBridgeDeps, MoverProxy, V3 } from './physics-bridge-contract.ts'

/** Logs collisions against un-uploaded street furniture tiles or L0 sectors (#1613). Returns newly recorded hit count. */
export function auditInvisibleHits(
  told: Told,
  world: MoverBridgeDeps['world'],
  rideId: number,
  meId: number,
  tileSize: number,
  telemetry: Pick<Recorder, 'recordInvisibleHit'> | null,
): number {
  let count = 0
  for (const s of told.struck) {
    if (s.b !== 0 || s.speed < 15) continue
    if (s.a !== rideId && s.a !== meId) continue
    if ((s.flags & 4) !== 0 && FURNITURE_ON && !furniture.isTileUploaded(s.at[0], s.at[2], tileSize)) {
      count++
      const tx = Math.floor(s.at[0] / tileSize), tz = Math.floor(s.at[2] / tileSize)
      telemetry?.recordInvisibleHit(s.at, { kind: 'pole', speed: s.speed, tile: `${tx}_${tz}` })
    } else if (!world.isSectorReady(0, s.at[0], s.at[1], s.at[2])) {
      count++
      telemetry?.recordInvisibleHit(s.at, { kind: 'sector', speed: s.speed })
    } else if (
      world.isPredictedOpening(Math.floor(s.at[0]), Math.floor(s.at[1]), Math.floor(s.at[2]), s.kindB || 8)
      || world.isPredictedOpening(Math.round(s.at[0]), Math.round(s.at[1]), Math.round(s.at[2]), s.kindB || 8)
    ) {
      count++
      telemetry?.recordInvisibleHit(s.at, { kind: 'predicted_opening', speed: s.speed })
    }
  }
  if (FURNITURE_ON) {
    for (const f of told.felled) {
      if (!fallenFittings.owns(f) && !fallenTrees.owns(f) && !furniture.isTileUploaded(f.at[0], f.at[2], tileSize)) {
        count++
        const tx = Math.floor(f.at[0] / tileSize), tz = Math.floor(f.at[2] / tileSize)
        telemetry?.recordInvisibleHit(f.at, { kind: 'pole', tile: `${tx}_${tz}` })
      }
    }
  }
  return count
}

/** Per-instance fast projectile-vs-street-car raycast collider with zero module-level mutable scratch. */
export function createBallCarCollider() {
  const livingIdsScratch = new Set<number>()
  const ballCarHits = new WeakMap<Piece, Map<number, number>>()
  return (
    moving: Map<number, Piece>,
    went: WeakMap<Piece, Went>,
    stepped: number,
    stepDt: number,
    nowMs: number,
    aliveThings: readonly Thing[],
    streetLife: Pick<Street, 'raycast' | 'hitCar'>,
    policeFeat: Pick<PoliceFeature, 'onVehicleHit'> | null,
    debris: Crumbs,
    smoke: Puffs,
    far: Link | null,
    mover: MoverProxy,
  ): void => {
    const minStepSq = (150 * stepDt) ** 2
    livingIdsScratch.clear()
    for (let i = 0; i < aliveThings.length; i++) livingIdsScratch.add(aliveThings[i].id)
    for (const [id, piece] of moving) {
      if (piece.born.cells > 512 || livingIdsScratch.has(id)) continue
      const motion = went.get(piece)
      if (!motion?.hasFrom || motion.step !== stepped) continue
      const dx = motion.toPos[0] - motion.fromPos[0]
      const dy = motion.toPos[1] - motion.fromPos[1]
      const dz = motion.toPos[2] - motion.fromPos[2]
      const distSq = dx * dx + dy * dy + dz * dz
      if (distSq <= minStepSq || distSq >= 60 * 60) continue
      const dist = Math.sqrt(distSq)
      const dir: V3 = [dx / dist, dy / dist, dz / dist]
      const ballR = Math.max(2, Math.min(6, piece.born.size[0] * (piece.cell || 1) * 0.5))
      const carHit = streetLife.raycast(motion.fromPos, dir, dist + ballR)
      if (!carHit) continue
      let hitMap = ballCarHits.get(piece)
      if (!hitMap) ballCarHits.set(piece, hitMap = new Map())
      if (nowMs - (hitMap.get(carHit.id) ?? -9999) < 350) continue
      hitMap.set(carHit.id, nowMs)
      streetLife.hitCar(carHit.id, carHit.pos, dir, 'cannon', carHit.normal)
      policeFeat?.onVehicleHit(carHit.id, carHit.emergency === 'police', 'cannon', carHit.pos)
      debris.spark(carHit.pos, 14, { dir: carHit.normal, speed: 95, spread: 0.65, lasts: 0.4, size: 0.16 })
      smoke.paint(carHit.pos, [carHit.normal[0] * 14, carHit.normal[1] * 14 + 5, carHit.normal[2] * 14], [0.48, 0.46, 0.44], true)
      const vn = dir[0] * carHit.normal[0] + dir[1] * carHit.normal[1] + dir[2] * carHit.normal[2]
      if (vn < 0 && !far) {
        const speed = dist / stepDt
        const bounceSpeed = Math.min(220, speed * 0.45)
        const rx = dir[0] - 2 * vn * carHit.normal[0]
        const ry = dir[1] - 2 * vn * carHit.normal[1]
        const rz = dir[2] - 2 * vn * carHit.normal[2]
        const bouncePos: V3 = [
          carHit.pos[0] + carHit.normal[0] * (ballR + 0.5),
          carHit.pos[1] + carHit.normal[1] * (ballR + 0.5),
          carHit.pos[2] + carHit.normal[2] * (ballR + 0.5),
        ]
        const bounceVel: V3 = [rx * bounceSpeed, ry * bounceSpeed + 18, rz * bounceSpeed]
        piece.pos = bouncePos
        motion.hasFrom = false
        motion.toPos[0] = bouncePos[0]; motion.toPos[1] = bouncePos[1]; motion.toPos[2] = bouncePos[2]
        mover.postMessage({ pose: { id, pos: bouncePos, rot: [piece.rot[0], piece.rot[1], piece.rot[2], piece.rot[3]], vel: bounceVel, spin: [0, 0, 0] } } satisfies Ask)
      }
    }
  }
}

/** Moves settled `told.gone` pieces to `lying` and emits landing dust & rubble crumbs. */
export function emitSettledPieceEffects(
  gone: Told['gone'],
  moving: Map<number, Piece>,
  lying: { piece: Piece; shown: number }[],
  hue: (kind: number) => Float32Array,
  smoke: Puffs,
  debris: Crumbs,
): void {
  for (const { id } of gone) {
    const piece = moving.get(id)
    if (!piece) continue
    furniture.gone(id)
    fallenTrees.gone(id)
    moving.delete(id)
    lying.push({ piece, shown: 0 })
    // Dust of what it is made of, where it came to rest.
    const c = hue(piece.born.faces[1] >> 16), size = piece.born.size
    // Paler than the stuff itself, and as the screen shows it.
    if (piece.born.cells > 20) {
      smoke.dust(piece.pos, (size[0] + size[2]) / 4, Math.min(8, 2 + Math.round(piece.born.cells / 120)), [0.35 + 0.5 * c[0] ** 0.45, 0.35 + 0.5 * c[1] ** 0.45, 0.35 + 0.5 * c[2] ** 0.45])
      // And small bits of it, scattered round where it lies. They are for the eye only, and lie for most of a minute.
      debris.burst(piece.pos, (size[0] + size[2]) / 4, Math.min(10, 1 + Math.round(piece.born.cells / 70)), [c[0], c[1], c[2]], 0.9, 40, 0.45)
    }
  }
}

/** At most this many puffs and crumbs for all that powered runners broke in one answer of the mover (#2969). */
export const IMPACT_PUFFS = 120, IMPACT_CRUMBS = 720
/**
 * A wall may be told of more than once: again as the runner comes on through it, and its plaster and the boards behind it each
 * by themselves. For so many seconds what one runner breaks within so many cells on, and to the side, of where a wall was told
 * is that wall. (Shorter on than a passage is wide, so the next wall of one is its own; the sound has the same seconds and
 * cells to the side, `BREAK_QUIET` and `BREAK_NEAR` in `engine/page/sound/world.ts`.) The same stuff of it makes no dust
 * again, and all of it together at most `WALL_PUFFS`.
 */
const SAME_WALL = { seconds: 0.22, on: 6, aside: 12 }, WALL_PUFFS = 150
/** How far over their soles the middle of someone on foot is, and how hard the heaviest wall on the line pushed back. */
const MIDDLE = 10, HARDEST = 1800
/** How far over their soles their head ends: no hole they ran through is lower, nor its dust across the middle of it. */
const OVERHEAD = 20
/** How far before the middle of a runner the thing they break is. */
const AHEAD = 3
/** Pushed back less than this, it was a table and not a wall. */
const SLIGHT = 250

/** What someone on foot ran through: `out` the way they went, the hole from `near` to `far` along it, `half` to each side and `tall`; its crumbs part at `mid`. */
interface Hit { who: number; at: Struck['at']; out: V3; push: number; kind: number; near: number; far: number; half: number; tall: number; mid: number }

/** How far `p` is from where they met the wall: along their run, and to the side of it. */
const offHit = (h: Pick<Hit, 'at' | 'out'>, p: readonly number[]): [number, number] => {
  const x = p[0] - h.at[0], z = p[2] - h.at[2]
  return [x * h.out[0] + z * h.out[2], x * -h.out[2] + z * h.out[0]]
}

/** The breaks by powered runners among `struck`, hardest first, and which of them each row of `dust` is of. A car's are not theirs. */
function runnerHits(struck: readonly Struck[], dust: Told['dust']): { hits: Hit[]; of: (Hit | undefined)[] } {
  const hits: Hit[] = []
  for (const s of struck) {
    const level = Math.hypot(s.way[0], s.way[2])
    // (1: living, 4: it broke, 8: on foot.)
    if (s.b !== 0 || (s.flags & 13) !== 13 || !(level > 0.5) || !(s.push > 0)) continue
    hits.push({ who: s.a, at: s.at, out: [-s.way[0] / level, 0, -s.way[2] / level], push: s.push, kind: s.kindB, near: 1, far: 3, half: 3, tall: OVERHEAD, mid: 0 })
  }
  hits.sort((a, b) => b.push - a.push)
  // (Of two breaks the nearer: what they meet stands `AHEAD` of the middle of them.)
  const of = dust.map((d) => {
    let best: Hit | undefined, least = Infinity
    for (const h of hits) {
      const [along, side] = offHit(h, d.at), up = d.at[1] - h.at[1], far = Math.hypot(along - AHEAD, side)
      if (along > -4 && along < 14 && Math.abs(side) < 16 && up > -14 && up < 26 && far < least) { best = h; least = far }
    }
    return best
  })
  const ends = new Map<Hit, [number, number]>()
  dust.forEach((d, i) => {
    const h = of[i]
    if (!h) return
    const [along, side] = offHit(h, d.at)
    h.far = Math.max(h.far, Math.min(8, along))
    // (A row is the middle of what went, and the edge over it breaks off a little higher.)
    h.tall = Math.max(h.tall, Math.min(24, d.at[1] - h.at[1] + MIDDLE + 3.5))
    const e = ends.get(h)
    ends.set(h, e ? [Math.min(e[0], side), Math.max(e[1], side)] : [side, side])
    // (How wide it is at its foot: what is torn off over their head does not move the dust on the floor.)
    if (d.at[1] < h.at[1]) h.half = Math.max(h.half, Math.min(12, Math.abs(side)))
  })
  for (const [h, [from, to]] of ends) h.mid = (from + to) / 2
  return { hits, of }
}

/** One puff to one side of a break: how far to the side, on and up it starts, how fast it goes to the side, on and up, the rest as `Puffs.roll` has it, and how pale it is: 0 the wall's shade, 1 as the wall is, over that whiter. */
interface Jet { side: number; along: number; up: number; aside: number; on: number; rise: number; size: number; grow: number; life: number; cover: number; ahead: number; drag: number; pale: number }

/** How many puffs follow one another along one jet, and how many jets a wall has to each side. */
const LONG = 3, JETS = 20
/** How much narrower a hole is at its top than at its foot. */
const NARROWER = 2.8
/** The share of the jets that go on into the room with the runner: one in so many. */
const INWARD = 5

/** Of a wall's place and a few numbers, one from 0 to 1 that is the same each time: a break makes the dust it makes, whatever else broke in the answer. */
const chance = (h: Hit, n: number): number => { const x = Math.sin(n * 127.1 + Math.floor(h.at[0]) * 3.7 + Math.floor(h.at[2]) * 1.3) * 43758.5453; return x - Math.floor(x) }

/**
 * The `n`th puff of one break to the side `s` (-1 or 1), or null when it has no more. Small soft jets burst out of the torn
 * edge all round, sides, foot and top, and towards the eye: thrown hard and soon held by the air, so that the cloud is thickest
 * at the edge and ends in a fringe. None has an outline of its own: `cover` stays under 1, and it is their lying over one
 * another that makes one cloud of them. The places along the edge are spread by the golden ratio, so the first few jets lie all
 * round it as well as all of them do, when several breaks share what there may be. Some go on into the room, for the eye to see
 * as it comes through; from half a second on only a haze on the floor is left.
 */
function jetOf(h: Hit, n: number, s: number): Jet | null {
  const mat = h.kind & 15, wood = mat === 10, k = Math.sqrt(Math.min(1, h.push / HARDEST)) * (wood ? 0.85 : 1)
  if (mat === 11) return null
  if (h.push < SLIGHT) return n ? null : { side: h.half + 0.5, along: h.far, up: 5, aside: 16, on: 8, rise: 0, size: 1.3, grow: 4, life: 0.42, cover: 0.34, ahead: 0, drag: 4.5, pale: 0 }
  // What hangs over the floor when the rest has gone.
  if (!wood && n-- === 0) return { side: h.half + 5, along: h.far + 3, up: 2, aside: 40, on: 60, rise: 0, size: 5, grow: 6, life: 1.25, cover: 0.34, ahead: 0, drag: 4.5, pale: 0 }
  const jet = Math.floor(n / LONG), part = n % LONG
  if (jet >= (wood ? JETS / 4 : JETS)) return null
  const any = (i: number) => chance(h, (jet * 16 + i) * 2 + (s > 0 ? 1 : 0)), own = (i: number) => chance(h, 2000 + (n * 8 + i) * 2 + (s > 0 ? 1 : 0))
  // (Where the torn sides stand: of a narrow hole only the middles of what went are told.)
  const edge = Math.max(5.5, h.half), top = edge - NARROWER, round = ((jet - Math.floor(jet / INWARD)) * 0.618034 + (s > 0 ? 0.37 : 0.04)) % 1 * (h.tall + top)
  const over = Math.max(0, round - h.tall), up = Math.min(h.tall, round), side = over ? top - over : edge - NARROWER * (up / h.tall) ** 2
  // Out of the edge: to the side from the sides, up from the top, and between at the corner.
  const lean = Math.min(1, Math.max(0, (up - h.tall + 7) / 7)) * (over ? 1 : 0.6) * 1.4 + (any(1) - 0.5) * 0.9, far = (part + 0.1 + 0.9 * own(0)) / LONG
  if (jet % INWARD === INWARD - 1) return {
    side: edge + 2.4 * own(1), along: h.far + 2 * own(5), up: 3 + 11 * any(2) + 4 * own(6), aside: 14 + 12 * any(3), on: 30 + 40 * far, rise: 2 + 4 * own(2),
    size: 2.4 + 0.7 * own(3), grow: 3, life: 0.55 + 0.1 * own(4), cover: 0.8, ahead: 0.08, drag: 4.5, pale: 1.5,
  }
  const fast = (34 + 28 * any(4)) * (0.35 + 0.65 * k) * far
  return {
    side: side - 0.1 + 1.4 * own(1), along: h.near - 1.2 - 0.8 * own(5), up: up + 0.8 * own(2), aside: fast * Math.cos(lean), on: -fast * (0.08 + 0.25 * any(5)), rise: fast * Math.sin(lean) + 2,
    size: (2.08 - 0.34 * far) * (0.8 + 0.4 * own(3)) * (0.9 + 0.1 * k), grow: 0.3, life: 0.44 - 0.18 * far + 0.12 * own(4), cover: (0.9 - 0.35 * far) * (wood ? 0.6 : 1), ahead: 0.08, drag: 9, pale: 2.8 - 2.2 * far - 0.6 * (1 - up / h.tall) + 0.4 * (own(6) - 0.5),
  }
}

/** A wall lately broken: by whom, where, when (on the smoke's clock), which stuff of it made its dust, and how many puffs. */
interface Broken { who: number; at: Struck['at']; out: V3; t: number; stuff: number; puffs: number }
/** Those of each pool of smoke, as long as they count. */
const lately = new WeakMap<Puffs, Broken[]>()

/** Of `hits` those that make dust, each with the wall it is of: not the same stuff of a wall that an answer before this one told of. */
function newDust(smoke: Puffs, hits: readonly Hit[]): { h: Hit; wall: Broken }[] {
  const now = smoke.clock, walls = (lately.get(smoke) ?? []).filter((w) => now >= w.t && now - w.t < SAME_WALL.seconds)
  const told = walls.length, fresh: { h: Hit; wall: Broken }[] = []
  // (What gives as easily as a table may stand before a wall of the same stuff, and does not take its dust away.)
  const bit = (h: Hit) => 1 << ((h.kind & 15) + (h.push < SLIGHT ? 16 : 0))
  for (const h of hits) {
    const k = walls.findIndex((w) => {
      // (Round a corner is another wall.)
      if (w.who !== h.who || w.out[0] * h.out[0] + w.out[2] * h.out[2] < 0.5 || Math.abs(h.at[1] - w.at[1]) > SAME_WALL.aside) return false
      const [on, aside] = offHit(w, h.at)
      return Math.abs(on) <= SAME_WALL.on && Math.abs(aside) <= SAME_WALL.aside
    })
    const wall = walls[k] ?? { who: h.who, at: [...h.at], out: h.out, t: now, stuff: 0, puffs: 0 }
    if (k < 0) walls.push(wall)
    else if (k < told && wall.stuff & (bit(h) | 1 << (h.kind & 15))) continue
    fresh.push({ h, wall })
  }
  // (Breaks of one answer all make dust, whatever they are of: they share what an answer may have.)
  for (const { h, wall } of fresh) wall.stuff |= bit(h)
  lately.set(smoke, walls)
  return fresh
}

/** Rolls the dust of all of `hits`: a pair of each in turn, one to each side, so that they share what there may be of it. */
function rollImpactDust(smoke: Puffs, hits: readonly Hit[], hue: (kind: number) => Float32Array): void {
  if (!hits.length) return
  const fresh = newDust(smoke, hits)
  for (let n = 0, room = IMPACT_PUFFS, more = true; more; n++) {
    more = false
    for (const { h, wall } of fresh) for (const s of [-1, 1]) {
      const j = jetOf(h, n, s)
      if (!j) break
      if (s < 0 && room < 2) return
      if (s < 0 && wall.puffs > WALL_PUFFS - 2) break
      room--
      wall.puffs++
      more = true
      const [ox, , oz] = h.out, c = hue(h.kind)
      // (Pale: a little paler than the stuff itself, as where a piece comes to rest. Shade: mortar and lath, a good deal darker
      // than the face, as in the sun dust of a pale wall's own colour is not seen before it.)
      const shade: V3 = (h.kind & 15) === 10 ? [0.45 + 0.45 * c[0], 0.42 + 0.45 * c[1], 0.36 + 0.45 * c[2]]
        : [0.27 + 0.3 * Math.sqrt(c[0]), 0.25 + 0.28 * Math.sqrt(c[1]), 0.22 + 0.26 * Math.sqrt(c[2])]
      smoke.roll([h.at[0] + ox * j.along - oz * j.side * s, h.at[1] - MIDDLE + j.up, h.at[2] + oz * j.along + ox * j.side * s],
        [ox * j.on - oz * j.aside * s, j.rise, oz * j.on + ox * j.aside * s],
        shade.map((v, i) => Math.min(1, v + ([0.36, 0.35, 0.32][i] + 0.5 * c[i] ** 0.45 - v) * j.pale)) as V3, j.size, j.grow, j.life, j.cover, j.ahead, j.drag)
    }
  }
}

/** What of a wall is thrown on with the runner: masonry, plaster, wood and glass. Metal keeps its own chips and sparks. */
const IMPACT_STUFF: ReadonlySet<number> = new Set([2, 6, 7, 8, 9, 10, 11])
const NO_HITS: ReturnType<typeof runnerHits> = { hits: [], of: [] }

/** How many crumbs `Crumbs.dust` throws for so much of a wall. */
const dustThrows = (amount: number): number => [0.2, 0.3, 0.45, 0.35, 0.3].reduce((n, part) => n + Math.round(Math.min(72, amount * 3) * part), 0)
/** How many crumbs a row of dust throws by itself. */
const crumbsOf = (mat: number, amount: number): number =>
  mat === 10 ? Math.min(32, Math.max(6, amount * 3)) : mat === 11 ? Math.min(48, Math.max(10, amount * 3)) : dustThrows(Math.max(3, amount))

/**
 * The crumbs of a row of `h`, of which it is `n`'s turn: half of them as ever, and half on with the runner and off to their own
 * side. `due` is what each half has come to and not thrown: of many small rows most throw none, and the next one throws it.
 */
function throwImpactCrumbs(debris: Crumbs, h: Hit, d: Told['dust'][number], side: number, col: V3, n: number, due: { ever: number; on: number }): void {
  const mat = d.kind & 15, s = side * 26
  const along: V3 = [h.out[0] * 55 - h.out[2] * s, 0, h.out[2] * 55 + h.out[0] * s]
  due.ever += n / 2
  due.on += n / 2
  const on = Math.floor(due.on + 1e-6)
  due.on -= on
  if (mat === 10 || mat === 11) {
    const edge = mat === 10 ? 0.24 : 0.14, lasts = mat === 10 ? 2.2 : 1.8, fast = mat === 10 ? 0.55 : 0.72, shard = mat === 10 ? 'splinter' : true
    const ever = Math.floor(due.ever + 1e-6)
    due.ever -= ever
    if (ever > 0) debris.burst(d.at, 1.3, ever, col, edge, lasts, fast, shard)
    if (on > 0) debris.burst(d.at, 1.3, on, col, edge, lasts, 0.5, shard, along)
    return
  }
  let kept = Math.ceil(due.ever / 4.8)
  while (kept > 0 && dustThrows(kept) > due.ever + 1e-6) kept--
  if (kept > 0) { debris.dust(d.at, d.kind, kept, col); due.ever -= dustThrows(kept) }
  const own = col[0] * 0.21 + col[1] * 0.72 + col[2] * 0.07, pale = 0.16 + own * 0.3, grit = Math.round(on * 0.6)
  if (grit > 0) debris.burst(d.at, 1.8, grit, [pale, pale * 0.94, pale * 0.84], 0.34, 2.5, 0.5, false, along)
  if (on > grit) debris.burst(d.at, 1.6, on - grit, col, 0.28, 2.5, 0.5, 'splinter', along)
}

/** The runner each pool of smoke leaves seen: one whose walls tear (#2969). It is told of them once. */
const keptSeen = new WeakMap<Puffs, object>()

/** Emits material-specific dust, splinters, glass shards, and metal sparks for `told.dust`. `strike`: the local power, whose walls may tear. */
export function emitToldDustEffects(
  dust: Told['dust'],
  alive: Pick<Living, 'chunks'>,
  moving: Map<number, Piece>,
  hue: (kind: number) => Float32Array,
  debris: Crumbs,
  smoke: Puffs,
  fell: FellStats,
  struck?: readonly Struck[],
  strike?: Pick<NonNullable<StrikePort['localStrike']>, 'rupture' | 'soles'> | null,
): void {
  const { hits, of } = strike?.rupture && struck?.length ? runnerHits(struck, dust) : NO_HITS
  if (strike?.rupture && strike.soles && keptSeen.get(smoke) !== strike) {
    keptSeen.set(smoke, strike)
    smoke.keepSeen(() => strike.soles?.() ?? null)
  }
  rollImpactDust(smoke, hits, hue)
  let asked = 0
  dust.forEach((d, i) => { if (of[i] && IMPACT_STUFF.has(d.kind & 15)) asked += crumbsOf(d.kind & 15, d.amount) })
  const share = Math.min(1, IMPACT_CRUMBS / Math.max(1, asked))
  const due = { ever: 0, on: 0 }
  let turn = 1
  const hulks = alive.chunks().filter(chunk => chunk.cutKind === 4)
  let impactPuffs = 0
  let steelSparks = 0
  for (let i = 0; i < dust.length; i++) {
    const d = dust[i], mat = d.kind & 15, hit = of[i]
    if (hit && IMPACT_STUFF.has(mat)) {
      const c = hue(d.kind), side = offHit(hit, d.at)[1] - hit.mid
      turn = -turn
      throwImpactCrumbs(debris, hit, d, Math.abs(side) < 1 ? turn : Math.sign(side),
        mat === 11 ? [0.55 + c[0] * 0.45, 0.65 + c[1] * 0.35, 0.72 + c[2] * 0.28] : [c[0], c[1], c[2]], crumbsOf(mat, d.amount) * share, due)
    } else if (d.kind === (5 | (1 << 8))) {
      debris.dust(d.at, d.kind, d.amount, [0.88, 0.9, 0.92])
    } else if (mat === 11) {
      const nearHulk = hulks.some(chunk => {
        const at = moving.get(chunk.id)?.pos
        const radius = Math.max(...chunk.size) / chunk.per * .8
        return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
      })
      const c = hue(d.kind)
      const glassCol: [number, number, number] = nearHulk
        ? [0.14, 0.19, 0.22]
        : [0.55 + c[0] * 0.45, 0.65 + c[1] * 0.35, 0.72 + c[2] * 0.28]
      debris.burst(d.at, 1.4, Math.min(48, Math.max(10, d.amount * 3)), glassCol, 0.14, 1.8, 0.72, true)
    } else if (mat === 15) {
      debris.burst(d.at, 1.2, Math.min(28, Math.max(8, d.amount * 3)), [0.95, 0.90, 0.72], 0.12, 1.5, 0.7, true)
      if (steelSparks < 8) {
        steelSparks++
        debris.spark(d.at, Math.min(12, Math.max(4, d.amount * 2)), { speed: 75, lasts: 0.35, size: 0.14 })
      }
    } else {
      const nearHulk = hulks.some(chunk => {
        const at = moving.get(chunk.id)?.pos
        const radius = Math.max(...chunk.size) / chunk.per * .8
        return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
      })
      const c = hue(d.kind)
      const col: [number, number, number] = nearHulk ? [HERO_SOOT[0], HERO_SOOT[1], HERO_SOOT[2]] : [c[0], c[1], c[2]]
      if (mat === 10) {
        debris.burst(d.at, 1.3, Math.min(32, Math.max(6, d.amount * 3)), col, 0.24, 2.2, 0.55, 'splinter')
        if (impactPuffs < 6 && d.amount >= 2) {
          impactPuffs++
          smoke.paint(d.at, [0, 4, 0], [0.45 + 0.45 * col[0], 0.42 + 0.45 * col[1], 0.36 + 0.45 * col[2]], true)
        }
      } else if (mat === 12) {
        debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
        if (!nearHulk && steelSparks < 8) {
          steelSparks++
          debris.spark(d.at, Math.min(16, Math.max(6, d.amount * 3)), { speed: 95, lasts: 0.40, size: 0.15 })
        }
      } else if (mat === 2 || mat === 6 || mat === 7 || mat === 8 || mat === 9) {
        debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
        if (impactPuffs < 6) {
          impactPuffs++
          smoke.paint(d.at, [0, 3.5, 0], [0.42 + 0.45 * col[0] ** 0.5, 0.42 + 0.45 * col[1] ** 0.5, 0.42 + 0.45 * col[2] ** 0.5], true)
        }
      } else {
        debris.dust(d.at, d.kind, d.amount, col)
      }
    }
    fell.dust += d.amount
  }
}

/** Recreates GPU piece handles for surviving loose bodies after `device.lost` recovery (#1495). */
export function rebindSurvivingPieces(
  nextFalling: Pick<Pieces, 'add'>,
  moving: Map<number, Piece>,
  went: WeakMap<Piece, Went>,
): void {
  for (const [id, oldP] of moving) {
    if (!oldP.born) continue
    const nextP = nextFalling.add(oldP.born)
    nextP.pos = [oldP.pos[0], oldP.pos[1], oldP.pos[2]]
    nextP.rot = [oldP.rot[0], oldP.rot[1], oldP.rot[2], oldP.rot[3]]
    nextP.cell = oldP.cell
    nextP.skin = oldP.skin
    nextP.hero = oldP.hero
    nextP.opening = oldP.opening
    nextP.ghost = oldP.ghost
    nextP.meshDrawn = oldP.meshDrawn
    nextP.cellsCast = oldP.cellsCast
    nextP.unlit = oldP.unlit
    nextP.lamps = oldP.lamps
    nextP.parked = oldP.parked
    nextP.strobes = oldP.strobes
    nextP.deform = oldP.deform
    nextP.cracks = oldP.cracks
    nextP.lampMask = oldP.lampMask
    const w = went.get(oldP)
    if (w) { went.delete(oldP); went.set(nextP, w) }
    fallenTrees.rebind(id, nextP)
    moving.set(id, nextP)
  }
}
