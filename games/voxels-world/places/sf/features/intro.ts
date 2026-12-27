// Act 0 starts at speed on the westbound upper deck. Police use the same
// core pilot on the bridge and the street router downtown. The long highway
// test retains its automatic handover and full-width roadblock via ?route=101.
import { roadblocks } from '../../../../../engine/page/road-stream.ts'
import { boxes } from '../../../../../engine/page/edits.ts'
import { BayRun, FORK_M, OPENING_SPEED, bridgeBarricade, downtownRoute, exitMarker, meetsPlanks, seesCar, type Scene } from '../intro/act-zero.ts'
import { GATES, HIDE_GAPS_M, HIDE_MS, HELD_S, PINCER_AHEAD_M, PINCER_M, PINCER_MS, PRESS_FROM_M, PRESS_M, Pressure, SHAKEN_MS, TOWN_GAPS_M, beatFor, roomBeside, type BeatId, type Near, type PressFrame } from '../intro/pressure.ts'
import { introStage, type StageFrame } from '../intro/stage.ts'
import type { MackStory } from '../intro/mack.ts'
import { OPENING_WAIT_S, waitForModel } from '../intro/opening.ts'
import { expectModel } from '../../../../../engine/page/husk-residency.ts'
import type { OpeningHud } from '../intro/run-ui.ts'
import { drawRaceMapLayer, type RaceMapCop, type RaceMapContext, type RaceMapTransform, type RaceMapState } from '../../../../../engine/page/racing/race-minimap.ts'
import type { Feature } from '../../../../../engine/page/feature-registry.ts'
import type { EngineFrame } from '../../../../../engine/page/feature-registry.ts'
import type { Edit } from '../../../../../engine/page/edits.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'
import { introBeats } from '../intro/beats.ts'
import { introPlant } from '../intro/plant.ts'
import { chaseRoadName } from '../intro/road-name.ts'
import { BLOCK_NEAR_M, BLOCK_STAGE_M, CITY_COP_MS, FOLLOW_M, HANDOVER_M, LOST_S, M, PACK, PACK_TOP, POLICE_LIVERY, LANE, PURSUIT_SPEED, RETRY_M, ROADBLOCK_M, Route, START_M, boxesBox, k3Lane, laneOffset, lostFor, packLane, roadblockBoxes } from '../intro/chase.ts'

export type IntroStreet = Pick<Street, 'spawnRacer' | 'spawnDriven' | 'drive' | 'release' | 'pace' | 'where' | 'remove' | 'holdGrid' | 'holdLine' | 'restage' | 'warmAt' | 'snapshot' | 'macro' | 'hasModel' | 'hitCar' | 'policeModel' | 'setSiren'>

export interface IntroInit {
  opening?: {
    hud: OpeningHud
    mack: MackStory
    reveal(): void
    boosted(): boolean
    inCar(car: Thing): boolean
    delivered(): boolean
    /** Whether Mack's garage is closed (features/garages.ts `shut`), so the delivery can never be made. */
    shut?(): boolean
    cancelDelivery(): void
    /** Covers the picture and holds the controls (resolves once it is dark), or gives both back. */
    cover?(on: boolean): Promise<void>
    /** While true on a first run the core drives the Toro (the camera's opening take); the wheel is the player's on the first false. */
    holding?(): boolean
    /** True while the loader still hides the picture (the solver already runs): the car waits at the start until it lifts. */
    covered?(): boolean
    finish(scene: string): void
  }
  /** The model every police car is, for a test that asks for one. Otherwise the street says (`policeModel`). The intro waits for it and never uses another. */
  police?: string
  /** Metres along the route where the K3 starts, and where the player takes over (test hooks; PR 3's skip). */
  from: number
  handover: number
  street(): IntroStreet | null
  /** Whether the world round a place (cells) is in, so a car put there stands on it. */
  ready(x: number, z: number): boolean
  /** The road's top under a column (cells: the first empty cell over it) for a road of `layer` (a deck's own, or the ground's). */
  roadTop(x: number, z: number, layer: number): number
  /** Whether a cell is solid (for reading the barriers either side of the road). */
  solid(x: number, y: number, z: number): boolean
  /** Optional single-call Wasm DDA line-of-sight query (`core.world_los`) avoiding per-step JS→Wasm loops (#1595). */
  los?(ax: number, ay: number, az: number, bx: number, by: number, bz: number): boolean
  /** Brings the world round a place (cells) in, for the page and the physics, so that a car put there stands on it. */
  reach(x: number, z: number): Promise<void>
  /** Makes the K3, black, standing at a place (cells; yaw 0 north, clockwise), the player at its wheel. */
  makeK3(at: { x: number; y: number; z: number; yaw: number }): Promise<Thing | null>
  alive: {
    pilot(thing: Thing, line: Float32Array | null, offset: number, speed: number, follow?: { lead: Thing; gap: number } | null): boolean
    unpilot(thing: Thing): void
    where(thing: Thing): { at: readonly number[]; front: readonly number[] } | null
    place(thing: Thing, at: readonly [number, number, number], heading: number): void
    kick(thing: Thing, speed: readonly [number, number, number]): void
    refit(thing: Thing, wear: number): void
    readonly race: { keep: boolean }
  }
  /** Puts cells in the world and says which edit it was (main.ts `layCells`). */
  lay(edit: Edit): number
  /** The delivery to the garage (garages.ts `deliver`). */
  deliver(car?: Thing): void
  /** Names the road for the location label (bay.ts `nameRoad`), null to name the nearest way again. */
  road(name: string | null): void
  notice(text: string, ms?: number): void
}

export type IntroState = 'off' | 'waiting' | 'pursuit' | 'chase' | 'escaped' | 'failed'

export interface IntroEvent { t: number; kind: string; s: number; note?: string }

export interface IntroFeature extends Feature<'intro', IntroInit> {
  readonly state: IntroState
  readonly scene: Scene | MackStory['scene']
  mapLayer(ctx: RaceMapContext, map: RaceMapTransform): void
  skip(): void
  /** Metres along the route the K3 is (its last fix on it). */
  readonly metres: number
  /** What happened, for a check: begun, handover, roadblock, wrecked, retry, left the route, escaped, failed. */
  readonly events: readonly IntroEvent[]
  /** The police cars (street ids): the pack and the roadblock's. */
  readonly police: readonly number[]
  /** Seconds the police have been out of range (the escape's clock). */
  readonly lost: number
  /** Puts the K3 and the pack at `metres` along the route, driven for the player (`pursuit`) or by them (`chase`). */
  jump(metres: number, mode: 'pursuit' | 'chase'): void
  /** Driving check at the last intersection. Never grants escape or delivery. */
  approachBay(live?: () => boolean): Promise<boolean>
}

/** How long a wreck holds before the K3 is put back (seconds). */
const WRECK_HOLD_S = 1.5
/** The longest a retry waits for the police car's mesh (seconds): the player is driving again within 3 s of the wreck. */
const RETRY_MESH_S = 2.5
/** The solver tells the page a moment after `refit` that the car is whole: until then (seconds) its old wreck is not a new one. */
const MEND_S = 1
/** A repair the solver has not told of by now is lost, and the car is a wreck like any other. */
const MEND_MOST_S = 10
/** A blow on the K3 near the roadblock that slows it faster than this (cells a second, a second: 2 g) is a wreck there. */
const BLOCK_BLOW = 200
/** Driven for the player, a K3 that has not gone this far along the route (cells) in STUCK_S seconds is put back in its lane. */
const STUCK_CELLS = 50, STUCK_S = 3
/** The K3 has left the route when this far off the lanes (metres) for LEFT_S. */
const LEFT_OFF_M = 8, LEFT_S = 0.6
/**
 * The K3 is back on the route once driven BACK_M along it within its lanes, pointing its way (cosine over BACK_ALONG):
 * a distance, not a time, so a slow K3 on a street that crosses under or over the route at a shallow angle (under 15°
 * it would need more than 50 m of a 4-lane carriageway) is not taken for a return.
 */
const BACK_ALONG = 0.8, BACK_M = 50
/** A police car left on the route goes on at this (cells a second) once the K3 has gone. */
const OVERSHOOT = 340
/** A follower's route to the K3 is aimed again this often (seconds). */
const AIM_S = 2
/** A police car asked to come to life (`street.drive`) that has not in this long (seconds) is taken off and made again. */
const WAKE_S = 6
/** A pack car that has not gone this far along the route (cells) in COP_STUCK_S while the K3 goes is taken off and made again. */
const COP_STUCK_CELLS = 60, COP_STUCK_S = 4
/**
 * On the opening's ramp, one this far behind the car (metres) for this long (seconds) is taken off and made again behind it too. The
 * ramp's bends can hold both cruisers to a crawl, which is not stuck, and the press at its foot needs one within 40 m (pressure.ts).
 */
const COP_LEFT_M = 45, COP_LEFT_S = 1.5
/** The core's pilot holds a pack car's front axle this far less than its gap behind the K3's middle (cells): its own middle is then at the gap. */
const AXLE = 15
/** The street's own traffic is held off the roadblock's approach for this far before it (metres). */
const APPROACH_M = 1000
/** The roadblock's police cars are made bodies when the K3 is this near the block (metres). */
const BLOCK_WAKE_M = 500
/** Where the roadblock's cars stand: lane (first, middle, last), metres before the barrier, and turned off the road's way (radians). */
const BLOCK_SPOTS = [{ lane: 0, back: 14, turn: 1.0 }, { lane: 1, back: 20, turn: -1.0 }, { lane: 2, back: 14, turn: 1.0 }]
/**
 * While the K3 is driven for the player the street's own traffic is held off the route from the pack to this far past
 * the handover (metres): the pilot does not see the street's drawn cars, and the K3 ran into the back of them.
 */
