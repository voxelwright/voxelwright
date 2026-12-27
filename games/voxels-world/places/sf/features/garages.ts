// Garages in the world (#711, garages.ts) as a page feature: each garage's bay is cut into its building once its tiles
// are in, the work runs while the player's car is in one (repair, then respray), the eye watches it from inside the
// bay, and the map pins every garage. The K3's delivery (`deliver`) is a goal to one of them: the intro (#712) calls
// it on escaping, and `?delivery=1` calls it at once from just down the street.
import { BAY_ANGLES, DELIVERY_GARAGE, GARAGES, ORBIT_MOST, bayEdit, bayEye, bayRefusal, fitBay, inBay, mechanicAt, onFloor, orbitEye, phoneBayView, service, standing, CLANK_SOUND, DOOR_SOUND, SPRAY_SOUND, WRENCH_SOUND, type Bay, type GarageSite, type Phase, type Service } from '../garages.ts'
import { garageUi, type GarageUi } from '../garage-ui.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import { GROUND_FREE, GROUND_TAKEN, groundState, stillRefused, type GuardedLand, type Refusal } from '../../../../../engine/page/room-guard.ts'
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { InteriorLand, StorePlaceMeta } from '../../../../../engine/page/interior-blueprint.ts'
import { hasStoreInterior, rawShopToMeta } from '../delivery.ts'
import type { PlacesPayload } from '../../../src/neighborhood.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { MapMarker } from '../../../../../engine/page/minimap.ts'
import { NAMED } from '../../../../../engine/page/moves.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import type { Look } from '../../../../../engine/page/wear.ts'
import type { Respray } from '../../../../../engine/page/paint.ts'
import type { Input } from '../../../../../engine/page/input.ts'
import type { Patch } from '../../../../../engine/page/sound/patch.ts'

const M = 10

export interface GaragesInit {
  driverNote?(): string
  /** Input stack to lock game controls and release pointer lock while the bay card is open (#930). */
  input?: Pick<Input, 'push'>
  /** The world's cells, for measuring a building (walkin-interiors.ts). */
  land: InteriorLand & GuardedLand & { feet_at?(x: number, z: number): number }
  /** Which garages are open: their ids (garages.ts `openGarages`). */
  open: readonly string[]
  /** The places data (bay/places.json), null while it cannot be had: a bay keeps out of the walk-in shops' rooms beside it, as test/sf-garage-doors.mjs fits it. */
  places(): Promise<PlacesPayload | null>
  /** Whether the tiles round a place (metres) are in. */
  ready(xM: number, zM: number): boolean
  /** Puts cells in the world (main.ts, as the walk-ins do) and says which edit it is; whether that edit is still there. */
  lay(edit: Edit): number
  retained(index: number): boolean
  /** The car the player drives, where a car is (cells) and how fast the driven car goes (metres a second). */
  riding(): Thing | null
  where(car: Thing, source?: 'solver'): { at: readonly number[]; front: readonly number[] } | null
  speed(): number
  /** Holds the driven car still. */
  hold(on: boolean): void
  repair(car: Thing): void
  /** Makes the car again in the bay in this paint, facing out, and puts the player in it. */
  remake(car: Thing, at: { x: number; y: number; z: number; yaw: number }, paint: Respray | null): Promise<Thing | null>
  /** The paint a car wears (null: its own). */
  paint(car: Thing): Respray | null
  /** Optional live preview of a picked colour/finish on the car in the bay before committing with `spray`. */
  preview?(car: Thing, paint: Respray | null): void
  /** The work on a car is done: it leaves in this paint. */
  done(car: Thing, paint: Respray | null): void
  /** A phase of the work has begun (the flight recorder's crash box keeps them, #707). */
  phase?(phase: Phase): void
  /** Takes the eye (main.ts `shot`), or gives it back (null); where the eye is now (cells), and where it is put. */
  shot(by: { after(dt: number): void } | null): void
  eye(): { at: readonly number[]; yaw: number; pitch: number }
  /** Whether the picture is taller than wide (a phone held upright: the card is a sheet at its foot). */
  tall(): boolean
  aspect?(): number
  setEye(at: readonly number[], yaw: number, pitch: number): void
  /** The camera's lens (degrees up and down), and setting it. */
  fov(): number
  setFov(degrees: number): void
  /** A sound at a place (cells). */
  sound(patch: Patch, at: readonly number[], force?: number): void
  /** The work as it is seen (cells): a welder's sparks off the car, and a puff of paint (sRGB 0..1) as it is sprayed. */
  sparks(at: readonly number[]): void
  mist(at: readonly number[], colour: readonly [number, number, number]): void
  /** A small, quick puff of paint in the spray gun's jet, thrown `toward` (cells a second). */
  jet(at: readonly number[], toward: readonly number[], colour: readonly [number, number, number]): void
  /** The map: a route to a place (false while the map is not in), its clearing, and opening it. */
  ensureMap(): Promise<boolean>
  route(xM: number, zM: number, name: string): boolean
  unroute(): void
  openMap(): void
  /** Says that the garage of a delivery under way has closed. */
  notice?(text: string): void
}

