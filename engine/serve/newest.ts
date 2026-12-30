// What a reader of a world's stream that is behind is sent (#2387): all that is said once, in order, and of where
// things are only the newest. Old places used to wait in line with everything else, and on a poor line all of them
// still arrived, seconds late. Here the newest place of each body and person waits outside the line until there is room.
// Used by the world's own stream (world-host.ts) and by the door's (door.mjs).
import type { Writable } from 'node:stream'
import { HERE, LOG, REPLACED, SAID, SHOWN, STATE } from '../page/frames.ts'
import { BORN, BROKE, FIRE, FLOW, GONE, LIVE, MOVES, SCRAPE, WHEELS } from '../page/told.ts'
import type { Frame } from './asks.ts'
import { frame } from './protocol.ts'

/** A frame's head, and the counts a STATE or LOG frame's words begin with (world.mjs `told`): bodies, burning, flowing, released. */
const HEAD = 12, COUNTS = 4

/** The newest row of each body: fixed runs of words, the first the body's id. */
class Rows {
  /** The kind of record they are, and how many words a row is. */ declare tag: number; declare stride: number
  /** How many rows there are, which row is a body's, by its id, and the rows. */ declare n: number; declare at: Map<number, number>; declare words: Uint32Array
  constructor(tag: number, stride: number) { this.tag = tag; this.stride = stride; this.n = 0; this.at = new Map(); this.words = new Uint32Array(stride * 16) }
  /** Where the row of a body is, made if there is none: `was` says which. */
  put(from: Uint32Array, k: number) {
    const { stride } = this
    let i = this.at.get(from[k])
    if (i === undefined) {
      i = this.n++
      this.at.set(from[k], i)
      if (this.n * stride > this.words.length) { const more = new Uint32Array(this.words.length * 2); more.set(this.words); this.words = more }
    }
    for (let j = 0, to = i * stride; j < stride; j++) this.words[to + j] = from[k + j]
  }
  /** The first word of a body's row, or -1. */
  of(id: number) { const i = this.at.get(id); return i === undefined ? -1 : i * this.stride }
  drop(id: number) {
    const i = this.at.get(id)
    if (i === undefined) return
    this.at.delete(id)
    const last = --this.n
    if (i === last) return
    this.words.copyWithin(i * this.stride, last * this.stride, (last + 1) * this.stride)
    this.at.set(this.words[i * this.stride], i)
  }
  clear() { this.n = 0; this.at.clear() }
}

const low = (word: number, shift: number) => (word << (24 - shift)) >> 24
const most = (a: number, b: number, shift: number) => Math.max((a >>> shift) & 255, (b >>> shift) & 255) << shift
const further = (a: number, b: number, shift: number) => ((Math.abs(low(a, shift)) >= Math.abs(low(b, shift)) ? a : b) & (255 << shift))
/**
 * What two answers of one car's tyres are as one (page/living/tyres.ts `readWheels` for the layout, `hearTyres` for the
 * rule, which joins two that come within one drawn frame the same way): how things are is the newer's, and what peaked
 * stays, so a short slide or a landing is not lost. Written over the older, at `at`.
 */
function joinWheels(was: Uint32Array, at: number, is: Uint32Array, k: number) {
  for (let i = 2; i < 14; i += 3) {
    const a = was[at + i], b = was[at + i + 1], c = was[at + i + 2], a2 = is[k + i], b2 = is[k + i + 1], c2 = is[k + i + 2]
    was[at + i] = (a2 & 0xffff0000) | further(a, a2, 0) | further(a, a2, 8)
    was[at + i + 1] = (b2 & 0xffff) | most(b, b2, 16) | most(b, b2, 24)
    was[at + i + 2] = (c2 & 0xff00ff00) | most(c, c2, 0) | most(c, c2, 16)
  }
  was[at + 1] = is[k + 1]
}

const float = new Float32Array(1), bits = new Uint32Array(float.buffer)
/** How hard a car rubs: how fast it slides times how much speed that takes. */
const rub = (w: Uint32Array, k: number) => { bits[0] = w[k + 4]; const slid = float[0]; bits[0] = w[k + 5]; return slid * float[0] }

/** A STATE frame of some records' words, as of `time`. */
function stated(time: number, counts: ArrayLike<number>, parts: readonly Uint32Array[]) {
  const all = new Uint32Array(parts.reduce((n, p) => n + p.length, COUNTS))
  all.set(counts)
  let at = COUNTS
  for (const p of parts) { all.set(p, at); at += p.length }
  return frame(STATE, time, Buffer.from(all.buffer))
}
/** Whom a frame of a person is of: its sender's name for them. */
const said = (f: Frame): string | undefined => { try { return JSON.parse(f.subarray(HEAD).toString('utf8')).by } catch { return undefined } }

