// Races in the realm (#704): the racing modules (engine/page/racing) put together as one feature.
//
// The one way into a race: F6 opens the Quick Race menu (race-menu.ts), whose courses are sf-courses.json's own; Start
// (or Enter) hands its config to `start`, which finds the course by id (courses.ts `courseById`), puts the player's car
// on the grid, and makes the race (race-core.ts `createRace`). There is no other way in and no other knob.
//
// States, and how each is left:
//   idle       no race. F6 opens the menu; nothing else here is listening.
//   starting   the menu's Start was taken: the course's start is warmed and the car put on the grid. Left for countdown
//              when the car is there, for idle (with a notice) when it could not be put there or the race was ended.
//   countdown  race-core's: 3, 2, 1 with the car held (living.ts `race.hold`). GO leaves it for racing.
//   racing     race-core's. The player's finish leaves it for finished; busted (pursuit.ts) ends the race.
//   finished   race-core's, with the finish card up: R races again, F (or F6, or N with nowhere next) ends it.
// While a race is anything but idle, R restarts it (race-core `restartKey`) before rain or the radio hear it, and the
// free-roam chrome (`RACE_HIDES`) is hidden from `starting` until `end`. `end` is every way out: it takes away the rivals, the police, the beacons and the HUD, gives the car its own
// boost back and puts the hour and the weather as they were.
//
// Clocks: the race runs on world time (the frame's `dt` times `worldRate`), so the Zone, which slows the world, does not
// cost race time, and a paused page counts nothing. Nitrous and the abilities count real seconds (their own rule).
// Units: race-core, the beacons, nitro and abilities work in metres; the page, the street and the router in cells.
// Every conversion is here, at the edge: cells / CELLS_PER_M.
//
// Rivals and police need the street's junction-graph router (street.ts `macro.router`), which the first race asks for
// (`macro.load`, the release's `bay/junctions.bin`); without one a race is the player against the clock and the best
// time. Rivals are street cars (`spawnRacer`): rivals.ts sets their speed, the street's macro routing takes them gate to
// gate. Police are the street's emergency cars, sent where pursuit.ts's planner says. Sight lines are not cast: a cop
// in range sees the player.
//
// Strictly erasable TypeScript: Node tests it with stand-ins for the DOM, the GPU and the street (test/racing-feature.mjs).
import type { EngineFrame, Feature } from '../feature-registry.ts'
import type { LocalLightSink } from '../lights.ts'
import type { Street } from '../street.ts'
import type { Mixer } from '../sound/mixer.ts'
import { ROAR, createAbilities, type Abilities } from '../racing/abilities.ts'
import { beaconLooks, bindFlares, createFlares, type CheckpointBeacons, type GroundAt } from '../racing/checkpoints.ts'
import { courseById, distanceToSegmentM, lapGates, parseCourses, type Course, type CoursesDoc, type Gate } from '../racing/courses.ts'
import { Breaker, BreakerField, Q_ACROSS, Q_ALONG, Q_X, Q_Z, stampBoxes, type BreakerManifest } from '../racing/pursuit-breakers.ts'
import { createNitro, type Nitro, type RacingBody } from '../racing/nitro.ts'
import { PURSUIT_BUSTED, PURSUIT_CHASE, PURSUIT_COOLDOWN, PURSUIT_EVADE, PursuitDirector, SUSPECT_EDGE, SUSPECT_SPEED, SUSPECT_T, SUSPECT_X, SUSPECT_Y, SUSPECT_Z, UNIT_EMPTY, UNIT_WRECKED, CRASH_TRAFFIC } from '../racing/pursuit.ts'
import { createRace, gridSlots, restartKey, type Race, type RacePhase, type RaceStorage } from '../racing/race-core.ts'
import { NITRO_PIPS, raceHud, type FinishAction, type RaceHud, type RaceHudState } from '../racing/race-hud.ts'
import { MENU_KEY, menuCourses, raceMenu, type RaceConfig, type RaceMenu } from '../racing/race-menu.ts'
import { drawRaceMapLayer, type RaceMapContext, type RaceMapState, type RaceMapTransform } from '../racing/race-minimap.ts'
import { P_CHECKPOINT, P_EDGE, P_LANE, P_SPEED, P_T, P_X, P_Z, RIVAL_ARCHETYPES, RivalPack } from '../racing/rivals.ts'

/** World cells in a metre. */
export const CELLS_PER_M = 10
/** Rivals a race puts on the grid when it can (rivals.ts holds at most six). */
export const RIVALS = 4
/**
 * The free-roam HUD hidden while a race runs, as selectors: what sits where the race's plates are (the drive panel's
 * speedometer under the race's, the stunt banner under the checkpoint chevron, the controls card under Position and Lap)
 * and free roam's own (the phone's key and its toasts, the street's name over the corner map, the neighbourhood's title
 * under the count). Radio and the Settings gear stay. test/sf-race-hud.mjs holds what is seen to that.
 */