const HOLD_PAST_M = 400
/** The hold on the route is made again this often (seconds of the world's), as the street brings the roads ahead in. */
const HOLD_AGAIN_S = 2
/** With the opening's take (`holding`) the car starts this far back, so the player gets the wheel where they always did. */
const TAKE_M = 180
/** Where the run picks up after a failure is kept this often (metres) as the car is driven through town, and how many. */
const CRUMB_CELLS = 50, CRUMBS = 80
/** In town a cruiser is put on the car's own way again this often (seconds), and the line runs on past the car this far (cells). */
const TRAIL_S = 0.5, TRAIL_PAST = 450
/** Nobody follows through a wall the car has just gone through: for this long (seconds) the cruisers take the streets round. */
const DETOUR_S = 6
/** What the car creeps at behind the loader (m/s), and how far it may creep before re-seating on the warmed start. */
const COVERED_MS = 0.5, COVERED_MAX_M = 12
/** Seconds a downtown cruiser holds last-seen tracking through a brief occlusion (curb, pillar, traffic car). */
const SIGHT_GRACE_S = 0.6
/** A cruiser the street had no body for as the player was put back is asked for again this long (seconds), and the player counts as seen meanwhile. */
const OWED_S = 15
/** Hiding starts again with the cruisers on the way the car came: it needs this much of it (metres), and they stand this far apart at least. */
const HIDE_ROOM_M = 32, APART_M = 12
/** The car rolls up South Van Ness at this (m/s) as the cut to the bay lifts. */
const BAY_ROLL_MS = 8
/** The black of that cut lasts no longer than this (real milliseconds): a street that has not come by then is driven to. */
const CUT_WAIT_MS = 10_000

let route = new Route()
let run: BayRun | null = null
let nextSight = 0, nearest = Infinity, lastSeenAt = -Infinity, recovering = false, missedFor = 0
const dots: RaceMapCop[] = []
const radar: RaceMapState = { route: [], loop: false, checkpoints: [], next: 0, rivals: [], cops: dots, markers: [], time: 0 }
let o: IntroInit | null = null
/** The run whose drive has been cut: once each, whether or not the street there came in. */
let cutFor: BayRun | null = null
let state: IntroState = 'off'
let k3: Thing | null = null
let since = 0, clock = 0
const events: IntroEvent[] = []
/** The K3 on the route: its fix (segment), cells along, cells right, cells off; its speed (cells a second). */
const fix = { s: 0, right: 0, d: 0, i: 1 }
let k3Speed = 0, offsetTold = NaN, prevAt: [number, number] | null = null, lastWarmX = NaN, lastWarmZ = NaN
/**
 * Each pack car: its street id (-1 when not on the street), its body once the street made it one (`street.drive`; the
 * core's pilot drives it from then, held at its gap behind the K3), when that was asked, the lane offset its pilot
 * holds, whether its pilot is on the route's line (else a line into the city), its route fix and progress, whether
 * it follows the K3 into the city and when it was last aimed. `owed`: how far back on the way driven (metres) it is
 * still to be made, 0 once it has had a body: one wrecked downtown after that stays wrecked. `close`: when it was last not
 * left behind on the ramp.
 */
interface Cop { id: number; thing: Thing | null; asked: number; offset: number; onRoute: boolean; road: string; gap: number; lane: number; fix: { s: number; right: number; d: number; i: number }; went: { s: number; at: number }; close: number; follows: boolean; aimed: number; owed: number; told?: { role: string; off: number; speed: number; gap: number } }
let pack: Cop[] = []
/** The opening's cruisers after the escape that the player can still see: each stands, and is put away once out of view. */
let leaving: number[] = []
let blockCars: number[] = []
let blockEdit: { boxes: Int32Array; box: [number, number, number, number, number, number] } | null = null
/** The road the location label was last told (`IntroInit.road`), '' for none. */
let roadTold = ''
/** When the hold on the route was last made (`clock`). */
let heldAt = -Infinity
let leftFor = 0, backFrom = -1, left = false, lost = 0, wreckAt = -1, wreckNear = false, held = false, starting = false, jumping = 0, lastSpeed = NaN, headway = { s: 0, at: 0 }
const pose = new Float64Array(5)

// ── The opening's own: the press, the barricades, the beat a failed run goes back to ──
const pressure = new Pressure((kind, note) => log(kind, note))
let laid: ({ boxes: Int32Array; box: [number, number, number, number, number, number] } | null)[] = GATES.map(() => null)
let exitGuide: { boxes: Int32Array; box: [number, number, number, number, number, number] } | null = null
let passed = new Set<string>(), prevS = 0
let pincer: { id: number; thing: Thing | null; at: number; moves: boolean; ramp: boolean } | null = null
interface Crumb { x: number; z: number; s: number }
/** The way driven through town (x, z and how far along it, in cells), while a cruiser saw it: what the police know. */
let trail: Crumb[] = []
/** All of it, seen or not: where a run put back has its cruisers. They are never told it. */
let driven: Crumb[] = []
/** Where the car waits (cells along the route) while the loader is still up, -1 once it has lifted. */
let covered = -1
let expected: { model: string; release: (() => void) | null } = { model: '', release: null }
let corner = NaN, detour = -1, mendedAt = -Infinity, owedAt = -Infinity
/** Repaired for a retry, and not yet told of as whole: a wreck it is still said to be is the one already paid for. */
let mending = false
/** Where hiding began, how fast (metres a second), and the way there. */
let hideAt: { x: number; z: number; dx: number; dz: number; speed: number; way: Crumb[] } | null = null
/** A failed run's way back: the beat, its place, and whether the world is in there. */
let back: { id: BeatId; x: number; z: number; dx: number; dz: number; speed: number; s: number; ready: boolean } | null = null
const nears: Near[] = [{ live: false, ahead: 0, aside: 0 }, { live: false, ahead: 0, aside: 0 }]
const press: PressFrame = { dt: 0, speed: 0, right: 0, way: 0, left: 0, open: 0, city: false, hold: false, due: false, cops: nears }
/** Says a thing once a beat's try: cleared for what is ahead when a run starts again. */
const once = (key: string): boolean => { if (passed.has(key)) return false; passed.add(key); return true }

const log = (kind: string, note?: string) => {
  const event: IntroEvent = { t: +clock.toFixed(2), kind, s: Math.round(fix.s / M), ...(note ? { note } : {}) }
  events.push(event)
  introBeats.emit(event)
}

/** Names the route's road on the location label (on the route, in `pursuit` and `chase`), or lets it go (''). */
function nameRoad(name: string): void {
  if (!o || name === roadTold || introPlant('label')) return
  roadTold = name
  o.road(name || null)
}

function fail(why: string): void {
  nameRoad('')
  expectPolice('')
  state = 'failed'
  o?.opening?.hud.unavailable()
  o?.opening?.reveal()
  if (o) o.alive.race.keep = false
  log('failed', why)
  if (!o?.opening) o?.notice(`The chase could not start: ${why}`, 8000)
}

/** Where the K3's lane is at `s` cells: the street's own lanes about the route's line. */
function k3Offset(lanes: number): number { return laneOffset(k3Lane(lanes), lanes) }

function headingOf(dx: number, dz: number): number { return Math.atan2(dz, dx) }

/** The model of every police car the mission puts on the street: the one a test asked for, else the street's own. */
function policeCar(street: IntroStreet): string { return o!.police ?? street.policeModel() }

/** Keeps the police car's mesh on the GPU from the wait for the first cruiser to the escape, and again from a wreck after it. */
function expectPolice(model: string): void {
  if (model === expected.model) return
  expected.release?.()
  expected = { model, release: model ? expectModel(model) : null }
}

/** Puts a pack car on the street `gap` metres behind `sCells`; false while the street cannot. */
function spawnCop(street: IntroStreet, c: Cop, sCells: number, hidden: boolean): boolean {
  const p = route.spot(sCells - c.gap * M, fix.i), lane = packLane(p.lanes, c.lane), off = laneOffset(lane, p.lanes)
  const at: [number, number] = [p.x - p.dz * off, p.z + p.dx * off]
  const made = street.spawnRacer({ at, heading: headingOf(p.dx, p.dz), model: policeCar(street), variant: POLICE_LIVERY, layer: p.layer, emergency: 'police', line: route.line, speed: k3Speed, ...(hidden ? { hidden: true } : {}) })
  if (!made) {
    // Where the street has no road (parts of the bridge's west span have no street life): made a body straight away.
    if (introPlant('drawn') || !o!.ready(at[0], at[1])) return false
    const driven = street.spawnDriven({ at: [at[0], o!.roadTop(Math.round(at[0]), Math.round(at[1]), p.layer), at[1]], heading: headingOf(p.dx, p.dz), model: policeCar(street), variant: POLICE_LIVERY, emergency: 'police', speed: k3Speed, ...(hidden ? { hidden: true } : {}) })
    if (!driven) return false
    c.id = driven.id; c.road = ''; c.follows = false; c.aimed = -Infinity; c.thing = null; c.asked = clock; c.onRoute = true; c.offset = off
    c.fix.i = p.i; c.fix.s = sCells - c.gap * M; c.went = { s: c.fix.s, at: clock }
    bodyFor(street, c, driven.id, driven.body)
    return true
  }
  c.id = made.id; c.road = made.road; c.follows = false; c.aimed = -Infinity; c.thing = null; c.asked = clock; c.onRoute = true; c.offset = off
  c.fix.i = p.i; c.fix.s = sCells - c.gap * M; c.went = { s: c.fix.s, at: clock }
  street.pace(made.id, k3Speed)
  // A body the core's pilot drives, once the street has made it one (its look's hero: the livery, light bar, strobes).
  if (introPlant('drawn')) return true
  bodyFor(street, c, made.id, street.drive(made.id))
  return true
}

