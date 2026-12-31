// Free-roam Police & Wanted Feature (engine/page/police.ts + police-ui.ts) wired into the page lifecycle.
//
// Automatically suspends during shared worlds (`far`), Quick Races (`racing`), Intro chase (`intro`),
// landing screen, and Studio podium mode. Lazily loads the street junction graph (`street.macro.load`)
// only once wanted stars trigger so free-roam cold startup pays zero extra bytes.
import type { EngineFrame, Feature } from '../../../../../engine/page/feature-registry.ts'
import { GARAGES } from '../garages.ts'
import type { PostFx } from '../../../../../engine/page/glow.ts'
import type { Person } from '../../../../../engine/page/people.ts'
import { PLAYER_MAX_HEALTH, type PlayerHealth } from '../../../../../engine/page/damage-events.ts'
import type { PhoneApp } from '../../../../../engine/page/phone.ts'
import {
  CELLS_PER_M,
  OFFICER_WARDROBE,
  PoliceSystem,
  isPoliceSeed,
  type CrimeKind,
  type OfficerShotEvent,
  type OutcomeOrigin,
  type PlayerContext,
  type PoliceSnapshot,
  type StreetPoliceCar,
} from '../../../src/police.ts'
import { createFixerApp, createPoliceHud, drawPoliceMapLayer, type PoliceHud } from '../../../src/police-ui.ts'
import type { RaceMapContext, RaceMapTransform } from '../../../../../engine/page/racing/race-minimap.ts'
import type { Street } from '../../../../../engine/page/street-api.ts'

export type PoliceStreet = Pick<
  Street,
  'spawnEmergency' | 'where' | 'pace' | 'setSiren' | 'remove' | 'macro' | 'snapshot'
> & {
  policeCars?: Street['policeCars']
}

export interface PoliceInit {
  mount?: HTMLElement
  street(): PoliceStreet | null
  groundAt(x: number, z: number): number
  hasLos(from: readonly [number, number, number], to: readonly [number, number, number]): boolean
  player(): PlayerContext
  suspended(): boolean
  body: PlayerHealth
  recovering?(): boolean
  /** Count of nearby civilian witnesses (non-police pedestrians & traffic drivers) within `radiusCells`. */
  civiliansNear(at: readonly [number, number, number], radiusCells: number): number
  /** Visual & audio feedback when an officer fires a shot. */
  onOfficerShot?(shot: OfficerShotEvent): void
  /** Police radio dispatch cue. */
  onRadioChatter?(at: readonly [number, number, number]): void
  /** Returns true while an officer seed is ragdolled/incapacitated (#1178). */
  isOfficerIncapacitated?(seed: number): boolean
  /** Continuous spatialized siren update (null silences). */
  onSiren?(info: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null): void
  /** Release the player when the Busted hold finishes. */
  onRelease?(from: OutcomeOrigin): void
  /** Route GPS to a world point (metres). */
  routeTo?(xM: number, zM: number, name: string): Promise<boolean>
  /** Optional callback notifying street life / macro routing of a newly settled rubble roadblock (#1774). */
  onRubbleRoadblock?(at: readonly [number, number, number], radiusCells: number): void
  notice?(text: string, ms?: number): void
}

export interface PoliceFeature extends Feature<'police', PoliceInit> {
  readonly stars: number
  readonly phase: PoliceSnapshot['phase']
  readonly health: number
  onPlayerDeath(): void
  readonly active: boolean
  snapshot(): PoliceSnapshot
  /** Report a crime at `at` (cells). Automatically checks nearby police & civilian witnesses. */
  reportCrime(kind: CrimeKind, at: readonly [number, number, number], opts?: { policeWitness?: boolean; scale?: number }): boolean
  /** Notify a hit on a street vehicle (escalates if police cruiser). */
  onVehicleHit(carId: number, isPolice: boolean, weapon: 'rifle' | 'rocket' | 'laser' | 'cannon' | 'crash', at: readonly [number, number, number]): void
  /** Notify a hit on a spawned foot officer (`isPoliceSeed(seed)`). */
  onOfficerHit(seed: number, damage: number, fatal: boolean): boolean
  /** Whether a foot officer is down for good. */
  officerDown(seed: number): boolean
  /** Called when a garage finishes respraying the player's car (Pay'n'Spray clears wanted). */
  onGarageRespray(): boolean
  /** Directly set wanted level (0..5) for QA / Studio / testing. */
  setWanted(stars: number): void
  breakPursuit(x: number, y: number, z: number, ax: number, az: number): number
  /** Notify Police AI that a falling pursuit-breaker structure crushed or deflected a cruiser (#1774). */
  onPursuitBreakerImpact(carId: number, at: readonly [number, number, number], kind: 'crushed' | 'deflected'): boolean
  /** Notify Police AI and macro routing that settled BMD2 rubble formed a roadblock (#1774). */
  onRubbleRoadblock(x: number, y: number, z: number, radiusCells: number, source?: string): number
  /** The roadblock `source` told of is not there any more. */
  liftRoadblock(source: string): void
  /** Clear wanted level immediately. */
  clear(): void
  /** Call Fixer to clear wanted (1★..4★). */
  callFixer(): { ok: boolean; reason: string }
  /** Voluntarily surrender to SFPD. */
  surrender(): boolean
  /** Reset all police state (world reset). */
  reset(): void
  /** Foot officers for `people.ts` (`folk.from`). */
  folk(): readonly Person[]
  /** Officers' skins, looks, guns and moves, for casting them by hand (the `trailer` skill). */
  readonly wardrobe: typeof OFFICER_WARDROBE
  /** Minimap overlay layer (cruisers, officers, vision cones, search ring). */
  mapLayer(ctx: RaceMapContext, map: RaceMapTransform): void
  /** Apply damage flash / Busted postFX wash. */
  postFx(fx: PostFx): void
  /** Phone app handle for `phoneOs.registerApp`. */
  phoneApp(): PhoneApp
}

