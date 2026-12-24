// Free-roam Police & Wanted System: 5-star heat, non-omniscient witness/police detection, vehicle chases,
// on-foot officer & SWAT shootouts, arrests, and systemic ways to clear wanted level.
//
// Units: world cells (10 cells = 1 m), speeds in cells/s (unless named `*Mps` or `*Kmh`), times in seconds
// of world simulation time (`dt * worldRate`, capped at `MAX_DT`). Strictly erasable TypeScript with zero
// DOM or WebGPU dependencies so Node tests exercise the complete state machine deterministically.
import { PLAYER_MAX_HEALTH, type PlayerHealth } from '../../../engine/page/damage-events.ts'
import { NAMED } from '../../../engine/page/moves.ts'
import type { Person } from '../../../engine/page/people.ts'
import { SF_SPECIALIST_SKINS } from '../../../engine/page/sf-resident-roster.ts'
import type { Look } from '../../../engine/page/wear.ts'
import { WEAPON_MESHES } from '../../../engine/page/weapon-mesh.ts'

// ── Units & Constants ────────────────────────────────────────────────────────────────────────────────────────────

export const CELLS_PER_M = 10
export const MAX_DT = 0.1
export const MAX_STARS = 5

/** Dedicated seed block for police officers injected into `folkSeen` so shooting/ragdoll hits identify them. */
export const POLICE_SEED_BASE = 900_000_000
export const isPoliceSeed = (seed: number): boolean => seed >= POLICE_SEED_BASE && seed < POLICE_SEED_BASE + 100_000

/** Police pursuit phases. Every phase has an explicit exit path and cleanup. */
export type WantedPhase = 'clear' | 'wanted' | 'evading' | 'searching' | 'busted'

/** Crime kinds reported from gameplay hooks (main.ts / street / combat). */
export type CrimeKind =
  | 'gunfire'
  | 'assault_civilian'
  | 'assault_police'
  | 'officer_down'
  | 'cruiser_wrecked'
  | 'explosion'
  | 'reckless_crash'
  | 'carjack'

/** Reason a wanted level was cleared. */
export type ClearReason = 'escaped' | 'respray' | 'fixer' | 'busted' | 'wasted' | 'reset'

/** Cruiser tactical state. */
export type CruiserState = 'patrolling' | 'pursuing' | 'searching' | 'stopped' | 'wrecked' | 'standing_down'

/** Foot officer role and state. */
export type OfficerRole = 'patrol' | 'rifle' | 'swat'
export type OfficerState = 'advancing' | 'firing' | 'searching' | 'down'

/** Star-indexed tuning tables (index 0..5). */
export const CRUISERS_FOR_STARS: readonly number[] = [0, 2, 3, 4, 5, 6]
export const OFFICERS_FOR_STARS: readonly number[] = [0, 2, 3, 5, 6, 8]
/** Interval (seconds) between per-unit LOS raycast refreshes (5 Hz, staggered across units). */
export const LOS_REFRESH_INTERVAL_S = 0.2

/** Visual recognition radius (cells) by star level. */
export const SIGHT_RANGE_CELLS: readonly number[] = [600, 850, 1100, 1350, 1600, 1900]
/** Hearing radius (cells) for gunshots/explosions by star level. */
export const HEARING_RANGE_CELLS = 750
/** Seconds unseen before active pursuit transitions `wanted` -> `evading` -> `searching`. */
export const EVADE_SECONDS: readonly number[] = [0, 5.5, 7.0, 8.5, 10.5, 12.5]
/** Seconds searching unseen before wanted level clears completely. */
export const COOLDOWN_SECONDS: readonly number[] = [0, 14, 20, 26, 32, 40]
/** Cruiser top pursuit speed (cells/s: 10 cells/s = 3.6 km/h). */
export const CRUISER_SPEED_CELLS: readonly number[] = [110, 210, 250, 290, 320, 350]
/** Distance within which a cruiser stops to deploy foot officers (cells). */
export const DISEMBARK_FOOT_CELLS = 380
export const DISEMBARK_CAR_CELLS = 240
/** Player speed threshold (cells/s) below which cruisers deploy officers against a car (22 km/h). */
export const DISEMBARK_CAR_SPEED = (22 / 3.6) * CELLS_PER_M
/** Busted arrest rule: player moving under 5 km/h within 14 m of an alive cop with LOS for 3.5 s. */
export const BUST_SPEED_CELLS = (5 / 3.6) * CELLS_PER_M
export const BUST_RADIUS_CELLS = 140
export const BUST_SECONDS = 3.5
/** Busted banner hold before release, in simulation seconds. */
export const OUTCOME_HOLD_SECONDS = 2.8
/** Vehicle armor: bullets hitting a player inside a car deal 40% damage. */
export const VEHICLE_DAMAGE_MULT = 0.4

/** Cooldown multipliers for clearing wanted level via stealth/disguise. */
export const SWAP_VEHICLE_COOLDOWN_MULT = 2.5
export const SWAP_VEHICLE_SIGHT_MULT = 0.6
export const INDOOR_HIDE_COOLDOWN_MULT = 2.0

/** Fixer phone bribe constants: available at 1★..4★, 2 s dial time, 45 s cooldown. */
export const FIXER_MAX_STARS = 4
export const FIXER_DIAL_SECONDS = 2.0
export const FIXER_COOLDOWN_SECONDS = 45.0

/** Witness reporting window when only civilian bystanders saw the crime (s). */
export const WITNESS_CALL_DELAY_S = 1.6
/** Maximum distance from player before a cruiser is recycled out of sight (cells). */
export const CRUISER_RECYCLE_DIST = 2600
export const CRUISER_STUCK_SECONDS = 8.0
/** Maximum distance from player before a foot officer is retired (cells). */
export const OFFICER_RETIRE_DIST = 1100
/** Foot officer movement speeds (cells/s). */
export const OFFICER_RUN_SPEED = 42
export const OFFICER_STRAFE_SPEED = 18
export const OFFICER_COMBAT_MIN = 150
export const OFFICER_COMBAT_MAX = 320
export const OFFICER_FIRE_RANGE = 520

/** Base heat added per crime kind. */
export const CRIME_HEAT: Readonly<Record<CrimeKind, number>> = {
  gunfire: 0.55,
  assault_civilian: 1.05,
  assault_police: 1.25,
  officer_down: 1.0,
  cruiser_wrecked: 0.85,
  explosion: 1.15,
  reckless_crash: 0.35,
  carjack: 0.85,
}

/** Minimum star floor triggered immediately when a crime is witnessed. */
export const CRIME_MIN_STARS: Readonly<Record<CrimeKind, number>> = {
  gunfire: 0,
  assault_civilian: 1,
  assault_police: 2,
  officer_down: 3,
  cruiser_wrecked: 2,
  explosion: 1,
  reckless_crash: 0,
  carjack: 1,
}

// ── Uniform Looks (reusing engine/page/wear.ts parts) ────────────────────────────────────────────────────────────

const PATROL_PISTOL_LOOK: Look = {
  coat: '#1a2438',
  legs: '#141c2c',
  shoes: '#111216',
  wear: ['uniform #1a2438', 'badge #d4af37', 'cap #1a2438', 'gloves #141416'],
}

const PATROL_RIFLE_LOOK: Look = {
  coat: '#1a2438',
  legs: '#141c2c',
  shoes: '#111216',
  wear: ['uniform #1a2438', 'badge #d4af37', 'cap #1a2438', 'glasses #0b0b0d', 'gloves #141416'],
}

const SWAT_LOOK: Look = {
  coat: '#161920',
  legs: '#14161c',
  shoes: '#0f1014',
  wear: ['uniform #161920', 'vest #222733', 'helmet #1a1f28', 'glasses #0b0b0d', 'gloves #121216'],
}

const OFFICER_WEAPON = { pistol: 'sixSeven', rifle: 'rifle' } as const

/** What an officer wears, carries and does with it, for officers cast by hand in a film (#2365). */
export const OFFICER_WARDROBE = {
  skins: SF_SPECIALIST_SKINS,
  looks: { pistol: PATROL_PISTOL_LOOK, rifle: PATROL_RIFLE_LOOK, swat: SWAT_LOOK },
  guns: { pistol: WEAPON_MESHES[OFFICER_WEAPON.pistol], rifle: WEAPON_MESHES[OFFICER_WEAPON.rifle] },
  moves: NAMED,
} as const

// ── Interfaces ───────────────────────────────────────────────────────────────────────────────────────────────────

export interface PlayerContext {
  /** World position in cells. */
  x: number
  y: number
  z: number
  /** Heading in radians (0 = north / -z, +pi/2 = east / +x). */
  yaw: number
  /** Horizontal speed in cells/s. */
  speed: number
  /** True while driving a vehicle. */
  driving: boolean
  /** Its eyes over the ground it stands on (cells); left out, those of a body standing up. */
  eyes?: number
  /** Stable identifier for the current vehicle (e.g. `thingId:paint`), or null on foot. */
  vehicleKey: string | null
  /** True when inside a walk-in interior shop out of street view. */
  indoors: boolean
}

export interface CrimeReport {
  kind: CrimeKind
  at: readonly [number, number, number]
  /** True if a police unit/officer directly observed or heard the crime. */
  policeWitness?: boolean
  /** Count of civilian bystanders who perceived the crime. */
  civilianWitnesses?: number
  /** Optional custom heat multiplier (default 1). */
  scale?: number
}