/** Once pack car `id` is a body, the core's pilot drives it at its gap behind the K3 (a car since gone is taken off). */
function bodyFor(street: IntroStreet, c: Cop, id: number, body: Promise<Thing | null>): void {
  void body.then((thing) => {
    if (c.id !== id) { if (thing) street.remove(id); return }
    if (!thing || !k3 || !o) return
    c.thing = thing; c.owed = 0
    o.alive.pilot(thing, route.line, c.offset, PACK_TOP, { lead: k3, gap: c.gap * M - AXLE })
  })
}

/** Takes a pack car off the street (and its body, if it has one): it is made again behind. */
function dropCop(street: IntroStreet | null, c: Cop): void {
  if (c.id >= 0) street?.remove(c.id)
  c.id = -1; c.thing = null; c.told = undefined
}

function clearPack(street: IntroStreet | null): void {
  for (const c of pack) dropCop(street, c)
  for (const id of leaving.splice(0)) street?.remove(id)
  pack = (o?.opening ? [{ gap: 14, lane: -1 }, { gap: 17, lane: 1 }] : PACK).map((p) => ({ id: -1, thing: null, asked: 0, offset: 0, onRoute: true, road: '', gap: p.gap, lane: p.lane, fix: { s: 0, right: 0, d: 0, i: 1 }, went: { s: 0, at: 0 }, close: 0, follows: false, aimed: -Infinity, owed: 0 }))
}

/** Puts the K3 at `sCells` in its lane, facing the route's way, moving at `speed` (cells a second). */
function putK3(sCells: number, speed: number): void {
  if (!o || !k3) return
  const p = route.spot(sCells, fix.i), off = k3Offset(p.lanes), x = p.x - p.dz * off, z = p.z + p.dx * off
  o.alive.place(k3, [x, o.roadTop(Math.round(x), Math.round(z), p.layer) + 8, z], headingOf(p.dx, p.dz))
  o.alive.kick(k3, [p.dx * speed, 0, p.dz * speed])
  k3Speed = speed
  route.project(x, z, p.i, fix)
  prevAt = null
}

async function begin(): Promise<void> {
  const init = o!
  // The opening's take runs on a first start only: a retry hands over at once, at the beat it failed in.
  const hold = !!init.opening && !recovering && !!init.opening.holding?.()
  const from = back && back.s >= 0 ? back.s / M : init.from - (hold ? TAKE_M : 0)
  const p = route.spot(from * M), off = k3Offset(p.lanes)
  const x = back?.s === -1 ? back.x : p.x - p.dz * off, z = back?.s === -1 ? back.z : p.z + p.dx * off
  const y = init.roadTop(Math.round(x), Math.round(z), p.layer)
  const car = await init.makeK3({ x, y: y + 2, z, yaw: Math.atan2(p.dx, -p.dz) })
  if (o !== init || state !== 'waiting') return
  if (!car) { fail('the car could not be made'); return }
  k3 = car
  // Asked after the player's car, whose own wait ends with the mesh pass running. Nothing but the marked car may stand in for the police.
  const police = expected.model
  // A car made again after a wreck has had its wait in `wayBack`.
  const shown = recovering || await waitForModel(police, () => o === init && state === 'waiting')
  if (o !== init || state !== 'waiting') return
  if (!shown) { fail(`the police car (${police}) was not drawn`); return }
  init.alive.race.keep = true
  if (init.opening && back) {
    again(init, init.street())
    return
  }
  fix.i = p.i
  putK3(from * M, init.opening ? OPENING_SPEED : 30 * M)
  if (init.opening) {
    run = newRun(init, 'bridge')
    init.opening.hud.cue('opening')
    recovering = false
  }
  clearPack(init.street())
  if (init.opening) {
    const street = init.street()
    if (street) for (const c of pack) spawnCop(street, c, fix.s, false)
  }
  log('begun')
  if (init.opening?.covered?.()) covered = from * M
  state = hold || covered >= 0 || init.from < init.handover ? 'pursuit' : 'chase'
  if (state === 'pursuit') pilot(true)
  else log('handover')
  init.opening?.reveal()
}

/** Puts the car and its cruisers at `s` cells along the route in their places, all at the opening's speed. */
function reform(init: IntroInit, s: number): void {
  putK3(s, OPENING_SPEED)
  offsetTold = NaN
  pilot(true)
  for (const c of pack) if (c.thing?.alive) {
    const at = s - c.gap * M, p = route.spot(at), off = laneOffset(packLane(p.lanes, c.lane), p.lanes), x = p.x - p.dz * off, z = p.z + p.dx * off
    init.alive.place(c.thing, [x, init.roadTop(Math.round(x), Math.round(z), p.layer) + 8, z], headingOf(p.dx, p.dz))
    init.alive.kick(c.thing, [p.dx * OPENING_SPEED, 0, p.dz * OPENING_SPEED])
    c.fix.i = p.i; c.fix.s = at; c.went = { s: at, at: clock }
  }
}

/** A run from `scene` on, with every clock of the last one put back. */
function newRun(init: IntroInit, scene: Scene): BayRun {
  nextSight = 0; nearest = Infinity; lastSeenAt = -Infinity; lost = 0; missedFor = 0; left = false; wreckAt = -1; prevS = fix.s; corner = NaN; detour = -1
  pressure.reset()
  passed = new Set(GATES.filter((g) => g.at < fix.s / M).map((g) => `gate ${g.at}`))
  for (const m of PRESS_M) if (m + 60 < fix.s / M) passed.add(`press ${m}`)
  heldAt = -Infinity
  return new BayRun((cue) => { log(cue); init.opening!.hud.cue(cue) }, scene)
}

/** Where the beat that failed starts, for `again`. The world there is asked for at once, not after the wreck is held. */
function wayBack(init: IntroInit, m: number): void {
  const beat = beatFor(run?.scene ?? 'bridge', m, route.length / M)
  const hide = beat.id === 'hide' ? hideAt : null
  // Wrecked before there was room behind the hiding place for its cruisers: the straight at the ramp's foot.
  const at = beat.at >= 0 ? beat.at : route.length / M - 40
  const p = route.spot(at * M), off = k3Offset(p.lanes)
  const here = hide ? { x: hide.x, z: hide.z, dx: hide.dx, dz: hide.dz, s: -1 } : { x: p.x - p.dz * off, z: p.z + p.dx * off, dx: p.dx, dz: p.dz, s: at * M }
  const to = { id: hide || beat.id !== 'hide' ? beat.id : 'downtown' as BeatId, ...here, speed: (hide ? hide.speed : beat.speed) * M, ready: false }
  back = to
  // Let go at the escape, so after it the cruisers' mesh may be gone. The retry waits for it as long as a retry may take, and no longer.
  const street = init.street(), police = street ? policeCar(street) : ''
  expectPolice(police)
  const shown = waitForModel(police, () => back === to, performance.now() + RETRY_MESH_S * 1000)
  void Promise.all([init.reach(to.x, to.z), shown]).then(() => { to.ready = true }, (e) => { if (back === to) fail(String(e)) })
}

/** Puts the car, mended and rolling, at the start of the beat that failed, the cruisers formed up behind it. */
function again(init: IntroInit, street: IntroStreet | null): void {
  const to = back!
  if (!k3) return
  init.alive.refit(k3, 0)
  mendedAt = clock
  mending = true
  init.alive.race.keep = true
  clearPack(street)
  // What the last try struck, and the queue behind it, would stand across the one lane off the ramp in every try after.
  const ahead = to.s >= 0 ? route.stretch(to.s - 110 * M, route.length) : null
  const gone = street?.restage(ahead && [...ahead.line, ...straight], ahead ? [...ahead.layers, 0, 0, 0, 0] : undefined)
  if (gone) log('cleared', `${gone}`)
  if (to.s >= 0) {
    fix.i = route.nearest(to.x, to.z)
    putK3(to.s, to.speed)
  } else {
    init.alive.place(k3, [to.x, init.roadTop(Math.round(to.x), Math.round(to.z), 0) + 8, to.z], headingOf(to.dx, to.dz))
    init.alive.kick(k3, [to.dx * to.speed, 0, to.dz * to.speed])
    k3Speed = to.speed
    prevAt = null
  }
  run = newRun(init, to.id === 'hide' ? 'hide' : to.id === 'downtown' ? 'boost' : 'bridge')
  if (to.s >= 0) {
    trail = []; driven = []; hideAt = null
    if (street) for (const c of pack) spawnCop(street, c, fix.s, false)
  } else {
    left = true
    trail = hideAt!.way.slice(); driven = hideAt!.way.slice()
    owe((c) => { c.follows = true; return true })
    if (street) for (const c of pack) spawnBehind(street, c)
  }
  recovering = false
  starting = false
  back = null
  state = 'chase'
  log('retry', to.id)
}

/** Marks the cruisers `which` picks as still to be made on the way the car came. */
function owe(which: (c: Cop) => boolean): void {
  pack.forEach((c, i) => { if (which(c)) { c.owed = HIDE_GAPS_M[i]; owedAt = clock } })
}