const EMPTY_SNAP: PoliceSnapshot = {
  phase: 'clear',
  stars: 0,
  heat: 0,
  seen: false,
  health: PLAYER_MAX_HEALTH,
  maxHealth: PLAYER_MAX_HEALTH,
  barProgress: 0,
  barKind: 'none',
  vehicleSwappedUnseen: false,
  layingLowIndoors: false,
  fixerReady: false,
  fixerCooldown: 0,
  fixerDialing: false,
  cruisers: 0,
  officers: 0,
  officersDown: 0,
  cruisersWrecked: 0,
  lastKnown: [0, 0, 0],
  time: 0,
  hitFlash: 0,
  outcomeTimer: 0,
}

let o: PoliceInit | null = null
let sys: PoliceSystem | null = null
let hud: PoliceHud | null = null
let macroRequested = false
let lastWitnessNoticeAt = -999
let clockSec = 0
let nextCraterHandle = 1
const activeRouterCraters = new Map<number, { router: { removeCrater(slot: number): void }; slot: number }>()
const policeCarsScratch: { id: number; x: number; y: number; z: number; heading: number; v: number }[] = []
const cruisersOutBuf: StreetPoliceCar[] = []
const cruisersPool: StreetPoliceCar[] = []

function releaseAllRouterCraters(): void {
  for (const entry of activeRouterCraters.values()) {
    entry.router.removeCrater(entry.slot)
  }
  activeRouterCraters.clear()
}

function ensureMacroLoaded(): void {
  if (macroRequested) return
  const st = o?.street()
  if (!st || st.macro.ready) return
  macroRequested = true
  void st.macro.load().catch(() => { macroRequested = false })
}

function handleEvents(): void {
  if (!sys || !o) return
  const evs = sys.drainEvents()
  for (const e of evs) {
    if (e.type === 'stars_changed' && e.stars > 0 && e.prev === 0) {
      ensureMacroLoaded()
    } else if (e.type === 'witness_calling') {
      if (clockSec - lastWitnessNoticeAt > 5) {
        lastWitnessNoticeAt = clockSec
        o.notice?.('Witness calling SFPD...', 2200)
      }
    } else if (e.type === 'officer_shot') {
      o.onOfficerShot?.(e.shot)
    } else if (e.type === 'radio_chatter') {
      o.onRadioChatter?.(e.at)
    } else if (e.type === 'vehicle_swapped_unseen') {
      o.notice?.('Switched vehicle — police lost your car description', 3200)
    } else if (e.type === 'fixer_dialing') {
      o.notice?.('Fixer scrubbing SFPD dispatch...', 2200)
    } else if (e.type === 'cleared') {
      if (e.reason === 'escaped') o.notice?.('Wanted level cleared — you lost them.', 3000)
      else if (e.reason === 'respray') o.notice?.('Resprayed — police lost your description!', 3200)
      else if (e.reason === 'fixer') o.notice?.('Fixer cleared your wanted level.', 3000)
    } else if (e.type === 'busted_release') {
      o.onRelease?.(e.from)
    } else if (e.type === 'cruiser_takedown' && e.kind === 'crushed') {
      o.notice?.('Pursuit breaker takedown!', 2400)
    }
  }
}