export interface CruiserUnit {
  /** Street car id (owned by street.ts), or synthetic id in unit tests. */
  id: number
  state: CruiserState
  /** True when adopted from ambient street patrol traffic (or returned to patrol after escape). */
  ambient?: boolean
  x: number
  y: number
  z: number
  /** Heading in radians from +x (cos, sin), matching street.ts `Car.heading`. */
  heading: number
  speed: number
  seesPlayer: boolean
  /** Next simTime (s) when this cruiser refreshes its LOS raycast. */
  nextLosAt?: number
  /** Sim time when this unit can see and drive through the fallen scaffold. */
  blockedUntil?: number
  /** Whether this cruiser has already deployed foot officers for the current stop. */
  deployed: boolean
  /** Last routed macro target node/position signature. */
  targetX: number
  targetZ: number
  replanAt: number
  /** Stuck tracking. */
  lastMoveX: number
  lastMoveZ: number
  stuckFor: number
}

export interface OfficerUnit {
  /** Unique seed in `[POLICE_SEED_BASE, POLICE_SEED_BASE + 100_000)` for `folkSeen` & ragdoll matching. */
  seed: number
  role: OfficerRole
  state: OfficerState
  cruiserId: number
  x: number
  y: number
  z: number
  /** Facing yaw in radians (0 = north / -z, +pi/2 = east / +x), matching `Person.yaw`. */
  yaw: number
  speed: number
  stride: number
  hp: number
  maxHp: number
  seesPlayer: boolean
  /** Next simTime (s) when this officer refreshes its LOS raycast. */
  nextLosAt?: number
  /** Combat burst state. */
  burstLeft: number
  fireCooldown: number
  lastFiredAt: number
  strafeDir: number
  strafeTimer: number
  /** Search waypoint when player breaks LOS. */
  goalX: number
  goalZ: number
  /** Optional shout/bark displayed over officer briefly. */
  bark: string
  barkUntil: number
  /** Whether this officer currently has a firearm equipped (false when disarmed or down). */
  armed?: boolean
  /** Weapon type carried by this officer (`'pistol'` or `'rifle'`). */
  weaponTool?: 'pistol' | 'rifle'
  /** Live world-space right-hand weapon frame populated by `people.ts` (`[rx,ry,rz, ux,uy,uz, bx,by,bz, px,py,pz]`). */
  handR?: Float64Array
  /** True when physics/ragdoll systems currently hold this officer incapacitated or stunned (#1178). */
  incapacitated?: boolean
  /** Time spent down before cleanup. */
  downAge: number
}

/** An officer gunfire event emitted during `step` for the host to render/play/apply tracers & audio. */
export interface OfficerShotEvent {
  officerSeed: number
  role: OfficerRole
  from: readonly [number, number, number]
  to: readonly [number, number, number]
  hitPlayer: boolean
  damage: number
  inVehicle: boolean
}

/** High-level events emitted each tick for UI notices, radio chatter, and respawn/release hooks. */
export type PoliceEvent =
  | { type: 'stars_changed'; stars: number; prev: number }
  | { type: 'phase_changed'; phase: WantedPhase; prev: WantedPhase }
  | { type: 'witness_calling'; kind: CrimeKind }
  | { type: 'officer_shot'; shot: OfficerShotEvent }
  | { type: 'vehicle_swapped_unseen' }
  | { type: 'fixer_dialing' }
  | { type: 'cleared'; reason: ClearReason }
  | { type: 'busted_release'; from: OutcomeOrigin }
  | { type: 'radio_chatter'; at: readonly [number, number, number] }
  | { type: 'cruiser_takedown'; cruiserId: number; kind: 'crushed' | 'deflected'; at: readonly [number, number, number] }
  | { type: 'rubble_roadblock'; at: readonly [number, number, number]; radiusCells: number }

export type OutcomeOrigin = Pick<PlayerContext, 'x' | 'z'>

/** A live police cruiser currently driving on the street (ambient patrol or spawned reinforcement). */
export interface StreetPoliceCar {
  id: number
  x: number
  y: number
  z: number
  /** Heading in radians from +x (cos, sin), matching street.ts `Car.heading`. */
  heading: number
  speed: number
}

/** Host callbacks provided by features/police.ts (or deterministic mocks in Node tests). */
export interface PoliceWorldAdapter {
  /** Ground height in cells at (x, z) cells. */
  groundAt(x: number, z: number): number
  /** Unobstructed line of sight between two world points (cells). */
  hasLos(from: readonly [number, number, number], to: readonly [number, number, number]): boolean
  /** Spawn a police cruiser near (x, z) cells; returns its id & initial pose, or null. */
  spawnCruiser(nearX: number, nearZ: number, headingRad: number): { id: number; x: number; y: number; z: number; heading: number } | null
  /** Optional list of all live police traffic cruisers currently on the street near (x, z) within `radiusCells`. */
  streetCruisers?(x: number, z: number, radiusCells: number): readonly StreetPoliceCar[]
  /** Read live cruiser pose into `out` [x, y, z, heading, speed]; false if removed/gone. */
  whereCruiser(id: number, out: Float64Array): boolean
  /** Route cruiser to target (x, z) cells and set desired pursuit speed (cells/s, or null for traffic default). */
  guideCruiser(id: number, toX: number, toZ: number, speedCells: number | null): void
  /** Toggle cruiser emergency siren/strobes. */
  setCruiserSiren(id: number, on: boolean): void
  /** Remove cruiser from street. */
  removeCruiser(id: number): void
  /** Optional check returning true while a police seed is ragdolled, knocked out, or getting up (#1178). */
  isOfficerIncapacitated?(seed: number): boolean
  /** Optional hook notifying the street/macro router of a newly settled rubble roadblock (#1774). May return an opaque handle (e.g. router crater slot) to release on expiry/reset. */
  onRoadblock?(x: number, y: number, z: number, radiusCells: number): number | void
  /** Optional hook releasing a roadblock handle returned by `onRoadblock` when its TTL expires or police resets. */
  onRoadblockExpired?(handle: number): void
  /** Optional deterministic RNG in [0, 1) (defaults to Mulberry32 seeded internally). */
  random?(): number
}

export interface PoliceSnapshot {
  phase: WantedPhase
  stars: number
  heat: number
  seen: boolean
  health: number
  maxHealth: number
  /** 0..1 progress of current evade/cooldown/bust bar. */
  barProgress: number
  barKind: 'none' | 'evading' | 'cooldown' | 'busted' | 'fixer'
  vehicleSwappedUnseen: boolean
  layingLowIndoors: boolean
  fixerReady: boolean
  fixerCooldown: number
  fixerDialing: boolean
  cruisers: number
  officers: number
  officersDown: number
  cruisersWrecked: number
  lastKnown: readonly [number, number, number]
  time: number
  hitFlash: number
  outcomeTimer: number
}

export interface PoliceMapUnit {
  kind: 'cruiser' | 'officer'
  x: number
  z: number
  /** Clockwise from north (-z), matching minimap/race-minimap.ts. */
  yaw: number
  rangeM: number
  fov: number
  alert: boolean
}

export interface PoliceMapSnapshot {
  phase: WantedPhase
  stars: number
  time: number
  units: PoliceMapUnit[]
  searchCenter: readonly [number, number] | null
  searchRadiusM: number
}

// ── Deterministic PRNG ───────────────────────────────────────────────────────────────────────────────────────────

function createRng(seed = 0x504f4c43): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/** Convert street.ts heading (radians from +x: cos, sin) to Person/minimap yaw (clockwise from north -z). */
export const streetHeadingToYaw = (heading: number): number => Math.atan2(Math.cos(heading), -Math.sin(heading))

const PATROL_BARKS = ['SFPD! Freeze!', 'Drop the weapon!', 'Stop right there!', 'Get on the ground!', 'Suspect spotted!'] as const
const SWAT_BARKS = ['Tactical unit moving in!', 'Target acquired!', 'Suppressing fire!', 'Hold your ground!'] as const

interface PendingWitness {
  crime: CrimeReport
  dueAt: number
}

/** Active settled rubble roadblock tracked by Police AI for cruiser rerouting (#1774). */
export interface RubbleRoadblock {
  readonly x: number
  readonly y: number
  readonly z: number
  readonly radiusCells: number
  expiresAt: number
  /** Opaque router crater handle returned by `world.onRoadblock`, or `-1` when none was allocated. */
  handle: number
  /** Who told of it and may take it back ('' for nobody: plain rubble, or more than one thing lies there). */
  source: string
}

/** How long (world simulation seconds) Police AI actively routes around a settled rubble roadblock. */
export const RUBBLE_ROADBLOCK_TTL_S = 60.0
/** Seconds a cruiser deflected (but not crushed) by a falling pursuit breaker is disrupted. */
export const CRUISER_DEFLECT_DELAY_S = 2.5
/** Max active rubble roadblocks remembered concurrently. */
const MAX_RUBBLE_ROADBLOCKS = 16

/** Shortest distance from point `(px, pz)` to line segment `(ax, az) -> (bx, bz)`. */
function distPointToSegXZ(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az
  const len2 = dx * dx + dz * dz
  if (len2 < 1e-6) return Math.hypot(px - ax, pz - az)
  const t = clamp(((px - ax) * dx + (pz - az) * dz) / len2, 0, 1)
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t))
}

// ── PoliceSystem ─────────────────────────────────────────────────────────────────────────────────────────────────

export class PoliceSystem {
  private readonly world: PoliceWorldAdapter
  private readonly rand: () => number
  private readonly poseBuf = new Float64Array(5)

  phase: WantedPhase = 'clear'
  heat = 0
  stars = 0
  seen = false
  lethalForce = false

  private simTime = 0
  private evadeTimer = 0
  private cooldownTimer = 0
  private bustTimer = 0
  private outcomeTimer = 0
  private outcomeOrigin: OutcomeOrigin = { x: 0, z: 0 }

  private lastKnownX = 0
  private lastKnownY = 0
  private lastKnownZ = 0
  private seenVehicleKey: string | null = null
  vehicleSwappedUnseen = false
  private layingLowIndoors = false

  private fixerTimer = 0
  private fixerCooldownUntil = 0