export interface GaragesFeature extends Feature<'garages', GaragesInit> {
  /**
   * The K3's delivery (#711): the goal to the delivery garage, with its route on the map, for the car the player
   * drives now. The intro (#712) calls it as the chase is escaped. Done when that car is in the bay.
   */
  deliver(toro?: Thing): void
  cancelDelivery(): void
  /** Hold Bay 2 for Mack's scene or a saved return to it, until the player drives out. */
  reserveBay(on: boolean): void
  /** Where the delivery is: not asked, on its way, or done (the car brought in). */
  readonly delivery: 'none' | 'going' | 'done'
  /** The work now, and the bays cut so far. */
  readonly phase: Phase
  readonly bays: readonly Bay[]
  /** Whether a column (cells) is in one of them. */
  inRoom(cx: number, cz: number): boolean
  /** Whether a garage (the delivery's, unless named) is closed: its building has rooms of its own (#2580). One whose tile is not in yet is not. */
  shut(id?: string): boolean
  /** The pins for the map (minimap.ts `markers`): every open garage that is not shut. */
  markers(): readonly MapMarker[]
  /** The mechanic at work in the bay (people.ts), while a car is in one: `seconds` the people's clock. */
  folk(seconds: number): readonly Person[]
  /** Another job's goal on the garages' own strip (features/heist.ts), or none. A delivery under way keeps it. */
  goal(g: { title: string; sub: string } | null): void
  /** The work's controls, as the card's keys are: pick a paint, spray, drive out. */
  pick(paint: Respray | null): void
  spray(): void
  finish(): void
  /** The world was reset: the work stops, the bays are cut again. */
  reset(): void
}

/** The wrench on a garage's pin (garage-ui.ts `WRENCH_SVG`'s path). */
const WRENCH = 'M21.7 6.3a5.5 5.5 0 0 1-7.4 6.9L7 20.5a2.1 2.1 0 0 1-3-3l7.3-7.3a5.5 5.5 0 0 1 6.9-7.4l-3.3 3.3.5 2.5 2.5.5z'
/** How far from a garage its bay is measured and cut (metres): before it can be seen from the street. */
const CUT_NEAR = 320
/** How long the eye takes to go into the bay, and back to the car (seconds). */
const EYE_IN = 0.9, EYE_OUT = 0.7

/** How fast the eye goes to a new place in the bay, once in (per second): the car made again facing the other way. */
const EYE_FOLLOW = 3
/** The centre of the desktop bay sits left of screen centre by about a quarter of the half-field. */
const BAY_OFFSET = 0.25


const ease = (u: number) => (u < 0.5 ? 4 * u * u * u : 1 - (-2 * u + 2) ** 3 / 2)
const turn = (a: number, b: number) => { let d = (b - a) % (Math.PI * 2); if (d > Math.PI) d -= Math.PI * 2; if (d < -Math.PI) d += Math.PI * 2; return d }

let init: GaragesInit | null = null
let leaveInput: (() => void) | null = null
let ui: GarageUi | null = null
let work: Service<Thing> | null = null
let sites: GarageSite[] = []
/** The walk-in shops (delivery.ts `hasStoreInterior`) a bay keeps out of, indexed into 64 m buckets once places data arrives. */
let walkIns: StorePlaceMeta[] | null = null
const WALKIN_BUCKET = 64
let walkInGrid: Map<number, StorePlaceMeta[]> | null = null
let placesAsked = -Infinity
/** Each open garage's bay once measured (null: its building cannot hold one), cached bayEdit, and the edit seq that cut it. */
const fitted = new Map<string, Bay | null>()
/** Why a garage has no bay for now (#2580): kept with the ground that said so, and measured again once that changes. */
const refusals = new Map<string, Refusal>()
/** The garages known to be shut. One stays shut while its tile is away, so its pin does not come and go. */
const shut = new Set<string>()
let shutAsked = 0
const cachedBayEdits = new Map<string, { mack: boolean; edit: Edit }>()
const cut = new Map<string, number>()
let bays: Bay[] = []
let baysDirty = true
let lastCutScanX = -1e9, lastCutScanZ = -1e9, lastCutScanS = -Infinity, cutWorkPending = false
const walkInNeighborsScratch: StorePlaceMeta[] = []

