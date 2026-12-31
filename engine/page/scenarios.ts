// Named, deterministic downtown SF memory & QA scenario presets + state capture/restore (#255).
//
// Designed with zero external runtime imports so it runs both inside the browser page
// (`engine/page/main.ts`, activated via `?scenario=<name>[&seed=N]` or `globalThis.engine.scenarios`)
// and when injected by `engine/test/scenarios.mjs` onto an existing static SF build.
//
// All scenarios are placed in downtown San Francisco among tall towers (Financial District,
// Transamerica Pyramid, Salesforce Tower, SoMa high-rises, Market St, Embarcadero Center)
// because tall buildings maximize active sectors, far-model detail, and tall collapses.

export type ScenarioName =
  | 'pileup-intersection'
  | 'blasted-block'
  | 'rush-hour-rain-night'
  | 'freeway-chain'
  | 'settings-mid-chaos'
  | 'streaming-dash'
  | 'tower-collapse'
  | 'night-police-chase'

export interface ScenarioSpec {
  readonly name: ScenarioName
  readonly title: string
  readonly location: string
  readonly summary: string
  readonly anchor: readonly [number, number]
  readonly hour: number
  readonly rain: number
  readonly fog: number
}

export const SCENARIO_SPECS: readonly ScenarioSpec[] = [
  {
    name: 'pileup-intersection',
    title: 'Pile-up Intersection',
    location: 'Market St & Montgomery St (Financial District)',
    summary: 'Downtown intersection ringed by towers: 10 crashed/dented cars in a heap (2 burning), player in a fast coupe 150 m SW on Market St aimed at it.',
    anchor: [52705.7, 67382.4],
    hour: 15.2,
    rain: 0,
    fog: 0,
  },
  {
    name: 'blasted-block',
    title: 'Blasted Block',
    location: 'California St at Sansome St & Battery St (Financial District / Embarcadero Center)',
    summary: 'High-rise canyon with 5 towers already rocketed high and low, triggering tall collapses, far-collapse slabs, debris, and live fire.',
    anchor: [52720.6, 66960.6],
    hour: 16.0,
    rain: 0,
    fog: 0,
  },
  {
    name: 'rush-hour-rain-night',
    title: 'Rush Hour Rain Night',
    location: 'Market St from 3rd St through Montgomery & Fremont (Financial District / SoMa)',
    summary: 'Dense downtown traffic ringed by lit towers in night rain and mist, player coupe launched at 140 km/h.',
    anchor: [52539.4, 67549.9],
    hour: 22.5,
    rain: 0.85,
    fog: 0.35,
  },
  {
    name: 'freeway-chain',
    title: 'Freeway Chain',
    location: 'I-80 Elevated Viaduct (SoMa approach to the Bay Bridge)',
    summary: 'Elevated downtown freeway with a line of 8 cars ahead below Salesforce Tower & SoMa high-rises, player coupe at top speed.',
    anchor: [52840.0, 68536.0],
    hour: 16.8,
    rain: 0,
    fog: 0.08,
  },
  {
    name: 'settings-mid-chaos',
    title: 'Settings Mid-Chaos',
    location: 'Market St & Montgomery St (Financial District)',
    summary: 'Pile-up intersection state with live blast, debris and fire among downtown towers ready for Settings/graphics/scale churn.',
    anchor: [52705.7, 67382.4],
    hour: 15.2,
    rain: 0,
    fog: 0,
  },
  {
    name: 'streaming-dash',
    title: 'Streaming Dash',
    location: 'Western Addition -> Civic Center -> Market St -> Financial District -> Embarcadero -> North Beach',
    summary: 'Starts west of downtown and drives flat out straight through Civic Center, Market St, Financial District towers, Embarcadero and North Beach.',
    anchor: [50250.0, 68100.0],
    hour: 14.5,
    rain: 0,
    fog: 0.1,
  },
  {
    name: 'tower-collapse',
    title: 'Tower Collapse',
    location: 'Mission St & 1st St -> Mission & Fremont -> California & Sansome (Salesforce Tower, Millennium Tower, Embarcadero / FiDi towers)',
    summary: 'On Mission St facing Salesforce Tower in a fast coupe; rockets the base of 3 downtown skyscrapers in turn while driving between them.',
    anchor: [530404.0, 674024.0],
    hour: 15.6,
    rain: 0,
    fog: 0.05,
  },
  {
    name: 'night-police-chase',
    title: 'Night Police Chase',
    location: 'Market St from 3rd St east through Montgomery & Embarcadero',
    summary: 'Dense downtown night lighting with Polygon hero car summon, 4 traffic cars ahead on Market St, and 4-star police pursuit at speed.',
    anchor: [52539.4, 67549.9],
    hour: 21.5,
    rain: 0,
    fog: 0.15,
  },
] as const

export const SCENARIO_NAMES: readonly ScenarioName[] = SCENARIO_SPECS.map((s) => s.name)

export interface ScenarioImpact {
  hitOffset: [number, number, number]
  normal: [number, number, number]
  speed: number
  push: number
}

export interface ScenarioVehicleState {
  role: 'player' | 'heap' | 'burning' | 'traffic' | 'line'
  at: [number, number, number]
  rot: [number, number, number, number]
  vel?: [number, number, number]
  impacts: ScenarioImpact[]
  burning: boolean
  hoodDamage: number
  mounted: boolean
}

export interface ScenarioEditState {
  op: 'strike' | 'ignite' | 'set' | 'place'
  at: [number, number, number]
  radius: number
  spark?: boolean
  kind?: number
}

export interface ScenarioTowerStop {
  name: string
  streetAt: [number, number]
  towerAt: [number, number]
}

export interface ScenarioState {
  version: 1
  scenario: ScenarioName | string
  location: string
  seed: number
  createdAt: string
  time: { hour: number; rain: number; fog: number }
  graphics: { preset: string | null; scale: number | null }
  pose: { x: number; y: number; z: number; yaw: number; pitch: number; mode: 'riding' | 'foot' | 'flying' }
  streetRng: number
  target: [number, number, number]
  heroCam?: { x: number; y: number; z: number; yaw: number; pitch: number }
  approach?: { dx: number; dz: number }
  towers?: ScenarioTowerStop[]
  edits: ScenarioEditState[]
  fires: { at: [number, number, number]; radius: number }[]
  vehicles: ScenarioVehicleState[]
}

export interface ScenarioSetupResult {
  ok: boolean
  name: ScenarioName
  location: string
  seed: number
  setupMs: number
  state: ScenarioState
  meta: Record<string, unknown>
}

/** Structural subset of `globalThis.engine` used by scenario setup and state restore. */
export interface ScenarioEngine {
  pose: { x: number; y: number; z: number; yaw: number; pitch: number }
  hour: number | null
  rain: number
  fog?: number
  scale?: number
  graphics?: { preset: string; resolution: { scale?: number; auto?: boolean } }
  me: { on: boolean; walk(on: boolean): void; feet?: { at: [number, number, number]; yaw: number } | null }
  map?: { open: boolean; toggle(open?: boolean): void }
  wand?: { held: boolean }
  hud?: { notice?(text: string, ms?: number): void }
  realmControls?: { fold?(closed: boolean): void }
  explore?: { state?: string; go?(): Promise<void> | void }
  world?: { stats?: { stale: number; ready: number } }
  ground(x: number, z: number): number
  feet(x: number, z: number): number
  kind(x: number, y: number, z: number): number
  bridgeY?(x: number, z: number, layer?: number): number
  pick(x?: number, y?: number): Promise<{ t: number; material: number } | null>
  pickTool(index: number): void
  strike(at: readonly [number, number, number], radius?: number, spark?: boolean): void
  replayEdit?(e: { op: string; at?: [number, number, number]; radius?: number; spark?: boolean; kind?: number }): void
  smoke?: {
    blast?(at: readonly [number, number, number], radius: number): void
    flame?(at: readonly [number, number, number], dt: number): void
  }
  fineCar(low: [number, number, number]): unknown
  carSummon?: {
    summon?(choice?: { model: string; color: string }): Promise<{ id: number; alive: boolean; motor: { front: number } } | null>
  }
  police?: {
    setWanted?(stars: number): void
    readonly stars?: number
    clear?(): void
  }
  alive: {
    things: Array<{ id: number; alive: boolean; name?: string; controls?: string; motor: { front: number } }>
    riding: { id: number; alive: boolean; motor: { front: number } } | null
    spawn(making: unknown): Promise<{ id: number; alive: boolean; motor: { front: number } }>
    place(thing: unknown, at: readonly [number, number, number], rot: readonly [number, number, number, number]): void
    kick(thing: unknown, speed: readonly [number, number, number]): void
    mount(thing: unknown | null): void
    vanish(thing: unknown): void
    where(thing: unknown): { at: [number, number, number]; rot: [number, number, number, number]; front: [number, number, number] } | null
    look(thing: unknown): { parts: unknown[] }
    damage(thing: unknown): { hoodDamage: number; impactCount: number; scuff: number } | null
    hit(thing: unknown, worldHit: readonly [number, number, number], worldNormal: readonly [number, number, number], speed: number, push?: number): void
  }
  street?: {
    ready?: boolean
    rng?: number
    warmAt?(x: number, z: number): void
    roads?(x: number, z: number, r: number): Array<{ key: string; lanes: number; flags: number; next: string[]; line: number[]; open: boolean | null }>
    cars?(x: number, z: number, r: number): Array<{ id: number; kind: string; x: number; y: number; z: number; heading: number }>
  }
}