export const RACE_HIDES = ['[data-panel="drive-hud"]', '[data-panel="stunts"]', '#card', '[data-panel="phone-trigger"]', '[data-panel="phone-toast"]', '#where', '#entry-title'] as const
/** How far (cells) a gate's junction may be from it, for the rivals' routes. */
export const GATE_SNAP = 600
/** How far (cells) a car may be from the junction graph and still be on it. */
const CAR_SNAP = 250
/** Pursuit breakers stand in a race when they are this close to its route (metres): the corridor it drives. */
export const BREAKER_CORRIDOR_M = 120
/** The player's car as a hit on a breaker's pillars: its half-width, cells. */
const CAR_HIT_RADIUS = 12

export type RaceState = 'idle' | 'starting' | RacePhase

/** The driven car, as the page has it. */
export interface RaceCar {
  /** Centre, cells. */
  x: number; y: number; z: number
  /** Heading, radians clockwise from north (-z), as the camera and the minimap use it. */
  yaw: number
  /** Speed over the ground, km/h, and the engine's speed 0..1. */
  kmh: number
  rpm: number
  drifting: boolean
}

/** What the race asks of the street: rival cars, police cars, and the router they drive by. */
export type RaceStreet = Pick<Street, 'spawnRacer' | 'spawnEmergency' | 'pace' | 'remove' | 'where' | 'macro'>

type Kit = { adopt(root?: Element): void }
/** A keyboard event as far as the race reads it. */
export interface RaceKey { readonly code: string; readonly repeat?: boolean; readonly target?: EventTarget | null; preventDefault?(): void }

export interface RacingInit {
  /** sf-courses.json, as fetched (parsed and validated here). */
  courses(): Promise<unknown>
  /** Where the HUD and the menu go (the page's HUD layer); none in Node. */
  readonly mount?: HTMLElement
  readonly kit?: Kit
  /** Street height (metres) under [x, z] metres, or null where it is not loaded yet. */
  readonly ground: GroundAt
  /** The car the player drives, or null on foot. */
  car(): RaceCar | null
  /** Puts the player in a car on the grid at [x, z] metres, heading radians clockwise from north. Whether it is there. */
  grid(xM: number, zM: number, heading: number): Promise<boolean>
  /** living.ts `race`: the countdown's hold and the race's say over the boost. */
  readonly drive: { hold: boolean; boost: boolean | null }
  /** Whether the throttle is held (the launch), and the nitrous key. */
  throttle(): boolean
  nitroKey(): boolean
  /** Sets the menu's hour and weather; returns how to put them back. */
  look(config: RaceConfig): () => void
  /** The menu is up (true) or down: the page holds the car's keys and lets go of the pointer while it is. */
  modal(open: boolean): void
  /** A shared world: races are this page's alone, so none is started there. */
  shared(): boolean
  /** The street, once street life runs. */
  street(): RaceStreet | null
  /** sf/races/breakers.json, as fetched. */
  breakers?(): Promise<unknown>
  /** Puts boxes of cells into the world (edits.ts `boxes`: x0, x1, y0, y1, z0, z1, kind each, cells); kind 0 empties. */
  edit?(data: Int32Array, box: readonly [number, number, number, number, number, number]): void
  /** The racing mix, once sound has started: a breaker's smash pulses it. */
  mixer?(): Pick<Mixer, 'pulse'> | null
  notice?(text: string, ms?: number): void
  /** Where best times are kept; `localStorage` by default. */
  readonly storage?: RaceStorage | null
  /** Makes the beacons' GPU side, the first time a race needs it. */
  beacons?(): Promise<CheckpointBeacons>
  /** The race's screens: race-menu.ts and race-hud.ts unless a test stands them in. */
  readonly ui?: { menu: typeof raceMenu; hud: typeof raceHud }
}

export interface RacingFeature extends Feature<'racing', RacingInit> {
  readonly state: RaceState
  readonly race: Race | null
  readonly config: RaceConfig | null
  readonly menu: RaceMenu | null
  /** Multiplies the world's pace: the Zone's slow-down (abilities.ts). main.ts folds it into its one `worldPace`. */
  readonly timeScale: number
  readonly rivals: number
  readonly cops: number
  /** The one start path: the menu's config, to a course by id, to the grid, to `createRace`. Whether a race began. */
  start(config: RaceConfig): Promise<boolean>
  /** Ends the race (if any) and puts everything back. */
  end(): void
  /** A key pressed anywhere on the page (input.ts `always`): F6, and while a race runs R and the finish card's keys. True if taken. */
  key(e: RaceKey): boolean
  /** living.ts `fx.crash` for the driven car, 0..1. */
  crash(strength: number): void
  /** A near miss the street saw (`voxelwright:nearmiss`). */
  nearMiss(): void
  /** The beacons into the frame's shared overlay pass (main.ts): prepare before the pass, record into it. */
  prepareBeacons(to: Parameters<CheckpointBeacons['prepare']>[0], view: Parameters<CheckpointBeacons['prepare']>[1], temporal?: Parameters<CheckpointBeacons['prepare']>[6]): boolean
  recordBeacons(pass: GPURenderPassEncoder): void
  /** The race's layer over the corner map (minimap.ts calls it after its own picture). */
  mapLayer(ctx: RaceMapContext, map: RaceMapTransform): void
}

