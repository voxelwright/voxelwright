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
//   racing     race-core's. The player's finish leaves it for finished; busted (pursuit.ts) ends the race. Inside it, a
//              wreck: from countdown to `end` the core keeps the player's car (living.ts `race.keep`), so a blow that
//              would break it marks it wrecked instead and never puts the player on foot. A wreck holds the car for
//              WRECK_S, then `resetOnLine` puts it back on the racing line partly repaired (RESET_WEAR); R does the
//              same at once (a car on its roof, a wrong turn). The race clock runs through both: the time is the
//              penalty. A car that is gone (on foot after all) is treated as a wreck, and the reset gives one back.
//   finished   race-core's, with the finish card up: R races again, F (or F6, or N with nowhere next) ends it. The
//              finish (and `end`) mends the car, so it does not burn on the card or after.
// During the countdown and on the finish card R restarts the race (race-core `restartKey`) before rain or the radio
// hear it; while racing R is the reset. The free-roam chrome (`RACE_HIDES`) is hidden from `starting` until `end`. `end` is every way out: it takes away the rivals, the police, the beacons and the HUD, gives the car its own
// boost back and puts the hour and the weather as they were.
//
// Clocks: the race runs on world time (the frame's `dt` times `worldRate`), so the Zone, which slows the world, does not
// cost race time, and a paused page counts nothing. Nitrous and the abilities count real seconds (their own rule).
// Units: race-core, the beacons, nitro and abilities work in metres; the page, the street and the router in cells.
// Every conversion is here, at the edge: cells / CELLS_PER_M.
//
// Rivals and police need the street's junction-graph router (street.ts `macro.router`), which the first race asks for
// (`macro.load`, the release's `bay/junctions.bin`); without one a race is the player against the clock and the best
// time. The grid is the street's (`racerGrid`): slots in the lanes running the race's way whose footprint is all asphalt,
// the player's first; from the grid to GO the street's own traffic is held off it and the kilometre ahead (`holdGrid`).
// Rivals are street cars where the street can carry them (`spawnRacer`, each in its own colour of the coupe, none in
// the player's red): rivals.ts sets their speed, the street's macro routing takes them gate to gate. Where the street
// lets one go (out of sight or out of its reach) rivals.ts drives it on along its route, and it is given a street car
// again once it is in reach and out of sight: every rival races from the grid to the finish or a restart. Police are
// the street's emergency cars, sent where pursuit.ts's planner says. Sight lines are not cast: a cop in range sees the
// player.
//
// Strictly erasable TypeScript: Node tests it with stand-ins for the DOM, the GPU and the street (test/racing-feature.mjs).
import type { EngineFrame, Feature } from '../feature-registry.ts'
import type { LocalLightSink } from '../lights.ts'
import type { Street } from '../street-api.ts'
import type { Mixer } from '../sound/mixer.ts'
import { ROAR, createAbilities, type Abilities } from '../racing/abilities.ts'
import { beaconLooks, bindFlares, createFlares, type CheckpointBeacons, type GroundAt } from '../racing/checkpoints.ts'
import { courseById, distanceToSegmentM, lapGates, parseCourses, type Course, type CoursesDoc, type Gate } from '../racing/courses.ts'
import { Breaker, BreakerField, Q_ACROSS, Q_ALONG, Q_X, Q_Z, stampBoxes, type BreakerManifest } from '../racing/pursuit-breakers.ts'
import { createNitro, type Nitro, type RacingBody } from '../racing/nitro.ts'
import { PURSUIT_BUSTED, PURSUIT_CHASE, PURSUIT_COOLDOWN, PURSUIT_EVADE, PursuitDirector, SUSPECT_EDGE, SUSPECT_SPEED, SUSPECT_T, SUSPECT_X, SUSPECT_Y, SUSPECT_Z, UNIT_EMPTY, UNIT_WRECKED, CRASH_TRAFFIC } from '../racing/pursuit.ts'
import { createRace, gridSlots, restartKey, type Race, type RacePhase, type RaceStorage } from '../racing/race-core.ts'
import { J_ALLEY, J_ONEWAY, J_PASSAGE, J_PLAZA, J_SHORTCUT, J_TUNNEL, type JunctionRouter } from '../junction-graph.ts'
import { LANE_WIDTH_CELLS } from '../traffic-ai.ts'
import type { GridSlot } from '../street-api.ts'
import { routeGuide, type RouteGuide } from '../racing/race-route.ts'
import { NITRO_PIPS, raceHud, type FinishAction, type RaceHud, type RaceHudState } from '../racing/race-hud.ts'
import { MENU_KEY, menuCourses, raceMenu, type RaceConfig, type RaceMenu } from '../racing/race-menu.ts'
import { HUD_PREFS_EVENT, loadShowSpeedo, loadSpeedUnit } from '../hud-shell.ts'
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
/** Cells of road ahead of the grid the street's own traffic is held off until GO (the brief's first 100 m). */
export const HOLD_AHEAD = 1000
/** How long the start waits for the street to hold the roads under the grid (ms), and how often it asks. */
const GRID_WAIT_MS = 8000, GRID_ASK_MS = 150
/** How long the start waits for the street to carry every rival on its slot before the countdown begins anyway (ms). */
const GRID_FILL_MS = 4000
/** Milliseconds between asks for a street car for a rival the street is not carrying. */
const RETAKE_MS = 250
/** A rival's street car that has gone less than STALL_CELLS in STALL_MS of racing while it wants to go (stuck in a
 * knot of traffic the street cannot untie in sight) is taken off the street, and the pack drives the rival on. */
const STALL_MS = 12_000, STALL_CELLS = 30
/** Pursuit breakers stand in a race when they are this close to its route (metres): the corridor it drives. */
export const BREAKER_CORRIDOR_M = 120
/** The player's car as a hit on a breaker's pillars: its half-width, cells. */
const CAR_HIT_RADIUS = 12
/** Seconds (real) a wreck holds the car, burning and stopped, before it is put back on the course: long enough to see
 * what happened, short enough that a wreck costs a few seconds and not the race (the arcade street racers' pause). */
export const WRECK_S = 1.5
/** How much of the chassis' crumple reserve a car put back on the course still has spent (0 whole, 1 the next
 * substantial blow wrecks it): its wheels and panels come back and its fire goes out, but the next big hit counts. */
export const RESET_WEAR = 0.5
/** Cells round a reset place that must be free of the street's cars (a car's length and a half), and the step (cells)
 * along the racing line between places tried. */
const RESET_CLEAR = 60, RESET_STEP = 100
/** Cells past a gate's radius the reset stays short of the next gate, so a reset never takes it. */
const RESET_GATE_MARGIN = 50
/** How long "Wrecked!" is said (ms): through the hold and the reset. The page's notice stands top centre, where the
 * arrow plate does, so the plate is put away while it is said (the slot "A new best time." has on the finish card). */
export const WRECK_NOTICE_MS = 2500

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
export type RaceStreet = Pick<Street, 'spawnRacer' | 'spawnEmergency' | 'pace' | 'remove' | 'where' | 'macro' | 'racerGrid' | 'holdGrid' | 'raceTraffic' | 'warmAt' | 'cars'>