/** How much way the car has behind it (metres). */
const wayBehind = () => driven.length ? (driven[driven.length - 1].s - driven[0].s) / M : 0

/** Puts a cruiser in town on the way the car came, `owed` metres back or as far as there is. It is asked for again until it has a body. */
function spawnBehind(street: IntroStreet, c: Cop): void {
  const init = o!, room = wayBehind()
  if (room < HIDE_ROOM_M) return
  const gap = Math.min(c.owed, room - (HIDE_GAPS_M[1] - c.owed > 0 ? APART_M : 0)) * M, end = driven.length - 1
  let i = end
  while (i > 1 && driven[end].s - driven[i].s < gap) i--
  const q = driven[i], r = driven[i - 1], heading = headingOf(q.x - r.x, q.z - r.z)
  if (!init.ready(q.x, q.z)) return
  for (const other of pack) if (other !== c && other.id >= 0 && street.where(other.id, pose) && Math.hypot(pose[0] - q.x, pose[2] - q.z) < APART_M * M / 2) return
  const made = street.spawnDriven({ at: [q.x, init.roadTop(Math.round(q.x), Math.round(q.z), 0), q.z], heading, model: policeCar(street), variant: POLICE_LIVERY, emergency: 'police', speed: HIDE_MS * M })
  if (!made) return
  c.id = made.id; c.asked = clock; c.onRoute = false; c.offset = 0
  void made.body.then((thing) => {
    if (c.id !== made.id) { if (thing) street.remove(made.id); return }
    if (!thing) { dropCop(street, c); return }
    c.thing = thing; c.owed = 0
  })
}

/** Tells the core to drive the K3 along the route (`fresh`: its line again), in the lane for where it is. */
function pilot(fresh: boolean): void {
  if (!o || !k3) return
  const speed = o.opening ? OPENING_SPEED : PURSUIT_SPEED
  const off = k3Offset(route.spot(fix.s, fix.i).lanes)
  if (!fresh && off === offsetTold) return
  offsetTold = off
  o.alive.pilot(k3, fresh ? route.line : null, off, speed)
}

/** The roadblock: its barriers laid and its police cars stood across the lanes in front of them. */
function stageBlock(street: IntroStreet): void {
  if (!o) return
  const init = o
  if (!blockEdit) {
    const s = ROADBLOCK_M * M, p = route.spot(s), top = (x: number, z: number) => init.roadTop(x, z, p.layer)
    // Out from the line to the barriers either side, read off the cells (a deck's parapet, a median wall).
    const y = top(Math.round(p.x), Math.round(p.z))
    const edge = (side: number) => {
      for (let a = 20; a <= 160; a++) {
        const cx = Math.round(p.x - p.dz * a * side), cz = Math.round(p.z + p.dx * a * side)
        if (init.solid(cx, y + 4, cz)) return a + 2
      }
      return 160
    }
    const boxes = roadblockBoxes(route, s, -edge(-1), edge(1), top)
    if (!boxes.length) return
    roadblocks.push(p.x / M, p.z / M)
    blockEdit = { boxes, box: boxesBox(boxes) }
    init.lay({ words: (() => { const w = new Int32Array(2 + boxes.length); w[0] = 5; w[1] = boxes.length / 7; w.set(boxes, 2); return w })(), box: blockEdit.box })
    log('roadblock', `${(boxes.length / 14) | 0} columns`)
  }
  // The street's own cars kept off the approach (from 1 km before it to the block): nothing there reads as more police,
  // or stands in the way of the only way through.
  if (clock - heldAt >= HOLD_AGAIN_S) {
    heldAt = clock
    const { line, layers } = route.stretch((ROADBLOCK_M - APPROACH_M) * M, (ROADBLOCK_M + 30) * M), was = held
    held = street.holdLine(line, layers).length > 0
    if (held && !was) log('approach held')
  }
  // Its three Interceptors, made once the K3 is near (bodies: its look's hero, with the livery and strobes, and what it
  // strikes there is solid; not sooner, as a body is put on the physics' world, which holds the cells only round the
  // K3). Parked across the lanes, turned to show their doors and light bars, staggered in front of the barrier: nose-on
  // against it, dark on its white, they read as part of it from where it is first seen.
  if (blockCars.length < BLOCK_SPOTS.length && fix.s > (ROADBLOCK_M - BLOCK_WAKE_M) * M) {
    const lanes = route.spot(ROADBLOCK_M * M).lanes
    for (const spot of BLOCK_SPOTS.slice(blockCars.length)) {
      const line = introPlant('blockline'), p = route.spot((ROADBLOCK_M - (line ? 9 : spot.back)) * M)
      const lane = [0, Math.floor(lanes / 2), lanes - 1][spot.lane], off = laneOffset(lane, p.lanes), x = p.x - p.dz * off, z = p.z + p.dx * off
      if (!init.ready(x, z)) break
      const made = street.spawnDriven({ at: [x, init.roadTop(Math.round(x), Math.round(z), p.layer), z], heading: headingOf(p.dx, p.dz) + (line ? 0 : spot.turn), model: policeCar(street), variant: POLICE_LIVERY, emergency: 'police' })
      if (!made) break
      blockCars.push(made.id)
      void made.body.then((thing) => { if (thing && !blockCars.includes(made.id)) street.remove(made.id) })
    }
  }
}

/** Takes the roadblock away: its cells back to air, its cars off the street. */
function clearBlock(street: IntroStreet | null): void {
  if (blockEdit && o) {
    const b = blockEdit.boxes, air = new Int32Array(b.length)
    for (let i = 0; i < b.length; i += 7) { air.set(b.subarray(i, i + 6), i); air[i + 6] = 0 }
    const w = new Int32Array(2 + air.length); w[0] = 5; w[1] = air.length / 7; w.set(air, 2)
    o.lay({ words: w, box: blockEdit.box })
  }
  for (const g of laid) if (g && o) {
    const air = g.boxes.slice()
    for (let i = 6; i < air.length; i += 7) air[i] = 0
    o.lay(boxes(air, g.box))
  }
  if (exitGuide && o) {
    const air = exitGuide.boxes.slice()
    for (let i = 6; i < air.length; i += 7) air[i] = 0
    o.lay(boxes(air, exitGuide.box))
  }
  laid = GATES.map(() => null)
  exitGuide = null
  pincer = null
  roadblocks.length = 0
  blockEdit = null
  if (held && state !== 'pursuit') { street?.holdGrid(null); held = false }
  for (const id of blockCars) street?.remove(id)
  blockCars = []
}

/** A line from a police car to the K3 through the city (x, z cells), by the street's router; null without one. */
function cityLine(street: IntroStreet, from: readonly number[], heading: number, to: readonly number[]): Float32Array | null {
  const r = street.macro.router
  if (!r) return null
  const e0 = r.nearest(from[0], from[2], 400, 0, Math.cos(heading), Math.sin(heading)), e1 = r.nearest(to[0], to[2], 400, 0)
  if (e0 < 0 || e1 < 0) return null
  const out = new Int32Array(1024), k = e0 === e1 ? 0 : r.route(-1, r.graph.edgeFrom[e1], 'interceptor', out, e0)
  const pts: number[] = [from[0], from[2]]
  for (const e of [e0, ...out.subarray(0, Math.max(0, k)), e1]) for (let t = 0; t <= 1.0001; t += 0.1) { r.pointAt(e, t); pts.push(r.nearX, r.nearZ) }
  pts.push(to[0], to[2])
  return pts.length >= 4 ? Float32Array.from(pts) : null
}

/** The way the car came through town, from where a cruiser is and on past the car, or null when it is not on it. */
function trailLine(x: number, z: number, w: { at: readonly number[]; front: readonly number[] }): Float32Array | null {
  if (clock < detour) return null
  let best = 60 * M, from = -1
  for (let i = 0; i < trail.length; i++) { const d = Math.hypot(trail[i].x - x, trail[i].z - z); if (d < best) { best = d; from = i } }
  if (from < 0) return null
  const pts = [x, z]
  for (let i = from + 1; i < trail.length; i++) if ((trail[i].x - x) ** 2 + (trail[i].z - z) ** 2 > 400) pts.push(trail[i].x, trail[i].z)
  const n = Math.hypot(w.front[0], w.front[2]) || 1
  const ahead = (w.at[0] - x) * w.front[0] + (w.at[2] - z) * w.front[2] > 0
  if (ahead) pts.push(w.at[0], w.at[2])
  pts.push(w.at[0] + (w.front[0] / n) * TRAIL_PAST, w.at[2] + (w.front[2] / n) * TRAIL_PAST)
  return Float32Array.from(pts)
}