export const policeFeature: PoliceFeature = {
  id: 'police',
  get stars() { return sys?.stars ?? 0 },
  get phase() { return sys?.phase ?? 'clear' },
  get health() { return Math.round(o?.body.health ?? PLAYER_MAX_HEALTH) },
  get active() { return Boolean(sys && (sys.stars > 0 || sys.phase !== 'clear')) },
  onPlayerDeath() { sys?.onPlayerDeath(); o?.onSiren?.(null) },

  init(init: PoliceInit) {
    o = init
    macroRequested = false
    lastWitnessNoticeAt = -999
    clockSec = 0
    sys = new PoliceSystem({
      groundAt: (x, z) => init.groundAt(x, z),
      hasLos: (from, to) => init.hasLos(from, to),
      spawnCruiser: (nearX, nearZ) => {
        const st = init.street()
        if (!st) return null
        const c = st.spawnEmergency({ kind: 'police', siren: true, at: [nearX, nearZ], hidden: true })
        if (!c) return null
        return { id: c.id, x: c.x, y: c.y, z: c.z, heading: c.heading }
      },
      streetCruisers: (x, z, radiusCells) => {
        const st = init.street()
        if (!st) return []
        cruisersOutBuf.length = 0
        if (st.policeCars) {
          const list = st.policeCars(x, z, radiusCells, policeCarsScratch)
          for (let i = 0; i < list.length; i++) {
            const c = list[i]
            let item = cruisersPool[i]
            if (!item) { item = { id: 0, x: 0, y: 0, z: 0, heading: 0, speed: 0 }; cruisersPool[i] = item }
            item.id = c.id; item.x = c.x; item.y = c.y; item.z = c.z; item.heading = c.heading; item.speed = c.v
            cruisersOutBuf.push(item)
          }
          return cruisersOutBuf
        }
        const snap = st.snapshot(x, z, radiusCells)
        let poolIdx = 0
        for (let i = 0; i < snap.length; i++) {
          const c = snap[i]
          if (c.emergency === 'police' && c.kind === 'traffic') {
            let item = cruisersPool[poolIdx]
            if (!item) { item = { id: 0, x: 0, y: 0, z: 0, heading: 0, speed: 0 }; cruisersPool[poolIdx] = item }
            poolIdx++
            item.id = c.id; item.x = c.x; item.y = c.y; item.z = c.z; item.heading = c.heading; item.speed = c.v
            cruisersOutBuf.push(item)
          }
        }
        return cruisersOutBuf
      },
      whereCruiser: (id, out) => init.street()?.where(id, out) ?? false,
      guideCruiser: (id, toX, toZ, speedCells) => {
        const st = init.street()
        if (!st) return
        st.pace(id, speedCells)
        if (speedCells === null) {
          st.macro.clear(id)
        } else if (speedCells > 0 && st.macro.ready) {
          st.macro.route(id, toX, toZ, 'interceptor')
        }
      },
      setCruiserSiren: (id, on) => { init.street()?.setSiren(id, on) },
      removeCruiser: (id) => { init.street()?.remove(id) },
      isOfficerIncapacitated: (seed) => init.isOfficerIncapacitated?.(seed) ?? false,
      onRoadblock: (x, y, z, radiusCells) => {
        const st = init.street()
        let handle = -1
        if (st?.macro.ready && st.macro.router) {
          const router = st.macro.router
          const blockR = Math.max(16, Math.round(radiusCells))
          const slot = router.addCrater(x, z, blockR, blockR + 24, 20)
          if (slot >= 0) {
            handle = nextCraterHandle++
            activeRouterCraters.set(handle, { router, slot })
          }
        }
        init.onRubbleRoadblock?.([x, y, z], radiusCells)
        return handle
      },
      onRoadblockExpired: (handle) => {
        const entry = activeRouterCraters.get(handle)
        if (!entry) return
        entry.router.removeCrater(entry.slot)
        activeRouterCraters.delete(handle)
      },
    }, init.body)
    if (init.mount) hud = createPoliceHud(init.mount)
  },

  snapshot() {
    return sys ? sys.snapshot() : EMPTY_SNAP
  },

  reportCrime(kind, at, opts) {
    if (!sys || !o || o.suspended() || o.recovering?.()) return false
    const st = o.street()
    let policeWitness = Boolean(opts?.policeWitness)
    if (!policeWitness && st) {
      if (st.policeCars) {
        policeWitness = st.policeCars(at[0], at[2], 750, policeCarsScratch).length > 0
      } else {
        const nearCars = st.snapshot(at[0], at[2], 750)
        policeWitness = nearCars.some((c) => c.emergency === 'police')
      }
    }
    const civilianWitnesses = policeWitness ? 0 : o.civiliansNear(at, 480)
    const ok = sys.reportCrime({ kind, at, policeWitness, civilianWitnesses, scale: opts?.scale })
    handleEvents()
    return ok
  },

  onVehicleHit(carId, isPolice, weapon, at) {
    if (!sys || !o || o.suspended()) return
    if (isPolice) {
      sys.onCruiserHit(carId, weapon, at)
    } else if (weapon === 'rocket' || weapon === 'cannon') {
      this.reportCrime('explosion', at)
    } else if (weapon === 'crash') {
      this.reportCrime('reckless_crash', at)
    } else {
      this.reportCrime('gunfire', at, { scale: 0.7 })
    }
    handleEvents()
  },

  onOfficerHit(seed, damage, fatal) {
    if (!sys || !isPoliceSeed(seed)) return false
    const hit = sys.onOfficerHit(seed, damage, fatal)
    handleEvents()
    return hit
  },

  officerDown: (seed) => sys?.officerDown(seed) ?? false,

  onGarageRespray() {
    if (!sys) return false
    const cleared = sys.onGarageRespray()
    handleEvents()
    return cleared
  },

  breakPursuit(x, y, z, ax, az) { return sys?.breakPursuit(x, y, z, ax, az) ?? 0 },
  onPursuitBreakerImpact(carId, at, kind) {
    if (!sys || !o || o.suspended()) return false
    const ok = sys.onPursuitBreakerImpact(carId, at, kind)
    handleEvents()
    return ok
  },
  onRubbleRoadblock(x, y, z, radiusCells, source) {
    if (!sys || !o || o.suspended()) return 0
    const n = sys.onRubbleRoadblock(x, y, z, radiusCells, source)
    handleEvents()
    return n
  },
  liftRoadblock(source) { sys?.liftRoadblock(source) },
  setWanted(stars) {
    if (!sys || !o) return
    const p = o.player()
    sys.setWantedLevel(stars, [p.x, p.y, p.z])
    if (stars > 0) ensureMacroLoaded()
    handleEvents()
  },

  clear() {
    if (!sys) return
    sys.setWantedLevel(0)
    handleEvents()
  },

  callFixer() {
    if (!sys) return { ok: false, reason: 'Police system inactive.' }
    const res = sys.callFixer()
    handleEvents()
    return res
  },

  surrender() {
    if (!sys || !o || o.recovering?.()) return false
    const ok = sys.surrender(o.player())
    handleEvents()
    return ok
  },

  reset() {
    sys?.reset()
    o?.onSiren?.(null)
    if (hud && sys) hud.update(sys.snapshot())
  },

  wardrobe: OFFICER_WARDROBE,

  folk() {
    if (!sys || !o || o.suspended()) return []
    return sys.folk()
  },

  mapLayer(ctx, map) {
    if (!sys || !o || o.suspended()) return
    const snap = sys.mapSnapshot()
    if (snap.phase === 'clear' && snap.units.length === 0) return
    drawPoliceMapLayer(ctx, map, snap)
  },

  postFx(fx) {
    if (!sys) return
    if (sys.phase === 'busted') {
      fx.doom = Math.max(fx.doom, 0.78)
      fx.doomTint = [0.12, 0.24, 0.58]
      fx.doomKeep = 0.12
    } else if (o && o.body.hitFlash > 0.05) {
      fx.doom = Math.max(fx.doom, o.body.hitFlash * 0.28)
      fx.doomTint = [0.75, 0.08, 0.06]
      fx.doomKeep = 0.45
    }
  },

  phoneApp() {
    return createFixerApp({
      snapshot: () => this.snapshot(),
      callFixer: () => this.callFixer(),
      surrender: () => this.surrender(),
      routeNearestGarage: async () => {
        if (!o?.routeTo) return { ok: false }
        const p = o.player()
        const pxM = p.x / CELLS_PER_M, pzM = p.z / CELLS_PER_M
        let best = GARAGES[0] ?? null
        let bestD = Infinity
        for (const g of GARAGES) {
          const d = Math.hypot(g.x - pxM, g.z - pzM)
          if (d < bestD) { bestD = d; best = g }
        }
        if (!best) return { ok: false }
        const ok = await o.routeTo(best.x, best.z, best.name)
        return { ok, name: best.name }
      },
    })
  },

  onTick(dt: number, frame: EngineFrame) {
    if (!sys || !o) return
    if (o.recovering?.()) { o.onSiren?.(null); return }
    const simDt = dt * frame.worldRate
    clockSec += simDt
    if (o.suspended()) {
      if (sys.stars > 0 || sys.phase !== 'clear') {
        sys.reset()
        o.onSiren?.(null)
      }
      return
    }
    const p = o.player()
    sys.step(simDt, p)
    handleEvents()
    o.onSiren?.(sys.nearestSiren(frame.eye[0], frame.eye[2]))
  },

  onOverlay() {
    if (!hud || !sys || !o) return
    if (o.suspended()) hud.update(EMPTY_SNAP, true)
    else hud.update(sys.snapshot(), false)
  },

  destroy() {
    o?.onSiren?.(null)
    sys?.reset()
    releaseAllRouterCraters()
    hud?.destroy()
    hud = null
    sys = null
    o = null
    macroRequested = false
  },
}