// ── State ────────────────────────────────────────────────────────────────────────────────────────────────────────
let o: RacingInit | null = null
let doc: CoursesDoc | null = null
let docAsk: Promise<CoursesDoc | null> | null = null
let state: RaceState = 'idle'
let race: Race | null = null
let course: Course | null = null
/** The course's gates in order (courses.ts `lapGates`), kept for the race so a frame does not make the list again. */
let gates: readonly Gate[] = []
/** The player's place, lap and gates taken, read from race-core's standings a few times a second (they are a new list each time). */
const mine = { place: 1, lap: 1, taken: 0, racers: 1 }
let standingsAt = -1
let config: RaceConfig | null = null
let menu: RaceMenu | null = null
let hud: RaceHud | null = null
let beacons: CheckpointBeacons | null = null
let restoreLook: (() => void) | null = null
let restart: ((e: RaceKey) => boolean) | null = null
let offs: Array<() => void> = []
/** Race clock, ms of world time since the feature started; the race is stepped with it. */
let clock = 0
/** Seconds since start, for the beacons' pulse and the map's flashing. */
let seconds = 0
/** Each `start` is a new run: a start overtaken by `end` or another start finds its run gone and stops. */
let run = 0
let throttleWas = false, nitroWas = false
let launchUntil = -1
let nearMisses = 0, crashed = false
let finishedShown = false
const flares = createFlares()
const nitro: Nitro = createNitro()
const abilities: Abilities = createAbilities()
let abilityPress = false
let timeScale = 1

// The player as nitro and the abilities read it (metres), rewritten in place.
const selfAt: [number, number, number] = [0, 0, 0], selfVel: [number, number, number] = [0, 0, 0], selfFwd: [number, number, number] = [0, 0, 1]
const self: RacingBody = { id: 'player', at: selfAt, vel: selfVel, forward: selfFwd }
const lastSelf = new Float64Array(4) // x, z (m), seconds of the last sample, whether it holds one

// Rivals and police.
let pack: RivalPack | null = null
const rivalIds = new Int32Array(RIVALS).fill(-1)
const rivalNext = new Int32Array(RIVALS).fill(-1)
let rivalCount = 0
const others: RacingBody[] = []
const otherAt: Array<[number, number, number]> = [], otherVel: Array<[number, number, number]> = []
let cops: PursuitDirector | null = null
const copIds = new Int32Array(6).fill(-1)
const copTarget = new Int32Array(6).fill(-1)
let copsMost = 0
const pose = new Float64Array(5)

// Pursuit breakers along the race's corridor, and what was put into the world for them (taken back out by `end`).
let field: BreakerField | null = null
let breakerDoc: BreakerManifest | null = null
const stamped: Array<{ data: Int32Array; box: readonly [number, number, number, number, number, number] }> = []
/** Per breaker: the street's height under it (cells, NaN when not stamped), and how far its fall has been told on (0 standing, 1 cut, 2 landed). */
let breakerGround = new Float64Array(0)
let breakerTold = new Uint8Array(0)
const fallQ = new Float64Array(9)

// The HUD's state, rewritten in place each frame.
const hudState: RaceHudState = {
  phase: 'grid', countdown: 3, raceTime: 0, position: 1, racers: 1, lap: 1, laps: 1, circuit: false, speed: 0, rpm: 0, nitro: NITRO_PIPS,
  nitroActive: false, ability: { kind: 'zone', charge: 0, active: false }, splitDelta: null, heat: { status: 'clear', level: 0 },
  checkpoint: null, unit: 'kmh',
}
const guide = { bearing: 0, distance: 0 }
// The minimap layer's state.
const mapState: RaceMapState = { route: [], loop: false, checkpoints: [], next: 0, rivals: [], cops: [], markers: [], time: 0 }

const say = (text: string) => o?.notice?.(text, 3200)

function loadCourses(): Promise<CoursesDoc | null> {
  if (doc) return Promise.resolve(doc)
  if (!docAsk && o) {
    const init = o
    docAsk = init.courses().then((raw) => { doc = parseCourses(raw); return doc }, (e: unknown) => { console.warn('racing: the courses could not be read', e); docAsk = null; return null })
  }
  return docAsk ?? Promise.resolve(null)
}