/** Drives one of the opening's cruisers to its order (pressure.ts): the gap behind, level with the car, or ahead of it. */
function hunt(street: IntroStreet, init: IntroInit, c: Cop, w: { at: readonly number[]; front: readonly number[] }): void {
  if (!k3 || !c.thing) return
  const order = pressure.orders[pack.indexOf(c)], road = route.spot(fix.s, fix.i)
  const nth = pack.indexOf(c), top = left ? (pressure.shaken ? SHAKEN_MS : CITY_COP_MS) * M : PACK_TOP
  let line: Float32Array | null = null
  if (left) {
    if (clock - c.aimed >= TRAIL_S || c.aimed === -1) {
      // Far off the car's way (a wrong turn, a push): the street's router brings it back.
      line = trailLine(pose[0], pose[2], w)
      if (!line && clock - c.aimed >= AIM_S) line = cityLine(street, [pose[0], pose[1], pose[2]], pose[3], w.at)
      if (line) c.aimed = clock
    }
    c.onRoute = false
  } else {
    route.project(pose[0], pose[2], c.fix.i, c.fix)
    if (!c.onRoute || c.aimed === -1) line = route.line
    if (!c.told) line = route.line
    c.onRoute = true; c.aimed = clock
    if (c.fix.s - c.went.s > COP_STUCK_CELLS || k3Speed < 50 || order.role !== 'tail') c.went = { s: c.fix.s, at: clock }
    else if (clock - c.went.at > COP_STUCK_S) { log('police stuck', `${c.gap} m`); dropCop(street, c); return }
    const far = fix.s - c.fix.s
    if (order.role !== 'tail' || fix.s < FORK_M * M || far < COP_LEFT_M * M) c.close = clock
    else if (clock - c.close > COP_LEFT_S) { log('police left behind', `${Math.round(far / M)} m`); dropCop(street, c); return }
  }
  const at = route.spot(c.fix.s, c.fix.i), half = (road.lanes * LANE) / 2 - 10
  const beside = Math.max(-half, Math.min(half, fix.right + order.aside))
  const off = left ? order.aside : order.role === 'tail' && !order.aside ? laneOffset(packLane(at.lanes, c.lane), at.lanes) : beside
  c.offset = off
  const speed = order.role === 'front' ? Math.min(top, order.speed * M) : top, was = c.told
  // In town, close the tail gap down to bumper-to-bumper arrest distance when the player slows or stops,
  // instead of politely parking 22 m behind a stationary car.
  const townGapM = Math.min(TOWN_GAPS_M[nth], Math.max(6 + nth * 6, (k3Speed / M) * (1.4 + nth * 0.5)))
  const gap = order.role === 'beside' ? 0 : (left ? townGapM : c.gap) * M - AXLE
  // Told again only when it changes by what a driver could see: each telling makes the core look for the car anew.
  if (!line && was && was.role === order.role && Math.abs(was.off - off) < 2 && Math.abs(was.speed - speed) < 4 && Math.abs(was.gap - gap) < 15) return
  c.told = { role: order.role, off, speed, gap }
  if (order.role === 'front') init.alive.pilot(c.thing, line, off, speed, null)
  else if (!line && was?.role === order.role && Math.abs(was.gap - gap) < 15) init.alive.pilot(c.thing, null, off, speed)
  else init.alive.pilot(c.thing, line, off, speed, { lead: k3, gap })
}

/** Reads where the cruisers are from the car, steps the press and tells each cruiser its part in it. */
function stepPress(street: IntroStreet, init: IntroInit, story: BayRun, w: { at: readonly number[]; front: readonly number[] } | null, dt: number): void {
  if (!w || !k3) return
  const m = fix.s / M, road = route.spot(fix.s, fix.i), way = Math.atan2(w.front[2], w.front[0])
  pack.forEach((c, i) => {
    const n = nears[i]
    n.live = !!c.thing && c.id >= 0 && street.where(c.id, pose) && (!left || story.seen)
    if (!n.live) return
    if (left) {
      const dx = pose[0] - w.at[0], dz = pose[2] - w.at[2]
      n.ahead = (dx * Math.cos(way) + dz * Math.sin(way)) / M; n.aside = -dx * Math.sin(way) + dz * Math.cos(way)
      // On another street, or round the last corner: not a car beside this one.
      if (Math.abs(n.aside) > 70) n.ahead = -Infinity
    } else {
      route.project(pose[0], pose[2], c.fix.i, c.fix)
      n.ahead = (c.fix.s - fix.s) / M; n.aside = c.fix.right - fix.right
    }
  })
  press.dt = dt; press.speed = k3Speed / M; press.right = fix.right; press.city = left
  press.way += Math.atan2(Math.sin(way - press.way), Math.cos(way - press.way))
  if (left) {
    // What is beside the car in town is read off the world: a wall, a parked row or open street.
    const clear = (side: number) => {
      for (let a = 14; a <= 42; a += 4) for (const h of [6, 10]) if (init.solid(Math.round(w.at[0] - Math.sin(way) * a * side), Math.round(w.at[1] + h), Math.round(w.at[2] + Math.cos(way) * a * side))) return a - 4
      return 42
    }
    press.left = clear(-1); press.open = clear(1)
  } else Object.assign(press, roomBeside(fix.right, road.lanes))
  press.due = false
  for (const at of PRESS_M) if (!left && m >= at && m < at + 60 && !passed.has(`press ${at}`)) press.due = true
  // Nobody is pinned into a barricade, or squeezed on the ramp's bends, where there is no second lane to go to.
  press.hold = !left && (m < PRESS_FROM_M || GATES.some((g) => m > g.at - 140 && m < g.at + 30) || road.lanes < 3 || m > route.length / M - 60)
  pressure.step(press)
  if (press.due && pressure.stage !== 'tail') for (const at of PRESS_M) if (m >= at) passed.add(`press ${at}`)
  story.press.stage = pressure.stage; story.press.side = pressure.side
}

function stepPack(street: IntroStreet): void {
  if (!k3 || !o) return
  const init = o, w = init.alive.where(k3)
  for (const c of pack) {
    if (c.id >= 0 && !street.where(c.id, pose)) { c.id = -1; c.thing = null }
    // Struck into a wreck (or broken): the street keeps it as a crash's wreck, and one is made again behind.
    if (c.thing && (!c.thing.alive || c.thing.state?.wrecked)) {
      if (c.thing.alive) init.alive.unpilot(c.thing)
      street.release(c.id)
      log('police wrecked')
      c.id = -1; c.thing = null
    }
    if (c.id >= 0 && !c.thing && !introPlant('drawn') && clock - c.asked > WAKE_S) dropCop(street, c)
    if (c.id < 0) {
      // Gone (let go out of sight, wrecked, stuck): one comes back behind, unseen, while the K3 is on the route.
      if (!left) spawnCop(street, c, fix.s, state !== 'pursuit' || c.fix.s > 0)
      else if (c.owed) spawnBehind(street, c)
      continue
    }
    if (!c.thing) {
      // Still the street's, on its way to being a body: it keeps up as traffic until then.
      street.pace(c.id, k3Speed)
      continue
    }
    // A search continues on the last line the police saw. Never feed them a
    // new position through a building or when they have lost the car.
    if (left && run && !run.seen) {
      if (c.aimed !== -1) {
        init.alive.pilot(c.thing, null, c.onRoute && !o.opening ? c.offset : 0, CITY_COP_MS * M, null)
        c.told = undefined
        c.aimed = -1
      }
      continue
    }
    if (o.opening && w) { hunt(street, init, c, w); continue }
    if (left && c.follows && w) {
      // Into the city after the K3, on a line the router gives, aimed again every AIM_S, slower than the K3 can go.
      if (clock - c.aimed >= AIM_S) {
        c.aimed = clock
        const line = cityLine(street, [pose[0], pose[1], pose[2]], pose[3], w.at)
        if (line) { init.alive.pilot(c.thing, line, 0, CITY_COP_MS * M, { lead: k3, gap: 250 }); c.onRoute = false }
      }
      continue
    }
    if (left) {
      // Left behind on the route: on along it, following nothing.
      if (c.onRoute && c.aimed !== -1) { c.aimed = -1; init.alive.pilot(c.thing, null, c.offset, OVERSHOOT, null) }
      continue
    }
    // On the route behind the K3: the core holds the gap; here only the lane it is in, as the route's lanes change.
    route.project(pose[0], pose[2], c.fix.i, c.fix)
    const off = laneOffset(packLane(route.spot(c.fix.s, c.fix.i).lanes, c.lane), route.spot(c.fix.s, c.fix.i).lanes)
    if (!c.onRoute || c.aimed === -1) {
      c.onRoute = true; c.aimed = -Infinity; c.offset = off
      init.alive.pilot(c.thing, route.line, off, PACK_TOP, { lead: k3, gap: c.gap * M - AXLE })
    } else if (off !== c.offset) {
      c.offset = off
      init.alive.pilot(c.thing, null, off, PACK_TOP)
    }
    // Stuck (against a barrier after a knock) while the K3 goes on: taken off, and made again behind.
    if (c.fix.s - c.went.s > COP_STUCK_CELLS || k3Speed < 50) c.went = { s: c.fix.s, at: clock }
    else if (clock - c.went.at > COP_STUCK_S) { log('police stuck', `${c.gap} m`); dropCop(street, c) }
  }
}

/** Nearest police car to the K3 (metres), Infinity with none on the street. */
function nearestCop(street: IntroStreet): number {
  if (!k3 || !o) return Infinity
  const w = o.alive.where(k3)
  if (!w) return Infinity
  let best = Infinity
  for (const id of [...pack.map((c) => c.id), ...blockCars]) {
    if (id < 0 || !street.where(id, pose)) continue
    best = Math.min(best, Math.hypot(pose[0] - w.at[0], pose[2] - w.at[2]) / M)
  }
  return best
}

/** Whether the player can see the car at `pose`: a straight line to it from their own car `w`, or from the view above and behind it. */
function inView(init: IntroInit, w: { at: readonly number[]; front: readonly number[] }): boolean {
  const n = Math.hypot(w.front[0], w.front[2]) || 1, [x, y, z] = w.at
  const sees = (ax: number, ay: number, az: number) => seesCar({ x: ax, y: ay, z: az, heading: Math.atan2(pose[2] - az, pose[0] - ax) }, pose, init.solid, init.los)
  return sees(x, y, z) || sees(x - (w.front[0] / n) * 8 * M, y + 2.5 * M, z - (w.front[2] / n) * 8 * M)
}

