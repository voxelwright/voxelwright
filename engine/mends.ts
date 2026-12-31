// When and where the shared city mends itself (#2447): a hole, a crater or a cut closes some minutes after it was made
// (serve.ts --mends), once nobody has been within 200 m of it. What people built stays. What a place was, and how it is
// put back, is put-back.ts's: there is one call from here to there, `putBack`.
//
// All that is kept meanwhile is where something was changed: for each 64³ sector the box of what was touched there.
// Sectors whose boxes lie close together are one place, and it is mended together. The world's host
// (serve/mended.ts) says what near it people have built, and once it is mended takes the hole and its mending out of
// the world's file.

import { boxesOfEdit, grow, meets, near, none, sectorsOf, wider } from './cell-boxes.ts'
import type { puttingBack } from './put-back.ts'
import type { Box } from './serve/asks.ts'
import type { FromWorld } from './serve/world-host.ts'

/** Nobody is within this of a place that is mended (cells across the ground: from above it is seen as well). */
export const NEAR = 2000
/** How long nobody has been there (ms), and how long a place that could not be mended is left before it is tried again: twice as long each time, an hour at most. */
const QUIET = 60_000, AGAIN = 60_000, AGAIN_MOST = 3_600_000
/** Boxes this close are one place (cells), a place is no wider than this, and what falls lies with what was hit this near and this lately. */
const GAP = 16, WIDE = 2500, FALLS = 300, FALLS_FOR = 60_000
/** The most sectors remembered: past that, what is done stays until some are mended. */
const SECTORS_MOST = 50_000
/** How near a rule's actor is in the way; and what is said of a place somebody can see. */
const ACTOR = 20, SEEN = 'someone is there'

/** Holes close together, which are mended together. */
export interface Place {
  /** The keys of the sectors it lies in: `Mends` remembers each of them as this place's. */ keys: Set<string>
  /** The box round all of it. */ box: Box
  /** When something of it was last changed, when somebody was last seen near, and when it may be tried again: ms. */ at: number; seen: number; next: number
  /** How often it could not be mended, and why not the last time, or ''. */ tries: number; why: string
  /** One more with each change of it; below 0: it is part of another place now. */ rev: number
}
/** Someone who may see a place or stand in its way. `rule`: whose actor it is, if it is a rule's. */
export interface Onlooker { at: readonly number[]; rule?: string }