/** The menu, made the first time F6 asks for it (the courses must be read first). */
async function openMenu(): Promise<void> {
  if (!o?.mount) return
  if (!menu) {
    const d = await loadCourses()
    if (!d || !o?.mount || menu) { if (!d) say('The race courses could not be loaded.'); if (!menu) return }
    else {
      const ui = o.ui ?? { menu: raceMenu, hud: raceHud }
      menu = ui.menu({ mount: o.mount, courses: menuCourses(d), kit: o.kit, onStart: (c) => { void racingFeature.start(c) }, onOpenChange: (open) => o?.modal(open) })
    }
  }
  menu?.open()
}

function hideChrome(on: boolean): void {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('racing', on)
  const id = 'race-chrome-style'
  if (on && !document.getElementById(id)) {
    const style = document.createElement('style')
    style.id = id
    style.textContent = RACE_HIDES.map((sel) => `html.racing ${sel}`).join(', ') + ' { display: none !important; }'
    document.head.append(style)
  }
}

/** A gate's centre, cells. */
const gateCells = (g: Gate, axis: 0 | 1) => g.at[axis] * CELLS_PER_M

function spawnRivals(street: RaceStreet, c: Course, slots: readonly (readonly [number, number])[]): void {
  const router = street.macro.router
  if (!router) return
  const nodes: number[] = []
  for (const g of lapGates(c)) {
    const e = router.nearest(gateCells(g, 0), gateCells(g, 1), GATE_SNAP)
    if (e < 0) return // a gate off the graph: no rivals rather than rivals that cannot finish
    nodes.push(router.graph.edgeTo[e])
  }
  const specs = []
  for (let i = 0; i < RIVALS; i++) specs.push({ archetype: RIVAL_ARCHETYPES[i % RIVAL_ARCHETYPES.length], seed: 101 + i * 17 })
  const startEdge = router.nearest(c.start.at[0] * CELLS_PER_M, c.start.at[1] * CELLS_PER_M, GATE_SNAP)
  if (startEdge < 0) return
  for (let i = 0; i < RIVALS; i++) {
    const slot = slots[i + 1]
    const car = slot ? street.spawnRacer({ at: [slot[0] * CELLS_PER_M, slot[1] * CELLS_PER_M], lane: i % 2 }) : null
    rivalIds[i] = car ? car.id : -1
    rivalNext[i] = 0
  }
  rivalCount = RIVALS
  pack = new RivalPack(router, specs)
  pack.start(nodes, router.graph.edgeFrom[startEdge], -1, Math.round(clock))
  for (let i = 0; i < RIVALS; i++) {
    if (!otherAt[i]) { otherAt[i] = [0, 0, 0]; otherVel[i] = [0, 0, 0]; others.push({ id: `rival-${i}`, at: otherAt[i], vel: otherVel[i] }) }
  }
}

function aimRival(street: RaceStreet, i: number): void {
  if (!race || !course || rivalIds[i] < 0) return
  const t = race.targets(`rival-${i}`)
  const g = t.next[0]
  if (g) street.macro.route(rivalIds[i], gateCells(g, 0), gateCells(g, 1), 'racer')
}

function clearCars(): void {
  const street = o?.street() ?? null
  for (let i = 0; i < rivalIds.length; i++) { if (rivalIds[i] >= 0) street?.remove(rivalIds[i]); rivalIds[i] = -1 }
  for (let u = 0; u < copIds.length; u++) { if (copIds[u] >= 0) street?.remove(copIds[u]); copIds[u] = -1; copTarget[u] = -1 }
  pack = null; cops = null; rivalCount = 0; copsMost = 0
  others.length = 0; otherAt.length = 0; otherVel.length = 0
}

function stepRivals(street: RaceStreet, car: RaceCar | null): void {
  if (!pack || !race) return
  const router = pack.router
  const p = pack.player
  if (car) {
    const e = router.nearest(car.x, car.z, CAR_SNAP, 0, Math.sin(car.yaw), -Math.cos(car.yaw))
    p[P_X] = car.x; p[P_Z] = car.z; p[P_SPEED] = car.kmh / 3.6; p[P_EDGE] = e; p[P_T] = e >= 0 ? router.nearT : 0; p[P_LANE] = 0
  }
  p[P_CHECKPOINT] = mine.taken
  for (let i = 0; i < rivalCount; i++) {
    const id = rivalIds[i]
    if (id < 0 || !street.where(id, pose)) { rivalIds[i] = -1; continue }
    const hx = Math.cos(pose[3]), hz = Math.sin(pose[3])
    const e = router.nearest(pose[0], pose[2], CAR_SNAP, 0, hx, hz)
    pack.edge[i] = e; pack.t[i] = e >= 0 ? router.nearT : 0; pack.speed[i] = pose[4] / CELLS_PER_M; pack.lane[i] = 0
    otherAt[i][0] = pose[0] / CELLS_PER_M; otherAt[i][1] = pose[1] / CELLS_PER_M; otherAt[i][2] = pose[2] / CELLS_PER_M
    otherVel[i][0] = (hx * pose[4]) / CELLS_PER_M; otherVel[i][1] = 0; otherVel[i][2] = (hz * pose[4]) / CELLS_PER_M
    race.report(`rival-${i}`, otherAt[i][0], otherAt[i][2], otherAt[i][1])
  }
  pack.step(Math.round(clock))
  for (let i = 0; i < rivalCount; i++) {
    if (rivalIds[i] < 0) continue
    // On the grid they hold, as the player does.
    if (!street.pace(rivalIds[i], race.controlsLocked ? 0 : pack.targetSpeed[i] * CELLS_PER_M)) rivalIds[i] = -1
  }
}

