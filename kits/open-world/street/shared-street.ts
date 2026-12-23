// SPIKE (#2447, living city): the traffic of one street, shared by every page near it.
//
// Every car in traffic belongs to one page: the one that put it on the road, until it is nearer somebody else. That page
// drives it as it always did (traffic-drive.ts). The others are told where it is ON THE ROAD (which road, how far along,
// how fast, how its speed changes, which road next) at a time on the world's clock, and reckon the rest: the lane path is
// a pure function of those (lane-path.ts), so both pages draw it on the same line at the same moment, not in the past.
// The owner reckons what the others reckon, and says it again only when that is off by more than `OFF` cells. A car at a
// red light costs nothing. A told car stands in `traffic` like any other, so everything that looks at traffic (who
// follows whom, walkers, the density) counts it; only `drive` leaves it alone.
//
// An owner going away hands its cars to whoever is nearer; one that falls silent loses them to whoever is nearest. An
// `epoch` that only grows says whose word on a car is the newer one, and a tie goes to the lower name.
import { along, trafficDriverSeed } from './geometry.ts'
import { TRAFFIC_DRIVEN, type Car, type Road } from './types.ts'
import { isEvicted, unwrapLifecycle } from './vehicles.ts'
import type { TrafficShared } from './traffic-state.ts'

export interface StreetShare {
  /** What the world calls this page. */
  readonly me: string
  /** The world's clock, seconds. */
  now(): number
  others(): readonly { readonly by: string; readonly at: readonly [number, number, number] }[]
  send(bytes: Uint8Array): void
  /** What came since it was last read; emptied by the reader. */
  readonly inbox: { by: string; bytes: Uint8Array }[]
}
/** What a page knows of a car another page drives. */
export interface Told {
  gid: number; by: string; epoch: number
  /** The place it was told at: when (s), where on which road, and the numbers to reckon on from it. */
  t: number; road: Road | undefined; next: Road | undefined; roadHash: number; nextHash: number
  lane: number; s: number; v: number; a: number; shift: number; x: number; z: number; yaw: number
  /** What the road and lane do not say of the place told (a bend's far end not known here): kept until told again. */
  fx: number; fz: number
  /** What the last telling corrected, dying away. */
  ex: number; ez: number; eh: number
  heard: number
  /** Given to this page to drive. */
  given?: boolean
}
interface Said { t: number; at: number; s: number; road: number; next: number; lane: number; v: number; a: number; shift: number; flags: number; full: boolean }

const CAR = 1, PLACE = 2, GONE = 3, GIVE = 4, AGAIN = 5
/** How far off (cells) the others may reckon a car before they are told again, and the longest it goes unsaid (s). */
const OFF = 3, UNSAID = 2, EVERY = 0.1
/** Nobody is told of a car further from them than this; nor is one put on the road or taken off it nearer to them than SEEN. */
const TOLD_REACH = TRAFFIC_DRIVEN + 300, SEEN = 1800
const SILENT = 3.5
export const hashOf = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0 }

/** How far a car goes in `d` seconds from speed `v` with its speed changing by `a`: it never backs up, and gathers for a second at most. */
export function reckon(v: number, a: number, d: number): number {
  if (d <= 0) return v * d
  if (a < 0) { const stop = v / -a; const t = Math.min(d, stop); return v * t + (a * t * t) / 2 }
  const t = Math.min(d, 1)
  return v * t + (a * t * t) / 2 + (v + a * t) * (d - t)
}
const speedAfter = (v: number, a: number, d: number) => Math.max(0, v + a * Math.max(0, Math.min(d, a > 0 ? 1 : d)))
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a))