function walkInBucketKey(gx: number, gz: number): number {
  return gx * 131072 + gz
}
function buildWalkInGrid(list: readonly StorePlaceMeta[]): Map<number, StorePlaceMeta[]> {
  const grid = new Map<number, StorePlaceMeta[]>()
  for (let i = 0; i < list.length; i++) {
    const w = list[i]
    const k = walkInBucketKey(Math.floor(w.x / WALKIN_BUCKET), Math.floor(w.z / WALKIN_BUCKET))
    let bucket = grid.get(k)
    if (!bucket) grid.set(k, (bucket = []))
    bucket.push(w)
  }
  return grid
}
function walkInsNear(xM: number, zM: number, radiusM = 52): readonly StorePlaceMeta[] {
  walkInNeighborsScratch.length = 0
  if (!walkInGrid) return walkInNeighborsScratch
  const gx0 = Math.floor((xM - radiusM) / WALKIN_BUCKET), gx1 = Math.floor((xM + radiusM) / WALKIN_BUCKET)
  const gz0 = Math.floor((zM - radiusM) / WALKIN_BUCKET), gz1 = Math.floor((zM + radiusM) / WALKIN_BUCKET)
  const r2 = radiusM * radiusM
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gz = gz0; gz <= gz1; gz++) {
      const bucket = walkInGrid.get(walkInBucketKey(gx, gz))
      if (!bucket) continue
      for (let i = 0; i < bucket.length; i++) {
        const w = bucket[i]
        const dx = w.x - xM, dz = w.z - zM
        if (dx * dx + dz * dz < r2) walkInNeighborsScratch.push(w)
      }
    }
  }
  return walkInNeighborsScratch
}
function syncBaysList(): void {
  if (!baysDirty) return
  baysDirty = false
  bays.length = 0
  for (let i = 0; i < sites.length; i++) {
    const b = fitted.get(sites[i].id)
    if (b && cut.has(b.site.id)) bays.push(b)
  }
}
let delivery: 'none' | 'going' | 'done' = 'none'
let deliveredNow = false
let toro: Thing | null = null
let reserved = false
/** Whether the delivery's route is on the map, and when it was last asked for (seconds). */
let routed = false, routeAsked = -Infinity, deliveryId = 0
/** The eye's way into the bay and out: where it was when it began, and since when (seconds). */
let eyeFrom: { at: number[]; yaw: number; pitch: number } | null = null
let eyeLast: { at: number[]; yaw: number; pitch: number } | null = null
let eyeT = 0, eyeLeaving = false
let shotOn = false
/** How far the player has turned the eye round the car (radians), and which of `BAY_ANGLES` `V` is at. */
let orbit = 0, angle = 0
/** The lens before the bay's eye took over, given back as it lets go, and the one the bay last set (degrees). */
let fovWas: number | null = null, fovNow: number | null = null
const lensBack = (o: GaragesInit) => { if (fovWas !== null) o.setFov(fovWas); fovWas = fovNow = null }
let markers: MapMarker[] = []
let paintShown: Respray | null = null
/** Seconds to the next spark or puff of paint. */
let nextBit = 0
/** The mechanic is hidden for now (owner, 2026-12-05): the work goes on with no one in the bay, its sparks off the car. */
export const MECHANIC_SHOWN = false
/** Where the mechanic stood last (cells), kept as the car leaves so they wave it off from there. */
let mechanic: { at: [number, number, number]; yaw: number } | null = null
/** The mechanic: navy coveralls, a cap, gloves, a wrench in the hand. */
const MECHANIC_LOOK: Look = { coat: '#2c3e5c', legs: '#2c3e5c', shoes: '#141416', wear: ['cap #2c3e5c', 'gloves', 'plain'], carry: [{ on: 'handR', at: [0, -1.6, 0], size: [0.45, 2.8, 0.45], colour: '#9aa0a6', shiny: true }] }
const MECHANIC_SEED = 71_101
/** The work's phase on the last tick (a spray's first cloud goes up as it starts). */
let lastPhase: Phase = 'idle'
/** Seconds to the next puff of the spray gun's jet. */
let nextJet = 0