/** Puts away the cruisers that the player has driven out of sight of. */
function stepLeaving(street: IntroStreet, init: IntroInit, w: { at: readonly number[]; front: readonly number[] }): void {
  leaving = leaving.filter((id) => {
    if (!street.where(id, pose)) return false
    if (inView(init, w)) return true
    street.remove(id)
    return false
  })
}

function escape(street: IntroStreet): void {
  if (!o) return
  state = 'escaped'
  expectPolice('')
  log('escaped')
  nameRoad('')
  if (held) { street.holdGrid(null); held = false }
  // The opening's cruisers are out of the story here. Sent on along their last line they ran into the traffic where the player
  // comes out of the alley, and the street behind that stood for good (run 39). On the deck the pack goes on as the street's
  // wrecks do (put away out of reach), driven on along its line meanwhile.
  for (const c of pack) {
    if (o.opening && c.id >= 0) {
      if (c.thing?.alive) { o.alive.pilot(c.thing, null, c.offset, 0, null) }
      street.setSiren(c.id, false)
      leaving.push(c.id); c.id = -1; c.thing = null
      continue
    }
    if (c.thing?.alive) o.alive.pilot(c.thing, null, c.offset, OVERSHOOT, null)
    if (c.id >= 0) street.release(c.id)
    c.id = -1
    c.thing = null
  }
  const w = k3 && leaving.length ? o.alive.where(k3) : null
  if (w) stepLeaving(street, o, w)
  clearBlock(street)
  if (k3) o.alive.refit(k3, 0)
  o.alive.race.keep = false
  if (o.opening && k3) {
    o.alive.race.keep = true
    o.deliver(k3)
  } else {
    o.notice('You lost them.', 3000)
    o.deliver()
  }
}

// The first straight has to be clear for the driver and the crossing cruiser.
// Hold only the outbound lanes. Side streets and the next blocks stay live.
const fremont = [
  { x: 53325.9, z: 67467.3 }, { x: 53262.8, z: 67404.5 },
  { x: 53186.2, z: 67328.2 }, { x: 53053.0, z: 67195.7 },
]
const straight = fremont.flatMap(p => [p.x * M, p.z * M])

// A third patrol car noses across the bottom of the ramp. Its starting
// point is on a straight, so both the light bar and the open lane are visible.
function stageCutoff(street: IntroStreet, init: IntroInit) {
  if (passed.has('cutoff') || fix.s < route.length - 37 * M || introStage.ownsCutoff()) return
  // Across the first two of five lanes on Fremont toward the Financial District.
  const x = 532622, z = 674132
  if (!init.ready(x, z)) return
  const made = street.spawnDriven({
    at: [x, init.roadTop(x, z, 0), z], heading: -0.78,
    model: policeCar(street), variant: POLICE_LIVERY, speed: 42, emergency: 'police',
  })
  if (!made) return
  blockCars.push(made.id)
  passed.add('cutoff')
  log('cutoff')
  void made.body.then(thing => {
    if (!blockCars.includes(made.id)) { if (thing) street.remove(made.id); return }
    if (!thing) blockCars = blockCars.filter((id) => id !== made.id)
  })
}

/** The breakable barricades: laid while still well ahead, and told of when the car is level with one. */
function stepGates(init: IntroInit, m: number): void {
  GATES.forEach((g, i) => {
    if (!laid[i] && m > g.at - 325 && m < g.at - 8) {
      const p = route.spot(g.at * M)
      if (!init.ready(p.x, p.z)) return
      const data = bridgeBarricade(route, init.roadTop, g.at, g.side), box = boxesBox(data)
      laid[i] = { boxes: data, box }
      roadblocks.push((box[0] + box[3]) / (2 * M), (box[2] + box[5]) / (2 * M))
      init.lay(boxes(data, box))
      log(i ? 'gate' : 'barricade', g.side < 0 ? 'right' : 'left')
    }
    // Between two ticks the car goes several metres: level is a crossing, not a place. Its nose is 2 m ahead of it.
    if (laid[i] && prevS / M < g.at - 2 && m >= g.at - 2 && once(`gate ${g.at}`)) log(meetsPlanks(fix.right, g.side) ? 'smash' : 'threaded', i ? 'gate' : 'barricade')
  })
  if (!exitGuide && m > FORK_M - 325 && m < FORK_M - 10) {
    const p = route.spot((FORK_M - 65) * M)
    if (init.ready(p.x, p.z)) {
      const data = exitMarker(route, init.roadTop)
      if (data.length) {
        const box = boxesBox(data)
        exitGuide = { boxes: data, box }
        init.lay(boxes(data, box))
      }
    }
  }
  prevS = fix.s
}

/** The way by a slow cruiser on the ramp is called from this far behind it, and it is passed with this much road between the two middles (metres). */
const SLOW_SEEN_M = 60, PASSED_M = 6

/** A slow cruiser ahead that drifts right from the far lanes and takes the exit: past it before the ramp, or behind it all the way down. */
function stepPincer(street: IntroStreet, init: IntroInit, story: BayRun, m: number): void {
  if (!pincer && m > PINCER_M && m < FORK_M - 120 && !passed.has('pincer')) {
    const s = Math.min(m + PINCER_AHEAD_M, FORK_M - 40) * M, p = route.spot(s), off = -2 * LANE, x = p.x - p.dz * off, z = p.z + p.dx * off
    if (!init.ready(x, z)) return
    const made = street.spawnDriven({ at: [x, init.roadTop(Math.round(x), Math.round(z), p.layer), z], heading: headingOf(p.dx, p.dz), model: policeCar(street), variant: POLICE_LIVERY, speed: PINCER_MS * M, emergency: 'police' })
    if (!made) return
    const car = { id: made.id, thing: null as Thing | null, at: clock, moves: false, ramp: false }
    pincer = car
    passed.add('pincer')
    blockCars.push(made.id)
    log('pincer')
    void made.body.then((thing) => {
      if (!blockCars.includes(made.id)) { if (thing) street.remove(made.id); return }
      car.thing = thing
      if (thing) init.alive.pilot(thing, route.line, off, PINCER_MS * M)
    })
  }
  story.slowAhead = false
  if (!pincer || !street.where(pincer.id, pose)) return
  route.project(pose[0], pose[2], route.nearest(pose[0], pose[2]), spare)
  // Its light bar is seen before it moves: then it comes across.
  if (pincer.thing?.alive && !pincer.moves && clock - pincer.at > 1.5) { pincer.moves = true; init.alive.pilot(pincer.thing, null, 0, PINCER_MS * M) }
  // On the ramp it keeps left, so the way by is the right lane. Well behind, it is done with.
  if (pincer.thing?.alive && !pincer.ramp && spare.s > (FORK_M - 15) * M) { pincer.ramp = true; init.alive.pilot(pincer.thing, null, -LANE / 2, PINCER_MS * M) }
  // Nothing says so but this: without it the way down is a crawl behind its bumper.
  const ahead = (spare.s - fix.s) / M
  if (pincer.ramp && pincer.thing?.alive) {
    story.slowAhead = ahead > 0 && ahead < SLOW_SEEN_M
    if (story.slowAhead && once('slow ahead')) log('slow')
    if (ahead < -PASSED_M && passed.has('slow ahead') && once('went by')) log('passed')
  }
  if (fix.s - spare.s > 70 * M) { const id = pincer.id; street.remove(id); blockCars = blockCars.filter((v) => v !== id); pincer = null }
}
const spare = { s: 0, right: 0, d: 0, i: 1 }

/** Adds the car's place to a way it has driven, every CRUMB_CELLS. */
function dropCrumb(list: Crumb[], x: number, z: number): void {
  const last = list[list.length - 1], d = last ? Math.hypot(x - last.x, z - last.z) : 0
  if (last && d < CRUMB_CELLS) return
  list.push({ x, z, s: last ? last.s + d : 0 })
  if (list.length > CRUMBS) list.shift()
}

/** Keeps the way driven through town. The police's has only what a cruiser sees: nobody follows through a wall they lost the car behind. */
function stepTrail(w: { at: readonly number[]; front: readonly number[] }, seen: boolean): void {
  // A corner taken is the choice this part of the chase is made of.
  const way = Math.atan2(w.front[2], w.front[0]), turned = Math.atan2(Math.sin(way - corner), Math.cos(way - corner))
  if (Number.isNaN(corner)) corner = way
  else if (Math.abs(turned) > 0.9) { corner = way; log('turn', turned > 0 ? 'right' : 'left') }
  dropCrumb(driven, w.at[0], w.at[2])
  if (seen || !trail.length) dropCrumb(trail, w.at[0], w.at[2])
}

/** Cuts from a few blocks after the escape to the last block before Mack's. If the world there does not come, the drive goes on. */
async function cutToBay(init: IntroInit, story: BayRun): Promise<void> {
  try {
    await init.opening?.cover?.(true)
    const until = performance.now() + CUT_WAIT_MS, live = () => run === story && performance.now() < until
    const there = await Promise.race([introFeature.approachBay(live), new Promise<boolean>((done) => setTimeout(() => done(false), CUT_WAIT_MS))])
    if (there && k3) { init.alive.kick(k3, [0, 0, -BAY_ROLL_MS * M]); log('cut') }
  } catch (e) {
    console.warn('the cut to the bay failed:', e)
  } finally {
    void init.opening?.cover?.(false)
  }
}