export function createSharedStreet(tc: TrafficShared, share: StreetShare) {
  const { roads } = tc.world
  const mine = hashOf(share.me) & 0xffff
  const byGid = new Map<number, Car>()
  /** The owned: how far each has gone in all, and what was last said of it. */
  const owned = new Map<Car, { gid: number; epoch: number; gone: number; said: Said | null; v: number; a: number; gaveAt: number; askedAt: number }>()
  const buried = new Map<number, number>(), stolen = new Set<number>()
  const peers = new Set<string>()
  let count = 0, flushed = 0, firstPeer = -Infinity, movedAt = -Infinity
  const stats = { sentBytes: 0, sentMessages: 0, heardBytes: 0, heardMessages: 0, places: 0, cars: 0, given: 0, taken: 0, buried: 0, unknownRoad: 0, unknownModel: 0, jumps: [] as number[], msStep: 0, since: share.now(), asked: 0 }
  /** The time on the world's clock the cars were last put at. */
  let steppedAt = 0, askAt = -Infinity, ask = false

  // ── Roads by a number both pages can work out ──
  const hashes = new WeakMap<Road, number>(), byHash = new Map<number, Road>()
  let hashed = -1, hashedAt = -Infinity
  const roadHash = (r: Road | null | undefined): number => { if (!r) return 0; let h = hashes.get(r); if (h === undefined) hashes.set(r, h = hashOf(r.key)); return h }
  const roadOf = (h: number): Road | undefined => {
    if (!h) return undefined
    const got = byHash.get(h)
    if (got && roads.get(got.key) === got) return got
    const now = share.now()
    if (hashed !== roads.size || now - hashedAt > 1) { hashed = roads.size; hashedAt = now; byHash.clear(); for (const r of roads.values()) byHash.set(roadHash(r), r) }
    return byHash.get(h)
  }
  const models = new Map<number, string>()
  const modelOf = (h: number) => { if (!models.has(h)) for (const id of tc.models.ready.keys()) models.set(hashOf(id), id); return tc.models.ready.get(models.get(h) ?? '') }

  const others = () => share.others()
  const nearestOther = (x: number, z: number, but = ''): { by: string; d: number } | null => {
    let best: { by: string; d: number } | null = null
    for (const o of others()) { if (o.by === but) continue; const d = Math.hypot(o.at[0] - x, o.at[2] - z); if (!best || d < best.d) best = { by: o.by, d } }
    return best
  }
  /** Whether nobody else can see a place, for a car to be put there or taken from there. */
  const unseenByOthers = (x: number, z: number) => (nearestOther(x, z)?.d ?? Infinity) > SEEN

  // ── Writing ──
  const room = new DataView(new ArrayBuffer(48 << 10))
  let at = 0
  const begin = (now: number) => { room.setFloat64(0, now, true); at = 8 }
  const u8 = (v: number) => { room.setUint8(at, v); at += 1 }, i8 = (v: number) => { room.setInt8(at, Math.max(-128, Math.min(127, Math.round(v)))); at += 1 }
  const u16 = (v: number) => { room.setUint16(at, Math.max(0, Math.min(65535, Math.round(v))), true); at += 2 }, u32 = (v: number) => { room.setUint32(at, v >>> 0, true); at += 4 }
  const i16 = (v: number) => { room.setInt16(at, Math.max(-32768, Math.min(32767, Math.round(v))), true); at += 2 }, i32 = (v: number) => { room.setInt32(at, Math.round(v), true); at += 4 }
  const shiftOf = (c: Car) => (c.laneShift ?? 0) + (c.overtakeShift ?? 0) + (c.sirenYieldShift ?? 0)
  const flagsOf = (c: Car) => (tc.hasSirenActive(c) ? 1 : 0) | (c.wait ? 2 : 0)

  /** Says what has to be said of the cars driven here. */
  const flush = (now: number, view: { eye: readonly number[] }) => {
    if (now - flushed < EVERY && now >= flushed) return
    flushed = now
    const near = others()
    if (!near.length) return
    begin(now)
    for (const [c, o] of owned) {
      const d = nearestOther(c.x, c.z)!
      if (d.d > TOLD_REACH) { if (o.said) { u8(GONE); u32(o.gid); u8(o.epoch); o.said = null } continue }
      const s = o.said, shift = shiftOf(c), flags = flagsOf(c), road = roadHash(c.road), next = roadHash(c.next), turning = unwrapLifecycle(c.lifecycle).kind === 'uturn'
      const went = s ? reckon(s.v, s.a, now - s.t) : 0
      const off = s ? Math.max(Math.abs(o.gone - s.at - went), road === s.road ? Math.abs(c.s! - s.s - went) : 0) : Infinity
      // Told as it turns onto each road: the others know one road ahead, and a short one is gone in half a second.
      const turned = s ? road !== s.road || (next !== s.next && c.road!.len - c.s! < 400) || c.lane !== s.lane : true
      const dMe = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
      if (!s?.full) {
        u8(CAR); u32(o.gid); u8(o.epoch); u32(hashOf(c.model.id)); i8(c.paint); u32(c.seed); u8(c.emergency === 'police' ? 1 : c.emergency === 'ambulance' ? 2 : 0); stats.cars++
      }
      if (!s || off > OFF || turned || Math.abs(shift - s.shift) > 2 || flags !== s.flags || now - s.t > UNSAID || turning) {
        u8(PLACE); u32(o.gid); u8(o.epoch); u32(turning ? 0 : road); u32(next); u8(c.lane ?? 0); u16((c.s ?? 0) * 8); u16(c.v * 64); i8(o.a * 2); i8(shift * 2); i32(c.x * 8); i32(c.z * 8); i16(wrap(c.heading) * 10000); u8(flags); u32(roadHash(c.prev)); u8(c.fromLane ?? c.lane ?? 0); stats.places++
        o.said = { t: now, at: o.gone, s: c.s ?? 0, road, next, lane: c.lane ?? 0, v: c.v, a: o.a, shift, flags, full: true }
      }
      // Nearer to them, and by enough that it will not come straight back: theirs to drive.
      if (d.d + 300 < dMe && dMe > 700 && now - o.gaveAt > 1 && c.racer === undefined) { o.gaveAt = now; u8(GIVE); u32(o.gid); u8(o.epoch); u32(hashOf(d.by)); stats.given++ }
      if (at > 40 << 10) break
    }
    for (const [gid, epoch] of buried) { u8(GONE); u32(gid); u8(epoch); stats.buried++ }
    buried.clear()
    if (ask && now - askAt > 1) { ask = false; askAt = now; u8(AGAIN); stats.asked++ }
    if (at === 8) return
    const bytes = new Uint8Array(room.buffer, 0, at).slice()
    stats.sentBytes += bytes.length; stats.sentMessages++
    share.send(bytes)
  }

  // ── Hearing ──
  const drop = (c: Car) => { const i = tc.traffic.indexOf(c); tc.letGo(c); if (i >= 0) tc.traffic.splice(i, 1); if (!isEvicted(c.lifecycle)) tc.freeVehicle(c) }
  const heardCar = (by: string, d: DataView, p: number) => {
    const gid = d.getUint32(p, true), epoch = d.getUint8(p + 4), model = modelOf(d.getUint32(p + 5, true)), paint = d.getInt8(p + 9), seed = d.getUint32(p + 10, true) | 0, em = d.getUint8(p + 14)
    const had = byGid.get(gid)
    if (had || stolen.has(gid)) return
    if (!model) { stats.unknownModel++; return }
    const c = tc.vehicles.alloc({
      id: tc.ids++, model, paint: paint < model.variants.length ? paint : -1, kind: 'traffic', seed,
      lifecycle: { kind: 'driving', queued: false, blockedByObstruction: false, resolvingBlock: false },
      occupant: model.kind === 'robotaxi' ? 'none' : 'seated', x: 0, y: 0, z: 0, heading: 0, pitch: 0, v: 0,
    })
    c.emergency = em === 1 ? 'police' : em === 2 ? 'ambulance' : undefined
    c.lane = 0; c.s = 0; c.prev = null; c.next = null; c.stuck = 0; c.hold = null
    c.told = { gid, by, epoch, t: -Infinity, road: undefined, next: undefined, roadHash: 0, nextHash: 0, lane: 0, s: 0, v: 0, a: 0, shift: 0, x: 0, z: 0, yaw: 0, fx: 0, fz: 0, ex: 0, ez: 0, eh: 0, heard: share.now() }
    c.gid = gid
    byGid.set(gid, c)
  }
  const heardPlace = (by: string, t: number, d: DataView, p: number, now: number) => {
    const gid = d.getUint32(p, true), epoch = d.getUint8(p + 4), c = byGid.get(gid)
    if (!c) { if (!stolen.has(gid)) ask = true; return }
    const mineNow = owned.get(c)
    if (mineNow) {
      // Two pages drive it: the newer word stands, and of two as new the lower name's.
      if (epoch < mineNow.epoch || (epoch === mineNow.epoch && by > share.me)) return
      owned.delete(c); tc.letGo(c)
      c.told = { gid, by, epoch, t: -Infinity, road: undefined, next: undefined, roadHash: 0, nextHash: 0, lane: 0, s: 0, v: 0, a: 0, shift: 0, x: c.x, z: c.z, yaw: c.heading, fx: 0, fz: 0, ex: 0, ez: 0, eh: 0, heard: now }
    }
    const o = c.told!
    if (epoch < o.epoch || (epoch === o.epoch && (by !== o.by ? by > o.by : t <= o.t))) return
    const first = o.t === -Infinity && !mineNow, wasX = c.x, wasZ = c.z, wasH = c.heading
    o.by = by; o.epoch = epoch; o.given = undefined
    o.t = t; o.roadHash = d.getUint32(p + 5, true); o.nextHash = d.getUint32(p + 9, true); o.lane = d.getUint8(p + 13); o.s = d.getUint16(p + 14, true) / 8; o.v = d.getUint16(p + 16, true) / 64; o.a = d.getInt8(p + 18) / 2; o.shift = d.getInt8(p + 19) / 2
    o.x = d.getInt32(p + 20, true) / 8; o.z = d.getInt32(p + 24, true) / 8; o.yaw = d.getInt16(p + 28, true) / 10000
    const flags = d.getUint8(p + 30)
    tc.setSirenFlag(c, (flags & 1) !== 0); c.wait = flags & 2 ? 'queue' : ''
    o.heard = now
    o.road = roadOf(o.roadHash); o.next = roadOf(o.nextHash)
    if (!o.road && o.roadHash) stats.unknownRoad++
    // The bend it is in goes by where it came from.
    const prev = roadOf(d.getUint32(p + 31, true))
    if (o.road && prev && prev.b === o.road.a) { c.prev = prev; c.fromLane = d.getUint8(p + 35) }
    // What the road says of the place told, beside where its owner has it.
    o.fx = 0; o.fz = 0; o.ex = 0; o.ez = 0; o.eh = 0
    put(c, o, t)
    const fx = o.x - c.x, fz = o.z - c.z
    if (Math.hypot(fx, fz) < 40) { o.fx = fx; o.fz = fz }
    put(c, o, now)
    if (first) { if (!tc.traffic.includes(c)) tc.traffic.push(c) }
    else {
      o.ex = wasX - c.x; o.ez = wasZ - c.z; o.eh = wrap(wasH - c.heading)
      const jump = Math.hypot(o.ex, o.ez)
      if (stats.jumps.length < 20_000) stats.jumps.push(jump)
      if (jump > 60) { o.ex = 0; o.ez = 0; o.eh = 0 }
    }
  }
  /** Puts a told car where it is reckoned to be at a time, without what is still being corrected. */
  const put = (c: Car, o: Told, now: number) => {
    const d = Math.min(now - o.t, 4), ds = reckon(o.v, o.a, d)
    c.v = speedAfter(o.v, o.a, d)
    if (!o.road) {
      c.road = undefined; c.heading = o.yaw
      c.x = o.x + Math.cos(o.yaw) * ds; c.z = o.z + Math.sin(o.yaw) * ds
      return
    }
    let road = o.road, s = o.s + ds, lane = o.lane, prev = c.prev && c.prev.b === road.a ? c.prev : null, next: Road | undefined = o.next, from = prev ? c.fromLane : undefined
    while (s >= road.len && next && next !== road) { s -= road.len; from = lane; prev = road; road = next; lane = Math.min(lane, road.lanes - 1); next = undefined }
    c.road = road; c.prev = prev; c.next = next ?? null; c.lane = Math.min(lane, road.lanes - 1); c.fromLane = from; c.s = Math.max(0, Math.min(s, road.len - 0.01))
    c.laneShift = o.shift; c.overtakeShift = 0; c.sirenYieldShift = 0; c.steerYaw = 0
    tc.place(c)
    c.x += o.fx; c.z += o.fz
  }

  const hear = (now: number) => {
    for (const { by, bytes } of share.inbox) {
      stats.heardBytes += bytes.length; stats.heardMessages++
      const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), t = d.getFloat64(0, true)
      for (let p = 8; p < d.byteLength;) {
        const tag = d.getUint8(p++)
        if (tag === CAR) { heardCar(by, d, p); p += 15 }
        else if (tag === PLACE) { heardPlace(by, t, d, p, now); p += 36 }
        else if (tag === GONE) { const c = byGid.get(d.getUint32(p, true)); if (c?.told && c.told.by === by && d.getUint8(p + 4) >= c.told.epoch) { byGid.delete(c.told.gid); drop(c) } p += 5 }
        else if (tag === GIVE) { const c = byGid.get(d.getUint32(p, true)); if (c?.told && c.told.by === by && d.getUint32(p + 5, true) === hashOf(share.me)) c.told.given = true; p += 9 }
        else if (tag === AGAIN) { for (const o of owned.values()) if (now - o.askedAt > 0.5) { o.askedAt = now; o.said = null } }
        else break
      }
    }
    share.inbox.length = 0
  }
  /** This page drives a car it was told of, from where it is now. */
  const take = (c: Car) => {
    const o = c.told!
    c.told = undefined
    owned.set(c, { gid: o.gid, epoch: (o.epoch + 1) & 255, gone: 0, said: null, v: c.v, a: 0, gaveAt: -Infinity, askedAt: -Infinity })
    c.next ??= tc.choose(c.road!, c.model.kind)
    c.stuck = 0; c.wait = ''
    tc.ensureProfile(c)
    stats.taken++
  }

  return {
    stats, owned, byGid, unseenByOthers,
    get anyone() { return others().length > 0 },
    /** Whether cars may be put on the road yet: whoever has just met somebody first hears what is there. */
    get mayFill() { const now = share.now(); return now - firstPeer > 2 && now - Math.max(stats.since, movedAt) > (others().length ? 1.5 : 3) },
    /** Going off at once (a teleport): what is driven here goes to whoever is near it, and the rest is forgotten. */
    leave() {
      const now = share.now()
      begin(now)
      for (const [c, o] of owned) {
        const d = nearestOther(c.x, c.z)
        if (o.said && d && d.d < TOLD_REACH) { u8(GIVE); u32(o.gid); u8(o.epoch); u32(hashOf(d.by)); stats.given++ } else if (o.said) { u8(GONE); u32(o.gid); u8(o.epoch) }
        if (at > 40 << 10) break
      }
      owned.clear(); byGid.clear()
      if (at > 8) { const bytes = new Uint8Array(room.buffer, 0, at).slice(); stats.sentBytes += bytes.length; stats.sentMessages++; share.send(bytes) }
    },
    moved() { movedAt = share.now(); ask = true; askAt = -Infinity },
    get steppedAt() { return steppedAt },
    /** Before `drive`: hears, and puts every told car where it is now. */
    step(dt: number, view: { eye: readonly [number, number, number] | readonly number[] }) {
      const t0 = performance.now(), now = share.now()
      for (const o of others()) if (!peers.has(o.by)) { peers.add(o.by); firstPeer = Math.max(firstPeer, peers.size === 1 ? now : firstPeer); for (const m of owned.values()) m.said = null }
      if (peers.size > others().length) { const here = new Set(others().map((o) => o.by)); for (const p of peers) if (!here.has(p)) peers.delete(p) }
      steppedAt = now
      hear(now)
      const keep = Math.exp(-dt * 6)
      for (let i = tc.traffic.length - 1; i >= 0; i--) {
        const c = tc.traffic[i], o = c.told
        if (!o) continue
        const d = Math.hypot(c.x - view.eye[0], c.z - view.eye[2])
        const silent = now - o.heard > SILENT, other = silent ? nearestOther(c.x, c.z, o.by) : null
        if (o.given || (silent && d < (other?.d ?? Infinity))) {
          // (A road not looked at yet is asked again next frame: only so many are looked at in one.)
          if (o.road && tc.open(o.road)) { take(c); continue }
          if (now - o.heard > SILENT * 3) { byGid.delete(o.gid); drop(c); continue }
        } else if (now - o.heard > SILENT * 3) { byGid.delete(o.gid); drop(c); continue }
        if (!o.road) o.road = roadOf(o.roadHash)
        if (o.road && !o.next) o.next = roadOf(o.nextHash)
        put(c, o, now)
        o.ex *= keep; o.ez *= keep; o.eh *= keep
        c.x += o.ex; c.z += o.ez; c.heading += o.eh
        tc.models.settle(c)
        tc.syncVehicle(c)
      }
      stats.msStep += (performance.now() - t0 - stats.msStep) * 0.05
    },
    /** After `drive`: what this page drives, and what is to be said of it. */
    after(dt: number, view: { eye: readonly number[] }) {
      const t0 = performance.now(), now = share.now(), here = new Set<Car>()
      for (const c of tc.traffic) {
        if (c.told) continue
        here.add(c)
        let o = owned.get(c)
        if (!o) { const gid = ((mine << 16) | (++count & 0xffff)) >>> 0; owned.set(c, o = { gid, epoch: 0, gone: 0, said: null, v: c.v, a: 0, gaveAt: -Infinity, askedAt: -Infinity }); byGid.set(gid, c); c.gid = gid }
        o.gone += c.v * dt
        if (dt > 1e-4) { const a = (c.v - o.v) / dt; o.a += (Math.max(-60, Math.min(40, a)) - o.a) * (1 - Math.exp(-dt * 12)); if (c.v < 0.05) o.a = 0 }
        o.v = c.v
      }
      for (const [c, o] of owned) if (!here.has(c)) { owned.delete(c); byGid.delete(o.gid); if (o.said) buried.set(o.gid, o.epoch) }
      flush(now, view)
      stats.msStep += (performance.now() - t0) * 0.05
    },
    /** Every car in traffic here, as it is drawn: for the check. */
    look: () => tc.traffic.map((c) => ({ gid: c.told?.gid ?? owned.get(c)?.gid ?? 0, told: !!c.told, x: c.x, y: c.y, z: c.z, h: c.heading, v: c.v, model: c.model.id, wait: c.wait ?? '', shown: c.drawnAs ?? '' })),
    /** A car of the street that is a thing of the world from now on: gone from here, on every page as the thing comes. */
    gone(gid: number) {
      stolen.add(gid)
      const c = byGid.get(gid)
      if (!c) return false
      // Its driver is out beside it, on every page at once: the same person, by the car's number, off the same way.
      if (c.model.kind !== 'robotaxi') {
        const ox = Math.sin(c.heading), oz = -Math.cos(c.heading), out = c.model.wide / 2 + 6
        tc.ejectedDrivers.push({ fall: false, seed: trafficDriverSeed(gid), x: c.x + ox * out, y: c.y, z: c.z + oz * out, yaw: Math.atan2(ox, -oz), age: 0, maxAge: 24, fleeDirX: ox, fleeDirZ: oz, struckWay: [ox, 0, oz], stride: 0 })
      }
      owned.delete(c); byGid.delete(gid); drop(c)
      return true
    },
    /** Asks the world for a street car as a thing to drive. */
    steal: (gid: number) => { const c = byGid.get(gid); return c ? tc.steal(c) : Promise.resolve(null) },
    lifecycleOf: (c: Car) => unwrapLifecycle(c.lifecycle).kind,
    along,
  }
}
export type SharedStreet = ReturnType<typeof createSharedStreet>