  private nextOfficerSeed = POLICE_SEED_BASE
  private lastSpawnAt = -999
  private lastRadioAt = -999

  readonly cruisers: CruiserUnit[] = []
  readonly officers: OfficerUnit[] = []
  readonly roadblocks: RubbleRoadblock[] = []
  private readonly pendingWitnesses: PendingWitness[] = []
  private readonly events: PoliceEvent[] = []
  private readonly folkCache: Person[] = []
  private readonly losFromScratch: [number, number, number] = [0, 0, 0]
  private readonly playerEyeScratch: [number, number, number] = [0, 0, 0]
  private readonly liveByIdScratch = new Map<number, StreetPoliceCar>()
  private readonly trackedIdsScratch = new Set<number>()
  private losPhaseCursor = 0
  private spawnOffsetCursor = 0

  officersDown = 0
  cruisersWrecked = 0

  private readonly body: Pick<PlayerHealth, 'health' | 'hitFlash' | 'damage'>

  constructor(world: PoliceWorldAdapter, body: Pick<PlayerHealth, 'health' | 'hitFlash' | 'damage'>, seed = 0x504f4c43) {
    this.body = body
    this.world = world
    this.rand = world.random ?? createRng(seed)
  }

  /** Drain all events emitted since the previous call. */
  drainEvents(): PoliceEvent[] {
    if (!this.events.length) return []
    const out = this.events.slice()
    this.events.length = 0
    return out
  }

  /**
   * Report a crime from gameplay. Enforces non-omniscience:
   * - If `policeWitness` is true, or an active police unit sees/hears it, escalates immediately.
   * - If only `civilianWitnesses > 0`, schedules a short witness call-in (`WITNESS_CALL_DELAY_S`).
   * - If 0 witnesses and no police nearby (except huge explosions in the city), ignores it!
   */
  reportCrime(report: CrimeReport): boolean {
    if (this.phase === 'busted') return false

    const [cx, cy, cz] = report.at
    const loud = report.kind === 'gunfire' || report.kind === 'explosion' || report.kind === 'assault_police' || report.kind === 'officer_down' || report.kind === 'cruiser_wrecked'
    const policeNear = Boolean(report.policeWitness) || this.anyPoliceNear(cx, cy, cz, loud ? HEARING_RANGE_CELLS : SIGHT_RANGE_CELLS[this.stars])
    const civCount = Math.max(0, report.civilianWitnesses ?? 0)

    if (!policeNear && civCount === 0) {
      // Zero omniscience: committing a crime completely unseen and unheard triggers no wanted level.
      return false
    }

    if (policeNear) {
      this.applyCrime(report)
      return true
    }

    // Civilian witness spotted it — queue a short call-in window (coalesce duplicate spam within 0.6s).
    const recent = this.pendingWitnesses.find((p) => p.crime.kind === report.kind && p.dueAt - this.simTime > WITNESS_CALL_DELAY_S - 0.6)
    if (!recent) {
      this.pendingWitnesses.push({ crime: report, dueAt: this.simTime + WITNESS_CALL_DELAY_S })
      this.events.push({ type: 'witness_calling', kind: report.kind })
    }
    return true
  }

  /** Directly set wanted stars (for tests, Studio QA, or scripted triggers). */
  setWantedLevel(targetStars: number, at?: readonly [number, number, number]): void {
    const s = clamp(Math.floor(targetStars), 0, MAX_STARS)
    if (s === 0) {
      this.clearWanted('reset')
      return
    }
    const prevStars = this.stars
    const prevPhase = this.phase
    this.heat = Math.max(s + 0.15, Math.min(MAX_STARS + 0.99, s + 0.25))
    this.stars = s
    if (s >= 2) this.lethalForce = true
    if (at) {
      this.lastKnownX = at[0]
      this.lastKnownY = at[1]
      this.lastKnownZ = at[2]
    }
    this.phase = 'wanted'
    this.evadeTimer = 0
    this.cooldownTimer = 0
    this.bustTimer = 0
    this.vehicleSwappedUnseen = false
    if (this.stars !== prevStars) this.events.push({ type: 'stars_changed', stars: this.stars, prev: prevStars })
    if (this.phase !== prevPhase) this.events.push({ type: 'phase_changed', phase: this.phase, prev: prevPhase })
  }

  /** Notify that a street cruiser was hit/wrecked by the player. */
  onCruiserHit(carId: number, weapon: 'rifle' | 'rocket' | 'laser' | 'cannon' | 'crash', at: readonly [number, number, number]): void {
    const heavy = weapon === 'rocket' || weapon === 'cannon' || weapon === 'crash'
    const unit = this.cruisers.find((c) => c.id === carId)
    if (heavy) {
      if (unit && unit.state !== 'wrecked') {
        unit.state = 'wrecked'
        this.cruisersWrecked++
        this.world.setCruiserSiren(unit.id, false)
        this.world.guideCruiser(unit.id, unit.x, unit.z, 0)
        this.reportCrime({ kind: 'cruiser_wrecked', at, policeWitness: true })
        return
      }
      if (!unit) {
        this.cruisersWrecked++
        this.world.setCruiserSiren(carId, false)
        this.reportCrime({ kind: 'cruiser_wrecked', at, policeWitness: true })
        return
      }
    }
    this.reportCrime({ kind: 'assault_police', at, policeWitness: true })
  }

  /** Notify that a spawned police officer (`isPoliceSeed(seed)`) was hit by player weapons/vehicle/blast. */
  onOfficerHit(seed: number, damage: number, fatal: boolean): boolean {
    const off = this.officers.find((o) => o.seed === seed)
    if (!off || off.state === 'down') return false
    off.hp = fatal ? 0 : Math.max(0, off.hp - Math.max(1, damage))
    this.lethalForce = true
    if (off.hp <= 0) {
      off.state = 'down'
      off.armed = false
      off.incapacitated = true
      off.handR?.fill(0)
      off.downAge = 0
      off.speed = 0
      off.bark = ''
      this.officersDown++
      this.reportCrime({ kind: 'officer_down', at: [off.x, off.y, off.z], policeWitness: true })
    } else {
      this.reportCrime({ kind: 'assault_police', at: [off.x, off.y, off.z], policeWitness: true })
    }
    return true
  }

  officerDown(seed: number): boolean {
    return this.officers.some((o) => o.seed === seed && o.state === 'down')
  }

  /** Way to clear #2: Respraying a car at any SF Garage wipes wanted level immediately (Pay'n'Spray). */
  onGarageRespray(): boolean {
    if (this.stars <= 0 && this.phase === 'clear') return false
    this.clearWanted('respray')
    return true
  }

  /** Way to clear #4: Calling the Fixer via the in-game phone (works at 1★–4★, with cooldown). */
  callFixer(): { ok: boolean; reason: string } {
    if (this.stars <= 0 || this.phase === 'clear') return { ok: false, reason: 'No active wanted level.' }
    if (this.phase === 'busted') return { ok: false, reason: 'Too late to call.' }
    if (this.stars > FIXER_MAX_STARS) return { ok: false, reason: 'Too hot at 5 stars — respray or evade!' }
    if (this.fixerTimer > 0) return { ok: false, reason: 'Fixer is already clearing your record...' }
    if (this.simTime < this.fixerCooldownUntil) {
      const wait = Math.ceil(this.fixerCooldownUntil - this.simTime)
      return { ok: false, reason: `Fixer busy — try again in ${wait}s.` }
    }
    this.fixerTimer = FIXER_DIAL_SECONDS
    this.events.push({ type: 'fixer_dialing' })
    return { ok: true, reason: 'Clearing dispatch records...' }
  }

  /** Voluntarily surrender when wanted (triggers Busted immediately). */
  surrender(player: OutcomeOrigin): boolean {
    if (this.stars <= 0 || this.phase === 'clear' || this.phase === 'busted') return false
    this.enterBusted(player)
    return true
  }

  /** Death ends this pursuit, including its units and any queued witness calls. */
  onPlayerDeath(): void {
    this.clearWanted('wasted')
  }

  /** Fully reset police state (on world Reset, race start, or shared world switch). */
  reset(): void {
    this.clearAllUnits(true)
    this.pendingWitnesses.length = 0
    this.clearAllRoadblocks()
    this.phase = 'clear'
    this.heat = 0
    this.stars = 0
    this.seen = false
    this.lethalForce = false
    this.evadeTimer = 0
    this.cooldownTimer = 0
    this.bustTimer = 0
    this.outcomeTimer = 0
    this.seenVehicleKey = null
    this.vehicleSwappedUnseen = false
    this.layingLowIndoors = false
    this.fixerTimer = 0
    this.fixerCooldownUntil = 0
    this.officersDown = 0
    this.cruisersWrecked = 0
    this.losPhaseCursor = 0
    this.spawnOffsetCursor = 0
    this.events.length = 0
  }