type Kit = { adopt(root?: Element): void }
/** A keyboard event as far as the race reads it. */
export interface RaceKey { readonly code: string; readonly repeat?: boolean; readonly target?: EventTarget | null; preventDefault?(): void }

export interface RacingInit {
  streamCourse?(line: Float64Array | null, corners?: readonly Gate[]): Promise<void>
  /** sf-courses.json, as fetched (parsed and validated here). */
  courses(): Promise<unknown>
  /** Where the HUD and the menu go (the page's HUD layer); none in Node. */
  readonly mount?: HTMLElement
  readonly kit?: Kit
  /** Street height (metres) under [x, z] metres, or null where it is not loaded yet. */
  readonly ground: GroundAt
  /** The floor (metres) of a bore under [x, z] metres (the Broadway Tunnel), or null where there is none: where a rival
   * the street is not carrying drives through a tunnel. */
  readonly bore?: (xM: number, zM: number) => number | null
  /** The car the player drives, or null on foot. */
  car(): RaceCar | null
  /** Puts the player in a car on the grid at [x, z] metres, heading radians clockwise from north. Grid and reset
   * must check isCurrent after waiting, before moving the player. */
  grid(xM: number, zM: number, heading: number, isCurrent: () => boolean): Promise<boolean>
  /** living.ts `race`: the countdown's (and a wreck's) hold, the race's say over the boost, and `keep`: the core
   * spares the driven car from a blow that would break it and marks it wrecked instead. */
  readonly drive: { hold: boolean; boost: boolean | null; keep: boolean }
  /** Whether the driven car is wrecked (living.ts `Thing.state.wrecked`): kept whole by `drive.keep`, waiting to be put back. */
  wrecked(): boolean
  /** Puts the player's car (one is made if they are on foot) at [x, z] metres, on the floor `yM` metres (a tunnel's) or
   * the ground, heading radians clockwise from north, still, and repaired leaving `wear` (0..1) of its crumple reserve
   * spent (living.ts `refit`). Whether it is there. */
  reset(xM: number, zM: number, heading: number, yM: number | null, wear: number, isCurrent: () => boolean): Promise<boolean>
  /** Repairs the driven car where it is (living.ts `repair`): the finish and `end` put out its fire. */
  mend(): void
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
  /** The race's grid on the street (`racerGrid`, the player's slot first), or null where the race stands on the course's own slots. */
  readonly grid: { readonly slots: readonly GridSlot[]; readonly against: boolean } | null
  /** Rivals in the race (every one lives from the grid to the finish or a restart), and those a street car carries now. */
  readonly rivals: number
  readonly rivalsOnStreet: number
  readonly cops: number
  /** The racer's route through every gate of the race's course (`racingLine`), x, z cells, or null with no router. */
  racingLine(): Float64Array | null
  /** Cached course line for the active race (zero per-frame routing/allocation), x, z cells, or null when idle. */
  readonly courseLine: Float64Array | null
  /** Wrecks the player's car has had in this run, and times it was put back on the course (a wreck's or R's). */
  readonly wrecks: number
  readonly resets: number
  /** Whether a wreck is holding the car or a reset is under way. */
  readonly wrecked: boolean
  openMenu(courseId?: string): Promise<void>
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
  /** Drops old-device beacon GPU resources and recreates them on the recovered device (#1495). */
  rebindGpu?(beaconsFactory: () => Promise<CheckpointBeacons>): Promise<void>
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
/** Starting, restarting and ending invalidate pending placements and setup from the previous run. */
let run = 0
let throttleWas = false, nitroWas = false
let launchUntil = -1
let nearMisses = 0, crashed = false
let finishedShown = false
// Wrecks and resets. The line a reset stands on (`resetLine`: x, z cells, the racer's route through every gate, else
// the start and gates in straight lines), its length at each point (cells), and how far along it (cells) each gate is,
// in race order.
let courseLine: Float64Array | null = null
let lineCum = new Float64Array(0)
let lineGates = new Float64Array(0)
/** Whether that line is the routed one, already in the race's lane (`keepRightCells`), not the straight one. */
let lineRouted = false
/** When (`seconds`) a wreck's hold ends and the car is put back; -1 while none is. */
let wreckUntil = -1
/** A reset under way (the page is putting the car back); its run, so one overtaken by `end` or a restart stops. */
let resetting = false
let wrecks = 0, resets = 0
/** After a reset or a mend the car reads wrecked until the core's next word on it: a wreck is not seen again until it
 * has read whole once, or ARM_S has passed (a repair lost on the way). And when the finish card last mended it. */
let armed = true, armAt = 0, mendAt = -1
/** Until when (`seconds`) "Wrecked!" is said, and the arrow plate put away for it. */
let noticeUntil = -1
const ARM_S = 3
/** Where the car was when it was last seen (cells), for a reset after it is gone. */
const lastCar = new Float64Array(3)
let lastCarSeen = false
const flares = createFlares()
const nitro: Nitro = createNitro()
const abilities: Abilities = createAbilities()
let abilityPress = false
let timeScale = 1

// The player as nitro and the abilities read it (metres), rewritten in place.
const selfAt: [number, number, number] = [0, 0, 0], selfVel: [number, number, number] = [0, 0, 0], selfFwd: [number, number, number] = [0, 0, 1]
const self: RacingBody = { id: 'player', at: selfAt, vel: selfVel, forward: selfFwd }
const lastSelf = new Float64Array(4) // x, z (m), seconds of the last sample, whether it holds one

// Rivals and police. A rival is in the race while the pack holds it (`rivalCount`); `rivalIds` is its street car, -1
// while the street is not carrying it (the pack drives it then).
let pack: RivalPack | null = null
const rivalIds = new Int32Array(RIVALS).fill(-1)
const rivalPaint = new Int32Array(RIVALS).fill(-1)
/** The junction each rival's street car was last sent to (`aimRival`), -1 when it has yet to be. */
const rivalGoal = new Int32Array(RIVALS).fill(-1)
/** Where each rival's street car was when it last made STALL_CELLS of headway (x, z, race clock ms). */
const rivalHeadway = new Float64Array(RIVALS * 3)
let rivalCount = 0
let retakeAt = 0
/** The race's grid on the street (`racerGrid`), the player's slot first; null where the street had none. */
let grid: { slots: GridSlot[]; against: boolean } | null = null
let held = false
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
  checkpoint: null, unit: 'mph',
}
const guide = { bearing: 0, distance: 0 }
/** The player's speed unit and Show speedometer, as saved (hud-shell.ts). */
function readHudPrefs() { hudState.unit = loadSpeedUnit(); hudState.showSpeedo = loadShowSpeedo() }
/** The arrow along the road (race-route.ts), made with the race when the street has its router and the course is ordered; null: the straight line to the gate. */
let routeArrow: RouteGuide | null = null
const routeOut = { bearing: 0, distance: 0, onRoute: false }
// The minimap layer's state.
const mapState: RaceMapState = { route: [], loop: false, checkpoints: [], next: 0, rivals: [], cops: [], markers: [], time: 0 }

const say = (text: string) => o?.notice?.(text, 3200)

