// What a world's host does for mending (#2447, ../mends.mjs): it says what people have built near a place, and once a
// place is mended takes the hole and its mending out of the world's file, and out of what a page that joins is sent.
//
// A mended place is as its ground was made, but for what people built there. So nothing that was done to its cells
// before need be done again, and a cell keeps either all that was ever done to it or nothing. What has to stay whole
// (what someone built, or a blast that reaches past the place) keeps all that was done to the cells it reaches.

import { rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { boxesOfEdit, contains, grow, meets, none, sectorsOf, wider, within, without } from '../cell-boxes.mjs'
import type { Ask, Box, Frame } from './asks.ts'
import { SEEN, OF_BODY, abouts, shorterOf, type Own } from './fold.ts'
import { ECHO, frame } from './protocol.ts'
import { takePlace } from './world-file.ts'

/** Tags of the core's records (bodies/mod.rs): cells, and a lamp that came down. */
const EDIT = 1, EDIT_BOXES = 15, DISPLAY_CUT = 17, FELLED = 18
/** A slice of the work (ms), how long after a mending the file is written, and how long apart; and how often what was done meanwhile is seen onto the disk before the rest of it is, at once. */
const SLICE = 3, SOON = 2000, APART = 60_000, ROUNDS = 8

/** A place that was mended: a box in one 64³ sector, and how many frames of the log were before that. */
export interface Mended { box: Box; upto: number }
/** What cell-boxes.mjs `sectorsOf` gives: each sector by its key, and what of the box is in it. */
type Sectors = Iterable<[key: string, sub: Box]>
/** Something people have done: the box round it, and its shape. */
export interface Stood { box: Box; boxes: Box[] }

const boxOf = (edit: ArrayLike<number>): Box => { const b = none(); for (const [o] of boxesOfEdit(edit)) grow(b, o); return b }

/** Whether what a kept frame did may be mended: a blast, or what the core said (fire, falls, crashes, shots). What someone asked for by an edit of cells is theirs, laid or dug. */
export const mendable = (ask: Ask | null | undefined) => !ask || !!ask.blast
/** Whether an edit asked for changed cells for good that are no thing's with a record: someone's own, laid or dug, or a rule's building. (One that takes a building down again gives them back.) */
export const theirs = (ask: Ask): ask is Ask & { edit: number[] } => !!ask.edit && !ask.heal && !ask.thing && ask.gone === undefined && ask.put === undefined && ask.hold === undefined && !ask.built?.gone

/** What a kept ask is to a shorter file: `whole`, it stays and so does all that was done to its cells; `ball`, it goes whole or stays whole; `rows`, they may be cut. */
type Part =
  | { whole: true; ball?: undefined; rows?: undefined; box: Box }
  | { whole?: undefined; ball: true; rows?: undefined; box: Box }
  | { whole?: undefined; ball?: undefined; rows: true; box: Box }
  | { whole?: undefined; ball?: undefined; rows?: undefined; box?: undefined }
function partOf(ask: Ask): Part {
  if (ask.blast) return { ball: true, box: boxOf([0, ...ask.blast, ask.radius!, 0]) }
  if (!ask.edit) return {}
  // (A key that is one of two names is any string to the compiler: with either it is a `Part`.)
  return { [(ask.heal && !hasBall(ask.edit) ? 'rows' : 'whole') as 'whole']: true as const, box: boxOf(ask.edit) }
}
/** Whether an edit has a ball in it, or finer cells: neither can be cut. */
function hasBall(w: ArrayLike<number>) { for (let i = 0; i + 1 < w.length;) { if (w[i] !== 1) return true; i += 2 + w[i + 1] * 5 } return false }

/**
 * A history without what was done to places since mended: `mended` is each box of them (in one 64³ sector) with
 * `upto`, how much of the history was before it. Yields between pieces of the work; returns the frames, in their
 * places, null where one is gone. `parts` keeps what was made out of the asks from one time to the next; `own(i)`: whether
 * a frame belongs to something that will be taken out of the log whole.
 *
 * What is said of bodies stays by the rule a folded file goes by (fold.ts). One thing more goes: a lamp's fall, once the
 * lamp that fell is no more.
 */
export function* shorter(log: readonly Frame[], mended: readonly Mended[], parts: WeakMap<Frame, Part> = new WeakMap(), own: Own = () => false): Generator<void, (Frame | null)[]> {
  const count = log.length, at = new Map<string, (Mended & { stay: Box[] })[]>()
  for (const m of mended) { const e: Mended & { stay: Box[] } = { ...m, stay: [] }, key = [...sectorsOf(m.box) as Sectors][0][0]; const has = at.get(key); if (has) has.push(e); else at.set(key, [e]) }
  const entries = (box: Box) => { const out: (Mended & { stay: Box[] })[] = []; for (const [key] of sectorsOf(box) as Sectors) for (const e of at.get(key) ?? []) if (meets(e.box, box)) out.push(e); return out }
  const still = yield* abouts(log, own)
  // What stays whole.
  let balls: { i: number; box: Box }[] = []
  const stay = (box: Box) => { for (const e of entries(box)) e.stay.push(box) }
  for (let i = 0; i < count; i++) {
    const f = log[i]
    if (i % 64 === 63) yield
    if (f.readUInt32LE(0) !== ECHO) continue
    let part = parts.get(f)
    if (!part) { parts.set(f, part = partOf(JSON.parse(f.subarray(12).toString('utf8')))); yield }
    if (part.whole) stay(part.box); else if (part.ball) balls.push({ i, box: part.box })
  }
  // A blast is gone if every cell it reaches was mended after it. One that is not stays, and with it all that was done where it reaches: other blasts there too.
  const goes = new Set<number>()
  for (let more = true; more;) {
    more = false
    const left: typeof balls = []
    for (const b of balls) {
      const parts_ = [...sectorsOf(b.box) as Sectors]
      if (parts_.every(([key, sub]) => (at.get(key) ?? []).some((e) => b.i < e.upto && contains(e.box, sub)) && !(at.get(key) ?? []).some((e) => e.stay.some((s) => meets(s, sub))))) left.push(b)
      else { stay(b.box); more = true }
    }
    balls = left
    yield
  }
  for (const b of balls) goes.add(b.i)
  /** What of a box is still to be said: itself if nothing of it is gone. */
  const cut = (box: Box, i: number): Box[] => {
    let left = [box]
    for (const e of entries(box)) {
      if (i >= e.upto) continue
      left = left.flatMap((b) => {
        const there = within(b, e.box)
        if (!there) return [b]
        const out = without(b, e.box)
        let rest = [there]
        for (const s of e.stay) rest = rest.flatMap((r) => { const keep = within(r, s); if (!keep) return [r]; out.push(keep); return without(r, s) })
        return out
      })
    }
    return left
  }
  const out = new Array<Frame | null>(count)
  let work = 0
  for (let i = 0; i < count; i++) {
    const f = out[i] = log[i]
    if (i % 32 === 31) yield
    if (f.readUInt32LE(0) === ECHO) {
      const part = parts.get(f)!
      if (goes.has(i)) { out[i] = null; continue }
      if (!part.rows || !entries(part.box).some((e) => i < e.upto)) continue
      const ask: Ask = JSON.parse(f.subarray(12).toString('utf8')), rows: number[] = [], box = none()
      let n = 0
      for (const [b, kind] of boxesOfEdit(ask.edit!)) { if (++n % 512 === 0) yield; for (const r of cut(b, i)) { rows.push(r[0], r[3], r[1], r[2], kind); grow(box, r) } }
      out[i] = rows.length ? frame(ECHO, i, Buffer.from(JSON.stringify({ ...ask, edit: [1, rows.length / 5, ...rows], box }))) : null
      yield
      continue
    }
    const records: Buffer[] = []
    let same = true
    for (let k = 28; k < f.length;) {
      const tag = f.readUInt32LE(k), end = k + 8 + f.readUInt32LE(k + 4) * 4, was = f.subarray(k, end)
      k = end
      // (A sign a new room took off its wall never was a body: word 0 is 0, and it stays off.)
      const body = OF_BODY.has(tag) || tag === FELLED && was.readUInt32LE(8) !== 0
      if ((SEEN.has(tag) && !own(i)) || (body && !still(i, was.readUInt32LE(8)))) { same = false; continue }
      const boxes = tag === EDIT_BOXES || tag === DISPLAY_CUT
      if (tag !== EDIT && !boxes) { records.push(was); continue }
      const v = new Int32Array(was.buffer.slice(was.byteOffset, was.byteOffset + was.length))
      if (!entries(Array.from(v.subarray(2, 8))).some((e) => i < e.upto)) { records.push(was); continue }
      const words: number[] = [], box = none()
      let whole = true
      for (let n = 8; n < v.length; n += boxes ? 7 : 5) {
        if (++work % 512 === 0) yield
        const b = boxes ? [v[n], v[n + 2], v[n + 4], v[n + 1], v[n + 3], v[n + 5]] : [v[n], v[n + 2], v[n + 3], v[n + 1], v[n + 2] + 1, v[n + 3] + 1], kind = v[n + (boxes ? 6 : 4)], left = cut(b, i)
        if (left.length !== 1 || left[0] !== b) whole = false
        for (const r of left) { if (boxes) words.push(r[0], r[3], r[1], r[4], r[2], r[5], kind); else words.push(r[0], r[3], r[1], r[2], kind); grow(box, r) }
      }
      if (whole) { records.push(was); continue }
      same = false
      if (words.length) records.push(Buffer.from(Int32Array.from([tag, 6 + words.length, ...box, ...words]).buffer))
    }
    if (!same) out[i] = records.length ? frame(f.readUInt32LE(0), i, Buffer.concat([f.subarray(12, 28), ...records])) : null
  }
  return out
}

/** What a world's host gives for its file to be kept short: `mended` says what each is for. */
export interface MendedAsk {
  log: Frame[]; file: string
  own: (f: Frame) => boolean
  renumbered: (f: Frame, n: number) => Frame
  became: (f: Frame, out: Frame) => void
  relog: (next: Frame[], where: (at: number) => number, first: (n: number) => number) => void
  turn: () => number; rested: () => void; folding?: () => boolean
  /** Told what was done, for the server's own log. */ say: (what: string) => void
}

/**
 * Keeps a world's file short as its places are mended. `log`: its frames; `file`: where they are kept; `own(f)`: whether a
 * frame goes whole one day; `renumbered(f, n)`: it as the nth; `became(f, out)`: that one is another now; `relog(next,
 * where, first)`: has the log be other frames, as world-host.ts says; `turn()`: how often it has been; `rested()`: this
 * is done for now; `folding()`: the file is being folded, and nothing is begun till that is done (`on`). A fold may begin
 * whenever this is not at work itself (`running`), and sees to what waits by then as well (`lend`).
 */
export function mended({ log, file, own, renumbered, became, relog, turn, rested, folding = () => false, say }: MendedAsk) {
  const parts = new WeakMap<Frame, Part>(), part = shorterOf(file)
  let going: Promise<void> | null = null, waits: Mended[] = [], taken: Mended[] = [], timer: NodeJS.Timeout | null = null, due = 0, last = -Infinity, ahead = 0, running = false, closed = false, runs = 0, tookMs = 0, longestMs = 0
  const now = () => Date.now() + ahead
  const rest = () => new Promise((r) => setTimeout(r, 4))
  /** What was taken up waits again, as before. */
  const back = () => { rmSync(part, { force: true }); waits.unshift(...taken); taken = [] }
  function plan() {
    if (closed || running || !waits.length || folding()) return
    // (Asked again, it is not put off: a street where one place after another is mended would never have its turn.)
    const at = Math.max(Date.now() + SOON, last + APART - ahead)
    if (timer && at >= due) return
    clearTimeout(timer!)
    due = at
    timer = setTimeout(() => { timer = null; if (folding()) return; running = true; going = run().then((done) => { if (!done) last = -Infinity }, (e) => { back(); console.error(`the world's file was not made shorter: ${e.stack ?? e}`) }).finally(() => { running = false; going = null; if (!closed) rested(); plan() }) }, at - Date.now())
    timer.unref?.()
  }
  /** Makes the file shorter; false if that is to be done over, for the world has stopped or someone else has made the log another meanwhile. */
  async function run() {
    last = now()
    const began = performance.now(), mine = turn(), was = log.slice(), count = was.length, bytes = was.reduce((n, f) => n + f.length, 0), work = shorter(was, taken = waits.splice(0), parts, (i) => own(was[i]))
    const over = () => { if (!closed && turn() === mine) return false; back(); return true }
    let step
    for (;;) {
      const t0 = performance.now()
      do step = work.next(); while (!step.done && performance.now() - t0 < SLICE)
      longestMs = Math.max(longestMs, performance.now() - t0)
      if (step.done) break
      await rest()
      if (over()) return false
    }
    // The file is written beside the one that is kept until it is whole, a piece at a time.
    const frames = step.value, places = new Int32Array(count).fill(-1), next: Frame[] = [], to = await open(part, 'w')
    const numbered = (f: Frame, n: number) => { if (f.readUInt32LE(4) === n) return f; const out = renumbered(f, n); if (parts.has(f)) parts.set(out, parts.get(f)!); return out }
    let done = count, behind = 0
    try {
      for (let i = 0; i < count;) {
        const some: Frame[] = []
        for (let size = 0; i < count && size < 1 << 20; i++) {
          if (!frames[i]) continue
          if (frames[i] !== was[i]) became(was[i], frames[i]!)
          const f = numbered(frames[i]!, next.length)
          places[i] = next.length; next.push(f); some.push(f); size += f.length
        }
        if (some.length) await to.writeFile(Buffer.concat(some))
        await rest()
        if (over()) return false
      }
      behind = next.length
      // What was done meanwhile goes behind; and all of it is on the disk before it takes the place of the one that is.
      for (let n = 0; !n || (n < ROUNDS && done < log.length); n++) {
        const tail = log.slice(done).map((f, k) => numbered(f, next.length + k))
        if (tail.length) await to.writeFile(Buffer.concat(tail))
        await to.sync()
        if (over()) return false
        next.push(...tail); done += tail.length
      }
    } finally { await to.close() }
    if (over()) return false
    // From here at once. (What was done since the last of it was seen onto the disk is next to nothing.)
    const t0 = performance.now(), tail = log.slice(done).map((f, k) => numbered(f, next.length + k))
    takePlace(part, file, Buffer.concat(tail))
    next.push(...tail)
    taken = []
    relog(next, (i) => (i < count ? places[i] : i - count + behind), (n) => n - count + behind)
    longestMs = Math.max(longestMs, performance.now() - t0)
    runs++; tookMs = performance.now() - began
    say(`was made shorter by what has been mended: ${count + log.length - behind} frames to ${log.length}, ${bytes} bytes to ${log.reduce((n, f) => n + f.length, 0)}, in ${tookMs.toFixed(0)} ms`)
    return true
  }
  return {
    /** A place was mended just now: nothing of it before this need be kept. */
    done(boxes: readonly Box[]) { for (const box of boxes) waits.push({ box, upto: log.length }); plan() },
    /** The log is other frames now; `first(n)`: how many of them the first n of the old ones are. */
    renumbered(first: (n: number) => number) { const of = new Map<number, number>(); for (const w of [...waits, ...taken]) { if (!of.has(w.upto)) of.set(w.upto, first(w.upto)); w.upto = of.get(w.upto)! } },
    /** What waits now, for a fold that begins: how much of the log was before a mending is not known once it is folded, so the fold takes it out. `took()`: it has, and is the log now. */
    lend() { const lent = new Set(waits); return { boxes: waits.map(({ box, upto }) => ({ box, upto })), took() { waits = waits.filter((w) => !lent.has(w)) } } },
    /** The clock this waits by is moved on; or what it waited for (`folding`) is over. */
    on(ms: number) { ahead += ms; plan() },
    get busy() { return running || waits.length > 0 },
    get running() { return running },
    get stats() { return { runs, tookMs: Number(tookMs.toFixed(1)), longestMs: Number(longestMs.toFixed(1)), frames: log.length } },
    /** Lets go of it: answers once nothing more is done to the file, or to any beside it. */
    async close() { closed = true; clearTimeout(timer!); await going },
  }
}
/** What people have done that is near a place, as boxes: each of `all` is {box, boxes}, the box round it and its shape. */
export const nearTo = (place: Box, all: readonly Stood[]): Box[] => { const about = wider(place, 2); return all.filter((o) => meets(o.box, about)).flatMap((o) => o.boxes).filter((b) => meets(b, about)) }