export interface ScenariosApi {
  readonly names: readonly ScenarioName[]
  readonly specs: readonly ScenarioSpec[]
  setup(name: string, opts?: { seed?: number }): Promise<ScenarioSetupResult>
  capture(): ScenarioState | null
  restore(state: ScenarioState): Promise<{ ok: boolean; vehicles: number; edits: number; fires: number; restoreMs: number }>
  /** The step a running `setup` is on (or was on when it stopped): what a run that never finished was waiting for. */
  readonly stage: string
}

export function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 1
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

function qMul(
  a: readonly [number, number, number, number],
  b: readonly [number, number, number, number],
): [number, number, number, number] {
  return [
    a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
    a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ]
}

export function headingQuat(front: number, heading: number, pitch = 0, roll = 0): [number, number, number, number] {
  const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][front] ?? 0
  const qy: [number, number, number, number] = [0, Math.sin((own - heading) * 0.5), 0, Math.cos((own - heading) * 0.5)]
  if (pitch === 0 && roll === 0) return qy
  const qz: [number, number, number, number] = [0, 0, Math.sin(pitch * 0.5), Math.cos(pitch * 0.5)]
  const qx: [number, number, number, number] = [Math.sin(roll * 0.5), 0, 0, Math.cos(roll * 0.5)]
  return qMul(qy, qMul(qz, qx))
}

function isSolid(e: ScenarioEngine, cx: number, cy: number, cz: number): boolean {
  const k = e.kind(cx, cy, cz) & 15
  return k !== 0 && k !== 5
}

const BUILDING_MATERIALS = new Set([1, 2, 3, 4, 8, 9, 10, 11, 12, 14])

function isBuildingCell(e: ScenarioEngine, cx: number, cy: number, cz: number): boolean {
  return BUILDING_MATERIALS.has(e.kind(cx, cy, cz) & 15)
}

function streetSurfaceY(e: ScenarioEngine, cx: number, cz: number, preferBridge = false): number {
  const rx = Math.round(cx), rz = Math.round(cz)
  if (preferBridge) {
    if (typeof e.bridgeY === 'function') {
      for (const layer of [1, 2, 0]) {
        const by = e.bridgeY(rx, rz, layer)
        if (Number.isFinite(by) && by > -1_000_000) return Math.round(by)
      }
    }
    const f = e.feet(rx, rz)
    const g = Math.round(e.ground(rx / 10, rz / 10) * 10)
    if (Number.isFinite(f) && f > -25) return Math.round(f)
    return g
  }
  const g = Math.round(e.ground(rx / 10, rz / 10) * 10)
  const f = e.feet(rx, rz)
  if (Number.isFinite(f) && f > -25 && Math.abs(f - g) <= 22) return Math.round(f)
  return g
}

function yawLookingAt(fromX: number, fromZ: number, toX: number, toZ: number): number {
  return Math.atan2(toX - fromX, -(toZ - fromZ))
}

function pitchLookingAt(fromX: number, fromY: number, fromZ: number, toX: number, toY: number, toZ: number): number {
  const horiz = Math.max(1e-3, Math.hypot(toX - fromX, toZ - fromZ))
  return Math.atan2(toY - fromY, horiz)
}

/** Surveyed I-80 SoMa elevated viaduct centerline (metres, from sf/bridges-survey.json.br Span 6). */
const I80_VIADUCT_M: readonly (readonly [number, number, number])[] = [
  [52756.1, 9.6, 68619.6],
  [52815.6, 9.5, 68564.9],
  [52842.7, 10.0, 68536.7],
  [52898.2, 9.2, 68476.2],
  [52985.0, 11.7, 68382.9],
  [53048.1, 13.5, 68314.2],
  [53114.3, 14.0, 68241.9],
  [53180.5, 16.0, 68169.0],
]

/** Downtown skyscraper stops for `tower-collapse` (cells): wide-street vantage & tower footprint center. */
const DOWNTOWN_TOWER_STOPS: readonly ScenarioTowerStop[] = [
  // Open Mission St vantage outside Salesforce Tower (matching look-dev tower-rubble [53047, 67336] m;
  // prior [530460, 673950] stood inside the south-side building footprint).
  { name: 'Salesforce Tower', streetAt: [530470, 673360], towerAt: [530991, 673381] },
  { name: 'Millennium Tower (301 Mission)', streetAt: [531520, 672980], towerAt: [531627, 672463] },
  { name: 'Embarcadero / California Tower', streetAt: [527206, 669606], towerAt: [527620, 669240] },
]

function samplePolyline(
  pts: readonly (readonly [number, number, number])[],
  distM: number,
): { x: number; y: number; z: number; dx: number; dz: number; heading: number } {
  let rem = Math.max(0, distM)
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i], b = pts[i + 1]
    const seg = Math.hypot(b[0] - a[0], b[2] - a[2])
    if (seg < 1e-3) continue
    const dx = (b[0] - a[0]) / seg, dz = (b[2] - a[2]) / seg
    if (rem <= seg || i + 2 === pts.length) {
      const f = Math.min(1, rem / seg)
      return {
        x: a[0] + (b[0] - a[0]) * f,
        y: a[1] + (b[1] - a[1]) * f,
        z: a[2] + (b[2] - a[2]) * f,
        dx,
        dz,
        heading: Math.atan2(dz, dx),
      }
    }
    rem -= seg
  }
  const last = pts[pts.length - 1]
  return { x: last[0], y: last[1], z: last[2], dx: 1, dz: 0, heading: 0 }
}

/** How long one load a scenario waits on (a car delivered, a body spawned) may take before the scenario calls it stuck. */
export const SCENARIO_STALL_MS = 25_000