  /** Advance one simulation frame (`rawDt` in world seconds). */
  step(rawDt: number, player: PlayerContext): void {
    const dt = clamp(rawDt, 0, MAX_DT)
    if (dt <= 0) return
    this.simTime += dt

    // Release the player once the arrest banner has finished.
    if (this.phase === 'busted') {
      this.outcomeTimer += dt
      if (this.outcomeTimer >= OUTCOME_HOLD_SECONDS) {
        this.clearWanted('busted')
        this.events.push({ type: 'busted_release', from: this.outcomeOrigin })
      }
      return
    }

    // 3. Process delayed civilian witness call-ins & expire old rubble roadblocks.
    for (let i = this.pendingWitnesses.length - 1; i >= 0; i--) {
      if (this.simTime >= this.pendingWitnesses[i].dueAt) {
        const w = this.pendingWitnesses.splice(i, 1)[0]
        this.applyCrime(w.crime)
      }
    }
    for (let i = this.roadblocks.length - 1; i >= 0; i--) {
      if (this.simTime >= this.roadblocks[i].expiresAt) {
        const expired = this.roadblocks.splice(i, 1)[0]
        if (expired.handle >= 0) this.world.onRoadblockExpired?.(expired.handle)
      }
    }

    // 4. Process active Fixer phone bribe call.
    if (this.fixerTimer > 0) {
      this.fixerTimer = Math.max(0, this.fixerTimer - dt)
      if (this.fixerTimer === 0 && this.stars > 0) {
        this.fixerCooldownUntil = this.simTime + FIXER_COOLDOWN_SECONDS
        this.clearWanted('fixer')
        return
      }
    }

    // Nothing active when clear (still clean up residual downed officers & track ambient patrolling cruisers).
    if (this.phase === 'clear' && this.stars === 0) {
      this.stepStandDown(dt)
      this.syncPatrollingCruisers(player)
      // Slow residual heat decay below 1★.
      if (this.heat > 0) this.heat = Math.max(0, this.heat - 0.06 * dt)
      return
    }

    // 5. Sync existing cruiser poses from street & recycle wrecked/far/stuck ones.
    this.syncCruisers(dt, player)

    // 6. Spawn reinforcement cruisers to match current star tier.
    this.spawnReinforcements(player)

    // 7. Perception: staggered 5 Hz LOS refresh across working cruisers & alive officers (max 2–3 checks/frame at 60–120 Hz).
    const sightScale = this.vehicleSwappedUnseen ? SWAP_VEHICLE_SIGHT_MULT : 1.0
    const sightRange = SIGHT_RANGE_CELLS[this.stars] * sightScale
    const offSightRange = sightRange * 0.85
    const playerEye = this.playerEyeScratch
    playerEye[0] = player.x
    playerEye[1] = player.y + (player.driving ? 11 : player.eyes ?? 15)
    playerEye[2] = player.z

    let inRangeCount = 0
    if (!player.indoors) {
      for (let i = 0; i < this.cruisers.length; i++) {
        const c = this.cruisers[i]
        if (c.state === 'wrecked' || c.state === 'standing_down' || c.state === 'patrolling') continue
        if (Math.hypot(c.x - player.x, c.z - player.z) <= sightRange) inRangeCount++
      }
      for (let i = 0; i < this.officers.length; i++) {
        const o = this.officers[i]
        if (o.state === 'down') continue
        if (Math.hypot(o.x - player.x, o.z - player.z) <= offSightRange) inRangeCount++
      }
    }
    const maxLosBudget = Math.max(2, Math.ceil((inRangeCount * dt) / LOS_REFRESH_INTERVAL_S))
    let losChecks = 0

    let anySeen = false
    let nearestCopDist = Infinity
    let nearestSeeingCopDist = Infinity

    for (let i = 0; i < this.cruisers.length; i++) {
      const c = this.cruisers[i]
      if (c.state === 'wrecked' || c.state === 'standing_down' || c.state === 'patrolling') { c.seesPlayer = false; continue }
      const d = Math.hypot(c.x - player.x, c.z - player.z)
      if (d < nearestCopDist) nearestCopDist = d
      if (player.indoors || d > sightRange || this.simTime < (c.blockedUntil ?? 0)) {
        c.seesPlayer = false
        continue
      }
      if (this.simTime >= (c.nextLosAt ?? 0) && losChecks < maxLosBudget) {
        losChecks++
        this.losFromScratch[0] = c.x
        this.losFromScratch[1] = c.y + 14
        this.losFromScratch[2] = c.z
        c.seesPlayer = this.world.hasLos(this.losFromScratch, playerEye)
        c.nextLosAt = this.simTime + LOS_REFRESH_INTERVAL_S
      }
      if (c.seesPlayer) {
        anySeen = true
        if (d < nearestSeeingCopDist) nearestSeeingCopDist = d
      }
    }

    for (let i = 0; i < this.officers.length; i++) {
      const o = this.officers[i]
      if (o.state === 'down') { o.seesPlayer = false; continue }
      const d = Math.hypot(o.x - player.x, o.z - player.z)
      if (d < nearestCopDist) nearestCopDist = d
      if (player.indoors || d > offSightRange) {
        o.seesPlayer = false
        continue
      }
      if (this.simTime >= (o.nextLosAt ?? 0) && losChecks < maxLosBudget) {
        losChecks++
        this.losFromScratch[0] = o.x
        this.losFromScratch[1] = o.y + 15
        this.losFromScratch[2] = o.z
        o.seesPlayer = this.world.hasLos(this.losFromScratch, playerEye)
        o.nextLosAt = this.simTime + LOS_REFRESH_INTERVAL_S
      }
      if (o.seesPlayer) {
        anySeen = true
        if (d < nearestSeeingCopDist) nearestSeeingCopDist = d
      }
    }

    this.seen = anySeen
    this.layingLowIndoors = player.indoors && !anySeen

    // Track vehicle swaps while unseen (Way to clear #3).
    if (anySeen) {
      this.lastKnownX = player.x
      this.lastKnownY = player.y
      this.lastKnownZ = player.z
      this.seenVehicleKey = player.vehicleKey
      this.vehicleSwappedUnseen = false
    } else if (
      (this.phase === 'evading' || this.phase === 'searching') &&
      player.vehicleKey !== null &&
      this.seenVehicleKey !== null &&
      player.vehicleKey !== this.seenVehicleKey &&
      !this.vehicleSwappedUnseen
    ) {
      this.vehicleSwappedUnseen = true
      this.events.push({ type: 'vehicle_swapped_unseen' })
    }

    // 8. Wanted state machine transitions.
    if (anySeen) {
      this.setPhase('wanted')
      this.evadeTimer = 0
      this.cooldownTimer = 0
    } else if (this.phase === 'wanted') {
      this.setPhase('evading')
      this.evadeTimer = 0
    } else if (this.phase === 'evading') {
      const rate = (this.vehicleSwappedUnseen ? 1.6 : 1) * (this.layingLowIndoors ? 1.5 : 1)
      this.evadeTimer += dt * rate
      if (this.evadeTimer >= EVADE_SECONDS[this.stars]) {
        this.setPhase('searching')
        this.cooldownTimer = 0
      }
    } else if (this.phase === 'searching') {
      let mult = 1.0
      if (this.vehicleSwappedUnseen) mult *= SWAP_VEHICLE_COOLDOWN_MULT
      if (this.layingLowIndoors) mult *= INDOOR_HIDE_COOLDOWN_MULT
      // Slightly faster cooldown when far from all police units.
      if (nearestCopDist > 1200) mult *= 1.35
      this.cooldownTimer += dt * mult
      if (this.cooldownTimer >= COOLDOWN_SECONDS[this.stars]) {
        this.clearWanted('escaped')
        return
      }
    }

    // 9. Busted check: slow player pinned near an alive seeing cop.
    if (anySeen && player.speed <= BUST_SPEED_CELLS && nearestSeeingCopDist <= BUST_RADIUS_CELLS) {
      this.bustTimer += dt
      if (this.bustTimer >= BUST_SECONDS) {
        this.enterBusted(player)
        return
      }
    } else {
      this.bustTimer = Math.max(0, this.bustTimer - dt * 2.0)
    }

    // 10. Guide cruisers & disembark officers when close.
    this.guideCruisersAndDisembark(player)

    // 11. Step foot officers (movement, aiming, LOS shootouts).
    this.stepOfficers(dt, player, playerEye)
  }

  /** Builds `Person[]` for `people.ts` rendering (injected into `folk.from`). */
  folk(): readonly Person[] {
    this.folkCache.length = 0
    for (const o of this.officers) {
      const baseLook = o.role === 'swat' ? SWAT_LOOK : o.role === 'rifle' ? PATROL_RIFLE_LOOK : PATROL_PISTOL_LOOK
      const twoHanded = o.role !== 'patrol'
      const weaponTool = o.weaponTool ?? (twoHanded ? 'rifle' : 'pistol')
      const downOrDisabled = o.state === 'down' || o.hp <= 0 || o.armed === false || Boolean(o.incapacitated)
      if (downOrDisabled) {
        o.handR?.fill(0)
      } else if (!o.handR) {
        o.handR = new Float64Array(12)
      }
      const fireAge = this.simTime - o.lastFiredAt
      const helmet = o.role === 'swat' || (o.role === 'patrol' && o.seed % 3 === 0)
      // Down, an officer keeps their uniform (#1059): the skinned body lies down by `down` instead of turning to voxels.
      const sfSpecialist = helmet ? SF_SPECIALIST_SKINS.pursuit : SF_SPECIALIST_SKINS.patrol
      let move: Person['move'] | undefined
      if (o.state === 'down') {
        move = { move: NAMED.fall, t: Math.min(2, o.downAge) }
      } else if (o.incapacitated) {
        move = undefined
      } else if (o.state === 'firing') {
        const firingNow = fireAge >= 0 && fireAge < 0.24
        const m = firingNow ? (twoHanded ? NAMED['fire-both'] : NAMED.fire) : (twoHanded ? NAMED['aim-both'] : NAMED.aim)
        move = { move: m, t: firingNow ? fireAge : 0.25, aim: [this.lastKnownX, this.lastKnownY + 11, this.lastKnownZ] }
      } else if (o.seesPlayer) {
        const m = twoHanded ? NAMED['aim-both'] : NAMED.aim
        move = { move: m, t: 0.25, aim: [this.lastKnownX, this.lastKnownY + 11, this.lastKnownZ] }
      }
      this.folkCache.push({
        at: [o.x, o.y, o.z],
        yaw: o.yaw,
        seed: o.seed,
        sfSpecialist,
        handR: downOrDisabled ? undefined : o.handR,
        down: o.state === 'down' ? Math.min(1, o.downAge / 0.6) : 0,
        weaponAnim: sfSpecialist && !downOrDisabled ? { tool: weaponTool, ads: o.seesPlayer || o.state === 'firing', fireAge, fireSeq: o.lastFiredAt } : undefined,
        stride: o.stride,
        walking: downOrDisabled ? 0 : o.speed > 2 ? 1 : 0,
        running: downOrDisabled ? 0 : clamp((o.speed - 18) / 18, 0, 1),
        pace: downOrDisabled ? 0 : o.speed,
        time: this.simTime,
        look: baseLook,
        weaponMesh: downOrDisabled ? undefined : WEAPON_MESHES[OFFICER_WEAPON[weaponTool]],
        move,
        says: !downOrDisabled && o.bark && this.simTime < o.barkUntil ? o.bark : undefined,
      })
    }
    return this.folkCache
  }