/** The newest of what a reader has not been sent yet. What it holds is bounded by the bodies and people there are. */
export class Newest {
  moves = new Rows(MOVES, 8)
  live = new Rows(LIVE, 12)
  wheels = new Rows(WHEELS, 14)
  scrapes = new Rows(SCRAPE, 7)
  counts: Uint32Array | null = null
  /** When the newest of the bodies' places held is of: the number in its frame's head (world-host.ts). */
  time = 0
  fire: Uint32Array | null = null
  flow: Uint32Array | null = null
  people = new Map<string | undefined, Frame>()
  shown: Frame | null = null
  get any() { return this.counts !== null || this.people.size > 0 || this.shown !== null }

  /**
   * Holds a frame of how things are now (`REPLACED`), in place of what it makes old. Answers with a frame of what in it
   * is said once and does not wait (what struck what, that something asked for is done), or null. A frame of a person
   * or of what is shown is kept as it is: it must not be written over after.
   */
  hold(kind: number, f: Frame): Frame | null {
    if (kind === HERE) { this.people.set(said(f), f); return null }
    if (kind === SHOWN) { this.shown = f; return null }
    const w = new Uint32Array((f.length - HEAD) >> 2), once: Uint32Array[] = []
    new Uint8Array(w.buffer).set(f.subarray(HEAD, HEAD + w.byteLength))
    for (let i = COUNTS; i + 2 <= w.length;) {
      const tag = w[i], at = i + 2, end = at + w[i + 1]
      if (end > w.length) break
      if (tag === MOVES) for (let k = at; k + 8 <= end; k += 8) this.moves.put(w, k)
      else if (tag === LIVE) for (let k = at; k + 12 <= end; k += 12) this.live.put(w, k)
      else if (tag === WHEELS) for (let k = at; k + 14 <= end; k += 14) {
        const was = this.wheels.of(w[k])
        if (was < 0) { this.wheels.put(w, k); continue }
        // Off the ground and on it again is told by one answer after another: those two are not made one.
        if ((this.wheels.words[was + 1] >>> 8 === 0) !== (w[k + 1] >>> 8 === 0)) { once.push(Uint32Array.of(WHEELS, 14, ...this.wheels.words.subarray(was, was + 14))); this.wheels.put(w, k) }
        else joinWheels(this.wheels.words, was, w, k)
      }
      else if (tag === SCRAPE) for (let k = at; k + 7 <= end; k += 7) { const was = this.scrapes.of(w[k]); if (was < 0 || rub(w, k) >= rub(this.scrapes.words, was)) this.scrapes.put(w, k) }
      else if (tag === FIRE) this.fire = w.subarray(i, end)
      else if (tag === FLOW) this.flow = w.subarray(i, end)
      else once.push(w.subarray(i, end))
      i = end
    }
    this.counts = w.slice(0, COUNTS)
    this.time = f.readUInt32LE(4)
    // (`released`, the last of the counts, answers one thing asked for: said once, with what goes now.)
    const released = this.counts[3]
    this.counts[3] = 0
    if (!released && !once.length) return null
    return stated(this.time, [...this.counts.subarray(0, 3), released], once)
  }

  /**
   * A frame that is said once goes ahead of what is held: what is held of a body it takes out, or makes again, is let
   * go. Answers with a frame that must go before it, or null: where someone is, before what they say there.
   */
  ahead(kind: number, f: Frame): Frame | null {
    if (kind === SAID && this.people.size) { const by = said(f), here = this.people.get(by); if (here) { this.people.delete(by); return here } }
    if (kind !== LOG || this.counts === null) return null
    for (let i = HEAD + 4 * COUNTS; i + 8 <= f.length;) {
      const tag = f.readUInt32LE(i), size = f.readUInt32LE(i + 4) * 4
      if (i + 8 + size > f.length) break
      if (size && (tag === GONE || tag === BROKE || tag === BORN)) {
        const id = f.readUInt32LE(i + 8)
        // Cut and living on, a body is born again under its own id, about another middle: only where it was is old.
        this.moves.drop(id)
        if (tag !== BORN) { this.live.drop(id); this.wheels.drop(id); this.scrapes.drop(id) }
      }
      i += 8 + size
    }
    return null
  }

  /** All that is held, as frames, and nothing held any more. */
  take(): Frame[] {
    const all = [...this.people.values()]
    if (this.shown) all.push(this.shown)
    this.people.clear(); this.shown = null
    if (this.counts === null) return all
    const parts: Uint32Array[] = []
    if (this.fire) parts.push(this.fire)
    if (this.flow) parts.push(this.flow)
    for (const rows of [this.moves, this.live, this.wheels, this.scrapes]) if (rows.n) { const n = rows.n * rows.stride; parts.push(Uint32Array.of(rows.tag, n), rows.words.subarray(0, n)) }
    all.unshift(stated(this.time, this.counts, parts))
    this.counts = this.fire = this.flow = null
    this.moves.clear(); this.live.clear(); this.wheels.clear(); this.scrapes.clear()
    return all
  }
}