/** A picked paint as sRGB 0..1 for its mist, a little paler than the coat as spray is (the car's own: a primer grey). */
const mistColour = (r: Respray | null): [number, number, number] => {
  if (!r?.colour) return [0.62, 0.62, 0.6]
  const n = parseInt(r.colour.slice(1), 16), pale = (c: number) => 0.2 + 0.8 * (c / 255)
  return [pale((n >> 16) & 255), pale((n >> 8) & 255), pale(n & 255)]
}
/** A point on a car's flank (cells): along it from the nose (`along` -1 rear .. 1 nose), on a side, at a height. */
function onFlank(at: readonly number[], front: readonly number[], along: number, side: number, up: number): [number, number, number] {
  const fl = Math.hypot(front[0], front[2]) || 1, fx = front[0] / fl, fz = front[2] / fl
  return [at[0] + fx * along * 22 - fz * side * 11, at[1] + up, at[2] + fz * along * 22 + fx * side * 11]
}

const site = (id: string) => GARAGES.find((g) => g.id === id) ?? null

const pins = () => { markers = sites.filter((s) => !shut.has(s.id) && fitted.get(s.id) !== null).map((s) => ({ x: s.x, z: s.z, name: s.name, colour: '#d9822b', glyph: WRENCH })) }

/** A building with rooms of its own stands where this garage's bay goes: no bay, no pin, and no delivery to it. */
function close(o: GaragesInit, s: GarageSite, why: Refusal) {
  refusals.set(s.id, why)
  fitted.delete(s.id)
  cachedBayEdits.delete(s.id)
  if (cut.delete(s.id)) baysDirty = true
  if (!shut.has(s.id)) { shut.add(s.id); pins() }
  endDelivery(o, s)
}
function reopen(id: string) { if (shut.delete(id)) pins() }
function endDelivery(o: GaragesInit, s: GarageSite) {
  if (delivery !== 'going' || s.id !== DELIVERY_GARAGE) return
  garagesFeature.cancelDelivery()
  o.notice?.(`${s.name} is closed.`)
}
/** Asks one shut garage a scan, from any distance: with its building gone it has its pin back before anyone is near. */
function askShut(o: GaragesInit) {
  if (!shut.size) return
  const id = [...shut][shutAsked++ % shut.size], why = refusals.get(id)
  if (why && groundState(o.land, why.ground) !== GROUND_FREE) return
  refusals.delete(id)
  reopen(id)
}

function cutBays(o: GaragesInit, at: readonly number[] | null, seconds: number) {
  const atX = at ? at[0] / M : null
  const atZ = at ? at[2] / M : null
  // Skip scanning all 82 sites on steady frames where the eye barely moved and no garage work is queued.
  if (atX !== null && atZ !== null && !cutWorkPending && !baysDirty && seconds - lastCutScanS < 0.25 && Math.hypot(atX - lastCutScanX, atZ - lastCutScanZ) < 6) {
    return
  }
  if (atX !== null && atZ !== null) { lastCutScanX = atX; lastCutScanZ = atZ }
  lastCutScanS = seconds
  askShut(o)
  // Amortize garage fitting/cutting to at most 1 heavy operation per frame (nearest first),
  // eliminating multi-garage 100+ ms laps.steer spikes when entering dense Mission/SoMa corridors (#1599).
  let bestSite: GarageSite | null = null
  let bestDist2 = Infinity
  let bestKind: 'fit' | 'lay' | null = null
  let pendingCount = 0
  const nearR2 = CUT_NEAR * CUT_NEAR
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i]
    let d2 = 0
    if (atX !== null && atZ !== null) {
      const dx = s.x - atX, dz = s.z - atZ
      d2 = dx * dx + dz * dz
      if (d2 > nearR2) continue
    }
    const bay = fitted.get(s.id)
    if (bay === undefined) {
      const why = refusals.get(s.id)
      if (why && stillRefused(o.land, why)) { if (why.state === GROUND_TAKEN) endDelivery(o, s); continue }
      if (!walkIns) {
        // (Asked again every few seconds until the places data is in: it is fetched once, after the first picture.)
        if (seconds - placesAsked > 4) {
          placesAsked = seconds
          void o.places().then((p) => {
            if (p && !walkIns) {
              walkIns = p.shops.filter((shop) => hasStoreInterior(shop.c)).map((shop) => rawShopToMeta(shop, p))
              walkInGrid = buildWalkInGrid(walkIns)
              cutWorkPending = true
            }
          })
        }
        syncBaysList()
        return
      }
      if (!o.ready(s.x, s.z)) continue
      pendingCount++
      if (d2 < bestDist2) { bestDist2 = d2; bestSite = s; bestKind = 'fit' }
      continue
    }
    if (!bay) continue
    const was = cut.get(s.id)
    if (was === undefined || !o.retained(was)) {
      // The rules or the tile can have changed since it was measured. Until the tile is in the bay waits, and holds up no other.
      const why = bayRefusal(bay, o.land)
      if (why) {
        if (why.state === GROUND_TAKEN) close(o, s, why)
        else if (cut.delete(s.id)) baysDirty = true
        continue
      }
      pendingCount++
      if (d2 < bestDist2) { bestDist2 = d2; bestSite = s; bestKind = 'lay' }
    }
  }
  if (bestSite && bestKind === 'fit') {
    let why = null as Refusal | null
    const bay = fitBay(bestSite, o.land, walkInsNear(bestSite.x, bestSite.z, 52), (r) => { why = r })
    refusals.delete(bestSite.id)
    if (bay || !why) fitted.set(bestSite.id, bay)
    if (!bay) {
      if (why?.state === GROUND_TAKEN) close(o, bestSite, why)
      else if (why) refusals.set(bestSite.id, why)
      else { console.warn(`garage ${bestSite.id} (${bestSite.name}): its building holds no bay`); pins() }
    } else {
      reopen(bestSite.id)
      const mack = (!!toro || reserved) && bestSite.id === DELIVERY_GARAGE
      let cached = cachedBayEdits.get(bestSite.id)
      if (!cached || cached.mack !== mack) {
        cached = { mack, edit: bayEdit(bay, mack, reserved && mack) }
        cachedBayEdits.set(bestSite.id, cached)
      }
      cut.set(bestSite.id, o.lay(cached.edit))
      baysDirty = true
    }
  } else if (bestSite && bestKind === 'lay') {
    const bay = fitted.get(bestSite.id)
    if (bay) {
      const mack = (!!toro || reserved) && bestSite.id === DELIVERY_GARAGE
      let cached = cachedBayEdits.get(bestSite.id)
      if (!cached || cached.mack !== mack) {
        cached = { mack, edit: bayEdit(bay, mack, reserved && mack) }
        cachedBayEdits.set(bestSite.id, cached)
      }
      cut.set(bestSite.id, o.lay(cached.edit))
      baysDirty = true
    }
  }
  cutWorkPending = pendingCount > 1
  syncBaysList()
}