  /** Nearest active siren world position & intensity (0..1) for spatialized siren audio. */
  nearestSiren(eyeX: number, eyeZ: number): { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null {
    if (this.phase === 'clear' || this.stars === 0) return null
    let best: CruiserUnit | null = null
    let bestD = Infinity
    for (const c of this.cruisers) {
      if (c.state === 'wrecked' || c.state === 'standing_down' || c.state === 'patrolling') continue
      const d = Math.hypot(c.x - eyeX, c.z - eyeZ)
      if (d < bestD) { bestD = d; best = c }
    }
    if (!best || bestD > 2600) return null
    return {
      at: [best.x, best.y + 15, best.z],
      intensity: clamp(1 - bestD / 2600, 0, 1),
      yelp: this.stars >= 3 || this.phase === 'wanted',
    }
  }

  /** Snapshot for HUD, Fixer app, and Studio/test inspection. */
  snapshot(): PoliceSnapshot {
    let barKind: PoliceSnapshot['barKind'] = 'none'
    let barProgress = 0
    if (this.fixerTimer > 0) {
      barKind = 'fixer'
      barProgress = clamp(1 - this.fixerTimer / FIXER_DIAL_SECONDS, 0, 1)
    } else if (this.bustTimer > 0.05) {
      barKind = 'busted'
      barProgress = clamp(this.bustTimer / BUST_SECONDS, 0, 1)
    } else if (this.phase === 'evading' && this.stars > 0) {
      barKind = 'evading'
      barProgress = clamp(this.evadeTimer / Math.max(0.1, EVADE_SECONDS[this.stars]), 0, 1)
    } else if (this.phase === 'searching' && this.stars > 0) {
      barKind = 'cooldown'
      barProgress = clamp(1 - this.cooldownTimer / Math.max(0.1, COOLDOWN_SECONDS[this.stars]), 0, 1)
    }
    let activeCruisers = 0
    for (let i = 0; i < this.cruisers.length; i++) {
      const st = this.cruisers[i].state
      if (st !== 'wrecked' && st !== 'standing_down' && st !== 'patrolling') activeCruisers++
    }
    let activeOfficers = 0
    for (let i = 0; i < this.officers.length; i++) {
      if (this.officers[i].state !== 'down') activeOfficers++
    }
    const fixerCooldown = Math.max(0, this.fixerCooldownUntil - this.simTime)
    return {
      phase: this.phase,
      stars: this.stars,
      heat: Number(this.heat.toFixed(3)),
      seen: this.seen,
      health: Math.round(this.body.health),
      maxHealth: PLAYER_MAX_HEALTH,
      barProgress,
      barKind,
      vehicleSwappedUnseen: this.vehicleSwappedUnseen,
      layingLowIndoors: this.layingLowIndoors,
      fixerReady: this.stars > 0 && this.stars <= FIXER_MAX_STARS && fixerCooldown <= 0 && this.fixerTimer <= 0 && this.phase !== 'busted',
      fixerCooldown: Math.ceil(fixerCooldown),
      fixerDialing: this.fixerTimer > 0,
      cruisers: activeCruisers,
      officers: activeOfficers,
      officersDown: this.officersDown,
      cruisersWrecked: this.cruisersWrecked,
      lastKnown: [this.lastKnownX, this.lastKnownY, this.lastKnownZ],
      time: this.simTime,
      hitFlash: this.body.hitFlash,
      outcomeTimer: this.outcomeTimer,
    }
  }

  /** Map data (metres) for `drawPoliceMapLayer`. */
  mapSnapshot(): PoliceMapSnapshot {
    const showCones = this.stars > 0 && (this.phase === 'wanted' || this.phase === 'evading' || this.phase === 'searching')
    const sightM = (SIGHT_RANGE_CELLS[this.stars] * (this.vehicleSwappedUnseen ? SWAP_VEHICLE_SIGHT_MULT : 1)) / CELLS_PER_M
    const units: PoliceMapUnit[] = []
    for (const c of this.cruisers) {
      if (c.state === 'wrecked') continue
      if (c.state === 'standing_down' && !this.world.streetCruisers) continue
      units.push({
        kind: 'cruiser',
        x: c.x / CELLS_PER_M,
        z: c.z / CELLS_PER_M,
        yaw: streetHeadingToYaw(c.heading),
        rangeM: showCones ? sightM : 0,
        fov: 1.15,
        alert: showCones && c.seesPlayer,
      })
    }
    for (const o of this.officers) {
      if (o.state === 'down') continue
      units.push({
        kind: 'officer',
        x: o.x / CELLS_PER_M,
        z: o.z / CELLS_PER_M,
        yaw: o.yaw,
        rangeM: showCones ? sightM * 0.65 : 0,
        fov: 1.35,
        alert: showCones && o.seesPlayer,
      })
    }
    return {
      phase: this.phase,
      stars: this.stars,
      time: this.simTime,
      units,
      searchCenter: this.phase === 'searching' ? [this.lastKnownX / CELLS_PER_M, this.lastKnownZ / CELLS_PER_M] : null,
      searchRadiusM: this.phase === 'searching' ? 35 + this.stars * 12 : 0,
    }
  }

  // ── Internal Logic ─────────────────────────────────────────────────────────────────────────────────────────────

  private anyPoliceNear(x: number, _y: number, z: number, range: number): boolean {
    const r2 = range * range
    for (const c of this.cruisers) {
      if (c.state === 'wrecked' || c.state === 'standing_down') continue
      const dx = c.x - x, dz = c.z - z
      if (dx * dx + dz * dz <= r2) return true
    }
    for (const o of this.officers) {
      if (o.state === 'down') continue
      const dx = o.x - x, dz = o.z - z
      if (dx * dx + dz * dz <= r2) return true
    }
    return false
  }

  private applyCrime(report: CrimeReport): void {
    const prevStars = this.stars
    const add = CRIME_HEAT[report.kind] * (report.scale ?? 1)
    const minStars = CRIME_MIN_STARS[report.kind]

    this.heat = Math.min(MAX_STARS + 0.99, Math.max(this.heat + add, minStars))
    this.stars = Math.min(MAX_STARS, Math.floor(this.heat))

    if (report.kind === 'assault_police' || report.kind === 'officer_down' || report.kind === 'cruiser_wrecked' || this.stars >= 2) {
      this.lethalForce = true
    }

    if (this.stars > 0) {
      this.lastKnownX = report.at[0]
      this.lastKnownY = report.at[1]
      this.lastKnownZ = report.at[2]
      this.evadeTimer = 0
      this.cooldownTimer = 0
      this.vehicleSwappedUnseen = false
      this.setPhase('wanted')
      if (this.simTime - this.lastRadioAt >= 8) {
        this.lastRadioAt = this.simTime
        this.events.push({ type: 'radio_chatter', at: report.at })
      }
    }

    if (this.stars !== prevStars) {
      this.events.push({ type: 'stars_changed', stars: this.stars, prev: prevStars })
    }
  }

  private setPhase(next: WantedPhase): void {
    if (next === this.phase) return
    const prev = this.phase
    this.phase = next
    this.events.push({ type: 'phase_changed', phase: next, prev })
  }

  private enterBusted(player: OutcomeOrigin): void {
    if (this.phase === 'busted') return
    this.outcomeOrigin = { x: player.x, z: player.z }
    this.setPhase('busted')
    this.outcomeTimer = 0
    this.bustTimer = 0
    this.fixerTimer = 0
    // Halt officers from firing during outcome banner.
    for (const o of this.officers) {
      if (o.state !== 'down') { o.state = 'searching'; o.speed = 0 }
    }
  }

  private clearWanted(reason: ClearReason): void {
    const prevStars = this.stars
    const prevPhase = this.phase
    this.heat = 0
    this.stars = 0
    this.seen = false
    this.lethalForce = false
    this.evadeTimer = 0
    this.cooldownTimer = 0
    this.bustTimer = 0
    this.outcomeTimer = 0
    this.fixerTimer = 0
    this.vehicleSwappedUnseen = false
    this.layingLowIndoors = false
    this.pendingWitnesses.length = 0
    this.phase = 'clear'

    // Stand down cruisers (turn off sirens, release macro routing) and clear officers on hard outcomes/respray.
    const immediateRemove = reason === 'busted' || reason === 'wasted' || reason === 'reset'
    this.clearAllUnits(immediateRemove)

    if (prevStars !== 0) this.events.push({ type: 'stars_changed', stars: 0, prev: prevStars })
    if (prevPhase !== 'clear') this.events.push({ type: 'phase_changed', phase: 'clear', prev: prevPhase })
    if (reason !== 'reset') this.events.push({ type: 'cleared', reason })
  }

  /** A falling scaffold only buys time against cars following through its lane.
   * Units on other roads and officers on foot keep their own sight lines. */
  breakPursuit(x: number, y: number, z: number, ax: number, az: number): number {
    let delayed = 0
    for (const c of this.cruisers) {
      if (c.state !== 'pursuing' && c.state !== 'searching') continue
      const dx = x - c.x, dz = z - c.z, behind = dx * ax + dz * az
      if (behind < -15 || behind > 350 || Math.abs(dx * az - dz * ax) > 85 || Math.abs(y - c.y) > 52) continue
      c.blockedUntil = this.simTime + 4
      c.replanAt = c.nextLosAt = c.blockedUntil
      c.seesPlayer = false
      c.stuckFor = 0
      this.world.guideCruiser(c.id, c.x, c.z, 0)
      delayed++
    }
    return delayed
  }

  /**
   * Notifies Police AI that a falling pursuit-breaker structure physically crushed or deflected
   * a pursuing cruiser (#1774). Crushed cruisers are wrecked immediately; deflected cruisers are
   * disrupted briefly before replanning around the debris.
   */
  onPursuitBreakerImpact(
    carId: number,
    at: readonly [number, number, number],
    kind: 'crushed' | 'deflected',
  ): boolean {
    const unit = this.cruisers.find((c) => c.id === carId)
    if (kind === 'crushed') {
      if (unit && unit.state === 'wrecked') return false
      if (unit) {
        unit.state = 'wrecked'
        unit.seesPlayer = false
        unit.blockedUntil = 0
        unit.stuckFor = 0
        this.world.setCruiserSiren(unit.id, false)
        this.world.guideCruiser(unit.id, unit.x, unit.z, 0)
      } else {
        this.world.setCruiserSiren(carId, false)
      }
      this.cruisersWrecked++
      this.events.push({ type: 'cruiser_takedown', cruiserId: carId, kind: 'crushed', at })
      return true
    }
    if (!unit || unit.state === 'wrecked' || unit.state === 'standing_down') return false
    unit.blockedUntil = Math.max(unit.blockedUntil ?? 0, this.simTime + CRUISER_DEFLECT_DELAY_S)
    unit.replanAt = unit.blockedUntil
    unit.nextLosAt = unit.blockedUntil
    unit.seesPlayer = false
    unit.stuckFor = 0
    // Slow the deflected cruiser cleanly in-lane without halting it permanently; pursuit replan or
    // patrolling sync restores normal speed once `blockedUntil` elapses.
    this.world.guideCruiser(unit.id, unit.x, unit.z, unit.state === 'patrolling' ? 35 : 0)
    this.events.push({ type: 'cruiser_takedown', cruiserId: carId, kind: 'deflected', at })
    return true
  }

  /**
   * Registers a newly settled `BMD2` rubble roadblock so pursuing cruisers immediately replan
   * around the obstruction instead of piling into it or gridlocking (#1774).
   */
  onRubbleRoadblock(x: number, y: number, z: number, radiusCells: number, source = ''): number {
    const r = Math.max(16, Math.min(120, radiusCells))
    const existing = this.roadblocks.find((rb) => Math.hypot(rb.x - x, rb.z - z) < Math.max(28, r) && Math.abs(rb.y - y) < 40)
    if (existing) {
      existing.expiresAt = Math.max(existing.expiresAt, this.simTime + RUBBLE_ROADBLOCK_TTL_S)
      if (existing.source !== source) existing.source = ''
    } else {
      if (this.roadblocks.length >= MAX_RUBBLE_ROADBLOCKS) {
        const evicted = this.roadblocks.shift()
        if (evicted && evicted.handle >= 0) this.world.onRoadblockExpired?.(evicted.handle)
      }
      const rawHandle = this.world.onRoadblock?.(x, y, z, r)
      const handle = typeof rawHandle === 'number' && Number.isInteger(rawHandle) && rawHandle >= 0 ? rawHandle : -1
      this.roadblocks.push({ x, y, z, radiusCells: r, expiresAt: this.simTime + RUBBLE_ROADBLOCK_TTL_S, handle, source })
      this.events.push({ type: 'rubble_roadblock', at: [x, y, z], radiusCells: r })
    }

    let rerouted = 0
    for (const c of this.cruisers) {
      if (c.state !== 'pursuing' && c.state !== 'searching') continue
      if (Math.abs(c.y - y) > 55) continue
      const nearBlock = Math.hypot(c.x - x, c.z - z) <= r + 360
      const crossesBlock = distPointToSegXZ(x, z, c.x, c.z, c.targetX, c.targetZ) <= r + 40
      if (!nearBlock && !crossesBlock) continue
      // Force immediate macro/waypoint replan around the newly settled rubble roadblock.
      if (this.simTime >= (c.blockedUntil ?? 0)) {
        c.replanAt = this.simTime
        rerouted++
      }
    }
    return rerouted
  }

  /** What `source` told of has moved off the road: nobody routes round the place any more. */
  liftRoadblock(source: string): void {
    const i = source ? this.roadblocks.findIndex((rb) => rb.source === source) : -1
    if (i < 0) return
    const [gone] = this.roadblocks.splice(i, 1)
    if (gone.handle >= 0) this.world.onRoadblockExpired?.(gone.handle)
  }

  private clearAllRoadblocks(): void {
    for (let i = 0; i < this.roadblocks.length; i++) {
      const rb = this.roadblocks[i]
      if (rb.handle >= 0) this.world.onRoadblockExpired?.(rb.handle)
    }
    this.roadblocks.length = 0
  }

  private clearAllUnits(removeCruisers: boolean): void {
    const keepPatrolling = !removeCruisers && Boolean(this.world.streetCruisers)
    for (const c of this.cruisers) {
      this.world.setCruiserSiren(c.id, false)
      c.seesPlayer = false
      c.deployed = false
      c.stuckFor = 0
      c.blockedUntil = c.nextLosAt = 0
      if (removeCruisers) {
        this.world.removeCruiser(c.id)
      } else {
        c.state = keepPatrolling && c.state !== 'wrecked' ? 'patrolling' : 'standing_down'
        if (keepPatrolling) c.ambient = true
        this.world.guideCruiser(c.id, c.x, c.z, null)
      }
    }
    if (removeCruisers) this.cruisers.length = 0
    this.officers.length = 0
  }

  private stepStandDown(dt: number): void {
    // Drop standing-down cruisers once they drift away or after cleanup (patrolling cruisers are synced by `syncPatrollingCruisers`).
    for (let i = this.cruisers.length - 1; i >= 0; i--) {
      const c = this.cruisers[i]
      if (c.state === 'patrolling') continue
      if (!this.world.whereCruiser(c.id, this.poseBuf)) {
        this.cruisers.splice(i, 1)
      } else if (c.state === 'standing_down' || c.state === 'wrecked') {
        if (this.world.streetCruisers && c.state === 'standing_down') {
          c.state = 'patrolling'
          c.ambient = true
          c.stuckFor = 0
        } else {
          // Keep in street traffic calmly, stop tracking after a moment.
          c.stuckFor += dt
          if (c.stuckFor > 6) this.cruisers.splice(i, 1)
        }
      }
    }
    for (let i = this.officers.length - 1; i >= 0; i--) {
      this.officers[i].downAge += dt
      if (this.officers[i].downAge > 8) this.officers.splice(i, 1)
    }
  }

  /** Syncs all live ambient police cruisers on the street while `phase === 'clear'` so they witness crimes and appear on the minimap. */
  private syncPatrollingCruisers(player: PlayerContext): void {
    if (!this.world.streetCruisers) return
    const live = this.world.streetCruisers(player.x, player.z, CRUISER_RECYCLE_DIST)
    const liveById = this.liveByIdScratch
    liveById.clear()
    for (let i = 0; i < live.length; i++) liveById.set(live[i].id, live[i])

    for (let i = this.cruisers.length - 1; i >= 0; i--) {
      const c = this.cruisers[i]
      const sc = liveById.get(c.id)
      if (!sc) {
        this.cruisers.splice(i, 1)
        continue
      }
      liveById.delete(c.id)
      c.x = sc.x
      c.y = sc.y
      c.z = sc.z
      c.heading = sc.heading
      c.speed = sc.speed
      c.seesPlayer = false
      if (c.state !== 'wrecked') {
        c.state = 'patrolling'
        c.ambient = true
        if (c.blockedUntil && this.simTime >= c.blockedUntil) {
          c.blockedUntil = 0
          this.world.guideCruiser(c.id, c.x, c.z, null)
        }
      }
    }

    for (const sc of liveById.values()) {
      this.cruisers.push({
        id: sc.id,
        state: 'patrolling',
        ambient: true,
        x: sc.x,
        y: sc.y,
        z: sc.z,
        heading: sc.heading,
        speed: sc.speed,
        seesPlayer: false,
        nextLosAt: this.simTime + (this.losPhaseCursor++ % 5) * (LOS_REFRESH_INTERVAL_S / 5),
        deployed: false,
        targetX: sc.x,
        targetZ: sc.z,
        replanAt: 0,
        lastMoveX: sc.x,
        lastMoveZ: sc.z,
        stuckFor: 0,
      })
    }
    liveById.clear()
  }

  private syncCruisers(dt: number, player: PlayerContext): void {
    for (let i = this.cruisers.length - 1; i >= 0; i--) {
      const c = this.cruisers[i]
      if (!this.world.whereCruiser(c.id, this.poseBuf)) {
        this.cruisers.splice(i, 1)
        continue
      }
      c.x = this.poseBuf[0]
      c.y = this.poseBuf[1]
      c.z = this.poseBuf[2]
      c.heading = this.poseBuf[3]
      c.speed = this.poseBuf[4]

      if (c.state === 'patrolling' || c.state === 'standing_down') {
        c.state = this.phase === 'searching' ? 'searching' : 'pursuing'
        c.deployed = false
        c.replanAt = 0
        c.stuckFor = 0
        c.lastMoveX = c.x
        c.lastMoveZ = c.z
        this.world.setCruiserSiren(c.id, true)
      }

      const d = Math.hypot(c.x - player.x, c.z - player.z)
      if (c.state === 'wrecked') {
        if (d > 1400) {
          this.world.removeCruiser(c.id)
          this.cruisers.splice(i, 1)
        }
        continue
      }

      // Recycle cruisers that fell far behind or got wedged out of sight.
      const moved = Math.hypot(c.x - c.lastMoveX, c.z - c.lastMoveZ)
      if (moved > 25 || c.state === 'stopped' || this.simTime < (c.blockedUntil ?? 0)) {
        c.lastMoveX = c.x
        c.lastMoveZ = c.z
        c.stuckFor = 0
      } else {
        c.stuckFor += dt
        // Trigger an early reroute if a cruiser stalls near a rubble roadblock before recycling (#1774).
        if (c.stuckFor > 2.2 && this.roadblocks.length > 0 && this.simTime >= c.replanAt - 0.5) {
          c.replanAt = this.simTime
        }
      }

      if (d > CRUISER_RECYCLE_DIST || (c.stuckFor > CRUISER_STUCK_SECONDS && d > 550 && !c.seesPlayer)) {
        this.world.removeCruiser(c.id)
        this.cruisers.splice(i, 1)
      }
    }

    // Adopt any ambient street police interceptors that are not yet tracked so every police car on the street joins the pursuit.
    if (this.world.streetCruisers) {
      const tracked = this.trackedIdsScratch
      tracked.clear()
      for (let i = 0; i < this.cruisers.length; i++) tracked.add(this.cruisers[i].id)
      const liveStreet = this.world.streetCruisers(player.x, player.z, CRUISER_RECYCLE_DIST)
      for (let i = 0; i < liveStreet.length; i++) {
        const sc = liveStreet[i]
        if (tracked.has(sc.id)) continue
        tracked.add(sc.id)
        this.world.setCruiserSiren(sc.id, true)
        this.cruisers.push({
          id: sc.id,
          state: this.phase === 'searching' ? 'searching' : 'pursuing',
          ambient: true,
          x: sc.x,
          y: sc.y,
          z: sc.z,
          heading: sc.heading,
          speed: sc.speed,
          seesPlayer: false,
          nextLosAt: this.simTime + (this.losPhaseCursor++ % 5) * (LOS_REFRESH_INTERVAL_S / 5),
          deployed: false,
          targetX: this.lastKnownX,
          targetZ: this.lastKnownZ,
          replanAt: 0,
          lastMoveX: sc.x,
          lastMoveZ: sc.z,
          stuckFor: 0,
        })
      }
      tracked.clear()
    }
  }

  private spawnReinforcements(player: PlayerContext): void {
    const wantedCount = CRUISERS_FOR_STARS[this.stars]
    let live = 0
    for (let i = 0; i < this.cruisers.length; i++) {
      const st = this.cruisers[i].state
      if (st !== 'wrecked' && st !== 'standing_down' && st !== 'patrolling') live++
    }
    if (live >= wantedCount) return
    // Pace spawns so cruisers arrive smoothly rather than all on one frame.
    if (this.simTime - this.lastSpawnAt < 1.1 && live > 0) return

    // Pick a spawn ring 85–150 m behind or flanking the player's camera heading so cruisers never pop in dead ahead.
    const idx = this.spawnOffsetCursor++ % 4
    const baseAngle = Math.atan2(-Math.cos(player.yaw), Math.sin(player.yaw)) // street heading angle
    const offsets = [Math.PI, Math.PI * 0.72, -Math.PI * 0.72, Math.PI * 0.88]
    const angle = baseAngle + offsets[idx] + (this.rand() - 0.5) * 0.35
    const dist = 850 + this.rand() * 650
    const sx = player.x + Math.cos(angle) * dist
    const sz = player.z + Math.sin(angle) * dist

    const spawned = this.world.spawnCruiser(sx, sz, angle + Math.PI)
    if (!spawned) return
    this.lastSpawnAt = this.simTime
    this.cruisers.push({
      id: spawned.id,
      state: this.phase === 'searching' ? 'searching' : 'pursuing',
      x: spawned.x,
      y: spawned.y,
      z: spawned.z,
      heading: spawned.heading,
      speed: 0,
      seesPlayer: false,
      nextLosAt: this.simTime + (this.losPhaseCursor++ % 5) * (LOS_REFRESH_INTERVAL_S / 5),
      deployed: false,
      targetX: this.lastKnownX,
      targetZ: this.lastKnownZ,
      replanAt: 0,
      lastMoveX: spawned.x,
      lastMoveZ: spawned.z,
      stuckFor: 0,
    })
  }

  private guideCruisersAndDisembark(player: PlayerContext): void {
    const targetSpeed = CRUISER_SPEED_CELLS[this.stars]
    const maxOfficers = OFFICERS_FOR_STARS[this.stars]
    let activeOfficers = 0
    for (let i = 0; i < this.officers.length; i++) if (this.officers[i].state !== 'down') activeOfficers++

    for (let i = 0; i < this.cruisers.length; i++) {
      const c = this.cruisers[i]
      if (c.state === 'wrecked' || c.state === 'standing_down' || c.state === 'patrolling') continue

      if (this.simTime < (c.blockedUntil ?? 0)) continue
      const distToPlayer = Math.hypot(c.x - player.x, c.z - player.z)
      const shouldStopForFoot =
        this.phase === 'wanted' &&
        !player.indoors &&
        ((!player.driving && distToPlayer <= DISEMBARK_FOOT_CELLS) ||
          (player.driving && player.speed <= DISEMBARK_CAR_SPEED && distToPlayer <= DISEMBARK_CAR_CELLS))

      if (shouldStopForFoot) {
        c.state = 'stopped'
        this.world.guideCruiser(c.id, c.x, c.z, 0)
        if (!c.deployed && activeOfficers < maxOfficers) {
          c.deployed = true
          const toSpawn = Math.min(2, maxOfficers - activeOfficers)
          for (let k = 0; k < toSpawn; k++) {
            this.spawnOfficerFromCruiser(c, k === 0 ? -1 : 1, player)
            activeOfficers++
          }
        }
        continue
      }

      // If player fled away from a stopped cruiser, resume chase!
      if (c.state === 'stopped' && distToPlayer > DISEMBARK_FOOT_CELLS + 140) {
        c.state = this.phase === 'searching' ? 'searching' : 'pursuing'
        c.deployed = false
      }

      if (this.simTime < c.replanAt) continue
      c.replanAt = this.simTime + 0.9

      // Compute tactical target: intercept lead when chasing, perimeter ring when searching.
      let tx = this.lastKnownX
      let tz = this.lastKnownZ
      if (this.phase === 'searching') {
        c.state = 'searching'
        const ringAngle = (i * Math.PI * 2) / Math.max(1, this.cruisers.length) + this.simTime * 0.08
        const ringR = 260 + this.stars * 75
        tx = this.lastKnownX + Math.cos(ringAngle) * ringR
        tz = this.lastKnownZ + Math.sin(ringAngle) * ringR
      } else {
        c.state = 'pursuing'
        // Lead along player's movement for front/flank cruisers.
        const lead = i === 0 ? 0 : (i % 2 === 1 ? 180 : 280)
        const flank = i === 0 ? 0 : (i % 2 === 1 ? 90 : -90)
        const fx = Math.sin(player.yaw), fz = -Math.cos(player.yaw)
        const rx = Math.cos(player.yaw), rz = Math.sin(player.yaw)
        tx = this.lastKnownX + fx * lead + rx * flank
        tz = this.lastKnownZ + fz * lead + rz * flank
      }

      // If the cruiser's direct pursuit chord crosses a settled rubble roadblock, steer toward a
      // clear flanking waypoint around the block so units fan around debris without gridlocking (#1774).
      for (let ri = 0; ri < this.roadblocks.length; ri++) {
        const rb = this.roadblocks[ri]
        if (Math.abs(c.y - rb.y) > 55) continue
        const clearance = rb.radiusCells + 28
        if (distPointToSegXZ(rb.x, rb.z, c.x, c.z, tx, tz) < clearance) {
          const dx = tx - c.x, dz = tz - c.z
          const len = Math.hypot(dx, dz) || 1
          const perpX = -dz / len, perpZ = dx / len
          const side = i % 2 === 0 ? 1 : -1
          const offset = rb.radiusCells + 75
          tx = rb.x + perpX * side * offset
          tz = rb.z + perpZ * side * offset
          break
        }
      }

      c.targetX = tx
      c.targetZ = tz
      const pace = this.phase === 'searching' ? Math.min(165, targetSpeed * 0.65) : targetSpeed
      this.world.guideCruiser(c.id, tx, tz, pace)
    }
  }

  private spawnOfficerFromCruiser(c: CruiserUnit, side: number, player: PlayerContext): void {
    const role: OfficerRole =
      this.stars >= 4 ? 'swat' : this.stars >= 3 && this.rand() < 0.45 ? 'rifle' : 'patrol'
    const rx = -Math.sin(c.heading), rz = Math.cos(c.heading)
    const ox = c.x + rx * side * 18
    const oz = c.z + rz * side * 18
    const oy = this.world.groundAt(ox, oz)
    const maxHp = role === 'swat' ? 130 : 70
    const barks = role === 'swat' ? SWAT_BARKS : PATROL_BARKS
    const bark = barks[Math.floor(this.rand() * barks.length)]
    this.officers.push({
      seed: this.nextOfficerSeed++,
      role,
      state: 'advancing',
      cruiserId: c.id,
      x: ox,
      y: oy,
      z: oz,
      yaw: Math.atan2(player.x - ox, -(player.z - oz)),
      speed: 0,
      stride: 0,
      hp: maxHp,
      maxHp,
      seesPlayer: true,
      nextLosAt: this.simTime + (this.losPhaseCursor++ % 5) * (LOS_REFRESH_INTERVAL_S / 5),
      burstLeft: role === 'patrol' ? 2 : 3,
      fireCooldown: 0.45 + this.rand() * 0.35,
      lastFiredAt: -10,
      strafeDir: side,
      strafeTimer: 1.8 + this.rand() * 1.4,
      goalX: this.lastKnownX + side * 60,
      goalZ: this.lastKnownZ + (this.rand() - 0.5) * 60,
      bark,
      barkUntil: this.simTime + 3.2,
      armed: true,
      weaponTool: role === 'patrol' ? 'pistol' : 'rifle',
      handR: new Float64Array(12),
      incapacitated: false,
      downAge: 0,
    })
  }

  private stepOfficers(dt: number, player: PlayerContext, playerEye: readonly [number, number, number]): void {
    for (let i = this.officers.length - 1; i >= 0; i--) {
      const o = this.officers[i]
      if (o.state === 'down' || o.hp <= 0) {
        o.state = 'down'
        o.armed = false
        o.incapacitated = true
        o.handR?.fill(0)
        o.downAge += dt
        if (o.downAge > 18) this.officers.splice(i, 1)
        continue
      }
      const incapacitated = Boolean(this.world.isOfficerIncapacitated?.(o.seed))
      o.incapacitated = incapacitated
      if (incapacitated) {
        o.speed = 0
        o.fireCooldown = Math.max(o.fireCooldown, 0.25)
        o.handR?.fill(0)
        continue
      }

      const distToPlayer = Math.hypot(player.x - o.x, player.z - o.z)
      if (distToPlayer > OFFICER_RETIRE_DIST) {
        this.officers.splice(i, 1)
        continue
      }

      // Target to face & move toward: live player when seen, lastKnown search goal when searching.
      const tx = o.seesPlayer ? player.x : o.goalX
      const tz = o.seesPlayer ? player.z : o.goalZ
      const dx = tx - o.x
      const dz = tz - o.z
      const dist = Math.hypot(dx, dz) || 1
      const dirX = dx / dist
      const dirZ = dz / dist

      // Smooth yaw toward target.
      const wantYaw = Math.atan2(dirX, -dirZ)
      let dYaw = (wantYaw - o.yaw) % (Math.PI * 2)
      if (dYaw > Math.PI) dYaw -= Math.PI * 2
      if (dYaw < -Math.PI) dYaw += Math.PI * 2
      o.yaw += dYaw * Math.min(1, dt * 10)

      // Movement & tactical positioning.
      let vx = 0, vz = 0
      const hasWeapon = o.armed !== false && Boolean(o.weaponTool ?? (o.role === 'patrol' ? 'pistol' : 'rifle'))
      const canShoot = (this.lethalForce || this.stars >= 2) && hasWeapon && !o.incapacitated && o.seesPlayer && distToPlayer <= OFFICER_FIRE_RANGE && !player.indoors

      if (!o.seesPlayer) {
        o.state = 'searching'
        if (dist > 25) {
          vx = dirX * (OFFICER_RUN_SPEED * 0.72)
          vz = dirZ * (OFFICER_RUN_SPEED * 0.72)
        } else {
          // Pick a fresh perimeter search offset around lastKnown.
          const a = this.rand() * Math.PI * 2
          const r = 80 + this.rand() * 140
          o.goalX = this.lastKnownX + Math.cos(a) * r
          o.goalZ = this.lastKnownZ + Math.sin(a) * r
        }
      } else if (!canShoot || distToPlayer > OFFICER_COMBAT_MAX) {
        o.state = 'advancing'
        // Close distance (at 1★ non-lethal, advance close enough to arrest!).
        const stopAt = this.lethalForce || this.stars >= 2 ? OFFICER_COMBAT_MAX * 0.85 : 55
        if (distToPlayer > stopAt) {
          vx = dirX * OFFICER_RUN_SPEED
          vz = dirZ * OFFICER_RUN_SPEED
        }
      } else {
        o.state = 'firing'
        // Tactical strafe or backpedal slightly if player rushes too close.
        o.strafeTimer -= dt
        if (o.strafeTimer <= 0) {
          o.strafeDir = -o.strafeDir
          o.strafeTimer = 1.6 + this.rand() * 1.8
        }
        if (distToPlayer < OFFICER_COMBAT_MIN) {
          vx = -dirX * OFFICER_STRAFE_SPEED + -dirZ * o.strafeDir * OFFICER_STRAFE_SPEED * 0.6
          vz = -dirZ * OFFICER_STRAFE_SPEED + dirX * o.strafeDir * OFFICER_STRAFE_SPEED * 0.6
        } else {
          // Strafe gently between bursts, plant feet while firing.
          const sinceFire = this.simTime - o.lastFiredAt
          if (sinceFire > 0.35) {
            vx = -dirZ * o.strafeDir * OFFICER_STRAFE_SPEED * 0.7
            vz = dirX * o.strafeDir * OFFICER_STRAFE_SPEED * 0.7
          }
        }
      }

      // Simple soft separation between officers so they never stack on one spot.
      for (const other of this.officers) {
        if (other === o || other.state === 'down') continue
        const sx = o.x - other.x, sz = o.z - other.z
        const sd = Math.hypot(sx, sz)
        if (sd > 0.01 && sd < 18) {
          const push = ((18 - sd) / 18) * 24
          vx += (sx / sd) * push
          vz += (sz / sd) * push
        }
      }

      o.x += vx * dt
      o.z += vz * dt
      o.y = this.world.groundAt(o.x, o.z)
      o.speed = Math.hypot(vx, vz)
      o.stride += o.speed * dt

      // Shootout firing loop (strictly gated on LOS and lethalForce / 2★+).
      if (canShoot) {
        o.fireCooldown -= dt
        if (o.fireCooldown <= 0) {
          this.fireOfficerShot(o, player, playerEye, distToPlayer)
          if (this.body.health === 0) return
        }
      }
    }
  }

  private fireOfficerShot(
    o: OfficerUnit,
    player: PlayerContext,
    playerEye: readonly [number, number, number],
    distCells: number,
  ): void {
    // Hard guard: downed, dead, ragdolled/incapacitated, or unarmed NPCs must never fire or spawn bullets (#1178).
    const weaponTool = o.weaponTool ?? (o.role === 'patrol' ? 'pistol' : 'rifle')
    if (o.state === 'down' || o.hp <= 0 || o.incapacitated || o.armed === false || !weaponTool) return
    const localMuzzle = WEAPON_MESHES[OFFICER_WEAPON[weaponTool]].muzzle
    const h = o.handR
    const hasLiveHand =
      h &&
      h.length >= 12 &&
      h[0] * h[0] + h[1] * h[1] + h[2] * h[2] > 0.25 &&
      Math.hypot(h[9] - o.x, h[11] - o.z) < 25 &&
      h[10] >= o.y - 2 &&
      h[10] <= o.y + 25
    const muzzle: [number, number, number] = hasLiveHand
      ? [
          h[9] + h[0] * localMuzzle[0] + h[3] * localMuzzle[1] + h[6] * localMuzzle[2],
          h[10] + h[1] * localMuzzle[0] + h[4] * localMuzzle[1] + h[7] * localMuzzle[2],
          h[11] + h[2] * localMuzzle[0] + h[5] * localMuzzle[1] + h[8] * localMuzzle[2],
        ]
      : [
          o.x + Math.sin(o.yaw) * Math.max(3.5, -localMuzzle[1] * 0.7) + Math.cos(o.yaw) * 1.6,
          o.y + 13.5,
          o.z - Math.cos(o.yaw) * Math.max(3.5, -localMuzzle[1] * 0.7) + Math.sin(o.yaw) * 1.6,
        ]
    const targetCenter: [number, number, number] = [player.x, playerEye[1] - 2.5, player.z]

    // Accuracy scales with officer role, distance, and player speed (moving fast makes you harder to hit!).
    const baseAcc = o.role === 'swat' ? 0.56 : o.role === 'rifle' ? 0.44 : 0.34
    const distFactor = clamp(1 - distCells / (OFFICER_FIRE_RANGE * 1.15), 0.25, 1)
    const speedPenalty = clamp(1 - player.speed / 260, 0.28, 1)
    const hitChance = baseAcc * distFactor * speedPenalty
    const hitPlayer = this.rand() < hitChance

    let to: [number, number, number]
    if (hitPlayer) {
      to = targetCenter
    } else {
      // Near miss around the player so tracers & bullet cracks feel visceral.
      const missSpread = 12 + distCells * 0.04
      to = [
        targetCenter[0] + (this.rand() - 0.5) * 2 * missSpread,
        Math.max(player.y + 2, targetCenter[1] + (this.rand() - 0.5) * missSpread),
        targetCenter[2] + (this.rand() - 0.5) * 2 * missSpread,
      ]
    }

    const baseDamage = o.role === 'swat' ? 11 : o.role === 'rifle' ? 9 : 7
    const damage = hitPlayer ? Math.max(1, Math.round(baseDamage * (player.driving ? VEHICLE_DAMAGE_MULT : 1))) : 0

    o.lastFiredAt = this.simTime
    o.burstLeft--
    if (o.burstLeft <= 0) {
      o.burstLeft = o.role === 'patrol' ? 2 + Math.floor(this.rand() * 2) : 3 + Math.floor(this.rand() * 2)
      o.fireCooldown = o.role === 'swat' ? 1.0 + this.rand() * 0.5 : 1.3 + this.rand() * 0.7
    } else {
      o.fireCooldown = o.role === 'patrol' ? 0.32 : 0.16
    }

    this.events.push({
      type: 'officer_shot',
      shot: {
        officerSeed: o.seed,
        role: o.role,
        from: muzzle,
        to,
        hitPlayer,
        damage,
        inVehicle: player.driving,
      },
    })

    if (damage > 0) this.body.damage({ kind: 'police', amount: damage }, player)
  }
}