/** How much longer than the quickest a page's word that bytes have come may take before places are held back, ms. */
const LATE = 150
/** The quickest is looked at again after this long, ms: if nothing since came within LONGER of it, the line is let run empty once and measured anew. */
const LATELY = 5000, LONGER = 40
/** What is sent within this long of itself is one stretch, ms; and the most stretches kept: past it the last one grows. */
const STRETCH = 10, STRETCHES = 256
/**
 * How far behind a page's line is, by what the page says it has got (`got`: all the bytes of its `down` so far). The
 * transport cannot say: it takes 256 KB that nobody sees unsent. Kept here is when each stretch of bytes went, and so
 * how old the oldest is that the page has not got: over the quickest that any was confirmed, and LATE more, the line is
 * behind. The next word that it has caught up makes it a good line again: no speed is guessed and nothing remembered.
 *
 * On a line that is always full the quickest there is would creep up with what stands in it. So where nothing for a
 * while came near it, the line is let run empty, and the next word is the measure: of a full line, or of a longer way.
 */
export class Line {
  total = 0
  got = 0
  /** Whether this page says what it has got: one from before it did never does, and all there is to go by is what the transport says waits. */
  says = false
  quick = Infinity
  lately = Infinity
  since = 0
  /** Places wait until this many bytes are got: the line runs empty of what was sent before, whatever is said once meanwhile. */
  empties = 0
  anew = false
  /** Stretches not all got yet, oldest first: the count of bytes each ends at, and when its first went. */
  stretches: { to: number; at: number }[] = []
  sent(bytes: number, now: number) {
    this.total += bytes
    const last = this.stretches.at(-1)
    if (last && (now - last.at < STRETCH || this.stretches.length >= STRETCHES)) last.to = this.total
    else this.stretches.push({ to: this.total, at: now })
  }
  /** The page's word. One that cannot be (fewer than before, more than were sent) is nothing. */
  heard(got: number, now: number) {
    if (!(got > this.got && got <= this.total)) return
    this.says = true
    this.got = got
    let at = now
    while (this.stretches.length) {
      at = this.stretches[0].at
      if (this.stretches[0].to > got) break
      this.stretches.shift()
    }
    const took = now - at
    this.quick = this.anew ? took : Math.min(this.quick, took)
    this.anew = false
    this.lately = Math.min(this.lately, took)
    if (this.empties && got >= this.empties) { this.empties = 0; this.anew = true }
    this.since ||= now
    if (now - this.since < LATELY) return
    if (this.lately > this.quick + LONGER && this.stretches.length) this.empties = this.total
    this.lately = Infinity
    this.since = now
  }
  /** Whether places wait. `buffered`: what the transport says waits. */
  behind(now: number, buffered: number) {
    if (!this.says) return buffered > 0
    return this.stretches.length > 0 && (this.empties > 0 || now - this.stretches[0].at > this.quick + LATE)
  }
}

/**
 * What an HTTP reader may have waiting here before places are held for it, and how much may gather for one that hardly
 * reads, over what it was given to begin with. One ask of the 8 MB it may be is told twice, as it was asked and as what
 * became of it, in one go and before any reader can have read a byte: this is several of those. (Each frame that waits
 * is the same bytes for every reader, so ten that read nothing hold no more than one.)
 */
const ROOM = 128 << 10, GATHER = 64 << 20
/** One reader of a world's stream over HTTP: a page of this server's own, or the door. */
export class Reader {
  newest = new Newest()
  /** Where it is written to. */ declare res: Writable
  /** Told why it was let go, once it reads too little: whoever made it ends it. */ declare gone: (why: string) => void
  /** The least that has waited to be sent since it began, bytes. */ declare least: number
  constructor(res: Writable, gone: (why: string) => void) {
    this.res = res
    this.gone = gone
    // The whole of what was kept is given at once, and is the log's own bytes: what gathers is counted over that, as it goes.
    this.least = res.writableLength
    res.on('drain', () => this.#release())
  }
  /** Something said once. */
  tell(kind: number, f: Frame) {
    const first = this.newest.ahead(kind, f)
    if (first) this.#write(first)
    this.#write(f)
  }
  /** How something is now. */
  show(kind: number, f: Frame) {
    if (!REPLACED.has(kind)) return this.tell(kind, f)
    if (this.res.writableLength < ROOM && !this.newest.any) return this.#write(f)
    const once = this.newest.hold(kind, f)
    if (once) this.#write(once)
    this.#release()
  }
  #release() {
    if (this.res.destroyed || !this.newest.any || this.res.writableLength >= ROOM) return
    for (const f of this.newest.take()) this.#write(f)
  }
  #write(f: Frame) {
    if (this.res.destroyed) return
    this.res.write(f)
    this.least = Math.min(this.least, this.res.writableLength)
    if (this.res.writableLength > this.least + GATHER) this.gone(`a reader fell ${GATHER >> 20} MB behind the world and was let go`)
  }
}