function loadCourses(): Promise<CoursesDoc | null> {
  if (doc) return Promise.resolve(doc)
  if (!docAsk && o) {
    // Starts and the menu share this request. A failed fetch or validation must leave the next ask free to retry.
    const ask = o.courses().then(parseCourses).then((courses) => {
      if (docAsk === ask) doc = courses
      return courses
    }).catch((e: unknown) => {
      if (docAsk === ask) docAsk = null
      console.warn('racing: the courses could not be read', e)
      return null
    })
    docAsk = ask
  }
  return docAsk ?? Promise.resolve(null)
}

/** The menu, made the first time F6 asks for it (the courses must be read first). */
async function openMenu(courseId?: string): Promise<void> {
  if (!o?.mount) return
  if (!menu) {
    const mine = run
    const d = await loadCourses()
    if (mine !== run) return
    if (!d || !o?.mount || menu) { if (!d) say('The race courses could not be loaded.'); if (!menu) return }
    else {
      const ui = o.ui ?? { menu: raceMenu, hud: raceHud }
      menu = ui.menu({ mount: o.mount, courses: menuCourses(d), kit: o.kit, onStart: (c) => { void racingFeature.start(c) }, onOpenChange: (open) => o?.modal(open) })
    }
  }
  if (courseId && courseId !== 'quick') {
    if (!doc || !courseById(doc, courseId)) { say('That course is unavailable.'); return }
    menu?.select({ course: courseId })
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

/** A car's heading (radians from +x, the street's) as the courses have one: clockwise from north. */
const fromNorth = (h: number) => Math.atan2(Math.cos(h), -Math.sin(h))

/** The street's grid for course `c`, once the street holds its roads (it is asked to load them), or null. */
async function findGrid(street: RaceStreet, c: Course, mine: number): Promise<{ slots: GridSlot[]; against: boolean } | null> {
  const at = [c.start.at[0] * CELLS_PER_M, c.start.at[1] * CELLS_PER_M] as const
  const h = (c.start.headingDeg * Math.PI) / 180, heading = Math.atan2(-Math.cos(h), Math.sin(h))
  street.warmAt(at[0], at[1])
  // The street's squares come in a piece at a time: a grid is taken once three asks in a row give the same one.
  let last = '', same = 0, made: { slots: GridSlot[]; against: boolean } | null = null
  for (const t0 = Date.now(); Date.now() - t0 < GRID_WAIT_MS && mine === run;) {
    const g = street.racerGrid(at, heading, 1 + RIVALS)
    const key = g && g.slots.length >= 1 + RIVALS ? g.slots.map((s) => `${s.road}:${s.lane}:${Math.round(s.s)}`).join() : ''
    same = key && key === last ? same + 1 : 0
    last = key
    if (key) made = g
    if (same >= 2) return g
    await new Promise((r) => setTimeout(r, GRID_ASK_MS))
  }
  return made
}

/**
 * The junctions a rival races to, one a gate: the end of the road under the gate (one way or the other along it) whose
 * racer's route from the junction before passes through the gate, the shorter if both do, so the rival drives through
 * the gate on its way there and not to a junction behind it; every lap's (a circuit's rivals race all its laps). Null
 * when a gate is off the graph.
 */
export function gateNodes(router: JunctionRouter, c: Course, from: number): number[] | null {
  const g = router.graph, nodes: number[] = []
  const route = new Int32Array(4096)
  for (let lap = 0; lap < c.laps; lap++) for (const gate of lapGates(c)) {
    const x = gateCells(gate, 0), z = gateCells(gate, 1)
    const e = router.nearest(x, z, GATE_SNAP)
    if (e < 0) return null
    let pick = g.edgeTo[e], best = Infinity
    for (const cand of [e, g.reverseOf[e]]) {
      if (cand < 0) continue
      const n = router.route(from, g.edgeTo[cand], 'racer', route)
      if (n < 0) continue
      let near = Infinity
      for (let i = 0; i < n; i++) near = Math.min(near, router.distanceTo(route[i], x, z))
      const cost = router.cost
      if (near <= gate.radiusM * CELLS_PER_M && cost < best) { best = cost; pick = g.edgeTo[cand] }
    }
    nodes.push(pick)
    from = pick
  }
  return nodes
}

/** Edges a racer may take down the middle: shortcuts, alleys, plazas and passages (no centre line to keep to). */
const LINE_FREE = J_SHORTCUT | J_ALLEY | J_PLAZA | J_PASSAGE
/**
 * How far right of an edge's drawn line (cells) the racing line runs: on a two-way road (its drawn line is the centre
 * line, the double yellow) the middle of the race's own half, `lanes` (a way's lanes, junction_graph.py) wide; on a
 * one-way road, a shortcut or an alley, the drawn line itself. Gate 2's line ran on the double yellow and the pilot
 * drove left of it near the Broadway Tunnel's east portal (#704).
 */
export function keepRightCells(flags: number, lanes: number): number {
  return flags & (J_ONEWAY | LINE_FREE) ? 0 : (Math.max(1, lanes) * LANE_WIDTH_CELLS) / 2
}

/**
 * The racer's route from the course's start through every gate, as the rivals are sent (`gateNodes`, the router's
 * 'racer' routes leg by leg), flattened to the junction graph's road points and kept right of a two-way road's centre
 * line (`keepRightCells`): x, z cells, in order. What a check's autopilot drives (scripts/frame-pace.mjs --race). Null when the start or a gate is off the graph. Allocates.
 */
export function racingLine(router: JunctionRouter, c: Course): Float64Array | null {
  const g = router.graph, hc = (c.start.headingDeg * Math.PI) / 180
  const startEdge = router.nearest(c.start.at[0] * CELLS_PER_M, c.start.at[1] * CELLS_PER_M, GATE_SNAP, 0, Math.cos(hc), Math.sin(hc))
  if (startEdge < 0) return null
  const nodes = gateNodes(router, c, g.edgeFrom[startEdge])
  if (!nodes) return null
  const route = new Int32Array(4096), xz: number[] = []
  // Each edge's points moved right of travel by `keepRightCells` (a two-way road's drawn line is its centre line: the
  // double yellow), by the edge's own direction there. Where two edges meet with the same offset the joint is mitred
  // (both lanes' lines meet there); with different offsets each edge keeps its own point; with none it is given once.
  let lastX = NaN, lastZ = NaN, lastOff = 0, lastNx = 0, lastNz = 0
  const add = (e: number) => {
    const k0 = g.pointStart[e], k1 = g.pointStart[e + 1], off = keepRightCells(g.edgeFlags[e], g.edgeLanes[e])
    for (let k = k0; k < k1; k++) {
      const x = g.pointX[k], z = g.pointZ[k]
      const a = k + 1 < k1 ? (k > k0 ? k - 1 : k) : k - 1, b = k + 1 < k1 ? k + 1 : k
      const tx = g.pointX[b] - g.pointX[a], tz = g.pointZ[b] - g.pointZ[a], tl = Math.hypot(tx, tz) || 1, nx = -tz / tl, nz = tx / tl
      const joint = x === lastX && z === lastZ
      lastX = x; lastZ = z
      if (joint) {
        const dot = lastNx * nx + lastNz * nz
        if (!off && !lastOff) continue
        if (off === lastOff && dot > -0.5) {
          const m = off / (1 + dot)
          xz[xz.length - 2] = x + (lastNx + nx) * m; xz[xz.length - 1] = z + (lastNz + nz) * m
          lastNx = nx; lastNz = nz
          continue
        }
      }
      xz.push(x + nx * off, z + nz * off)
      lastOff = off; lastNx = nx; lastNz = nz
    }
  }
  let at = g.edgeFrom[startEdge], after = -1
  for (const node of nodes) {
    const n = router.route(at, node, 'racer', route, after)
    if (n < 0) return null
    for (let i = 0; i < n; i++) add(route[i])
    if (n > 0) { after = route[n - 1]; at = -1 }
  }
  return xz.length >= 4 ? Float64Array.from(xz) : null
}

/** The rivals on the grid's slots after the player's: street cars where the street can carry them (each in its own
 * colour), the pack driving the rest from their slots. */
function spawnRivals(street: RaceStreet, c: Course): void {
  const router = street.macro.router
  if (!router) return
  const startEdge = router.nearest(c.start.at[0] * CELLS_PER_M, c.start.at[1] * CELLS_PER_M, GATE_SNAP)
  if (startEdge < 0) return
  const nodes = gateNodes(router, c, router.graph.edgeFrom[startEdge])
  if (!nodes) return // a gate off the graph: no rivals rather than rivals that cannot finish
  const specs = []
  for (let i = 0; i < RIVALS; i++) specs.push({ archetype: RIVAL_ARCHETYPES[i % RIVAL_ARCHETYPES.length], seed: 101 + i * 17 })
  pack = new RivalPack(router, specs)
  pack.start(nodes, router.graph.edgeFrom[startEdge], -1, Math.round(clock))
  rivalCount = RIVALS
  placeRivals(street)
  for (let i = 0; i < RIVALS; i++) {
    if (!otherAt[i]) { otherAt[i] = [0, 0, 0]; otherVel[i] = [0, 0, 0]; others.push({ id: `rival-${i}`, at: otherAt[i], vel: otherVel[i] }) }
  }
}

/** Puts every rival on its grid slot again (the start, a restart): its street car if the street will carry it there,
 * and the pack's own place on the junction graph either way. */
function placeRivals(street: RaceStreet): void {
  if (!pack || !course) return
  const router = pack.router
  // (Without the street's grid the pack drives every rival from the course's own slots until the street can carry it.)
  const slots = grid?.slots ?? gridSlots(course, 1 + RIVALS).map(([x, z]) => ({ x: x * CELLS_PER_M, z: z * CELLS_PER_M, heading: Math.atan2(-Math.cos((course!.start.headingDeg * Math.PI) / 180), Math.sin((course!.start.headingDeg * Math.PI) / 180)), road: '', lane: 0, s: 0 }))
  for (let i = 0; i < RIVALS; i++) {
    if (rivalIds[i] >= 0) street.remove(rivalIds[i])
    rivalIds[i] = -1
    rivalGoal[i] = -1
    rivalHeadway[i * 3 + 2] = clock
    const slot = slots[i + 1] ?? slots[slots.length - 1]
    if (rivalPaint[i] < 0) rivalPaint[i] = i
    pack.street[i] = 0
    slotEdge(pack, i, slot)
  }
  fillGrid(street)
}

/**
 * Rival i's place on the junction graph at its grid slot: the edge under it running the race's way. Where none does
 * (a grid on a one-way road raced against its way) it starts from the start's junction, on the first edge of its route.
 */
export function slotEdge(pack: RivalPack, i: number, slot: { x: number; z: number; heading: number } | undefined): void {
  const router = pack.router
  let e = slot ? router.nearest(slot.x, slot.z, CAR_SNAP, 0, Math.cos(slot.heading), Math.sin(slot.heading)) : -1
  let t = e >= 0 ? router.nearT : 0
  if (e < 0 && pack.rivals[i].length > 0) { e = pack.rivals[i].route[0]; t = 0 }
  pack.edge[i] = e; pack.t[i] = t
  if (slot) { pack.x[i] = slot.x; pack.z[i] = slot.z; pack.heading[i] = slot.heading }
}

/** A street car on its grid slot for every rival that has none (the street may not hold a slot's road the moment the
 * player arrives: its tiles come in after). Whether every rival has one. */
function fillGrid(street: RaceStreet): boolean {
  if (!pack || !course || grid?.against) return !!grid?.against
  const slots = grid?.slots
  let all = true
  for (let i = 0; i < rivalCount; i++) {
    if (rivalIds[i] >= 0) continue
    const slot = slots?.[i + 1]
    const car = slot ? street.spawnRacer({ at: [slot.x, slot.z], heading: slot.heading, road: slot.road, lane: slot.lane, s: slot.s, paint: rivalPaint[i] }) : null
    if (!car) { all = false; continue }
    rivalIds[i] = car.id
    rivalPaint[i] = car.paints > 0 ? i % car.paints : -1
    pack.street[i] = 1
  }
  return all
}

/** Sends rival i's street car to the junction the pack races it to next (`gateNodes`: past its next gate, by a way
 * through it), when that has changed or the car is new. */
function aimRival(street: RaceStreet, i: number): void {
  if (!pack || rivalIds[i] < 0) return
  const goal = pack.rivals[i].goal, g = pack.router.graph
  if (goal < 0 || goal === rivalGoal[i]) return
  if (street.macro.route(rivalIds[i], g.nodeX[goal], g.nodeZ[goal], 'racer')) rivalGoal[i] = goal
}

function clearCars(): void {
  const street = o?.street() ?? null
  holdGrid(street, false)
  street?.raceTraffic(null)
  for (let i = 0; i < rivalIds.length; i++) { if (rivalIds[i] >= 0) street?.remove(rivalIds[i]); rivalIds[i] = -1 }
  for (let u = 0; u < copIds.length; u++) { if (copIds[u] >= 0) street?.remove(copIds[u]); copIds[u] = -1; copTarget[u] = -1 }
  pack = null; cops = null; rivalCount = 0; copsMost = 0; routeArrow = null
  rivalPaint.fill(-1)
  others.length = 0; otherAt.length = 0; otherVel.length = 0
}

/** The street's own traffic held off the grid and the road ahead (on), or let back (off). */
function holdGrid(street: RaceStreet | null, on: boolean): void {
  if (on === held && !on) return
  held = on
  street?.holdGrid(on && grid ? { slots: grid.slots, against: grid.against, ahead: HOLD_AHEAD } : null)
}

function stepRivals(street: RaceStreet, car: RaceCar | null): void {
  if (!pack || !race) return
  const router = pack.router, g = router.graph
  const p = pack.player
  if (car) {
    const e = router.nearest(car.x, car.z, CAR_SNAP, 0, Math.sin(car.yaw), -Math.cos(car.yaw))
    p[P_X] = car.x; p[P_Z] = car.z; p[P_SPEED] = car.kmh / 3.6; p[P_EDGE] = e; p[P_T] = e >= 0 ? router.nearT : 0; p[P_LANE] = 0
  }
  p[P_CHECKPOINT] = mine.taken
  // Held on the grid until GO: before the countdown (the race made, the breakers and the grid's cars still coming) as
  // through it, not only while race-core locks the controls.
  const gridHeld = race.phase !== 'racing' && race.phase !== 'finished'
  pack.held = gridHeld
  for (let i = 0; i < rivalCount; i++) {
    const id = rivalIds[i]
    // The street let it go (out of sight or out of its reach, a crash, a blast): the pack drives it on from where it was.
    if (id >= 0 && !street.where(id, pose)) { rivalIds[i] = -1; pack.leaveStreet(i, pack.edge[i], pack.t[i], Math.round(clock)) }
    if (rivalIds[i] < 0) continue
    pack.street[i] = 1
    const hx = Math.cos(pose[3]), hz = Math.sin(pose[3])
    const e = router.nearest(pose[0], pose[2], CAR_SNAP, 0, hx, hz)
    pack.edge[i] = e; pack.t[i] = e >= 0 ? router.nearT : 0; pack.speed[i] = pose[4] / CELLS_PER_M; pack.lane[i] = 0
    otherAt[i][0] = pose[0] / CELLS_PER_M; otherAt[i][1] = pose[1] / CELLS_PER_M; otherAt[i][2] = pose[2] / CELLS_PER_M
    otherVel[i][0] = (hx * pose[4]) / CELLS_PER_M; otherVel[i][1] = 0; otherVel[i][2] = (hz * pose[4]) / CELLS_PER_M
    race.report(`rival-${i}`, otherAt[i][0], otherAt[i][2], otherAt[i][1])
  }
  pack.step(Math.round(clock))
  const retake = clock >= retakeAt
  if (retake) retakeAt = clock + RETAKE_MS
  // On the grid, a rival the street could not yet carry is put on its slot as soon as it can.
  if (retake && gridHeld) fillGrid(street)
  for (let i = 0; i < rivalCount; i++) {
    if (rivalIds[i] >= 0) {
      // On the grid they hold, as the player does.
      street.pace(rivalIds[i], gridHeld ? 0 : pack.targetSpeed[i] * CELLS_PER_M)
      aimRival(street, i)
      const h = i * 3, cx = otherAt[i][0] * CELLS_PER_M, cz = otherAt[i][2] * CELLS_PER_M
      if (gridHeld || pack.targetSpeed[i] < 2 || Math.hypot(cx - rivalHeadway[h], cz - rivalHeadway[h + 1]) > STALL_CELLS) { rivalHeadway[h] = cx; rivalHeadway[h + 1] = cz; rivalHeadway[h + 2] = clock }
      else if (clock - rivalHeadway[h + 2] > STALL_MS) {
        street.remove(rivalIds[i])
        rivalIds[i] = -1
        pack.leaveStreet(i, pack.edge[i], pack.t[i], Math.round(clock))
      }
      continue
    }
    // Driven by the pack: where it is goes to the race (at the bore's floor in a tunnel), and the street is asked to
    // carry it again where it would not be seen appearing.
    const xM = pack.x[i] / CELLS_PER_M, zM = pack.z[i] / CELLS_PER_M, e = pack.edge[i]
    const y = (e >= 0 && g.edgeFlags[e] & J_TUNNEL ? o?.bore?.(xM, zM) : null) ?? o?.ground(xM, zM) ?? undefined
    const v = pack.speed[i]
    otherAt[i][0] = xM; otherAt[i][1] = y ?? 0; otherAt[i][2] = zM
    otherVel[i][0] = Math.cos(pack.heading[i]) * v; otherVel[i][1] = 0; otherVel[i][2] = Math.sin(pack.heading[i]) * v
    race.report(`rival-${i}`, xM, zM, y)
    if (!retake || gridHeld || pack.finished(i)) continue
    const back = street.spawnRacer({ at: [pack.x[i], pack.z[i]], heading: pack.heading[i], paint: rivalPaint[i], hidden: true })
    if (!back) continue
    rivalIds[i] = back.id
    rivalGoal[i] = -1
    rivalHeadway[i * 3] = back.x; rivalHeadway[i * 3 + 1] = back.z; rivalHeadway[i * 3 + 2] = clock
    pack.street[i] = 1
    street.pace(back.id, pack.targetSpeed[i] * CELLS_PER_M)
    aimRival(street, i)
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

async function setupBreakers(c: Course, street: RaceStreet | null, mine: number): Promise<void> {
  if (!o?.breakers) return
  if (!breakerDoc) {
    try {
      const manifest = await o.breakers()
      if (mine !== run) return
      breakerDoc = manifest as BreakerManifest
    } catch (e) { console.warn('racing: no pursuit breakers', e); return }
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
  openMenu,
  get state() { return state },
  get race() { return race },
  get config() { return config },
  get menu() { return menu },
  get timeScale() { return timeScale },
  get grid() { return grid },
  get rivals() { return rivalCount },
  get rivalsOnStreet() { let n = 0; for (let i = 0; i < rivalCount; i++) if (rivalIds[i] >= 0) n++; return n },
  get cops() { return countCops() },
  racingLine() { const router = o?.street()?.macro.router; return router && course ? racingLine(router, course) : null },
  get courseLine() { return courseLine },
  get wrecks() { return wrecks },
  get resets() { return resets },
  get wrecked() { return wreckUntil >= 0 || resetting },

  init(init: RacingInit) {
    o = init
    state = 'idle'
    clock = 0; seconds = 0
  },

  async start(c: RaceConfig) {
    if (!o) return false
    if (o.shared()) { say('Races run in a world of your own, not a shared one.'); return false }
    // A cold start is cancellable even before the courses arrive. Once loaded, validate the choice before
    // ending any race already under way.
    let d = doc
    if (!d) {
      const loading = ++run
      state = 'starting'
      d = await loadCourses()
      if (loading !== run) return false
      state = 'idle'
      if (!d) { say('The race courses could not be loaded.'); return false }
    }
    const found = courseById(d, c.course.id)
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
    const street = o.street()
    // Rivals and police drive the city's junction graph, fetched and measured off this thread when a race first starts
    // (guide/macro-routing.md): asked for now, so it is made while the grid is found and the car put on it.
    const routingAsk = street ? street.macro.load() : Promise.resolve('off' as const)
    // The grid is the street's: the lanes at the start that run the race's way, clear of kerbs (`racerGrid`). The car
    // goes to the course's start first, so the ground there is made and the street holds its roads, then onto its slot.
    grid = null
    let placed = false
    try {
      placed = await putOnGrid(mine)
      if (placed && street && mine === run) {
        const slots = await findGrid(street, found, mine)
        if (mine !== run) return false
        grid = slots
        if (grid) placed = await putOnGrid(mine)
      }
    } catch (e) { placed = false; console.warn('racing: the car could not be put on the grid', e) }
    if (mine !== run) return false // ended, or started again, while the car was on its way
    if (!placed) { say('The car could not be put on the grid here.'); racingFeature.end(); return false }
    // A race starts with the car whole (#704): one driven in dented and smoking is mended on the grid, as a restart mends it.
    o.mend()
    const routing = await routingAsk
    if (mine !== run) return false
    // Until race exists, rebindGpu only changes the factory. Follow a replacement
    // while loading, but do not retry a failing factory on the same device.
    while (!beacons && o.beacons) {
      const factory = o.beacons
      await loadBeacons(factory)
      if (mine !== run) return false
      if (factory === o.beacons) break
    }
    if (routing === 'failed') say('The city’s roads did not load, so this race has no rivals or police.')
    const racers = [{ id: 'player', name: 'You', player: true }]
    for (let i = 0; i < RIVALS; i++) racers.push({ id: `rival-${i}`, name: `Rival ${i + 1}`, player: false })
    const withRivals = !!street?.macro.router
    race = createRace(found, { racers: withRivals ? racers : racers.slice(0, 1), storage: o.storage })
    restart = restartKey(race)
    offs.push(bindFlares(race, flares, 'player', () => seconds * 1000))
    offs.push(race.on('launch', (e) => { if (e.racerId === 'player' && e.boost > 0) launchUntil = clock + e.boostMs }))
    offs.push(race.on('checkpoint', (e) => { if (e.racerId === 'player') hudState.splitDelta = e.deltaMs === null ? null : e.deltaMs / 1000 })) // the split plate's delta (null until there is a best run to compare against)
    offs.push(race.on('reset', () => {
      run++; resetting = false
      routeArrow?.reset(); hudState.splitDelta = null; nitro.reset(); abilities.reset(); launchUntil = -1; finishedShown = false
      lastSelf[3] = 0; wreckUntil = -1; noticeUntil = -1; wrecks = 0; resets = 0; o?.mend(); void regrid()
    }))
    offs.push(race.on('finish', (e) => {
      if (e.racerId !== 'player') return
      // The finish puts the fire out: the car on the finish card is mended (and a wreck's hold has nothing left to do).
      wreckUntil = -1
      o?.mend()
      if (!hud) return
      hud.finish({ course: course ?? undefined, position: e.place, racers: race?.standings().length ?? 1, totalTime: e.totalMs / 1000, bestLap: race?.best()?.lapMs != null ? race.best()!.lapMs! / 1000 : null, copsWrecked: cops?.takedowns ?? 0 })
      finishedShown = true
      if (e.newBest && e.saved) say('A new best time.')
    }))
    if (street) holdGrid(street, true)
    const line = street?.macro.router ? racingLine(street.macro.router, found) : null
    street?.raceTraffic({ line, density: c.traffic.density })
    // The arrow follows this line through the gates in the order they are taken (an open course has no order: the straight line).
    routeArrow = line && found.mode !== 'open' ? routeGuide(Array.from(line, (v) => v / CELLS_PER_M), Array.from({ length: found.laps }).flatMap(() => lapGates(found)).map((g) => ({ x: g.at[0], z: g.at[1], radius: g.radiusM }))) : null
    if (street && withRivals) {
      spawnRivals(street, found)
      // Every rival on the grid before the countdown, as the street comes to hold the roads behind the player.
      for (const t0 = Date.now(); mine === run && !fillGrid(street) && Date.now() - t0 < GRID_FILL_MS;) await new Promise((r) => setTimeout(r, GRID_ASK_MS))
      if (mine !== run) return false
      for (let i = 0; i < rivalCount; i++) aimRival(street, i)
      copsMost = Math.round(c.police.density * 6)
      if (copsMost > 0 && street.macro.router) cops = new PursuitDirector(street.macro.router)
    }
    await setupBreakers(found, street, mine)
    if (mine !== run) return false
    if (o.mount && !hud) hud = (o.ui ?? { menu: raceMenu, hud: raceHud }).hud({ mount: o.mount, kit: o.kit, onAction: finishAction })
    readHudPrefs()
    // Changed in Settings during the race, a Retry's too: shown at once. Let go with the race's other listeners (`end`).
    if (typeof addEventListener === 'function') {
      const onPrefs = () => { readHudPrefs(); if (!finishedShown) hud?.update(hudState) }
      addEventListener(HUD_PREFS_EVENT, onPrefs)
      offs.push(() => removeEventListener(HUD_PREFS_EVENT, onPrefs))
    }
    hudState.ability.kind = c.ability
    hudState.splitDelta = null // (the last race's delta is not this race's)
    hudState.laps = found.laps
    hudState.circuit = found.mode === 'circuit'
    hudState.racers = race.standings().length
    nitro.reset(); abilities.reset()
    mapState.route = [{ x: found.start.at[0], z: found.start.at[1] }, ...gates.map((g) => ({ x: g.at[0], z: g.at[1] }))]
    mapState.loop = found.mode === 'circuit'
    mapState.checkpoints = gates.map((g) => ({ x: g.at[0], z: g.at[1] }))
    courseLine = resetLine(street?.macro.router ?? null, found, line)
    if (o.streamCourse) {
      try { await o.streamCourse(courseLine, gates.slice(0, 2)) }
      catch {
        if (mine === run) { say('The course could not load. Try again.'); racingFeature.end() }
        return false
      }
      if (mine !== run) return false
    }
    wreckUntil = -1; resetting = false; wrecks = 0; resets = 0; lastCarSeen = false; armed = true; mendAt = -1
    o.drive.keep = true
    race.start()
    state = 'countdown'
    return true
  },

  end() {
    run++
    for (const f of offs) { try { f() } catch { /* each is let go */ } }
    offs = []
    if (race) { race.abort(); race.reset() }
    race = null; restart = null; gates = []
    clearCars()
    void o?.streamCourse?.(null)
    course = null; grid = null
    clearBreakers()
    flares.clear()
    nitro.reset(); abilities.reset(); timeScale = 1
    // A car left wrecked is mended before the core is told to let it break again: free roam gets a whole car.
    if (o) { if (o.drive.keep && (wreckUntil >= 0 || o.wrecked())) o.mend(); o.drive.hold = false; o.drive.boost = null; o.drive.keep = false }
    wreckUntil = -1; resetting = false; courseLine = null; noticeUntil = -1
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
      // While racing R puts the car back on the course (a wreck's hold or a reset under way already is doing so); in
      // the countdown and on the finish card it restarts the race.
      if (race.phase === 'racing') {
        if (!e.repeat && !typing(e) && wreckUntil < 0 && !resetting) { e.preventDefault?.(); void resetOnLine() }
        return true
      }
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
    if (car) { lastCar[0] = car.x; lastCar[1] = car.y; lastCar[2] = car.z; lastCarSeen = true }
    // A wreck (or, should one happen after all, a racer on foot) holds for WRECK_S and is then put back on the line.
    if (car && !o.wrecked()) armed = true
    if (live.phase === 'racing' && wreckUntil < 0 && !resetting && (!car || ((armed || seconds >= armAt) && o.wrecked()))) {
      wreckUntil = seconds + WRECK_S
      wrecks++
      o.notice?.('Wrecked!', WRECK_NOTICE_MS)
      noticeUntil = seconds + WRECK_NOTICE_MS / 1000
    }
    if (wreckUntil >= 0 && seconds >= wreckUntil && !resetting) { wreckUntil = -1; void resetOnLine() }
    // On the finish card a car wrecked showing off is mended where it is.
    if (live.phase === 'finished' && car && o.wrecked() && seconds - mendAt > ARM_S) { mendAt = seconds; o.mend() }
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
    // Phase from the race (race-core owns it). GO lets the street's own traffic back onto the grid.
    state = live.phase
    if (held && (live.phase === 'racing' || live.phase === 'finished')) holdGrid(street, false)
    o.drive.hold = live.controlsLocked || wreckUntil >= 0 || resetting
    // Nitrous and the abilities run in the race proper.
    const nk = o.nitroKey()
    const press = nk && !nitroWas
    nitroWas = nk
    if (state === 'racing' && car && wreckUntil < 0 && !resetting) {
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
      o.drive.boost = state === 'countdown' || wreckUntil >= 0 || resetting ? false : null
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
    if (next && car && seconds >= noticeUntil) {
      // Along the road to the gate (race-route.ts) where the car is on the racing line, else the straight line to it.
      const along = routeArrow?.update({ x: car.x / CELLS_PER_M, z: car.z / CELLS_PER_M, yaw: car.yaw }, car.kmh / 3.6, mine.taken, routeOut)
      if (along) { guide.bearing = along.bearing; guide.distance = along.distance } else {
        const dx = next.at[0] - car.x / CELLS_PER_M, dz = next.at[1] - car.z / CELLS_PER_M
        let b = Math.atan2(dx, -dz) - car.yaw
        b = Math.atan2(Math.sin(b), Math.cos(b))
        guide.bearing = b; guide.distance = Math.hypot(dx, dz)
      }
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

  async rebindGpu(beaconsFactory) {
    beacons?.destroy()
    beacons = null
    if (o) {
      o = { ...o, beacons: beaconsFactory }
      if (race && course && state !== 'idle') {
        await loadBeacons(beaconsFactory)
      }
    }
  },

  mapLayer(ctx, map) {
    if (!race || !course || state === 'idle' || state === 'starting') return
    drawRaceMapLayer(ctx, map, mapState)
  },

  destroy() {
    racingFeature.end()
    menu?.destroy(); menu = null
    beacons?.destroy()
    beacons = null
    doc = null; docAsk = null; breakerDoc = null
    o = null
  },
}

/** Setup owns the beacons until the race exists. Recovery belongs to that race across R restarts. */
async function loadBeacons(factory: () => Promise<CheckpointBeacons>): Promise<void> {
  const owner = race ?? run
  try {
    const made = await factory()
    if (owner !== (race ?? run) || o?.beacons !== factory) made.destroy()
    else beacons = made
  } catch (e) { console.warn('racing: no beacons', e) }
}

/** The player's car onto the grid's first slot (the street's, else the course's own). */
function putOnGrid(mine: number): Promise<boolean> {
  if (!o || !course) return Promise.resolve(false)
  const isCurrent = () => mine === run
  const slot = grid?.slots[0]
  if (slot) return o.grid(slot.x / CELLS_PER_M, slot.z / CELLS_PER_M, fromNorth(slot.heading), isCurrent)
  const slots = gridSlots(course, 1)
  return o.grid(slots[0][0], slots[0][1], (course.start.headingDeg * Math.PI) / 180, isCurrent)
}

/** After a restart everyone goes back on the grid (race-core takes the player's next report as being put there), and
 * the street's traffic is held off it again until GO. */
async function regrid(): Promise<void> {
  if (!o || !course) return
  const mine = run
  try { await putOnGrid(mine) } catch { /* it drives from where it is */ }
  if (mine !== run || !o) return
  const street = o.street()
  if (!street) return
  holdGrid(street, true)
  if (pack) {
    const router = pack.router, c = course
    const startEdge = router.nearest(c.start.at[0] * CELLS_PER_M, c.start.at[1] * CELLS_PER_M, GATE_SNAP)
    const nodes = startEdge >= 0 ? gateNodes(router, c, router.graph.edgeFrom[startEdge]) : null
    if (startEdge >= 0 && nodes) pack.start(nodes, router.graph.edgeFrom[startEdge], -1, Math.round(clock))
    placeRivals(street)
    for (let i = 0; i < rivalCount; i++) aimRival(street, i)
  }
}

/** Whether a key was typed into a field (race-core `restartKey`'s rule): not a press for the race. */
function typing(e: RaceKey): boolean {
  const t = e.target as { tagName?: unknown; isContentEditable?: unknown } | null | undefined
  return !!t && (t.isContentEditable === true || (typeof t.tagName === 'string' && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))
}

/**
 * The line a reset stands on: the racer's route through every gate (`racingLine`, the rivals' and the pilot's), else
 * the start and every gate of every lap in straight lines; with each gate's point on it, in race order (cached here:
 * `racingLine` routes and allocates). Sets `lineCum` and `lineGates`.
 */
export function resetLine(router: JunctionRouter | null, c: Course, routed: Float64Array | null = router ? racingLine(router, c) : null): Float64Array {
  const order: Gate[] = []
  for (let lap = 0; lap < c.laps; lap++) order.push(...lapGates(c))
  let xz = routed
  lineRouted = !!routed
  if (!xz) {
    const pts = [c.start.at, ...order.map((g) => g.at)]
    xz = new Float64Array(pts.length * 2)
    pts.forEach((p, i) => { xz![2 * i] = p[0] * CELLS_PER_M; xz![2 * i + 1] = p[1] * CELLS_PER_M })
  }
  const n = xz.length / 2
  lineCum = new Float64Array(n)
  for (let i = 1; i < n; i++) lineCum[i] = lineCum[i - 1] + Math.hypot(xz[2 * i] - xz[2 * i - 2], xz[2 * i + 1] - xz[2 * i - 1])
  // Each gate's nearest point on the line at or after the last gate's, as a length along it (a circuit passes its gates
  // once a lap: the first wins). On the segments, not the points: a tunnel's edge is one long segment, and the bore's
  // gate is nearest its portal's point.
  lineGates = new Float64Array(order.length)
  let from = 0, fromS = 0
  order.forEach((g, k) => {
    const gx = gateCells(g, 0), gz = gateCells(g, 1)
    let best = Infinity, seg = from, at = fromS
    for (let i = from; i < n - 1; i++) {
      const ax = xz![2 * i], az = xz![2 * i + 1], dx = xz![2 * i + 2] - ax, dz = xz![2 * i + 3] - az, l2 = dx * dx + dz * dz
      const u = l2 > 0 ? Math.max(0, Math.min(1, ((gx - ax) * dx + (gz - az) * dz) / l2)) : 0
      const sAt = Math.max(fromS, lineCum[i] + u * Math.sqrt(l2)), d = Math.hypot(ax + dx * u - gx, az + dz * u - gz)
      if (d < best) { best = d; seg = i; at = sAt }
    }
    lineGates[k] = at
    from = seg; fromS = at
  })
  return xz
}

/** The point `s` cells along the reset line, and its heading (radians clockwise from north) over the next RESET_STEP. */
function lineAt(xz: Float64Array, s: number, out: Float64Array): void {
  const n = xz.length / 2
  const point = (d: number, o2: number) => {
    let i = 0
    while (i < n - 2 && lineCum[i + 1] < d) i++
    const seg = lineCum[i + 1] - lineCum[i] || 1, u = Math.max(0, Math.min(1, (d - lineCum[i]) / seg))
    out[o2] = xz[2 * i] + (xz[2 * i + 2] - xz[2 * i]) * u; out[o2 + 1] = xz[2 * i + 1] + (xz[2 * i + 3] - xz[2 * i + 1]) * u
  }
  point(s, 0); point(Math.min(lineCum[n - 1], s + RESET_STEP), 3)
  let dx = out[3] - out[0], dz = out[4] - out[1]
  if (dx === 0 && dz === 0) { point(Math.max(0, s - RESET_STEP), 3); dx = out[0] - out[3]; dz = out[1] - out[4] }
  out[2] = Math.atan2(dx, -dz)
}

/**
 * Where a car at [x, z] cells is put back: on the reset line at the point nearest it between the last gate taken and
 * the next (so a reset neither takes a gate nor loses one), on the first place there or behind it, else ahead, clear
 * of the street's cars, in the lane running the race's way where the street has one (`racerGrid`). Where it has none
 * (its squares not all in, a slot kept back from a junction) the junction graph's line is a two-way road's middle, so
 * the car goes out to the right of it, to the middle lane of the race's half (`edgeLanes`); a one-way road keeps it.
 * x, z cells, heading radians clockwise from north; null with no line.
 */
export function resetPlace(xz: Float64Array, taken: number, x: number, z: number, street: RaceStreet | null, gateRadius: (k: number) => number, router: Pick<JunctionRouter, 'nearest' | 'graph'> | null = street?.macro.router ?? null): { x: number; z: number; heading: number } | null {
  const n = xz.length / 2
  if (n < 2) return null
  // The stretch from the last gate taken to the next (lengths along the line), and the point on it nearest the car.
  const sLo = taken > 0 && taken - 1 < lineGates.length ? lineGates[taken - 1] : 0
  const sGate = taken < lineGates.length ? lineGates[taken] : lineCum[n - 1]
  let best = Infinity, s0 = sLo
  for (let i = 0; i < n - 1; i++) {
    if (lineCum[i + 1] < sLo || lineCum[i] > sGate) continue
    const ax = xz[2 * i], az = xz[2 * i + 1], dx = xz[2 * i + 2] - ax, dz = xz[2 * i + 3] - az, l2 = dx * dx + dz * dz, l = Math.sqrt(l2)
    let u = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0
    if (l > 0) u = Math.max((sLo - lineCum[i]) / l, Math.min((sGate - lineCum[i]) / l, u))
    u = Math.max(0, Math.min(1, u))
    const d = Math.hypot(ax + dx * u - x, az + dz * u - z)
    if (d < best) { best = d; s0 = lineCum[i] + u * l }
  }
  const sHi = Math.max(sLo, sGate - (taken < lineGates.length ? gateRadius(taken) + RESET_GATE_MARGIN : 0))
  const s = Math.max(sLo, Math.min(sHi, s0))
  const tries = [s]
  for (let k = 1; k <= 4; k++) tries.push(s - k * RESET_STEP)
  for (let k = 1; k <= 2; k++) tries.push(s + k * RESET_STEP)
  const q = new Float64Array(6)
  let first: { x: number; z: number; heading: number } | null = null
  for (const t of tries) {
    if (t < sLo || t > sHi) continue
    lineAt(xz, t, q)
    let px = q[0], pz = q[1], heading = q[2]
    // The lane: the street's grid slot under the point, facing the race's way (`racerGrid` heading is from +x).
    const slot = street?.racerGrid([px, pz], Math.atan2(-Math.cos(heading), Math.sin(heading)), 1)?.slots[0]
    if (slot && Math.hypot(slot.x - px, slot.z - pz) < 80) { px = slot.x; pz = slot.z; heading = fromNorth(slot.heading) }
    else if (router && !lineRouted) {
      const e = router.nearest(px, pz, CAR_SNAP, 0, Math.sin(heading), -Math.cos(heading)), g = router.graph
      const half = e >= 0 && !(g.edgeFlags[e] & J_ONEWAY) ? Math.floor(g.edgeLanes[e] / 2) : 0
      if (half >= 1) { const off = LANE_WIDTH_CELLS * (Math.floor(half / 2) + 0.5); px += Math.cos(heading) * off; pz += Math.sin(heading) * off }
    }
    const place = { x: px, z: pz, heading }
    first ??= place
    if (!street || street.cars(px, pz, RESET_CLEAR).length === 0) return place
  }
  return first
}

/** Puts the player's car back on the course, partly repaired: a wreck's, or R's. */
async function resetOnLine(): Promise<void> {
  if (!o || !race || !course || !courseLine || resetting) return
  const mine = run, live = race
  resetting = true
  try {
    const car = o.car()
    const x = car?.x ?? lastCar[0], z = car?.z ?? lastCar[2]
    let taken = 0
    for (const st of live.standings()) if (st.racerId === 'player') taken = st.taken
    const router = o.street()?.macro.router ?? null
    let at: { x: number; z: number; heading: number }
    if (!car && !lastCarSeen) at = { x: courseLine[0], z: courseLine[1], heading: (course.start.headingDeg * Math.PI) / 180 }
    else if (!router) {
      // Without the junction graph there is no racing line, only the gates (chords between them cross city blocks):
      // the car is put back where it is, facing its next gate.
      const next = gates[taken % Math.max(1, gates.length)]
      at = { x, z, heading: next ? Math.atan2(gateCells(next, 0) - x, -(gateCells(next, 1) - z)) : car?.yaw ?? 0 }
    } else at = resetPlace(courseLine, taken, x, z, o.street(), (k) => gates[k % gates.length].radiusM * CELLS_PER_M, router) ?? { x, z, heading: car?.yaw ?? 0 }
    const xM = at.x / CELLS_PER_M, zM = at.z / CELLS_PER_M
    // On a tunnel's edge of the graph (the Broadway Tunnel) the car goes on the bore's floor, not on the hill above; on
    // a street over a bore it stays on the street (as the rivals the pack drives, `stepRivals`).
    const e = router ? router.nearest(at.x, at.z, CAR_SNAP, 0, Math.sin(at.heading), -Math.cos(at.heading)) : -1
    const floor = e >= 0 && router!.graph.edgeFlags[e] & J_TUNNEL ? o.bore?.(xM, zM) ?? null : null
    const ok = await o.reset(xM, zM, at.heading, floor, RESET_WEAR, () => mine === run)
    if (mine !== run || race !== live) return
    if (ok) { resets++; lastSelf[3] = 0; armed = false; armAt = seconds + ARM_S }
    else wreckUntil = seconds + WRECK_S // tried again after another hold
  } catch (e) {
    console.warn('racing: the car could not be put back on the course', e)
    if (mine === run) wreckUntil = seconds + WRECK_S
  } finally {
    if (mine === run) resetting = false
  }
}