const stage: StageFrame = { dt: 0, clock: 0, scene: 'bridge', world: null as never, street: null as never, car: { at: [0, 0, 0], front: [1, 0, 0], speed: 0, feet: 0 }, police: [], emit: (kind, note) => { if (kind === 'through') { trail = []; driven = []; detour = clock + DETOUR_S } log(kind, note) }, adopt: (id) => { if (!blockCars.includes(id)) blockCars.push(id) } }

function stepOpening(init: IntroInit, open: NonNullable<IntroInit['opening']>, street: IntroStreet, story: BayRun,
  where: ReturnType<IntroInit['alive']['where']>, dt: number) {
  if (!k3 || story.scene === 'done') return
  if (story.scene === 'garage' && open.delivered()) {
    story.scene = 'done'
    log('delivered')
    init.alive.race.keep = false
    introStage.end()
    open.hud.destroy()
    run = null
    open.mack.begin(k3)
    k3 = null
    return
  }
  // Nowhere to deliver to (#2580): out into the city, as a player who skips goes.
  if (story.scene === 'garage' && open.shut?.()) { log('garage closed'); introFeature.skip(); return }
  const at = where?.at, m = fix.s / M, fromEnd = (route.length - fix.s) / M
  if (!story.failure && state === 'chase' && at) {
    if (story.scene === 'bridge') {
      stepGates(init, m)
      stepPincer(street, init, story, m)
      if (m > FORK_M && once('ramp')) log('ramp')
      // 21 degrees every 30 m from 3,700 m: too much for the speed the ramp is entered at.
      if (m > 3450 && m < 3560 && once('bend 1')) log('bend')
      if (m > 3640 && m < 3760 && once('bend 2')) log('bend')
      if (clock - heldAt >= HOLD_AGAIN_S) {
        heldAt = clock
        const ahead = route.stretch(fix.s - 110 * M, fix.s + 360 * M)
        if (fromEnd < 215) {
          held = street.holdLine([...ahead.line, ...straight], [...ahead.layers, 0, 0, 0, 0]).length > 0
        } else held = street.holdLine(ahead.line, ahead.layers).length > 0
      }
      // The deck curves back over local streets. A projected coordinate
      // alone, especially one on the outbound freeway, is not a city exit.
      missedFor = fix.d > 42 * M ? missedFor + dt : 0
      if (missedFor > 2.5) {
        missedFor = 0
        init.notice('Downtown is the right exit. Try the turn again.', 3500)
        introFeature.jump(FORK_M - 325, 'chase')
      }
    }
    if (!left) stageCutoff(street, init)
    if (clock >= nextSight) {
      nextSight = clock + 0.1
      nearest = Infinity
      dots.length = 0
      for (const id of introFeature.police) {
        if (!street.where(id, pose)) continue
        const [x, y, z, heading] = pose
        const distance = Math.hypot(at[0] - x, at[2] - z) / M
        const alert = seesCar({ x, y, z, heading }, at, init.solid, init.los)
        if (alert) { nearest = Math.min(nearest, distance); lastSeenAt = clock }
        dots.push({ x: x / M, z: z / M, yaw: heading + Math.PI / 2, range: 180, fov: 2 * Math.acos(0.48), alert })
      }
    }
  }
  if (!story.failure && state === 'chase' && where) {
    if (left) stepTrail(where, story.seen)
    stepPress(street, init, story, where, dt)
    stage.dt = dt; stage.clock = clock; stage.scene = story.scene; stage.world = init; stage.street = street; stage.police = introFeature.police
    stage.car.at = where.at; stage.car.front = where.front; stage.car.speed = k3Speed; stage.car.feet = k3.state?.feet ?? 0
    introStage.step(stage)
  }
  const before = story.scene
  // One cruiser may stay away. With none at all there is nobody to get away from: the street is asked until it has room.
  if (left && clock - owedAt > OWED_S && pack.some((c) => c.thing)) for (const c of pack) if (c.owed) { c.owed = 0; log('police short', `${OWED_S} s`) }
  const seen = nearest !== Infinity || (left && clock - lastSeenAt < SIGHT_GRACE_S), mendedFor = clock - mendedAt
  if (!k3.state?.wrecked || mendedFor >= MEND_MOST_S) mending = false
  const astray = !!at && (at[1] < -15 || !at.every(Number.isFinite))
  const broken = !!k3.state?.wrecked && !mending || astray && mendedFor >= MEND_S
  story.tick(dt, {
    downtown: fromEnd <= 3 && fix.d < 16 * M,
    boosted: open.boosted(), onAir: open.hud.onAir, seen, owed: left && pack.some((c) => c.owed > 0), nearest, speed: k3Speed / M,
    wreck: !k3.alive || !open.inCar(k3) || broken,
    held: pressure.held >= HELD_S, at: at ? [at[0] / M, at[2] / M] : undefined,
  })
  lost = story.lost
  open.hud.frame(dt, story, m, fromEnd)
  if (story.failure) {
    if (wreckAt < 0) {
      wreckAt = clock
      open.cancelDelivery()
      // The cruisers stay until `again` takes them: whoever is boxed in looks at them while the card says so.
      clearBlock(street)
      introStage.reset()
      wayBack(init, m)
    }
    if (clock - wreckAt >= WRECK_HOLD_S && back?.ready) {
      // Mended where it can be. A car that is gone, or that the player is out of, is made again.
      if (k3.alive && open.inCar(k3)) { again(init, street); return }
      recovering = true
      starting = false
      since = 0
      state = 'waiting'
    }
    return
  }
  if (before === 'bridge' && story.scene === 'boost') {
    held = street.holdLine(straight).length > 0
    log('downtown')
  }
  if (!left && fromEnd <= 15 && story.scene !== 'bridge') {
    left = true
    radar.route = fremont
    owe((c) => { c.follows = true; return !c.thing })
    log('left the route')
  }
  if (story.scene === 'hide' && before !== 'hide') {
    radar.route = []
    if (held) street.holdGrid(null)
    held = false
    hideAt = null
  }
  // Kept where the car itself is, once there is way enough behind it for the cruisers (there is none just through a wall).
  if (story.scene === 'hide' && !hideAt && where && wayBehind() >= HIDE_ROOM_M) {
    const d = Math.hypot(where.front[0], where.front[2]) || 1
    hideAt = { x: where.at[0], z: where.at[2], dx: where.front[0] / d, dz: where.front[2] / d, speed: Math.max(HIDE_MS / 3, Math.min(HIDE_MS, k3Speed / M)), way: driven.slice() }
  }
  if (story.scene === 'garage') {
    if (state !== 'escaped') escape(street)
    else if (story.cut && cutFor !== story) { cutFor = story; void cutToBay(init, story) }
    else if (where && leaving.length && clock >= nextSight) { nextSight = clock + 0.1; stepLeaving(street, init, where) }
    return
  }
  stepPack(street)
  nameRoad(left ? '' : m < FORK_M ? 'Bay Bridge' : 'Fremont Street exit')
}