function stepCops(street: RaceStreet, car: RaceCar | null, nowMs: number): void {
  if (!cops) return
  const d = cops
  if (car) {
    const s = d.suspect
    s[SUSPECT_X] = car.x; s[SUSPECT_Y] = car.y; s[SUSPECT_Z] = car.z; s[SUSPECT_SPEED] = car.kmh / 3.6
    const e = d.router.nearest(car.x, car.z, CAR_SNAP, 0, Math.sin(car.yaw), -Math.cos(car.yaw))
    s[SUSPECT_EDGE] = e; s[SUSPECT_T] = e >= 0 ? d.router.nearT : 0
  }
  // Units to match the heat, up to what the menu allowed.
  if (d.wanted > 0 && car) {
    for (let u = 0; u < copIds.length && d.wanted > 0; u++) {
      if (copIds[u] >= 0 || countCops() >= copsMost) break
      const slot = d.addUnit()
      if (slot < 0) break
      const behind = 900 // cells: a block or so behind, out of the way of the grid
      const spawned = street.spawnEmergency({ kind: 'police', siren: true, at: [car.x - Math.sin(car.yaw) * behind, car.z + Math.cos(car.yaw) * behind] })
      if (!spawned) { d.removeUnit(slot); break }
      copIds[slot] = spawned.id; copTarget[slot] = -1
      d.wanted--
    }
  }
  for (let u = 0; u < copIds.length; u++) {
    const id = copIds[u]
    if (id < 0) continue
    if (!street.where(id, pose)) { d.removeUnit(u); copIds[u] = -1; continue }
    const hx = Math.cos(pose[3]), hz = Math.sin(pose[3])
    d.ux[u] = pose[0]; d.uy[u] = pose[1]; d.uz[u] = pose[2]; d.ufx[u] = hx; d.ufz[u] = hz
    d.uedge[u] = d.router.nearest(pose[0], pose[2], CAR_SNAP, 0, hx, hz)
    d.sees[u] = 1
  }
  d.step(nowMs)
  for (let u = 0; u < copIds.length; u++) {
    const id = copIds[u]
    if (id < 0) continue
    if (d.unitState[u] === UNIT_WRECKED) { street.pace(id, 0); continue }
    const target = d.units[u].target
    if (target >= 0 && target !== copTarget[u]) {
      copTarget[u] = target
      street.macro.route(id, d.router.graph.nodeX[target], d.router.graph.nodeZ[target], 'interceptor')
    }
  }
}

function countCops(): number {
  let n = 0
  for (let u = 0; u < copIds.length; u++) if (copIds[u] >= 0 && cops?.unitState[u] !== UNIT_EMPTY) n++
  return n
}

async function setupBreakers(c: Course, street: RaceStreet | null): Promise<void> {
  if (!o?.breakers) return
  if (!breakerDoc) {
    try { breakerDoc = (await o.breakers()) as BreakerManifest } catch (e) { console.warn('racing: no pursuit breakers', e); return }
  }
  const route = [c.start.at, ...lapGates(c).map((g) => g.at)]
  const near = (p: readonly [number, number]) => { for (let i = 0; i + 1 < route.length; i++) if (distanceToSegmentM(p, route[i], route[i + 1]) <= BREAKER_CORRIDOR_M) return true; return false }
  const placements = (breakerDoc?.placements ?? []).filter((p) => near(p.at))
  if (!placements.length) return
  field = new BreakerField(placements, { router: street?.macro.router ?? null, mixer: o.mixer?.() ?? null, nitro: (_by, amount) => nitro.refill(amount, 'smash') })
  field.seal()
  breakerGround = new Float64Array(field.breakers.length).fill(NaN)
  breakerTold = new Uint8Array(field.breakers.length)
  for (let i = 0; i < field.breakers.length; i++) {
    const b = field.breakers[i], g = o.ground(b.ox / CELLS_PER_M, b.oz / CELLS_PER_M)
    if (g === null || !o.edit) continue
    breakerGround[i] = Math.round(g * CELLS_PER_M)
    const stamp = stampBoxes(b, breakerGround[i])
    o.edit(stamp.data, stamp.box)
    stamped.push(stamp)
  }
}