function takeEye(o: GaragesInit, on: boolean) {
  if (on === shotOn) return
  shotOn = on
  if (!on) { lensBack(o); o.shot(null); return }
  fovWas = fovNow = o.fov()
  const e = o.eye()
  eyeFrom = { at: [...e.at], yaw: e.yaw, pitch: e.pitch }
  eyeT = 0
  eyeLeaving = false
  orbit = angle = 0
  o.shot({
    after(dt) {
      eyeT += dt
      // (A car being made again is not followed until it stands in the bay: its first place can be anywhere.)
      const bay = work?.bay, car = work && bay ? (o.riding() ?? null) : null, seen = car ? o.where(car) : null, w = seen && bay && inBay(bay, seen.at, 0) ? seen : null
      if (eyeLeaving) {
        // Back to the chase eye the car's own frame has just put (the pose now), from where the bay's eye was.
        const u = ease(Math.min(1, eyeT / EYE_OUT)), now = o.eye(), from = eyeLast
        if (!from || u >= 1) { shotOn = false; lensBack(o); o.shot(null); return }
        if (fovWas !== null && fovNow !== null) o.setFov(fovNow + (fovWas - fovNow) * u)
        o.setEye(from.at.map((v, i) => v + (now.at[i] - v) * u), from.yaw + turn(from.yaw, now.yaw) * u, from.pitch + (now.pitch - from.pitch) * u)
        return
      }
      if (!bay || !w) { if (eyeLast) o.setEye(eyeLast.at, eyeLast.yaw, eyeLast.pitch); return }
      const tall = o.tall()
      const aspect = o.aspect?.() ?? (tall ? 0 : 16 / 9)
      const phone = tall ? phoneBayView(bay, w.at, w.front, orbit, aspect, fovWas ?? 0) : null
      const to = phone?.eye ?? orbitEye(bay, w.at, bayEye(bay, w.at, w.front), orbit)
      // A driving or arrival lens can be as narrow as 40 degrees. Fit a
      // 10.8 m span across the picture at the car, so a 4.4 m body takes up
      // about half the uncovered bay. Recompute as a drag moves the eye.
      const range = Math.max(1, Math.hypot(to.at[0] - w.at[0], to.at[1] - w.at[1], to.at[2] - w.at[2]))
      const half = Math.max(0.44, Math.min(1.5, 54 / (range * Math.max(1, aspect))))
      const lens = fovWas === null ? null : phone?.fov ?? 360 / Math.PI * Math.atan(half)
      if (!phone) {
        to.yaw += Math.atan(BAY_OFFSET * Math.min(2, aspect) * half / Math.cos(to.pitch))
        to.pitch += Math.atan(0.1 * half)
      }
      if (eyeT < EYE_IN || !eyeLast) {
        // Into the bay from the chase eye, eased.
        const from = eyeFrom ?? to, u = ease(Math.min(1, eyeT / EYE_IN))
        eyeLast = { at: from.at.map((v, i) => v + (to.at[i] - v) * u), yaw: from.yaw + turn(from.yaw, to.yaw) * u, pitch: from.pitch + (to.pitch - from.pitch) * u }
        if (lens !== null && fovWas !== null) o.setFov(fovNow = fovWas + (lens - fovWas) * u)
      } else {
        if (lens !== null && lens !== fovNow) o.setFov(fovNow = lens)
        // Then after the car wherever it is: the car made again facing out has its nose to the other end.
        const k = 1 - Math.exp(-EYE_FOLLOW * dt), was = eyeLast
        eyeLast = { at: was.at.map((v, i) => v + (to.at[i] - v) * k), yaw: was.yaw + turn(was.yaw, to.yaw) * k, pitch: was.pitch + (to.pitch - was.pitch) * k }
      }
      o.setEye(eyeLast.at, eyeLast.yaw, eyeLast.pitch)
    },
  })
}

