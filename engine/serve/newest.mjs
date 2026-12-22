// What a reader of a world's stream that is behind is sent (#2387): all that is said once, in order, and of where
// things are only the newest. Old places used to wait in line with everything else, and on a poor line all of them
// still arrived, seconds late. Here the newest place of each body and person waits outside the line until there is room.
// Used by the world's own stream (world-host.mjs) and by the door's (door.mjs).
import { HERE, LOG, REPLACED, SAID, SHOWN, STATE } from '../page/frames.ts'
import { BORN, BROKE, FIRE, FLOW, GONE, LIVE, MOVES, SCRAPE, WHEELS } from '../page/told.ts'
import { frame } from './protocol.mjs'

/** A frame's head, and the counts a STATE or LOG frame's words begin with (world.mjs `told`): bodies, burning, flowing, released. */
const HEAD = 12, COUNTS = 4

/** The newest row of each body: fixed runs of words, the first the body's id. */
class Rows {
  constructor(tag, stride) { this.tag = tag; this.stride = stride; this.n = 0; this.at = new Map(); this.words = new Uint32Array(stride * 16) }
  /** Where the row of a body is, made if there is none: `was` says which. */
  put(from, k) {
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
  of(id) { const i = this.at.get(id); return i === undefined ? -1 : i * this.stride }
  drop(id) {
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

const low = (word, shift) => (word << (24 - shift)) >> 24
const most = (a, b, shift) => Math.max((a >>> shift) & 255, (b >>> shift) & 255) << shift
const further = (a, b, shift) => ((Math.abs(low(a, shift)) >= Math.abs(low(b, shift)) ? a : b) & (255 << shift))
/**
 * What two answers of one car's tyres are as one (page/living/tyres.ts `readWheels` for the layout, `hearTyres` for the
 * rule, which joins two that come within one drawn frame the same way): how things are is the newer's, and what peaked
 * stays, so a short slide or a landing is not lost. Written over the older, at `at`.
 */
function joinWheels(was, at, is, k) {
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
const rub = (w, k) => { bits[0] = w[k + 4]; const slid = float[0]; bits[0] = w[k + 5]; return slid * float[0] }

/** A STATE frame of some records' words. */
function stated(counts, parts) {
  const all = new Uint32Array(parts.reduce((n, p) => n + p.length, COUNTS))
  all.set(counts)
  let at = COUNTS
  for (const p of parts) { all.set(p, at); at += p.length }
  return frame(STATE, 0, Buffer.from(all.buffer))
}
const said = (f) => { try { return JSON.parse(f.subarray(HEAD).toString('utf8')).by } catch { return undefined } }

/** The newest of what a reader has not been sent yet. What it holds is bounded by the bodies and people there are. */
export class Newest {
  moves = new Rows(MOVES, 8)
  live = new Rows(LIVE, 12)
  wheels = new Rows(WHEELS, 14)
  scrapes = new Rows(SCRAPE, 7)
  counts = null
  fire = null
  flow = null
  people = new Map()
  shown = null
  get any() { return this.counts !== null || this.people.size > 0 || this.shown !== null }

  /**
   * Holds a frame of how things are now (`REPLACED`), in place of what it makes old. Answers with a frame of what in it
   * is said once and does not wait (what struck what, that something asked for is done), or null. A frame of a person
   * or of what is shown is kept as it is: it must not be written over after.
   */
  hold(kind, f) {
    if (kind === HERE) { this.people.set(said(f), f); return null }
    if (kind === SHOWN) { this.shown = f; return null }
    const w = new Uint32Array((f.length - HEAD) >> 2), once = []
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
    // (`released`, the last of the counts, answers one thing asked for: said once, with what goes now.)
    const released = this.counts[3]
    this.counts[3] = 0
    if (!released && !once.length) return null
    return stated([...this.counts.subarray(0, 3), released], once)
  }

  /**
   * A frame that is said once goes ahead of what is held: what is held of a body it takes out, or makes again, is let
   * go. Answers with a frame that must go before it, or null: where someone is, before what they say there.
   */
  ahead(kind, f) {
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
  take() {
    const all = [...this.people.values()]
    if (this.shown) all.push(this.shown)
    this.people.clear(); this.shown = null
    if (this.counts === null) return all
    const parts = []
    if (this.fire) parts.push(this.fire)
    if (this.flow) parts.push(this.flow)
    for (const rows of [this.moves, this.live, this.wheels, this.scrapes]) if (rows.n) { const n = rows.n * rows.stride; parts.push(Uint32Array.of(rows.tag, n), rows.words.subarray(0, n)) }
    all.unshift(stated(this.counts, parts))
    this.counts = this.fire = this.flow = null
    this.moves.clear(); this.live.clear(); this.wheels.clear(); this.scrapes.clear()
    return all
  }
}

/** The least a reader's line may owe before places are held back, bytes, and how long it may take to send it, ms. */
const FLOOR = 8 << 10, OWED = 150
/** How long a line is watched for one measure of its speed, and over how long what is asked of it is averaged, ms. */
const WATCH = 500, ASKED = 4000
/** What share of the speed it was found to have is asked of a line that fell behind. */
const EASE = 0.85
/** A line that pays nothing for so long, ms, has stopped: when it goes on, it is taken for what it was before. */
const STOPPED = 2000
/** How long that is kept to, ms: twice as long each time it falls behind again, to a most. Then how much more it is tried with, a second. */
const KEPT = 30_000, KEPT_MOST = 480_000, TRIED = 0.04
/**
 * How much a line owes, and how fast it pays. The transport takes `room` bytes that nobody can see (SCTP's own buffer:
 * `bufferedAmount` says 0 with all of it unsent), and what is over that is `buffered`. So a line is known to be behind
 * only once its room is full, and what it has paid is known then alone: its speed (`rate`, bytes a ms) is what it paid
 * since the last such moment. Between, what it owes is worked out from that. A line never seen full is never held back.
 */
export class Drain {
  rate = Infinity
  owes = 0
  constructor(room) { this.room = room; this.total = 0; this.asked = 0; this.at = 0; this.since = 0; this.full = false; this.mark = null; this.before = null; this.kept = KEPT; this.until = 0 }
  sent(bytes) { this.total += bytes; this.owes += bytes; this.asked += bytes / ASKED }
  look(now, buffered) {
    const took = Math.max(0, now - this.at)
    this.at = now
    this.since ||= now
    this.asked *= Math.exp(-took / ASKED)
    if (buffered > 0) {
      const paid = this.total - this.room - buffered, { mark } = this
      const speed = mark && now - mark.at >= WATCH && paid > mark.paid ? EASE * (paid - mark.paid) / (now - mark.at) : null
      // Newly full: it is slower than what was asked of it. By no more than half at a time: it may have been asked for little since.
      if (!this.full) {
        this.before = { rate: this.rate, stopped: false }
        // (Averaged over less, on a line this young.)
        const was = Math.min(this.rate, EASE * this.asked / (1 - Math.exp(-Math.max(WATCH, now - this.since) / ASKED)))
        this.rate = speed === null ? was : Math.max(was / 2, Math.min(was, speed))
        this.kept = Math.min(KEPT_MOST, this.kept * 2)
      } else if (speed !== null) this.rate = Math.max(this.rate / 2, speed)
      if (this.full && paid === mark.paid && now - mark.at >= STOPPED) this.before.stopped = true
      if (!this.full || speed !== null) this.mark = { at: now, paid }
      this.full = true
      this.until = now + this.kept
      this.owes = this.room + buffered
      return
    }
    if (this.full && this.before.stopped) this.rate = this.before.rate
    this.full = false
    if (this.rate !== Infinity) {
      this.owes = Math.max(0, Math.min(this.owes, this.room) - this.rate * took)
      if (now > this.until) this.rate *= 1 + TRIED * took / 1000
      // It was tried with four times what it is asked for, and kept up: it is not a slow line any more.
      if (this.rate > 4 * this.asked && this.owes === 0 && now > this.until) this.rate = Infinity
    } else this.owes = 0
  }
  get most() { return Math.max(FLOOR, this.rate * OWED) }
  get behind() { return this.owes > this.most }
  /** How long until it is not, ms. */
  get wait() { return this.behind ? (this.owes - this.most) / this.rate : 0 }
}

/** What an HTTP reader may have waiting here before places are held for it, and how much may gather for one that hardly reads, over what it was given to begin with. */
const ROOM = 128 << 10, GATHER = 8 << 20
/** One reader of a world's stream over HTTP: a page of this server's own, or the door. */
export class Reader {
  newest = new Newest()
  constructor(res, gone) {
    this.res = res
    this.gone = gone
    // The whole of what was kept is given at once, and is the log's own bytes: what gathers is counted over that, as it goes.
    this.least = res.writableLength
    res.on('drain', () => this.#release())
  }
  /** Something said once. */
  tell(kind, f) {
    const first = this.newest.ahead(kind, f)
    if (first) this.#write(first)
    this.#write(f)
  }
  /** How something is now. */
  show(kind, f) {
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
  #write(f) {
    if (this.res.destroyed) return
    this.res.write(f)
    this.least = Math.min(this.least, this.res.writableLength)
    if (this.res.writableLength > this.least + GATHER) this.gone(`a reader fell ${GATHER >> 20} MB behind the world and was let go`)
  }
}