export const introFeature: IntroFeature = {
  id: 'intro',
  init(init: IntroInit) {
    o = init
    route = init.opening ? downtownRoute() : new Route()
    radar.route = init.opening ? Array.from(route.x, (x, i) => ({ x: x / M, z: route.z[i] / M })) : []
    run = null; recovering = false; left = false; lost = 0; wreckAt = -1
    state = 'waiting'
    since = 0; clock = 0; starting = false; roadTold = ''; heldAt = -Infinity; lastWarmX = NaN; lastWarmZ = NaN
    events.length = 0
    back = null; trail = []; driven = []; hideAt = null; mendedAt = -Infinity; mending = false; owedAt = -Infinity; covered = -1; passed = new Set(); pincer = null; laid = GATES.map(() => null); exitGuide = null; pressure.reset()
    clearPack(null)
    if (init.opening?.mack.resuming) {
      state = 'escaped'
      init.opening.hud.destroy()
      init.opening.mack.begin(null)
      log('resumed')
      return
    }
    log('waiting')
  },
  get state() { return state },
  get scene() { return run?.scene ?? o?.opening?.mack.scene ?? null },
  mapLayer(ctx, map) {
    if (!run || state !== 'chase') return
    radar.time = clock
    drawRaceMapLayer(ctx, map, radar)
  },
  skip() {
    if (o?.opening?.mack.scene) { o.opening.mack.skip(); return }
    if (!o?.opening || (!run && state !== 'failed') || run?.scene === 'done') return
    const open = o.opening, stage = run?.scene ?? 'bridge'
    open.cancelDelivery()
    introFeature.destroy?.()
    open.finish(stage)
  },
  get metres() { return fix.s / M },
  get events() { return events },
  get police() { return [...pack.map((c) => c.id).filter((id) => id >= 0), ...blockCars] },
  get lost() { return lost },
  async approachBay(live = () => true) {
    const init = o, car = k3
    if (!init || !car || state !== 'escaped' || run?.scene !== 'garage') return false
    const { DELIVERY_START } = await import('../garages.ts')
    const x = DELIVERY_START.x * M, z = DELIVERY_START.z * M
    await init.reach(x, z)
    if (!live() || o !== init || k3 !== car || run?.scene !== 'garage' || run.failure || !init.opening?.inCar(car)) return false
    init.alive.place(car, [x, init.roadTop(x, z, 0) + 8, z], DELIVERY_START.yaw - Math.PI / 2)
    return true
  },
  jump(metres, mode) {
    if (!o || !k3 || (state !== 'pursuit' && state !== 'chase')) return
    const init = o, p = route.spot(metres * M), asked = ++jumping
    // The world there first (the page's and the physics'), then the K3 and the pack: put on cells not yet made, it falls.
    void init.reach(p.x, p.z).then(() => {
      if (o !== init || !k3 || asked !== jumping || (state !== 'pursuit' && state !== 'chase')) return
      const street = init.street()
      fix.i = route.nearest(p.x, p.z)
      putK3(metres * M, 30 * M)
      clearPack(street)
      left = false; leftFor = 0; backFrom = -1; lost = 0; wreckAt = -1; lastSpeed = NaN; prevS = fix.s
      pressure.reset()
      if (mode === 'pursuit') { state = 'pursuit'; pilot(true) } else { if (state === 'pursuit') init.alive.unpilot(k3); state = 'chase' }
      log('jump', `${metres} m, ${mode}`)
    }, (e) => fail(`the world at ${metres} m did not load: ${String(e)}`))
  },
  onLights(lights) { o?.opening?.mack.lights(lights) },
  onTick(dt: number, frame: EngineFrame) {
    if (o?.opening?.mack.scene) { o.opening.mack.tick(dt); return }
    if (!o || state === 'off' || (state === 'escaped' && !run) || state === 'failed') return
    const init = o, world = dt * frame.worldRate
    clock += world
    const street = init.street()
    if (state === 'waiting') {
      since += dt
      const p = back ?? route.spot(init.from * M)
      street?.warmAt(p.x, p.z)
      if (starting) return
      const police = street ? policeCar(street) : ''
      expectPolice(police)
      if (street?.hasModel(police) && (recovering || init.ready(p.x, p.z))) { starting = true; void street.macro.load(); void begin().catch((e) => fail(String(e))); return }
      if (since > OPENING_WAIT_S) fail(street ? `the police car (${police}) did not load` : 'no street life here')
      return
    }
    if (!k3 || !street) return
    // The K3 on the route, and how fast it goes (from where it was: what the solver says is not handed out).
    const w = init.alive.where(k3)
    if (w) {
      route.project(w.at[0], w.at[2], fix.i, fix)
      // Its speed as the solver has it (cells a second of the simulation's time, the street's): a slow frame runs the
      // simulation slower than the page's clock, so a speed read off places by the page's clock is too low.
      const solved = k3.state?.speed
      if (solved !== undefined && Number.isFinite(solved)) k3Speed = Math.abs(solved)
      else if (prevAt && world > 0) k3Speed += (Math.hypot(w.at[0] - prevAt[0], w.at[2] - prevAt[1]) / world - k3Speed) * Math.min(1, world * 8)
      prevAt = [w.at[0], w.at[2]]
      if (!Number.isFinite(lastWarmX) || Math.hypot(w.at[0] - lastWarmX, w.at[2] - lastWarmZ) >= 64) {
        lastWarmX = w.at[0]; lastWarmZ = w.at[2]
        street.warmAt(w.at[0], w.at[2])
      }
    }
    if (init.opening && run && state === 'pursuit') {
      // The camera's opening take: the core drives, the cruisers hold their gaps, and no clock of the run's has started.
      if (covered >= 0) {
        // Stay pinned on the warmed bridge start while the loader is up so long shader warmups never drift past it.
        if (init.opening.covered?.()) {
          if (fix.s - covered > COVERED_MAX_M * M) putK3(covered, COVERED_MS * M)
          init.alive.pilot(k3, null, offsetTold, COVERED_MS * M)
          stepPack(street)
          return
        }
        reform(init, covered)
        covered = -1
      }
      if (init.opening.holding?.()) {
        pilot(false)
        stepGates(init, fix.s / M)
        stepPack(street)
        init.opening.hud.frame(world, run, fix.s / M, (route.length - fix.s) / M)
        return
      }
      init.alive.unpilot(k3)
      state = 'chase'
      log('handover')
    }
    if (init.opening && run) {
      stepOpening(init, init.opening, street, run, w, world)
      return
    }
    const here = route.spot(fix.s, fix.i), half = (here.lanes * 3.3) / 2
    // A wreck (driven for the player or by them): held a moment, then the K3 is put back (before the last exit when it
    // was the roadblock's, else where it stands).
    // At the roadblock a blow need not break the K3 to stop it: one that slows it at more than 2 g is a wreck there.
    const speedNow = k3.state?.speed ?? NaN, blow = world > 0 && (lastSpeed - speedNow) / world > BLOCK_BLOW
    lastSpeed = speedNow
    const atBlock = state === 'chase' && !left && blockEdit !== null && Math.abs(fix.s / M - ROADBLOCK_M) < 40
    const wrecked = !k3.alive || !!k3.state?.wrecked || (atBlock && blow)
    if (wrecked && wreckAt < 0) {
      wreckAt = clock
      wreckNear = state === 'chase' && Math.abs(fix.s / M - ROADBLOCK_M) < BLOCK_NEAR_M && !left
      log('wrecked', wreckNear ? 'at the roadblock' : undefined)
      init.notice(wreckNear ? 'Wrecked at the roadblock. Take an exit.' : 'Wrecked.', 2500)
    }
    if (wreckAt >= 0 && clock - wreckAt >= WRECK_HOLD_S) {
      wreckAt = -1
      if (!k3.alive) { fail('the K3 was destroyed'); return }
      init.alive.refit(k3, 0.3)
      if (wreckNear) {
        putK3(RETRY_M * M, 25 * M)
        clearPack(street)
        left = false; leftFor = 0; backFrom = -1
        log('retry')
      } else if (state === 'pursuit') {
        // Driven for the player: back in its lane where it was, the pilot still on.
        putK3(fix.s, 25 * M)
      } else if (w) {
        init.alive.place(k3, [w.at[0], w.at[1] + 6, w.at[2]], Math.atan2(w.front[2], w.front[0]))
      }
    }
    if (state === 'pursuit') {
      pilot(false)
      // Stuck (against a barrier after a knock, across the lanes): put back in its lane a little on, still driven.
      if (fix.s - headway.s > STUCK_CELLS || wreckAt >= 0) headway = { s: fix.s, at: clock }
      else if (clock - headway.at > STUCK_S) { log('stuck', 'put back in its lane'); putK3(fix.s + 100, 25 * M); headway = { s: fix.s, at: clock } }
      // The street's own cars are kept off the road ahead until the player has the wheel (from the last pack car's road on).
      const last = pack[pack.length - 1]
      if (!held && introPlant('hold') && last.id >= 0 && last.road) {
        // (The old hold, planted: from the last pack car's road on, the straightest road at each junction, to the handover.)
        const p = route.spot(last.fix.s, last.fix.i)
        held = street.holdGrid({ slots: [{ x: p.x, z: p.z, heading: headingOf(p.dx, p.dz), road: last.road, lane: 0, s: 0 }], against: false, ahead: Math.max(0, init.handover * M - last.fix.s) }).length > 0
      } else if (!introPlant('hold') && clock - heldAt >= HOLD_AGAIN_S) {
        // Every road under the route from behind the pack to past the handover, on its deck: again as the street
        // brings in the roads ahead.
        heldAt = clock
        const { line, layers } = route.stretch(fix.s - (PACK[PACK.length - 1].gap + 100) * M, (init.handover + HOLD_PAST_M) * M)
        held = street.holdLine(line, layers).length > 0
      }
      if (fix.s >= init.handover * M) {
        init.alive.unpilot(k3)
        state = 'chase'
        if (held) { street.holdGrid(null); held = false }
        log('handover')
      }
    } else {
      // Off the route (an exit, or across the median): the police near enough follow, the rest go on.
      const off = Math.abs(fix.right) / M > half + LEFT_OFF_M || fix.d / M > half + LEFT_OFF_M
      leftFor = off ? leftFor + world : 0
      // Back on it only when driven along it (in its lanes, its way) for BACK_M: a street that crosses under or over
      // the route passes within its lanes for a stretch, and that is not a return.
      const along = w ? w.front[0] * here.dx + w.front[2] * here.dz : 0
      if (left && !off && fix.d / M < half && along > BACK_ALONG) { if (backFrom < 0) backFrom = fix.s } else backFrom = -1
      if (!left && leftFor >= LEFT_S && w) {
        left = true
        for (const c of pack) if (c.id >= 0 && street.where(c.id, pose)) c.follows = Math.hypot(pose[0] - w.at[0], pose[2] - w.at[2]) / M < FOLLOW_M
        log('left the route', `${pack.filter((c) => c.follows).length} follow`)
      } else if (left && backFrom >= 0 && fix.s - backFrom >= BACK_M * M) {
        // Back on the route: the pack takes up its places again.
        left = false
        log('back on the route')
      }
      if (fix.s >= (ROADBLOCK_M - BLOCK_STAGE_M) * M && !left) stageBlock(street)
      lost = lostFor(lost, nearestCop(street), world)
      if (lost >= LOST_S && left) { escape(street); return }
    }
    stepPack(street)
    // The label names the route's road while the K3 is on it (the nearest way is a street under the deck, or the other
    // carriageway); off it, the streets name themselves again.
    nameRoad(left ? '' : chaseRoadName(fix.s / M))
  },
  destroy() {
    nameRoad('')
    const street = o?.street() ?? null
    if (held) street?.holdGrid(null)
    clearPack(street)
    clearBlock(street)
    introStage.end()
    if (k3 && o) o.alive.unpilot(k3)
    if (o) o.alive.race.keep = false
    o?.opening?.hud.destroy()
    o?.opening?.mack.destroy()
    expectPolice('')
    run = null; cutFor = null; dots.length = 0; radar.route = []
    o = null; k3 = null; state = 'off'; held = false
  },
}