/** What was touched, as a box for each sector it lies in. `adds`: whether any of it put cells there. */
export class Touched {
  boxes = new Map<string, Box>()
  adds = false
  #x = NaN; #y = NaN; #z = NaN; #box: Box | undefined | null = null
  add(b: Box, kind: number) {
    if (kind) this.adds = true
    const x = b[0] >> 6, y = b[1] >> 6, z = b[2] >> 6
    // Nearly every row lies in one sector, and in the one the row before it was in.
    if ((b[3] - 1) >> 6 === x && (b[4] - 1) >> 6 === y && (b[5] - 1) >> 6 === z) {
      if (x !== this.#x || y !== this.#y || z !== this.#z) {
        const key = `${x},${y},${z}`
        this.#x = x; this.#y = y; this.#z = z; this.#box = this.boxes.get(key)
        if (!this.#box) this.boxes.set(key, this.#box = [...b])
      }
      // (There is one by now: this sector's, found or put there as it was first met.)
      grow(this.#box!, b)
      return
    }
    for (const [key, part] of sectorsOf(b)) { const has = this.boxes.get(key); if (has) grow(has, part); else this.boxes.set(key, part) }
    this.#x = NaN
  }
  /** One of the core's records of cells changed, rows (tag 1) or boxes (tags 15 and 17), from its first word. */
  record(w: Int32Array | Uint32Array) {
    const v = new Int32Array(w.buffer, w.byteOffset, w.length)
    if (v[0] === 1) for (let k = 8; k < v.length; k += 5) this.add([v[k], v[k + 2], v[k + 3], v[k + 1], v[k + 2] + 1, v[k + 3] + 1], v[k + 4])
    else for (let k = 8; k < v.length; k += 7) this.add([v[k], v[k + 2], v[k + 4], v[k + 1], v[k + 3], v[k + 5]], v[k + 6])
    return this
  }
  /** An edit in the core's own form (page/edits.ts). */
  words(w: ArrayLike<number>) {
    for (const [b, kind] of boxesOfEdit(w)) this.add(b, kind)
    return this
  }
}

/** The places that wait to be mended. It reads no clock and no world: the time, and where people are, are given to it. */
export class Mends {
  /** Each sector that waits, by its key: whose it is, and the box of what was touched in it. */
  #at = new Map<string, { place: Place; box: Box }>()
  #places = new Set<Place>()
  /** What it was made with (the constructor's). */
  declare readonly after: number
  declare readonly since: number
  declare readonly quiet: number
  declare readonly again: number
  declare readonly most: number
  /** Sectors changed and not remembered, for there were too many; and how many places have been mended. */
  left = 0
  mended = 0
  /** `since`: when this began. Whoever was there before that is not known, so everywhere counts as seen then. */
  constructor({ after, since = 0, quiet = QUIET, again = AGAIN, most = SECTORS_MOST }: { after: number; since?: number; quiet?: number; again?: number; most?: number }) { Object.assign(this, { after, since, quiet, again, most }) }
  get sectors() { return this.#at.size }
  get places() { return [...this.#places] }
  /** How many places wait that have not been tried and left. */
  get open() { let n = 0; for (const p of this.#places) if (!p.why) n++; return n }

  /** Something was changed there. `fell`: it may be what came down of a place near by, and is that place's then. */
  touch(boxes: Map<string, Box>, now: number, fell = false) {
    for (const [key, box] of boxes) {
      const here = this.#at.get(key), wide = wider(here ? grow([...box], here.box) : box, GAP)
      let place = here?.place
      for (const [k] of sectorsOf(wide)) {
        const s = this.#at.get(k)
        if (!s || s.place === place || !meets(wide, s.box)) continue
        if (!place) { if (fits(s.place.box, box)) place = s.place } else if (fits(s.place.box, place.box)) place = this.#join(place, s.place)
      }
      if (!place && fell) place = this.#over(box, now)
      if (!here && this.#at.size >= this.most) { this.left++; continue }
      if (!place) this.#places.add(place = { keys: new Set(), box: [...box], at: now, seen: this.since, next: 0, tries: 0, rev: 0, why: '' })
      if (here) grow(here.box, box); else { this.#at.set(key, { place, box: [...box] }); place.keys.add(key) }
      grow(place.box, box)
      place.at = now; place.next = 0; place.tries = 0; place.why = ''; place.rev++
    }
  }
  /** The place nearest to where something fell, of those hit lately, or none. */
  #over(box: Box, now: number) {
    let first: Place | undefined, least = FALLS
    for (const p of this.#places) {
      if (Math.abs(now - p.at) >= FALLS_FOR || !fits(p.box, box)) continue
      const off = Math.max(p.box[0] - box[3], box[0] - p.box[3], p.box[2] - box[5], box[2] - p.box[5])
      if (off < least) [first, least] = [p, off]
    }
    return first
  }
  #join(a: Place, b: Place) {
    const [big, small] = a.keys.size >= b.keys.size ? [a, b] : [b, a]
    for (const k of small.keys) { this.#at.get(k)!.place = big; big.keys.add(k) }
    grow(big.box, small.box)
    big.at = Math.max(a.at, b.at); big.seen = Math.max(a.seen, b.seen); big.rev += small.rev + 1
    small.rev = -1
    this.#places.delete(small)
    return big
  }
  /** Something was changed there that stays (what someone built): no hole, but what was found out of a place there no longer holds. */
  disturb(boxes: Map<string, Box>) { for (const [key, box] of boxes) { const s = this.#at.get(key); if (s && meets(wider(s.box, 1), box)) s.place.rev++ } }
  /** Where people are now. */
  watch(now: number, people: (readonly number[])[]) { for (const p of this.#places) if (people.some((at) => near(p.box, at, NEAR))) p.seen = now }
  /** The place that has waited longest of those whose time has come, or null. */
  due(now: number) {
    let first: Place | null = null
    for (const p of this.#places) if (now >= p.at + this.after && now >= p.seen + this.quiet && now >= p.next && (!first || p.at < first.at)) first = p
    return first
  }
  /** The boxes of a place, one a sector: those on one tile of the ground together, bottom up. */
  boxesOf(place: Place) { return [...place.keys].map((k) => this.#at.get(k)!.box).sort((a, b) => (a[0] >> 10) - (b[0] >> 10) || (a[2] >> 10) - (b[2] >> 10) || a[1] - b[1] || a[0] - b[0] || a[2] - b[2]) }
  /** It could not be mended: tried again later. */
  later(place: Place, now: number, why: string) { place.why = why; place.next = now + Math.min(AGAIN_MOST, this.again * 2 ** Math.min(20, place.tries++)) }
  /** It is as it was: forgotten, but for those of its boxes that are not (`left`). */
  done(place: Place, left: Box[] = []) {
    const stay = new Set(left)
    for (const k of place.keys) if (!stay.has(this.#at.get(k)!.box)) { this.#at.delete(k); place.keys.delete(k) }
    if (stay.size) { place.box = left.reduce(grow, none()); place.tries = 0 } else this.#places.delete(place)
    this.mended++
  }
}
/** Whether two boxes together are no wider than a place may be. */
const fits = (a: Box, b: Box) => Math.max(a[3], b[3]) - Math.min(a[0], b[0]) <= WIDE && Math.max(a[5], b[5]) - Math.min(a[2], b[2]) <= WIDE

/** What `mending` is given: see there. */
export interface Mending extends Pick<ReturnType<typeof puttingBack>, 'putBack' | 'spent'> {
  minutes: number; since: number
  post: (said: Pick<Extract<FromWorld, { mends: object }>, 'mends'>) => void
  people: () => Onlooker[]
  busy: () => boolean
  fail: (e: unknown) => void
}

/**
 * The world's process mends by these rules. `minutes`: how long after; `since`: when what is told first was done at the
 * latest (the world's file as it was found). `people()`: everyone who may see or stand in the way, {at, rule}; `putBack`
 * and `spent` are put-back.ts's; `busy()`: the world is not to be changed now; `fail(e)`: what cannot be gone on from.
 */
export function mending({ minutes, since, post, people, putBack, spent, busy, fail }: Mending) {
  let ahead = 0, waiting = false, asked = 0, answer: { n: number; resolve: (built: Box[]) => void } | null = null, at = false, toldMs = 0, toldMost = 0
  const clock = () => Date.now() + ahead, places = new Mends({ after: minutes * 60_000, since: Date.now() })
  const seen = (place: Place, by: number) => people().some((p) => near(place.box, p.at, p.rule ? ACTOR : by))

  /** Mends what is due, one place after another. */
  async function mend() {
    at = true
    try {
      // (None is due: that ends it, so there is a place wherever it is read.)
      for (let place: Place; !busy() && (place = places.due(clock())!);) {
        const { rev } = place, boxes = places.boxesOf(place)
        place.why = ''
        const built = await new Promise<Box[]>((resolve) => { answer = { n: ++asked, resolve }; post({ mends: { ask: place.box, n: asked } }) })
        const changed = () => busy() || place.rev !== rev
        const { why, left, stays } = await putBack(boxes, { built, may: () => (changed() ? 'it was changed' : seen(place, NEAR) ? SEEN : ''), gone: busy })
        if (place.rev < 0) continue
        // (Somebody came by: that is no reason to wait longer the next time.)
        if (why === SEEN) place.tries = 0
        if (why || changed()) { places.later(place, clock(), why || 'it was changed'); continue }
        places.done(place, left)
        post({ mends: { mended: boxes.filter((b) => !left.includes(b)) } })
        // What is in someone's way is no more mended than it was. (`stays` says why wherever `why` does not.)
        if (left.length) places.later(place, clock(), stays!)
        await new Promise((r) => setTimeout(r, 30))
      }
    } finally { at = false }
  }
  setInterval(() => {
    if (busy()) return
    if (places.sectors) places.watch(clock(), people().filter((p) => !p.rule).map((p) => p.at))
    if (!at) mend().catch(fail)
    if (waiting !== places.open > 0) post({ mends: { waiting: waiting = !waiting } })
  }, 1000)

  const timed = (f: () => void) => { const t0 = performance.now(); f(); const ms = performance.now() - t0; toldMs += ms; toldMost = Math.max(toldMost, ms) }
  return {
    clock,
    /** The world's process has done an edit, in the core's own form. `how`: 'loose', it is damage; 'before', damage from before this began; else it stays (what someone asked for, laid or dug). */
    heard: (words: ArrayLike<number>, how: string) => timed(() => {
      const t = new Touched().words(words)
      if (how === 'before' || how === 'loose') places.touch(t.boxes, how === 'loose' ? clock() : since, t.adds); else places.disturb(t.boxes)
    }),
    /** The core says cells have changed: one of its records. */
    record: (r: Int32Array | Uint32Array, how: string) => timed(() => {
      const t = new Touched().record(r)
      if (how === 'loose') places.touch(t.boxes, clock(), t.adds); else places.disturb(t.boxes)
    }),
    /** What the server says: the boxes of what people built there (`built`); or its question how things stand. `on`: this clock, and no other, is moved on so many ms. */
    said({ built, n, on }: { built?: Box[]; n?: number; on?: number }) {
      // (The server says the number it was asked under with what is built, so there is one who asked.)
      if (built) { if (answer?.n === n) answer!.resolve(built); return null }
      if (on) ahead += on
      const all = places.places, first = all.slice(0, 20).map((p) => ({ box: p.box, minutes: Number(((clock() - p.at) / 60_000).toFixed(1)), ...(p.why ? { why: p.why } : {}) }))
      return { minutes, places: all.length, waiting: places.open, sectors: places.sectors, mended: places.mended, left: places.left, first, ...spent, toldMs, toldMost }
    },
  }
}