/** A breaker's fall, told on: its cut pillars go out of the world (the world's support brings the rest down), and where it lands the police are taken down. */
function stepBreakers(nowMs: number): void {
  if (!field) return
  field.step(nowMs)
  for (let i = 0; i < field.breakers.length; i++) {
    const b: Breaker = field.breakers[i]
    if (b.state === 'intact' || breakerTold[i] >= 2) continue
    if (breakerTold[i] === 0) {
      breakerTold[i] = 1
      const gy = breakerGround[i]
      if (o?.edit && gy === gy) for (let k = 0; k < b.blueprint.pillars.length; k++) if (b.cut[k]) { const cut = stampBoxes(b, gy, 0, b.blueprint.pillars[k].weak); o.edit(cut.data, cut.box) }
    }
    if (b.state === 'collapsed') {
      breakerTold[i] = 2
      b.mass(b.landAt, fallQ)
      cops?.breakerCollapse(i, fallQ[Q_X], fallQ[Q_Z], Math.max(fallQ[Q_ALONG], fallQ[Q_ACROSS]), nowMs)
    }
  }
}

function clearBreakers(): void {
  field?.resetRace()
  field = null
  if (o?.edit) for (const s of stamped) { const out = new Int32Array(s.data); for (let i = 6; i < out.length; i += 7) out[i] = 0; o.edit(out, s.box) }
  stamped.length = 0
}

function finishAction(action: FinishAction): void {
  if (action === 'retry') { if (race?.restart()) state = race.phase; return }
  if (action === 'next' && doc && course) {
    const at = doc.courses.findIndex((c) => c.id === course!.id)
    const next = doc.courses[(at + 1) % doc.courses.length]
    if (next && next.id !== course.id && config) { const c = { ...config, course: { id: next.id, name: next.name, laps: next.laps } }; racingFeature.end(); void racingFeature.start(c); return }
  }
  racingFeature.end()
}