function step(o: GaragesInit, phase: Phase, bay: Bay | null, through: number) {
  const holdUi = phase !== 'idle' && phase !== 'leaving' && !!bay
  if (holdUi && !leaveInput) {
    leaveInput = o.input?.push({ name: 'garage', solid: true, text: true, still: true, neutralMovement: true }) ?? null
  } else if (!holdUi && leaveInput) {
    leaveInput()
    leaveInput = null
  }
  const opening = through === 0
  if (opening) {
    o.phase?.(phase)
    const car = o.riding(), at = car ? o.where(car)?.at ?? null : null
    if (phase === 'arriving') {
      if (delivery === 'going' && (!toro || car === toro) && bay?.site.id === DELIVERY_GARAGE) { delivery = 'done'; deliveredNow = true; ui?.goal(null); if (routed) o.unroute(); routed = false }
      else deliveredNow = false
      takeEye(o, true)
      if (at) o.sound(DOOR_SOUND, at, 0.7)
    } else if (phase === 'repair' && at) o.sound(WRENCH_SOUND, at, 0.8)
    else if (phase === 'spraying' && at) o.sound(SPRAY_SOUND, at, 0.8)
    else if (phase === 'paint') paintShown = work?.picked ?? null
    else if (phase === 'leaving' || phase === 'idle') {
      if (shotOn && !eyeLeaving) { eyeLeaving = true; eyeT = 0 }
      if (phase === 'leaving' && deliveredNow) {
        deliveredNow = false
        toro = null
        ui?.tip(() => o.openMap())
      }
    }
  } else if (phase === 'repair' && through > 0.5 && through < 0.53) {
    const car = o.riding(), at = car ? o.where(car)?.at : null
    if (at) o.sound(CLANK_SOUND, at, 0.7)
  }
  const mack = !!toro && bay?.site.id === DELIVERY_GARAGE
  ui?.show(phase, bay ? { name: mack ? 'Mack’s Bay 2' : bay.site.name, street: bay.site.street } : null, through, {
    delivered: deliveredNow && !mack,
    mack: deliveredNow && mack,
    driverNote: !deliveredNow && phase === 'repair' ? o.driverNote?.() : undefined,
    paint: phase === 'paint' ? paintShown : undefined,
    vehicle: phase === 'paint' ? o.riding() : undefined,
  })
}