export function createScenarios(e: ScenarioEngine, options: { stallMs?: number } = {}): ScenariosApi {
  const stallMs = options.stallMs ?? SCENARIO_STALL_MS
  let lastState: ScenarioState | null = null
  /** The step `setup` is on: read from outside when a run never comes back (test/scenarios.mjs `setupScenario`). */
  let stage = 'idle'
  /** Steps that ran out of time this setup and fell back, in order (#1664). */
  let stalls: string[] = []
  /**
   * Waits for `work`, but no longer than `stallMs`: past that the step is recorded in `stalls` and `fallback` is
   * returned, so a load that never settles (a car mesh, a spawn answer) is named and routed around instead of
   * holding the whole run for ever. A rejection is the caller's, as ever.
   */
  const within = async <T>(at: string, work: Promise<T>, fallback: T, onLate?: (value: T) => void): Promise<T> => {
    stage = at
    let timer: ReturnType<typeof setTimeout> | undefined
    let gaveUp = false
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(() => { gaveUp = true; stalls.push(at); resolve(fallback) }, stallMs)
    })
    // What arrives after the step was given up on is the caller's to dispose of (a car nobody tracks).
    if (onLate) work.then((value) => { if (gaveUp) onLate(value) }, () => {})
    try { return await Promise.race([work, late]) } finally { clearTimeout(timer) }
  }
  const trackedVehicles: Array<{
    thing: { id: number; alive: boolean; motor: { front: number } }
    role: ScenarioVehicleState['role']
    impacts: ScenarioImpact[]
    burning: boolean
    vel?: [number, number, number]
  }> = []
  let recordedEdits: ScenarioEditState[] = []
  let recordedFires: { at: [number, number, number]; radius: number }[] = []

  const clearScene = async () => {
    e.police?.clear?.()
    if (e.map?.open) e.map.toggle(false)
    if (e.wand?.held) e.wand.held = false
    e.realmControls?.fold?.(true)
    if (e.alive.riding) e.alive.mount(null)
    for (const t of [...e.alive.things]) {
      try { e.alive.vanish(t) } catch { /* ignore */ }
    }
    trackedVehicles.length = 0
    recordedEdits = []
    recordedFires = []
    await pause(120)
  }

  const warmLocation = async (mx: number, mz: number, opts: { wantRoads?: boolean; yHintM?: number; waitMs?: number } = {}) => {
    const wantRoads = opts.wantRoads ?? true
    const maxWait = opts.waitMs ?? 8000
    e.me.walk(false)
    const g0 = e.ground(mx, mz)
    const initY = opts.yHintM !== undefined ? opts.yHintM + 14 : (g0 > -2.5 ? g0 + 18 : 35)
    Object.assign(e.pose, { x: mx, y: initY, z: mz, pitch: -0.15 })
    e.street?.warmAt?.(mx * 10, mz * 10)

    const start = performance.now()
    while (performance.now() - start < maxWait) {
      const g = e.ground(mx, mz)
      const hasGround = Number.isFinite(g) && g > -2.5
      const roadsReady = !wantRoads || !e.street || ((e.street.roads?.(mx * 10, mz * 10, 2600)?.length ?? 0) > 0)
      if (hasGround) {
        const targetY = opts.yHintM !== undefined ? opts.yHintM + 10 : g + 14
        if (Math.abs(e.pose.y - targetY) > 12) e.pose.y = targetY
      }
      if (hasGround && roadsReady && (e.world?.stats?.stale ?? 0) === 0 && performance.now() - start >= 600) {
        break
      }
      await pause(150)
    }
    await pause(300)
  }

  const waitForFineLook = async (car: { id: number; alive: boolean }, timeoutMs = 6000) => {
    const start = performance.now()
    while (performance.now() - start < timeoutMs) {
      if (!car.alive) return false
      if ((e.alive.look(car)?.parts?.length ?? 0) > 0) return true
      await pause(80)
    }
    return false
  }

  const spawnPlacedCar = async (opts: {
    x: number
    y: number
    z: number
    heading?: number
    rot?: [number, number, number, number]
    pitch?: number
    roll?: number
    role: ScenarioVehicleState['role']
    impacts?: ScenarioImpact[]
    burning?: boolean
    waitFine?: boolean
    /** Give up on the spawn after `stallMs` (the night police chase); other scenarios wait as long as it takes. */
    bounded?: boolean
  }) => {
    const rx = Math.round(opts.x), ry = Math.round(opts.y), rz = Math.round(opts.z)
    const spawning = e.alive.spawn(e.fineCar([rx, ry, rz]))
    const car = opts.bounded ? await within('spawn-car', spawning, null, (late) => { if (late?.alive) e.alive.vanish(late) }) : await spawning
    if (!car?.alive) return null
    const rot = opts.rot ?? headingQuat(car.motor.front, opts.heading ?? 0, opts.pitch ?? 0, opts.roll ?? 0)
    e.alive.place(car, [rx, ry + 3, rz], rot)
    if (opts.waitFine) await waitForFineLook(car, 5000)
    const impacts = opts.impacts ?? []
    if (impacts.length) {
      await pause(60)
      const w = e.alive.where(car)
      const cx = w ? w.at[0] : rx
      const cy = w ? w.at[1] : ry + 3
      const cz = w ? w.at[2] : rz
      for (const imp of impacts) {
        e.alive.hit(
          car,
          [cx + imp.hitOffset[0], cy + imp.hitOffset[1], cz + imp.hitOffset[2]],
          imp.normal,
          imp.speed,
          imp.push,
        )
      }
    }
    trackedVehicles.push({
      thing: car,
      role: opts.role,
      impacts: impacts.map((imp) => ({
        hitOffset: [...imp.hitOffset] as [number, number, number],
        normal: [...imp.normal] as [number, number, number],
        speed: imp.speed,
        push: imp.push,
      })),
      burning: Boolean(opts.burning),
    })
    return car
  }

  const recordStrike = (at: [number, number, number], radius: number, spark = true) => {
    const cell: [number, number, number] = [Math.round(at[0]), Math.round(at[1]), Math.round(at[2])]
    recordedEdits.push({ op: 'strike', at: cell, radius, spark })
    e.strike(cell, radius, spark)
  }

  const recordIgnite = (at: [number, number, number], radius = 4) => {
    const cell: [number, number, number] = [Math.round(at[0]), Math.round(at[1]), Math.round(at[2])]
    recordedFires.push({ at: cell, radius })
    recordedEdits.push({ op: 'ignite', at: cell, radius })
    e.replayEdit?.({ op: 'ignite', at: cell, radius })
  }

  /** Finds a straight open road segment near `(ox, oz)` (cells) aligned with an optional preferred direction. */
  const findStraightRoad = (
    ox: number,
    oz: number,
    searchRadius: number,
    opts: { minLen?: number; preferDir?: readonly [number, number]; maxDist?: number } = {},
  ) => {
    const minLen = opts.minLen ?? 280
    const maxDist = opts.maxDist ?? searchRadius
    const pref = opts.preferDir
    let best: { x0: number; z0: number; x1: number; z1: number; dx: number; dz: number; len: number; heading: number; key: string; score: number } | null = null
    for (const r of e.street?.roads?.(ox, oz, searchRadius) ?? []) {
      if (r.open === false || (r.flags & 4) !== 0 || !r.line || r.line.length < 4) continue
      for (let i = 0; i + 3 < r.line.length; i += 2) {
        const x0 = r.line[i], z0 = r.line[i + 1], x1 = r.line[i + 2], z1 = r.line[i + 3]
        const len = Math.hypot(x1 - x0, z1 - z0)
        if (len < minLen) continue
        const dx = (x1 - x0) / len, dz = (z1 - z0) / len
        const mx = (x0 + x1) * 0.5, mz = (z0 + z1) * 0.5
        const d = Math.hypot(mx - ox, mz - oz)
        if (d > maxDist) continue
        const align = pref ? (dx * pref[0] + dz * pref[1]) : 1
        if (pref && align < 0.35) continue
        const score = align * 2.5 + Math.min(len, 1800) / 700 + (r.lanes >= 2 ? 0.8 : 0) - d / 1200
        if (!best || score > best.score) {
          best = { x0, z0, x1, z1, dx, dz, len, heading: Math.atan2(dz, dx), key: r.key, score }
        }
      }
    }
    return best
  }

  /** Builds front/side crash impact descriptors for a car facing `heading`. */
  const makeCrashImpacts = (heading: number, rng: () => number, burning: boolean): ScenarioImpact[] => {
    const fx = Math.cos(heading), fz = Math.sin(heading)
    const rx = -fz, rz = fx
    const impacts: ScenarioImpact[] = []
    if (burning) {
      // 4 severe nose hits drive deform.hoodDamage -> 1.0 (>= 0.92 triggers real hood flames + dark smoke).
      for (let k = 0; k < 4; k++) {
        const side = (k - 1.5) * 2.5
        impacts.push({
          hitOffset: [fx * 19 + rx * side, 2 + (k % 2), fz * 19 + rz * side],
          normal: [fx, 0.08, fz],
          speed: 135,
          push: 18000,
        })
      }
      const sgn = rng() < 0.5 ? 1 : -1
      impacts.push({
        hitOffset: [rx * sgn * 8, 1.5, rz * sgn * 8],
        normal: [rx * sgn, 0.05, rz * sgn],
        speed: 105,
        push: 12000,
      })
    } else {
      const fSpeed = 88 + Math.round(rng() * 38)
      impacts.push({
        hitOffset: [fx * 19 + rx * ((rng() - 0.5) * 6), 1.5, fz * 19 + rz * ((rng() - 0.5) * 6)],
        normal: [fx, 0.1, fz],
        speed: fSpeed,
        push: 11000,
      })
      const sgn = rng() < 0.5 ? 1 : -1
      impacts.push({
        hitOffset: [rx * sgn * 8 + fx * ((rng() - 0.5) * 8), 1.5, rz * sgn * 8 + fz * ((rng() - 0.5) * 8)],
        normal: [rx * sgn, 0.05, rz * sgn],
        speed: 78 + Math.round(rng() * 35),
        push: 9500,
      })
      if (rng() < 0.65) {
        impacts.push({
          hitOffset: [-fx * 19, 1.5, -fz * 19],
          normal: [-fx, 0.08, -fz],
          speed: 82 + Math.round(rng() * 30),
          push: 9000,
        })
      }
    }
    return impacts
  }

  /** Probes laterally or radially from a street point to find a real solid skyscraper facade cell. */
  const probeBuildingWall = (
    sx: number,
    sz: number,
    dirX: number,
    dirZ: number,
    yCell: number,
    minDist = 45,
    maxDist = 280,
  ): [number, number, number] | null => {
    for (let d = minDist; d <= maxDist; d += 5) {
      const px = Math.round(sx + dirX * d)
      const pz = Math.round(sz + dirZ * d)
      if (isBuildingCell(e, px, yCell, pz)) return [px, yCell, pz]
    }
    return null
  }

  /**
   * Scenario 1 (and base for Scenario 5): Market St & Montgomery St (Financial District) pile-up.
   * Ringed by downtown skyscrapers: 10 crashed & dented cars heaped in the intersection (2 burning),
   * player coupe 150 m SW on Market St aimed straight NE into the heap toward Salesforce Tower.
   */
  const setupPileupIntersection = async (
    seed: number,
    opts: { scenarioName?: ScenarioName; preBlastHeap?: boolean } = {},
  ): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const rng = mulberry32((seed * 2654435761) >>> 0)
    const name: ScenarioName = opts.scenarioName ?? 'pileup-intersection'
    const spec = SCENARIO_SPECS.find((s) => s.name === name)!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    // Market St & Montgomery St (Financial District skyscraper canyon, cells).
    const ix = 527057, iz = 673824
    await warmLocation(ix / 10, iz / 10, { wantRoads: true })

    // Market St runs SW -> NE through Montgomery St toward Ferry Building: unit vector (+0.71, -0.70).
    const marketDir: [number, number] = [0.71, -0.70]
    const road = findStraightRoad(ix, iz, 2400, { minLen: 260, preferDir: marketDir })
    const dx = road ? road.dx : marketDir[0]
    const dz = road ? road.dz : marketDir[1]
    const rx = -dz, rz = dx
    const baseHeading = Math.atan2(dz, dx)

    const approachDistCells = 1500 // 150 m SW down Market St
    // Offset slightly right (+6 m) onto Market St's dark asphalt roadway rather than the wide concrete sidewalk.
    let playerX = Math.round(ix - dx * approachDistCells + rx * 62)
    let playerZ = Math.round(iz - dz * approachDistCells + rz * 62)
    const checkClear = (cx: number, cz: number) => {
      const gy = streetSurfaceY(e, cx, cz)
      return gy > -25 && !isSolid(e, cx, gy + 12, cz) && !isSolid(e, cx, gy + 22, cz)
    }

    // 10 crashed cars tightly tangled into one heap at the Market & Montgomery intersection (cars 0 & 1 burning).
    const heapLayout: Array<[number, number, number, number, number, boolean]> = [
      [-12, -8, 0.55, 0.04, 0.05, true],     // #0 burning centerpiece wreck A
      [14, 6, -2.45, -0.05, -0.04, true],    // #1 burning centerpiece wreck B
      [-26, 22, 1.42, 0.14, 0.08, false],    // #2 T-boned across left lane, nose wedged up
      [8, -32, -1.35, -0.10, 0.11, false],   // #3 sideways wreck blocking cross-lane
      [-46, -16, 0.25, 0.03, -0.04, false],  // #4 rear-ended approaching car
      [42, -14, -2.85, 0.06, 0.05, false],   // #5 oncoming car slammed into heap
      [-22, 46, 1.95, 0.0, -0.08, false],    // #6 cross-street car jammed into pile
      [34, 34, -0.88, 0.11, -0.06, false],   // #7 diagonal wreck climbing edge of heap
      [-64, 14, -0.32, 0.0, 0.03, false],    // #8 trailing collision on approach side
      [58, 12, 2.72, -0.04, 0.06, false],    // #9 far side pile-up car
    ]

    const iy = streetSurfaceY(e, ix, iz)
    let heapSpawned = 0
    let burningCount = 0
    for (let i = 0; i < heapLayout.length; i++) {
      const [along, across, yawOff, pitch, roll, burning] = heapLayout[i]
      const jitA = (rng() - 0.5) * 14
      const jitC = (rng() - 0.5) * 12
      const cx = Math.round(ix + dx * (along + jitA) + rx * (across + jitC))
      const cz = Math.round(iz + dz * (along + jitA) + rz * (across + jitC))
      const cy = streetSurfaceY(e, cx, cz)
      if (cy <= -25) continue
      const heading = baseHeading + yawOff + (rng() - 0.5) * 0.28
      const impacts = makeCrashImpacts(heading, rng, burning)
      const car = await spawnPlacedCar({
        x: cx,
        y: cy + 5 + (Math.abs(pitch) > 0.1 ? 3 : 0),
        z: cz,
        heading,
        pitch,
        roll,
        role: burning ? 'burning' : 'heap',
        impacts,
        burning,
        waitFine: i === 0,
      })
      if (car?.alive) {
        heapSpawned++
        if (burning) {
          burningCount++
          const fx = Math.cos(heading), fz = Math.sin(heading)
          recordIgnite([cx + fx * 18, cy + 9, cz + fz * 18], 4)
          e.smoke?.blast?.([cx + fx * 16, cy + 12, cz + fz * 16], 10)
        }
      }
    }

    if (opts.preBlastHeap) {
      // Scenario 5 (settings-mid-chaos): fire an immediate blast into the heap & adjacent tower base.
      recordStrike([ix, iy + 8, iz], 14, true)
      const cornerWall = probeBuildingWall(ix, iz, rx, rz, iy + 55, 60, 260)
      if (cornerWall) recordStrike(cornerWall, 18, true)
      recordIgnite([ix + 12, iy + 8, iz - 10], 5)
      await pause(500)
    }

    // Warm the 150 m SW approach on Market St, then place & mount the player coupe aimed dead-center at the heap.
    await warmLocation(playerX / 10, playerZ / 10, { wantRoads: false, waitMs: 4500 })
    if (!checkClear(playerX, playerZ)) {
      for (const lat of [-25, 25, -50, 50, -80, 80]) {
        const tx = Math.round(playerX + rx * lat), tz = Math.round(playerZ + rz * lat)
        if (checkClear(tx, tz)) { playerX = tx; playerZ = tz; break }
      }
    }
    const py = streetSurfaceY(e, playerX, playerZ)
    const aimHeading = Math.atan2(iz - playerZ, ix - playerX)
    const playerCar = await spawnPlacedCar({
      x: playerX,
      y: py + 5,
      z: playerZ,
      heading: aimHeading,
      role: 'player',
      waitFine: true,
    })
    if (playerCar?.alive) {
      await pause(200)
      e.alive.mount(playerCar)
    }

    // Hero establishing camera 24 m SW along Market St looking straight into the burning pile-up ringed by towers.
    const heroX = (ix - dx * 240 + rx * 55) / 10
    const heroZ = (iz - dz * 240 + rz * 55) / 10
    const heroY = streetSurfaceY(e, heroX * 10, heroZ * 10) / 10 + 7.5
    const heroCam = {
      x: heroX,
      y: heroY,
      z: heroZ,
      yaw: yawLookingAt(heroX, heroZ, ix / 10, iz / 10),
      pitch: pitchLookingAt(heroX, heroY, heroZ, ix / 10, iy / 10 + 2.0, iz / 10),
    }

    const state = buildState(name, spec.location, seed, [ix, iy + 8, iz], heroCam, { dx, dz })
    return {
      state,
      meta: {
        location: spec.location,
        intersection: [ix, iy, iz],
        playerAt: [playerX, py, playerZ],
        distanceToHeapM: Math.round(Math.hypot(ix - playerX, iz - playerZ) / 10),
        heapSpawned,
        burningCount,
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  /**
   * Scenario 2: Blasted block — California St at Sansome & Battery (Financial District / Embarcadero Center).
   * 5 high-rises rocketed BOTH HIGH AND LOW so tall collapses, far-collapse slabs, debris & fires are live.
   */
  const setupBlastedBlock = async (seed: number): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const rng = mulberry32((seed * 2654435761) >>> 0)
    const spec = SCENARIO_SPECS.find((s) => s.name === 'blasted-block')!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    // California St & Sansome St heading ENE past Battery St & Embarcadero Center high-rises.
    const ox = 527206, oz = 669606
    await warmLocation(ox / 10, oz / 10, { wantRoads: true })

    // California St runs ENE: unit vector roughly (+0.96, -0.27).
    const calDir: [number, number] = [0.96, -0.27]
    const road = findStraightRoad(ox, oz, 2400, { minLen: 500, preferDir: calDir })
      ?? findStraightRoad(ox, oz, 2400, { minLen: 350 })
    const startX = road ? road.x0 : ox
    const startZ = road ? road.z0 : oz
    const dx = road ? road.dx : calDir[0]
    const dz = road ? road.dz : calDir[1]
    const rx = -dz, rz = dx
    const heading = Math.atan2(dz, dx)

    // Rocket 5 high-rises along both sides of the canyon BOTH LOW (base, 3.5–7 m) AND HIGH (upper floors, 20–36 m)
    // so tall collapses and their far-collapse slabs run!
    const blastSites: Array<{ low: [number, number, number]; high: [number, number, number] | null }> = []
    const alongOffsets = [300, 500, 700, 900, 1100]
    for (let i = 0; i < alongOffsets.length; i++) {
      const along = alongOffsets[i] + Math.round((rng() - 0.5) * 40)
      const side = i % 2 === 0 ? 1 : -1
      const baseCx = startX + dx * along
      const baseCz = startZ + dz * along
      const gy = streetSurfaceY(e, baseCx, baseCz)
      if (gy <= -25) continue

      const lowY = gy + 38 + Math.round(rng() * 28) // 3.8–6.6 m (lobby / base columns)
      let hitLow = probeBuildingWall(baseCx, baseCz, rx * side, rz * side, lowY, 55, 260)
      let actualSide = side
      if (!hitLow) {
        hitLow = probeBuildingWall(baseCx, baseCz, -rx * side, -rz * side, lowY, 55, 260)
        actualSide = -side
      }
      if (!hitLow) continue

      // High hit on the same tower (20–36 m up) for tall-building slab collapse.
      const highY = gy + 200 + Math.round(rng() * 150)
      let hitHigh = probeBuildingWall(baseCx, baseCz, rx * actualSide, rz * actualSide, highY, 50, 290)
      if (!hitHigh) {
        // If tower steps back or is mid-rise, probe at 13–17 m up.
        hitHigh = probeBuildingWall(baseCx, baseCz, rx * actualSide, rz * actualSide, gy + 135, 50, 290)
      }

      const rLow = 18 + Math.round(rng() * 4)
      recordStrike(hitLow, rLow, true)
      // Second adjacent base cut widens the undercut to trigger a genuine collapse!
      recordStrike([hitLow[0] + dx * 18, hitLow[1], hitLow[2] + dz * 18], 16, true)
      if (hitHigh) {
        const rHigh = 17 + Math.round(rng() * 4)
        recordStrike(hitHigh, rHigh, true)
        recordIgnite([hitHigh[0], Math.max(gy + 12, hitHigh[1] - 10), hitHigh[2]], 5)
      }
      recordIgnite([hitLow[0], Math.max(gy + 8, hitLow[1] - 10), hitLow[2]], 5)
      blastSites.push({ low: hitLow, high: hitHigh })
    }

    // Let blasts carve craters, trigger tall collapses, drop rubble into California St, and flare fires.
    await pause(1700)

    const px = Math.round(startX + dx * 45)
    const pz = Math.round(startZ + dz * 45)
    const py = streetSurfaceY(e, px, pz)
    const playerCar = await spawnPlacedCar({
      x: px,
      y: py + 5,
      z: pz,
      heading,
      role: 'player',
      waitFine: true,
    })
    if (playerCar?.alive) {
      await pause(200)
      e.alive.mount(playerCar)
    }

    const focus = blastSites[0]?.low ?? [Math.round(startX + dx * 550), py + 60, Math.round(startZ + dz * 550)]
    const heroX = (startX - dx * 45) / 10
    const heroZ = (startZ - dz * 45) / 10
    const heroY = py / 10 + 9.0
    const heroCam = {
      x: heroX,
      y: heroY,
      z: heroZ,
      yaw: yawLookingAt(heroX, heroZ, (startX + dx * 700) / 10, (startZ + dz * 700) / 10),
      pitch: 0.06, // Look slightly up into the blasted skyscraper facades & falling rubble!
    }

    const state = buildState('blasted-block', spec.location, seed, focus, heroCam, { dx, dz })
    return {
      state,
      meta: {
        location: spec.location,
        buildingsBlasted: blastSites.length,
        highHits: blastSites.filter((b) => b.high !== null).length,
        blastSites,
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  /**
   * Scenario 3: Rush-hour night rain — Market St from 3rd through Montgomery & Fremont (FiDi / SoMa towers).
   * Dense traffic ringed by glowing skyscrapers, night + heavy rain + mist, player launched at 140 km/h.
   */
  const setupRushHourRainNight = async (seed: number): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const rng = mulberry32((seed * 2654435761) >>> 0)
    const spec = SCENARIO_SPECS.find((s) => s.name === 'rush-hour-rain-night')!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    // Market St & 3rd St heading NE straight past Montgomery, 1st/Fremont, Salesforce Tower, Embarcadero Center.
    // Stay strictly on wide Market St (avoiding narrow side streets like Post St).
    const ox = 525394, oz = 675499
    await warmLocation(ox / 10, oz / 10, { wantRoads: true })

    const marketDir: [number, number] = [0.71, -0.70]
    const road = findStraightRoad(ox, oz, 1200, { minLen: 550, preferDir: marketDir, maxDist: 650 })
    const dx = road ? road.dx : marketDir[0]
    const dz = road ? road.dz : marketDir[1]
    const rx = -dz, rz = dx
    const sx = ox + rx * 55
    const sz = oz + rz * 55
    const heading = Math.atan2(dz, dx)

    // Seed 9 dense traffic cars staggered across lanes ahead down Market St among the towers
    // (starting 70 m ahead so the 140 km/h launch has clean runway before weaving & ramming).
    let trafficSpawned = 0
    for (let i = 0; i < 9; i++) {
      const ahead = 700 + i * 210 + Math.round((rng() - 0.5) * 40)
      const laneOff = (i % 3 - 1) * 32 + (rng() - 0.5) * 6
      const cx = Math.round(sx + dx * ahead + rx * laneOff)
      const cz = Math.round(sz + dz * ahead + rz * laneOff)
      const cy = streetSurfaceY(e, cx, cz)
      if (cy <= -25 || isSolid(e, cx, cy + 12, cz)) continue
      const car = await spawnPlacedCar({
        x: cx,
        y: cy + 5,
        z: cz,
        heading: heading + (rng() - 0.5) * 0.05,
        role: 'traffic',
        waitFine: i === 0,
      })
      if (car?.alive) trafficSpawned++
    }

    let px = Math.round(sx)
    let pz = Math.round(sz)
    for (const lat of [0, 28, -28, 56, -56]) {
      const tx = Math.round(sx + rx * lat), tz = Math.round(sz + rz * lat)
      const gy = streetSurfaceY(e, tx, tz)
      if (gy > -25 && !isSolid(e, tx, gy + 12, tz) && !isSolid(e, tx, gy + 22, tz)) { px = tx; pz = tz; break }
    }
    const py = streetSurfaceY(e, px, pz)
    const playerCar = await spawnPlacedCar({
      x: px,
      y: py + 5,
      z: pz,
      heading,
      role: 'player',
      waitFine: true,
    })
    const launchVel: [number, number, number] = [dx * 390, 0, dz * 390]
    if (playerCar?.alive) {
      await pause(220)
      e.alive.mount(playerCar)
      await pause(100)
      e.alive.kick(playerCar, launchVel)
      const rec = trackedVehicles.find((v) => v.thing === playerCar)
      if (rec) rec.vel = launchVel
    }

    const focus: [number, number, number] = [Math.round(px + dx * 450), py + 10, Math.round(pz + dz * 450)]
    const state = buildState('rush-hour-rain-night', spec.location, seed, focus, undefined, { dx, dz })
    return {
      state,
      meta: {
        location: spec.location,
        trafficSpawned,
        launchKmh: 140,
        hour: e.hour,
        rain: e.rain,
        fog: e.fog ?? 0,
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  /**
   * Scenario 4: Freeway chain — elevated I-80 SoMa viaduct approach to the Bay Bridge below downtown towers.
   */
  const setupFreewayChain = async (seed: number): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const rng = mulberry32((seed * 2654435761) >>> 0)
    const spec = SCENARIO_SPECS.find((s) => s.name === 'freeway-chain')!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    const midPt = samplePolyline(I80_VIADUCT_M, 170)
    await warmLocation(midPt.x, midPt.z, { wantRoads: false, yHintM: midPt.y, waitMs: 7000 })

    let lineSpawned = 0
    const firstTarget = samplePolyline(I80_VIADUCT_M, 145)
    for (let i = 0; i < 8; i++) {
      const distM = 132 + i * 16.5 + (rng() - 0.5) * 2.0
      const pt = samplePolyline(I80_VIADUCT_M, distM)
      const rx = -pt.dz, rz = pt.dx
      const latCells = ((i % 2) * 14 - 7) + (rng() - 0.5) * 4
      const cx = Math.round(pt.x * 10 + rx * latCells)
      const cz = Math.round(pt.z * 10 + rz * latCells)
      const deckY = streetSurfaceY(e, cx, cz, true)
      const cy = deckY > pt.y * 10 - 30 ? deckY : Math.round(pt.y * 10)
      const car = await spawnPlacedCar({
        x: cx,
        y: cy + 5,
        z: cz,
        heading: pt.heading + (rng() - 0.5) * 0.04,
        role: 'line',
        waitFine: i === 0,
      })
      if (car?.alive) lineSpawned++
    }

    const pPt = samplePolyline(I80_VIADUCT_M, 42)
    await warmLocation(pPt.x, pPt.z, { wantRoads: false, yHintM: pPt.y, waitMs: 3500 })
    const px = Math.round(pPt.x * 10), pz = Math.round(pPt.z * 10)
    const pDeckY = streetSurfaceY(e, px, pz, true)
    const py = pDeckY > pPt.y * 10 - 30 ? pDeckY : Math.round(pPt.y * 10)
    const aimHeading = Math.atan2(firstTarget.z - pPt.z, firstTarget.x - pPt.x)
    const playerCar = await spawnPlacedCar({
      x: px,
      y: py + 5,
      z: pz,
      heading: aimHeading,
      role: 'player',
      waitFine: true,
    })
    const launchVel: [number, number, number] = [Math.cos(aimHeading) * 480, 0, Math.sin(aimHeading) * 480]
    if (playerCar?.alive) {
      await pause(200)
      e.alive.mount(playerCar)
      e.alive.kick(playerCar, launchVel)
      const rec = trackedVehicles.find((v) => v.thing === playerCar)
      if (rec) rec.vel = launchVel
    }

    const focus: [number, number, number] = [Math.round(firstTarget.x * 10), Math.round(firstTarget.y * 10) + 10, Math.round(firstTarget.z * 10)]
    const heroX = pPt.x - pPt.dx * 12
    const heroZ = pPt.z - pPt.dz * 12
    const heroY = py / 10 + 7.5
    const heroCam = {
      x: heroX,
      y: heroY,
      z: heroZ,
      yaw: yawLookingAt(heroX, heroZ, firstTarget.x, firstTarget.z),
      pitch: -0.06,
    }
    const state = buildState('freeway-chain', spec.location, seed, focus, heroCam, { dx: pPt.dx, dz: pPt.dz })
    return {
      state,
      meta: {
        location: spec.location,
        lineSpawned,
        deckElevationM: Math.round((py / 10) * 10) / 10,
        launchKmh: 173,
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  /**
   * Scenario 6: Streaming dash — starts in Western Addition and blasts flat out straight across
   * Civic Center, Market St, Financial District skyscrapers, Embarcadero Center, and North Beach.
   */
  const setupStreamingDash = async (seed: number): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const spec = SCENARIO_SPECS.find((s) => s.name === 'streaming-dash')!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    const ox = 502500, oz = 681000
    await warmLocation(ox / 10, oz / 10, { wantRoads: true })

    // Aim east-northeast straight into Civic Center & Market St downtown tower corridor.
    const downtownDir: [number, number] = [0.92, -0.39]
    const road = findStraightRoad(ox, oz, 3200, { minLen: 320, preferDir: downtownDir })
      ?? findStraightRoad(ox, oz, 3600, { minLen: 200 })
    const px = Math.round(road ? road.x0 + road.dx * 40 : ox)
    const pz = Math.round(road ? road.z0 + road.dz * 40 : oz)
    const dx = road ? road.dx : downtownDir[0]
    const dz = road ? road.dz : downtownDir[1]
    const heading = Math.atan2(dz, dx)
    const py = streetSurfaceY(e, px, pz)

    const playerCar = await spawnPlacedCar({
      x: px,
      y: py + 5,
      z: pz,
      heading,
      role: 'player',
      waitFine: true,
    })
    const launchVel: [number, number, number] = [dx * 410, 0, dz * 410]
    if (playerCar?.alive) {
      await pause(200)
      e.alive.mount(playerCar)
      e.alive.kick(playerCar, launchVel)
      const rec = trackedVehicles.find((v) => v.thing === playerCar)
      if (rec) rec.vel = launchVel
    }

    const focus: [number, number, number] = [Math.round(px + dx * 600), py + 10, Math.round(pz + dz * 600)]
    const state = buildState('streaming-dash', spec.location, seed, focus, undefined, { dx, dz })
    return {
      state,
      meta: {
        location: spec.location,
        startAt: [px, py, pz],
        headingDeg: Math.round((heading * 180) / Math.PI),
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  /**
   * Scenario 7: Tower collapse — Mission St & Fremont St at the base of Salesforce Tower,
   * ready to rocket the bases of 3 downtown skyscrapers in turn while driving between them.
   */
  const setupTowerCollapse = async (seed: number): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const rng = mulberry32((seed * 2654435761) >>> 0)
    const spec = SCENARIO_SPECS.find((s) => s.name === 'tower-collapse')!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    const first = DOWNTOWN_TOWER_STOPS[0]
    const sx = first.streetAt[0], sz = first.streetAt[1]
    await warmLocation(sx / 10, sz / 10, { wantRoads: true })

    // Place coupe on wide Mission St near 1st St (~65 m SW of Salesforce Tower) looking straight NE at the skyscraper.
    const missionDir: [number, number] = [0.71, -0.70]
    const road = findStraightRoad(sx, sz, 1400, { minLen: 250, preferDir: missionDir, maxDist: 700 })
    let px = road ? Math.round((road.x0 + road.x1) * 0.5) : sx
    let pz = road ? Math.round((road.z0 + road.z1) * 0.5) : sz
    const sy = streetSurfaceY(e, px, pz)
    if (isSolid(e, px, sy + 12, pz)) {
      px = sx; pz = sz
    }
    const py = streetSurfaceY(e, px, pz)
    const toTowerX = first.towerAt[0] - px, toTowerZ = first.towerAt[1] - pz
    const toLen = Math.hypot(toTowerX, toTowerZ) || 1
    const dirX = toTowerX / toLen, dirZ = toTowerZ / toLen

    // Pre-seed a dramatic high+low blast directly into Salesforce Tower's facade (~35-70 m ahead) so the
    // towering skyscraper and active debris/smoke fill the opening frame without blocking the bumper!
    const initialHit = probeBuildingWall(px, pz, dirX, dirZ, py + 75 + Math.round(rng() * 35), 220, 820)
      ?? probeBuildingWall(px, pz, dirX, dirZ, py + 55, 140, 820)
    if (initialHit) {
      recordStrike(initialHit, 20, true)
      recordStrike([initialHit[0], initialHit[1] + 150, initialHit[2]], 18, true)
      recordIgnite([initialHit[0], Math.max(py + 15, initialHit[1] - 15), initialHit[2]], 5)
      await pause(750)
    }

    // Spawn player coupe facing Salesforce Tower (slightly angled down Fremont St for quick getaway to Tower 2).
    const heading = Math.atan2(dirZ, dirX)
    const playerCar = await spawnPlacedCar({
      x: px,
      y: py + 5,
      z: pz,
      heading,
      role: 'player',
      waitFine: true,
    })
    if (playerCar?.alive) {
      await pause(200)
      e.alive.mount(playerCar)
    }

    const focus: [number, number, number] = initialHit ?? [first.towerAt[0], py + 120, first.towerAt[1]]
    const heroX = px / 10 - dirX * 16
    const heroZ = pz / 10 - dirZ * 16
    const heroY = py / 10 + 7.5
    const heroCam = {
      x: heroX,
      y: heroY,
      z: heroZ,
      yaw: yawLookingAt(heroX, heroZ, first.towerAt[0] / 10, first.towerAt[1] / 10),
      pitch: 0.24, // Tilt up so the towering skyscraper & its smoking base crater fill the frame.
    }

    const state = buildState('tower-collapse', spec.location, seed, focus, heroCam, { dx: dirX, dz: dirZ }, [...DOWNTOWN_TOWER_STOPS])
    return {
      state,
      meta: {
        location: spec.location,
        towers: DOWNTOWN_TOWER_STOPS.map((t) => t.name),
        openingBlast: initialHit,
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  /**
   * Scenario 8: Night police chase — Market St from 3rd St east through Montgomery & Embarcadero.
   * Dense downtown night lighting, Polygon hero car summon, 4 staged traffic cars ahead (80–250 m),
   * and 4-star police pursuit starting at high speed.
   */
  const setupNightPoliceChase = async (seed: number): Promise<{ state: ScenarioState; meta: Record<string, unknown> }> => {
    const rng = mulberry32((seed * 2654435761) >>> 0)
    const spec = SCENARIO_SPECS.find((s) => s.name === 'night-police-chase')!
    e.hour = spec.hour
    e.rain = spec.rain
    if (e.fog !== undefined) e.fog = spec.fog
    if (e.street) e.street.rng = (seed * 2654435761) >>> 0 || 1

    const ox = 525394, oz = 675499
    stage = 'warm-location'
    await warmLocation(ox / 10, oz / 10, { wantRoads: true })

    const marketDir: [number, number] = [0.71, -0.70]
    const road = findStraightRoad(ox, oz, 1200, { minLen: 550, preferDir: marketDir, maxDist: 650 })
    const dx = road ? road.dx : marketDir[0]
    const dz = road ? road.dz : marketDir[1]
    const rx = -dz, rz = dx
    const sx = ox + rx * 55
    const sz = oz + rz * 55
    const heading = Math.atan2(dz, dx)

    // Stage 4 traffic cars ahead along Market St at 80–250 m.
    stage = 'traffic'
    let trafficSpawned = 0
    for (let i = 0; i < 4; i++) {
      const ahead = 800 + i * 520 + Math.round((rng() - 0.5) * 90)
      const laneOff = (i % 2 === 0 ? 1 : -1) * 26 + (rng() - 0.5) * 6
      const cx = Math.round(sx + dx * ahead + rx * laneOff)
      const cz = Math.round(sz + dz * ahead + rz * laneOff)
      const cy = streetSurfaceY(e, cx, cz)
      if (cy <= -25 || isSolid(e, cx, cy + 12, cz)) continue
      const car = await spawnPlacedCar({
        x: cx,
        y: cy + 5,
        z: cz,
        heading: heading + (rng() - 0.5) * 0.05,
        role: 'traffic',
        waitFine: i === 0,
        bounded: true,
      })
      if (car?.alive) trafficSpawned++
    }

    let px = Math.round(sx)
    let pz = Math.round(sz)
    for (const lat of [0, 28, -28, 56, -56]) {
      const tx = Math.round(sx + rx * lat), tz = Math.round(sz + rz * lat)
      const gy = streetSurfaceY(e, tx, tz)
      if (gy > -25 && !isSolid(e, tx, gy + 12, tz) && !isSolid(e, tx, gy + 22, tz)) { px = tx; pz = tz; break }
    }
    const py = streetSurfaceY(e, px, pz)
    Object.assign(e.pose, { x: px / 10, y: py / 10 + 1.5, z: pz / 10, yaw: yawLookingAt(px, pz, px + dx * 100, pz + dz * 100), pitch: -0.05 })

    // Summon the heavy Polygon hero car to exercise mesh decode/VRAM, falling back to coupe if unavailable.
    let summonedModel = 'coupe'
    stage = 'summon-polygon'
    let playerCar = typeof e.carSummon?.summon === 'function'
      ? await within('summon-polygon', e.carSummon.summon({ model: 'polygon', color: 'Red' }).catch(() => null), null, (late) => { if (late?.alive) e.alive.vanish(late) })
      : null
    if (playerCar?.alive) {
      summonedModel = 'polygon'
      stage = 'wait-fine-look'
      await waitForFineLook(playerCar, 5000)
      e.alive.place(playerCar, [px, py + 5, pz], headingQuat(playerCar.motor.front, heading))
      trackedVehicles.push({ thing: playerCar, role: 'player', impacts: [], burning: false })
    } else {
      playerCar = await spawnPlacedCar({
        x: px,
        y: py + 5,
        z: pz,
        heading,
        role: 'player',
        waitFine: true,
        bounded: true,
      })
    }

    if (!playerCar?.alive) {
      throw new Error(`night-police-chase: no player car was made (stuck at ${stage}${stalls.length ? `; ran out of time: ${stalls.join(', ')}` : ''})`)
    }
    const launchVel: [number, number, number] = [dx * 390, 0, dz * 390]
    stage = 'mount-and-launch'
    if (playerCar?.alive) {
      await pause(220)
      e.alive.mount(playerCar)
      await pause(100)
      e.alive.kick(playerCar, launchVel)
      const rec = trackedVehicles.find((v) => v.thing === playerCar)
      if (rec) rec.vel = launchVel
    }

    stage = 'police'
    // Start 4-star police pursuit immediately once mounted on Market St.
    e.police?.setWanted?.(4)

    const focus: [number, number, number] = [Math.round(px + dx * 500), py + 10, Math.round(pz + dz * 500)]
    const state = buildState('night-police-chase', spec.location, seed, focus, undefined, { dx, dz })
    return {
      state,
      meta: {
        location: spec.location,
        vehicle: summonedModel,
        trafficSpawned,
        stalls: [...stalls],
        wantedStars: e.police?.stars ?? 0,
        launchKmh: 140,
        hour: e.hour,
        rain: e.rain,
        fog: e.fog ?? 0,
        mounted: Boolean(playerCar?.alive && e.alive.riding === playerCar),
      },
    }
  }

  const buildState = (
    scenario: ScenarioName,
    location: string,
    seed: number,
    target: [number, number, number],
    heroCam?: { x: number; y: number; z: number; yaw: number; pitch: number },
    approach?: { dx: number; dz: number },
    towers?: ScenarioTowerStop[],
  ): ScenarioState => {
    const vehicles: ScenarioVehicleState[] = []
    for (const v of trackedVehicles) {
      if (!v.thing.alive) continue
      const w = e.alive.where(v.thing)
      if (!w) continue
      const dmg = e.alive.damage(v.thing)
      vehicles.push({
        role: v.role,
        at: [Math.round(w.at[0] * 10) / 10, Math.round(w.at[1] * 10) / 10, Math.round(w.at[2] * 10) / 10],
        rot: [
          Math.round(w.rot[0] * 10000) / 10000,
          Math.round(w.rot[1] * 10000) / 10000,
          Math.round(w.rot[2] * 10000) / 10000,
          Math.round(w.rot[3] * 10000) / 10000,
        ],
        ...(v.vel ? { vel: [Math.round(v.vel[0]), Math.round(v.vel[1]), Math.round(v.vel[2])] } : {}),
        impacts: v.impacts,
        burning: v.burning,
        hoodDamage: Math.round((dmg?.hoodDamage ?? 0) * 1000) / 1000,
        mounted: e.alive.riding === v.thing,
      })
    }
    const mode: ScenarioState['pose']['mode'] = e.alive.riding ? 'riding' : e.me.on ? 'foot' : 'flying'
    const state: ScenarioState = {
      version: 1,
      scenario,
      location,
      seed,
      createdAt: new Date().toISOString(),
      time: {
        hour: e.hour ?? 12,
        rain: e.rain ?? 0,
        fog: e.fog ?? 0,
      },
      graphics: {
        preset: e.graphics?.preset ?? null,
        scale: typeof e.scale === 'number' ? Math.round(e.scale * 1000) / 1000 : null,
      },
      pose: {
        x: Math.round(e.pose.x * 100) / 100,
        y: Math.round(e.pose.y * 100) / 100,
        z: Math.round(e.pose.z * 100) / 100,
        yaw: Math.round(e.pose.yaw * 10000) / 10000,
        pitch: Math.round(e.pose.pitch * 10000) / 10000,
        mode,
      },
      streetRng: e.street?.rng ?? ((seed * 2654435761) >>> 0 || 1),
      target,
      ...(heroCam ? { heroCam } : {}),
      ...(approach ? { approach } : {}),
      ...(towers ? { towers } : {}),
      edits: recordedEdits.map((ed) => ({ ...ed, at: [...ed.at] as [number, number, number] })),
      fires: recordedFires.map((f) => ({ at: [...f.at] as [number, number, number], radius: f.radius })),
      vehicles,
    }
    lastState = state
    return state
  }

  return {
    names: SCENARIO_NAMES,
    specs: SCENARIO_SPECS,
    get stage() { return stage },

    async setup(rawName: string, opts: { seed?: number } = {}): Promise<ScenarioSetupResult> {
      const name = rawName.trim() as ScenarioName
      const spec = SCENARIO_SPECS.find((s) => s.name === name)
      if (!spec) {
        throw new Error(`Unknown scenario "${rawName}". Available: ${SCENARIO_NAMES.join(', ')}`)
      }
      const seed = Number.isFinite(opts.seed) ? Math.floor(opts.seed!) : 1
      const began = performance.now()
      stalls = []
      stage = 'clear-scene'
      await clearScene()

      let out: { state: ScenarioState; meta: Record<string, unknown> }
      switch (name) {
        case 'pileup-intersection':
          out = await setupPileupIntersection(seed, { scenarioName: 'pileup-intersection', preBlastHeap: false })
          break
        case 'blasted-block':
          out = await setupBlastedBlock(seed)
          break
        case 'rush-hour-rain-night':
          out = await setupRushHourRainNight(seed)
          break
        case 'freeway-chain':
          out = await setupFreewayChain(seed)
          break
        case 'settings-mid-chaos':
          out = await setupPileupIntersection(seed, { scenarioName: 'settings-mid-chaos', preBlastHeap: true })
          break
        case 'streaming-dash':
          out = await setupStreamingDash(seed)
          break
        case 'tower-collapse':
          out = await setupTowerCollapse(seed)
          break
        case 'night-police-chase':
          out = await setupNightPoliceChase(seed)
          break
      }
      stage = 'done'

      const setupMs = Math.round(performance.now() - began)
      return { ok: true, name, location: spec.location, seed, setupMs, state: out.state, meta: out.meta }
    },

    capture(): ScenarioState | null {
      if (!lastState) return null
      return buildState(
        lastState.scenario as ScenarioName,
        lastState.location,
        lastState.seed,
        lastState.target,
        lastState.heroCam,
        lastState.approach,
        lastState.towers,
      )
    },

    async restore(state: ScenarioState) {
      const began = performance.now()
      await clearScene()
      e.hour = state.time.hour
      e.rain = state.time.rain
      if (e.fog !== undefined) e.fog = state.time.fog
      if (e.street && Number.isFinite(state.streetRng)) e.street.rng = state.streetRng >>> 0 || 1

      const focusX = (state.target?.[0] ?? state.pose.x * 10) / 10
      const focusZ = (state.target?.[2] ?? state.pose.z * 10) / 10
      await warmLocation(focusX, focusZ, { wantRoads: true, yHintM: (state.target?.[1] ?? state.pose.y * 10) / 10 })

      let editsApplied = 0
      for (const ed of state.edits ?? []) {
        recordedEdits.push(ed)
        if (ed.op === 'strike') { e.strike(ed.at, ed.radius, ed.spark ?? true); editsApplied++ }
        else if (ed.op === 'ignite') { e.replayEdit?.({ op: 'ignite', at: ed.at, radius: ed.radius }); editsApplied++ }
        else if (e.replayEdit) { e.replayEdit(ed); editsApplied++ }
      }
      let firesApplied = 0
      for (const f of state.fires ?? []) {
        recordedFires.push(f)
        e.replayEdit?.({ op: 'ignite', at: f.at, radius: f.radius })
        firesApplied++
      }
      if (editsApplied > 0) await pause(600)

      let mountedCar: { id: number; alive: boolean; motor: { front: number } } | null = null
      let mountedVel: [number, number, number] | undefined
      let spawned = 0
      for (let i = 0; i < (state.vehicles ?? []).length; i++) {
        const v = state.vehicles[i]
        const car = await spawnPlacedCar({
          x: v.at[0],
          y: v.at[1],
          z: v.at[2],
          rot: v.rot,
          role: v.role,
          impacts: v.impacts,
          burning: v.burning,
          waitFine: i === 0 || v.mounted,
        })
        if (car?.alive) {
          spawned++
          if (v.mounted) {
            mountedCar = car
            mountedVel = v.vel
          } else if (v.vel) {
            e.alive.kick(car, v.vel)
          }
        }
      }

      if (mountedCar?.alive) {
        await pause(180)
        e.alive.mount(mountedCar)
        if (mountedVel) e.alive.kick(mountedCar, mountedVel)
      } else {
        e.me.walk(state.pose.mode === 'foot')
        Object.assign(e.pose, {
          x: state.pose.x,
          y: state.pose.y,
          z: state.pose.z,
          yaw: state.pose.yaw,
          pitch: state.pose.pitch,
        })
      }
      if (state.scenario === 'night-police-chase') e.police?.setWanted?.(4)

      lastState = state
      return {
        ok: true,
        vehicles: spawned,
        edits: editsApplied,
        fires: firesApplied,
        restoreMs: Math.round(performance.now() - began),
      }
    },
  }
}