export const racingFeature: RacingFeature = {
  id: 'racing',
  get state() { return state },
  get race() { return race },
  get config() { return config },
  get menu() { return menu },
  get timeScale() { return timeScale },
  get rivals() { let n = 0; for (let i = 0; i < rivalCount; i++) if (rivalIds[i] >= 0) n++; return n },
  get cops() { return countCops() },

  init(init: RacingInit) {
    o = init
    state = 'idle'
    clock = 0; seconds = 0
  },

  async start(c: RaceConfig) {
    if (!o) return false
    if (o.shared()) { say('Races run in a world of your own, not a shared one.'); return false }
    const d = await loadCourses()
    const found = d ? courseById(d, c.course.id) : null
    if (!found) { say(`There is no course called ${c.course.name}.`); return false }
    if (state !== 'idle') racingFeature.end()
    const mine = ++run
    state = 'starting'
    // The free-roam chrome goes as the race begins, not once the car is on the grid: it would show through the wait.
    hideChrome(true)
    config = c
    course = found
    gates = lapGates(found)
    standingsAt = -1
    restoreLook = o.look(c)
    const slots = gridSlots(found, 1 + RIVALS)
    const heading = (found.start.headingDeg * Math.PI) / 180
    let placed = false
    try { placed = await o.grid(slots[0][0], slots[0][1], heading) } catch (e) { console.warn('racing: the car could not be put on the grid', e) }
    if (mine !== run) return false // ended, or started again, while the car was on its way
    if (!placed) { say('The car could not be put on the grid here.'); racingFeature.end(); return false }
    if (!beacons && o.beacons) { try { beacons = await o.beacons() } catch (e) { console.warn('racing: no beacons', e) } }
    if (mine !== run) return false
    const street = o.street()
    // Rivals and police drive the city's junction graph, fetched when a race first starts (guide/macro-routing.md).
    const routing = street ? await street.macro.load() : 'off'
    if (mine !== run) return false
    if (routing === 'failed') say('The city’s roads did not load, so this race has no rivals or police.')
    const racers = [{ id: 'player', name: 'You', player: true }]
    for (let i = 0; i < RIVALS; i++) racers.push({ id: `rival-${i}`, name: `Rival ${i + 1}`, player: false })
    const withRivals = !!street?.macro.router
    race = createRace(found, { racers: withRivals ? racers : racers.slice(0, 1), storage: o.storage })
    restart = restartKey(race)
    offs.push(bindFlares(race, flares, 'player', () => seconds * 1000))
    offs.push(race.on('launch', (e) => { if (e.racerId === 'player' && e.boost > 0) launchUntil = clock + e.boostMs }))
    offs.push(race.on('checkpoint', (e) => { if (e.racerId.startsWith('rival-') && street) aimRival(street, Number(e.racerId.slice(6))) }))
    offs.push(race.on('reset', () => { nitro.reset(); abilities.reset(); launchUntil = -1; finishedShown = false; lastSelf[3] = 0; void regrid() }))
    offs.push(race.on('finish', (e) => {
      if (e.racerId !== 'player' || !hud) return
      hud.finish({ position: e.place, racers: race?.standings().length ?? 1, totalTime: e.totalMs / 1000, bestLap: race?.best()?.lapMs != null ? race.best()!.lapMs! / 1000 : null, copsWrecked: cops?.takedowns ?? 0 })
      finishedShown = true
      if (e.newBest && e.saved) say('A new best time.')
    }))
    if (street && withRivals) {
      spawnRivals(street, found, slots)
      for (let i = 0; i < rivalCount; i++) aimRival(street, i)
      copsMost = Math.round(c.police.density * 6)
      if (copsMost > 0 && street.macro.router) cops = new PursuitDirector(street.macro.router)
    }
    await setupBreakers(found, street)
    if (mine !== run) return false
    if (o.mount && !hud) hud = (o.ui ?? { menu: raceMenu, hud: raceHud }).hud({ mount: o.mount, kit: o.kit, onAction: finishAction })
    hudState.ability.kind = c.ability
    hudState.laps = found.laps
    hudState.circuit = found.mode === 'circuit'
    hudState.racers = race.standings().length
    nitro.reset(); abilities.reset()
    mapState.route = [{ x: found.start.at[0], z: found.start.at[1] }, ...gates.map((g) => ({ x: g.at[0], z: g.at[1] }))]
    mapState.loop = found.mode === 'circuit'
    mapState.checkpoints = gates.map((g) => ({ x: g.at[0], z: g.at[1] }))
    race.start()
    state = 'countdown'
    return true
  },

  end() {
    run++
    for (const f of offs) { try { f() } catch { /* each is let go */ } }
    offs = []
    if (race) { race.abort(); race.reset() }
    race = null; restart = null; course = null; gates = []
    clearCars()
    clearBreakers()
    flares.clear()
    nitro.reset(); abilities.reset(); timeScale = 1
    if (o) { o.drive.hold = false; o.drive.boost = null }
    hud?.destroy(); hud = null
    hideChrome(false)
    const back = restoreLook
    restoreLook = null
    try { back?.() } catch (e) { console.warn('racing: the sky could not be put back', e) }
    state = 'idle'; finishedShown = false; launchUntil = -1
    mapState.route = []; mapState.checkpoints = []
  },

  key(e) {
    if (!o) return false
    if (e.code === MENU_KEY) {
      if (e.repeat) return true
      e.preventDefault?.()
      if (menu?.isOpen) { menu.close(); return true }
      if (state !== 'idle') { racingFeature.end(); return true }
      void openMenu()
      return true
    }
    if (menu?.isOpen) return menu.handleKey(e)
    if (state === 'idle' || state === 'starting') return false
    if (finishedShown && hud?.handleKey(e.code)) return true
    if (e.code === 'KeyR') {
      if (!restart || !race) return false
      restart(e)
      state = race.phase
      return true
    }
    if (e.code === 'KeyX' && !e.repeat && state === 'racing') { abilityPress = true; return true }
    return false
  },

  crash(strength) {
    if (!race || state !== 'racing') return
    if (strength >= 0.3) crashed = true
    if (strength >= 0.3) cops?.collision(CRASH_TRAFFIC)
  },
  nearMiss() { if (state === 'racing') nearMisses++ },

  onTick(dt: number, frame: EngineFrame) {
    seconds += dt
    if (!o || !race) return
    const live = race
    clock += dt * frame.worldRate * 1000
    live.step(clock)
    if (clock - standingsAt >= 100 || standingsAt < 0) {
      standingsAt = clock
      const all = live.standings()
      mine.racers = all.length
      for (const s of all) if (s.racerId === 'player') { mine.place = s.place; mine.lap = s.lap; mine.taken = s.taken }
    }
    const car = o.car()
    if (car) {
      const xM = car.x / CELLS_PER_M, yM = car.y / CELLS_PER_M, zM = car.z / CELLS_PER_M
      live.report('player', xM, zM, yM)
      // Velocity from the last sample (the car's own is not handed out), in metres a second.
      const fx = Math.sin(car.yaw), fz = -Math.cos(car.yaw), v = car.kmh / 3.6
      selfAt[0] = xM; selfAt[1] = yM; selfAt[2] = zM
      selfVel[0] = fx * v; selfVel[1] = 0; selfVel[2] = fz * v
      selfFwd[0] = fx; selfFwd[1] = 0; selfFwd[2] = fz
    }
    const down = o.throttle()
    if (down !== throttleWas) { live.throttle('player', down, clock); throttleWas = down }
    const street = o.street()
    if (street) { stepRivals(street, car); stepCops(street, car, Math.round(clock)) }
    if (field && car && live.phase === 'racing') field.hit(car.x, car.z, CAR_HIT_RADIUS, car.kmh, Math.sin(car.yaw), -Math.cos(car.yaw), Math.round(clock))
    stepBreakers(Math.round(clock))
    if (cops?.state === PURSUIT_BUSTED) { say('Busted.'); racingFeature.end(); return }
    // Phase from the race (race-core owns it).
    state = live.phase
    o.drive.hold = live.controlsLocked
    // Nitrous and the abilities run in the race proper.
    const nk = o.nitroKey()
    const press = nk && !nitroWas
    nitroWas = nk
    if (state === 'racing' && car) {
      const n = nitro.step({ dt, self, others, boost: press, drifting: car.drifting, crashed, nearMisses, smashes: 0 })
      const bonus = cops?.takeNitroBonus() ?? 0
      if (bonus > 0) nitro.refill(bonus, 'smash')
      const a = abilities.step({ dt, self, press: abilityPress ? hudState.ability.kind : null, draft: n.draft.strength, drifting: car.drifting, nearMisses: n.nearMisses })
      // A Roar clips any breaker pillar in its reach (pursuit-breakers.ts owns what it knocks down).
      if (field) for (const ev of a.events) if (ev.kind === 'roar') field.roar(car.x, car.z, ROAR.radius * CELLS_PER_M, Math.round(clock))
      timeScale = a.timeScale
      o.drive.boost = n.nitro > 0 || clock < launchUntil
    } else {
      timeScale = 1
      o.drive.boost = state === 'countdown' ? false : null
    }
    abilityPress = false; nearMisses = 0; crashed = false
  },

  onLights(sink: LocalLightSink) { cops?.emitLights(sink) },

  onOverlay() {
    const live = race
    if (!live || !hud || !course || !o) return
    const car = o.car()
    const phase = live.phase
    hudState.phase = phase === 'countdown' ? 'grid' : phase === 'finished' ? 'finished' : 'racing'
    hudState.countdown = Math.max(0, -live.clockMs / 1000)
    hudState.raceTime = Math.max(0, live.clockMs / 1000)
    hudState.position = mine.place
    hudState.racers = mine.racers
    hudState.lap = mine.lap
    hudState.speed = car ? car.kmh / 3.6 : 0
    hudState.rpm = car?.rpm ?? 0
    hudState.nitro = nitro.out.charges + nitro.out.refill
    hudState.nitroActive = nitro.out.nitro > 0
    hudState.ability.charge = abilities.out.meter / 100
    hudState.ability.active = abilities.out.active !== null
    const t = live.targets('player')
    const next = t.next[0]
    if (next && car) {
      const dx = next.at[0] - car.x / CELLS_PER_M, dz = next.at[1] - car.z / CELLS_PER_M
      let b = Math.atan2(dx, -dz) - car.yaw
      b = Math.atan2(Math.sin(b), Math.cos(b))
      guide.bearing = b; guide.distance = Math.hypot(dx, dz)
      hudState.checkpoint = guide
    } else hudState.checkpoint = null
    const d = cops
    hudState.heat.status = !d ? 'clear' : d.state === PURSUIT_CHASE || d.state === PURSUIT_EVADE ? 'evading' : d.state === PURSUIT_COOLDOWN ? 'cooldown' : d.state === PURSUIT_BUSTED ? 'busted' : 'clear'
    hudState.heat.level = d ? Math.min(1, d.heatMeter[0] / 4) : 0
    if (!finishedShown) hud.update(hudState)
    // The map's next checkpoint.
    mapState.next = next ? Math.max(0, gates.indexOf(next)) : 0
    mapState.time = seconds
  },

  prepareBeacons(to, view, temporal) {
    if (!beacons || !race || !course || !o || state === 'idle' || state === 'starting') return false
    const car = o.car()
    const looks = beaconLooks(race.targets('player'), course.finish, car ? [car.x / CELLS_PER_M, car.z / CELLS_PER_M] : undefined)
    return beacons.prepare(to, view, looks, flares.active(seconds * 1000), o.ground, seconds, temporal)
  },
  recordBeacons(pass) { beacons?.record(pass) },

  mapLayer(ctx, map) {
    if (!race || !course || state === 'idle' || state === 'starting') return
    drawRaceMapLayer(ctx, map, mapState)
  },

  destroy() {
    racingFeature.end()
    menu?.destroy(); menu = null
    beacons = null
    o = null
  },
}

/** After a restart the car goes back on the grid (race-core takes its next report as being put there). */
async function regrid(): Promise<void> {
  if (!o || !course) return
  const slots = gridSlots(course, 1)
  const mine = run
  try { await o.grid(slots[0][0], slots[0][1], (course.start.headingDeg * Math.PI) / 180) } catch { /* it drives from where it is */ }
  if (mine !== run) return
}