export const garagesFeature: GaragesFeature = {
  id: 'garages',
  get delivery() { return delivery },
  get phase() { return work?.phase ?? 'idle' },
  get bays() { return bays },
  inRoom: (cx, cz) => bays.some((b) => onFloor(b, cx, cz)),
  init(o: GaragesInit) {
    init = o
    sites = o.open.map(site).filter((s): s is GarageSite => !!s)
    pins()
    ui = garageUi({
      pick: (p) => work?.pick(p),
      spray: () => work?.spray(),
      finish: () => work?.finish(),
      camera: () => { angle = (angle + 1) % BAY_ANGLES.length; orbit = BAY_ANGLES[angle].turn; return BAY_ANGLES[angle].name },
      orbit: (radians) => { orbit = Math.max(-ORBIT_MOST, Math.min(ORBIT_MOST, orbit + radians)) },
    })
    work = service<Thing>({
      riding: () => o.riding(),
      where: (car, source) => { const w = o.where(car, source); return w ? { at: w.at, front: w.front, speed: car === o.riding() ? o.speed() : 0 } : null },
      bays: () => bays,
      deliveryCar: () => delivery === 'going' ? toro : null,
      received() {
        if (routed) o.unroute()
        ui?.goal(null)
        garagesFeature.reserveBay(true)
      },
      hold: (on) => o.hold(on),
      repair: (car) => o.repair(car),
      remake: (car, bay, paint, out) => {
        const w = o.where(car)
        // A spray makes it again where it stands; driving out, between the lines facing the door.
        const at = out || !w ? standing(bay) : { x: Math.round(w.at[0]), y: bay.fit.floorYCells, z: Math.round(w.at[2]), yaw: Math.atan2(w.front[0], -w.front[2]) }
        return o.remake(car, at, paint)
      },
      paint: (car) => o.paint(car),
      preview: (car, paint) => o.preview?.(car, paint),
      step: (phase, bay, through) => step(o, phase, bay, through),
      done: (car, _bay, paint) => o.done(car, paint),
    })
  },
  deliver(car) {
    const o = init, s = site(DELIVERY_GARAGE)
    if (!o || !s || delivery === 'going') return
    deliveryId++
    delivery = 'going'
    toro = car ?? null
    if (toro) { cut.delete(DELIVERY_GARAGE); cachedBayEdits.delete(DELIVERY_GARAGE); baysDirty = true; cutWorkPending = true }
    routed = false
    routeAsked = -Infinity
    ui?.goal(toro ? null : { title: 'Deliver the K3', sub: `${s.name}, ${s.street}` })
  },
  cancelDelivery() {
    if (delivery !== 'going') return
    if (routed) init?.unroute()
    ui?.goal(null)
    delivery = 'none'; toro = null; routed = false
  },
  reserveBay(on) {
    if (reserved === on) return
    reserved = on
    cachedBayEdits.delete(DELIVERY_GARAGE)
    cutWorkPending = true
    if (on) {
      delivery = 'done'; toro = null; routed = false
      // Clear the static roller. The animated one now owns the whole opening.
      cut.delete(DELIVERY_GARAGE)
    }
  },
  markers: () => markers,
  shut: (id = DELIVERY_GARAGE) => shut.has(id),
  goal(g) { if (delivery !== 'going') ui?.goal(g) },
  folk(seconds) {
    const o = init, phase = work?.phase ?? 'idle', bay = work?.bay
    if (!MECHANIC_SHOWN || !o || !bay || phase === 'idle') { mechanic = null; return [] }
    const car = phase === 'leaving' ? null : o.riding(), seen = car ? o.where(car) : null, w = seen && inBay(bay, seen.at, 0) ? seen : null
    if (w && phase !== 'finishing') mechanic = mechanicAt(bay, w.at, w.front, o.eye().at, o.tall())
    if (!mechanic) return []
    // At work by the car: hammering the dents out, a spray gun held on it, then waving it off.
    const aim: [number, number, number] | undefined = w ? [w.at[0], w.at[1] + 4, w.at[2]] : undefined
    const move = phase === 'repair' ? { move: NAMED.strike, t: seconds % 0.7, ...(aim ? { aim } : {}) }
      : phase === 'spraying' ? { move: NAMED.aim, t: 1, ...(aim ? { aim } : {}) }
        : phase === 'leaving' || phase === 'arriving' ? { move: NAMED.wave, t: seconds }
          : undefined
    return [{ at: mechanic.at, yaw: mechanic.yaw, seed: MECHANIC_SEED, time: seconds, look: MECHANIC_LOOK, ...(move ? { move } : {}) }]
  },
  pick: (p) => work?.pick(p),
  spray: () => work?.spray(),
  finish: () => work?.finish(),
  reset() {
    work?.cancel()
    cut.clear()
    cachedBayEdits.clear()
    bays.length = 0
    baysDirty = true
    cutWorkPending = true
    lastCutScanS = -Infinity
  },
  onTick(dt, frame) {
    const o = init
    if (!o || !work) return
    // The route goes on the map once the map is in (asked again every few seconds until it is).
    if (delivery === 'going' && !routed && frame.seconds - routeAsked > 3) {
      routeAsked = frame.seconds
      const s = site(DELIVERY_GARAGE)
      const id = deliveryId
      if (s) void o.ensureMap().then(ok => {
        // A later delivery may already be underway when the old map loads.
        if (ok && id === deliveryId && delivery === 'going' && !routed) {
          routed = o.route(s.x, s.z, toro ? 'Mack’s Bay 2' : s.name)
        }
      })
    }
    const car = o.riding(), seen = car ? o.where(car) : null, w = seen && (!work.bay || inBay(work.bay, seen.at, 0)) ? seen : null
    cutBays(o, w?.at ?? o.eye().at, frame.seconds)
    if (reserved) return
    work.tick(dt)
    // The work as it is seen: sparks at the mechanic's wrench while it is mended, a mist of the colour while it is sprayed.
    const phase = work.phase
    if (w && (phase === 'repair' || phase === 'spraying')) {
      // The spray starts with a cloud down both flanks (the coat goes on in the first second, `SPRAY_S`), then thinner.
      for (let k = phase === 'spraying' && lastPhase !== 'spraying' ? 4 : 0; k > 0; k--) o.mist(onFlank(w.at, w.front, (k >> 1) / 1.5 - 0.66, k % 2 ? 1.15 : -1.15, 4 + Math.random() * 8), mistColour(work.picked))
      nextBit -= dt
      if (nextBit <= 0) {
        const r = Math.random(), side = Math.random() < 0.5 ? -1 : 1
        // (Sparks fly where the mechanic's wrench is, at their hand on the car, not off a far flank against the bay's wall.)
        if (phase === 'repair') { o.sparks(mechanic ? [mechanic.at[0] + Math.sin(mechanic.yaw) * 7, mechanic.at[1] + 9 + r * 4, mechanic.at[2] - Math.cos(mechanic.yaw) * 7] : onFlank(w.at, w.front, r * 2 - 1, side, 2 + Math.random() * 6)); nextBit = 0.18 + Math.random() * 0.3 }
        else { o.mist(onFlank(w.at, w.front, r * 2 - 1, side * 1.15, 4 + Math.random() * 8), mistColour(work.picked)); nextBit = 0.22 }
      }
      // The spray gun's jet, from the mechanic's hand onto the car, swept nose to tail and back.
      if (phase === 'spraying' && mechanic) {
        nextJet -= dt
        if (nextJet <= 0) {
          nextJet = 0.035
          const hand = [mechanic.at[0] + Math.sin(mechanic.yaw) * 6, mechanic.at[1] + 14, mechanic.at[2] - Math.cos(mechanic.yaw) * 6]
          const to = onFlank(w.at, w.front, Math.sin(frame.seconds * 2.4) * 0.8, 0, 6), dx = to[0] - hand[0], dy = to[1] - hand[1], dz = to[2] - hand[2], d = Math.hypot(dx, dy, dz) || 1
          // (Along the line from the gun to the car, so it reads as a cone of spray widening onto the paint.)
          const u = 0.12 + Math.random() * 0.78
          o.jet([hand[0] + dx * u, hand[1] + dy * u, hand[2] + dz * u], [dx / d * 140, dy / d * 140, dz / d * 140], mistColour(work.picked))
        }
      }
    } else nextBit = 0
    lastPhase = phase
  },
  onLights(lights: LocalLightSink) {
    // Each bay near the eye is lit from its ceiling, front and back (its LAMP cells glow, but light nothing).
    for (const bay of bays) {
      const { fit } = bay, s = standing(bay), y = fit.floorYCells + Math.round(fit.heightM * M) - 4
      if (Math.hypot(s.x - lights.eyeX, s.z - lights.eyeZ) > 900) continue
      const ax = -fit.nx * fit.depthM * 2.2, az = -fit.nz * fit.depthM * 2.2
      for (const d of [-1, 1]) lights.addPoint(s.x + ax * d, y, s.z + az * d, 1.5, 1.42, 1.28, 75, 34, 0.6, 70)
    }
  },
  destroy() {
    leaveInput?.(); leaveInput = null
    work?.cancel()
    ui?.destroy()
    if (shotOn && init) { lensBack(init); init.shot(null) }
    ui = null; work = null; init = null; shotOn = false
    fitted.clear(); refusals.clear(); shut.clear(); shutAsked = 0; cachedBayEdits.clear(); cut.clear(); bays = []; baysDirty = true; cutWorkPending = false; lastCutScanS = -Infinity; lastCutScanX = -1e9; lastCutScanZ = -1e9; sites = []; markers = []; walkIns = null; walkInGrid = null; placesAsked = -Infinity
    delivery = 'none'; toro = null; deliveredNow = false; routed = false; lastPhase = 'idle'; mechanic = null; reserved = false
  },
}
