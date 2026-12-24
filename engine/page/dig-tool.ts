// The drill (#2540): one press takes a ball of the ground pointed at, whatever bed it is in, down to the bedrock. The
// core says what the ball empties and gives (core/src/subsurface.rs); this asks it, keeps what was dug, and triggers
// stratum-colored rubble/spark bursts and excavation audio cues.
import type { CoreSubset } from './core-abi.d.ts'
import { emitExcavationBurst, type Crumbs, type ExcavationStratum } from './crumbs.ts'
import { rows, type Edit } from './edits.ts'
import { boxOf } from './build-tools.ts'

/** How wide the bit is, in cells: 1.6 m across. */
export const DRILL_RADIUS = 8
/** How far the arm reaches, in cells. */
export const DRILL_REACH = 60
/** Fallback bedrock top in finest cells when an older core does not export `world_bedrock_y`. */
export const DEFAULT_BEDROCK_Y = -12
/** How long recent dig activity keeps the auto-headlamp active when no tool-selection global is present. */
export const DIG_LIGHT_HOLD_MS = 4000
/** Maximum age for a pending audio cue recorded by `drill.dig()` to be consumed by `hearing.used('Drill', ...)`. */
const PENDING_AUDIO_TTL_MS = 500

/** What the ground gives, in the order the core counts it (`ResourceKind`). */
export const RESOURCES = ['asphalt rubble', 'gravel', 'clay', 'sandstone', 'scrap brick', 'mineral ore'] as const
export type Resource = (typeof RESOURCES)[number]
export type Haul = Record<Resource, number>

/** Optional: a page rolled back to an older core has none of it, and then nothing is dug. */
export type DigCore = CoreSubset<never, 'world_dig_sphere' | 'dig_runs_words' | 'dig_yield_words' | 'world_bedrock_y'>
type Vec3 = readonly [number, number, number]

export interface DigFeedbackEvent {
  readonly stratum: ExcavationStratum
  readonly at: readonly [number, number, number]
  readonly dir: readonly [number, number, number]
  readonly amount: number
  readonly bedrock: boolean
  readonly intensity: number
}

export interface DigFeedbackSink {
  readonly debris?: Pick<Crumbs, 'excavate'> | Pick<Crumbs, 'burst' | 'spark'> | null
  readonly ears?: { excavate(stratum: ExcavationStratum, at: readonly [number, number, number], intensity?: number): void } | null
  readonly onEvent?: (event: DigFeedbackEvent) => void
}

export interface PendingDigAudio {
  readonly stratum: ExcavationStratum
  readonly at: readonly [number, number, number]
  readonly intensity: number
}

const RESOURCE_TO_STRATUM: Readonly<Record<Resource, ExcavationStratum>> = {
  'asphalt rubble': 'asphalt',
  gravel: 'gravel',
  clay: 'clay',
  sandstone: 'sandstone',
  'scrap brick': 'scrap brick',
  'mineral ore': 'mineral ore',
}

let lastDigActivityAt = -Infinity
let pendingDigAudio: (PendingDigAudio & { readonly atMs: number }) | null = null

/** True while a dig action happened within the recent headlamp hold window (#2540). */
export function isDiggingActive(now = performance.now()): boolean {
  return now - lastDigActivityAt < DIG_LIGHT_HOLD_MS
}

/** Consumes the most recent dig audio cue emitted by `drill.dig()` (used by `sound/world.ts` `used('Drill', ...)`). */
export function consumePendingDigAudio(now = performance.now()): PendingDigAudio | null {
  const cur = pendingDigAudio
  pendingDigAudio = null
  if (!cur || now - cur.atMs > PENDING_AUDIO_TTL_MS) return null
  return { stratum: cur.stratum, at: cur.at, intensity: cur.intensity }
}

/** Resets module-level dig activity & pending audio state for deterministic unit tests. */
export function resetDigToolState(): void {
  lastDigActivityAt = -Infinity
  pendingDigAudio = null
}

/** Picks the primary excavation stratum for rubble & audio feedback; mineral ore takes priority when hit. */
export function classifyStratum(haul: Readonly<Haul>): ExcavationStratum {
  if (haul['mineral ore'] > 0) return 'mineral ore'
  let best: Resource | null = null
  let bestCount = 0
  for (const r of RESOURCES) {
    if (haul[r] > bestCount) {
      bestCount = haul[r]
      best = r
    }
  }
  return best ? RESOURCE_TO_STRATUM[best] : 'clay'
}

/** Maps a raw voxel material ID (0..15) to an excavation stratum when `hearing.used('Drill', hit)` is called standalone. */
export function stratumForMaterial(material: number): ExcavationStratum {
  switch (material & 15) {
    case 6:
    case 7:
      return 'asphalt'
    case 4:
      return 'gravel'
    case 1:
    case 3:
      return 'clay'
    case 8:
    case 10:
      return 'scrap brick'
    case 12:
      return 'bedrock'
    default:
      return 'sandstone'
  }
}

const none = (): Haul => Object.fromEntries(RESOURCES.map((r) => [r, 0])) as Haul

/** What digging a ball at `at` empties and gives, or null where there is nothing to dig. Changes nothing. */
export function digAt(core: DigCore, at: Vec3, radius = DRILL_RADIUS): { edit: Edit; haul: Haul } | null {
  const n = core.world_dig_sphere?.(at[0], at[1], at[2], radius)
  if (!n || !core.dig_runs_words || !core.dig_yield_words) return null
  // The memory may have moved while it was asked: it is read only now.
  const runsAt = core.dig_runs_words(), givenAt = core.dig_yield_words(), { buffer } = core.memory
  const runs = new Int32Array(buffer, runsAt, n * 5).slice()
  const given = new Uint32Array(buffer, givenAt, RESOURCES.length)
  const haul = none()
  RESOURCES.forEach((r, i) => { haul[r] = given[i] })
  // A cell more each way, so a sector that only shares a wall with the hole is made again too.
  const b = boxOf(runs)
  return { edit: rows(runs, [b[0] - 1, b[1] - 1, b[2] - 1, b[3] + 1, b[4] + 1, b[5] + 1]), haul }
}

/** What one press gave and what there is of it now, the most first: "+812 gravel (1,624)". */
const told = (haul: Haul, tally: Haul): string =>
  RESOURCES.filter((r) => haul[r]).sort((a, b) => haul[b] - haul[a]).slice(0, 3)
    .map((r) => `+${haul[r]} ${r} (${tally[r].toLocaleString('en-US')})`).join(', ') || 'Nothing worth keeping'

const emitToDebris = (
  debris: DigFeedbackSink['debris'],
  event: DigFeedbackEvent,
): void => {
  if (!debris) return
  const opts = { radius: DRILL_RADIUS * 0.65, dir: event.dir, amount: event.amount }
  if ('excavate' in debris && typeof debris.excavate === 'function') debris.excavate(event.at, event.stratum, opts)
  else if ('burst' in debris && 'spark' in debris) emitExcavationBurst(debris, event.at, event.stratum, opts)
}

const liveDebris = (): DigFeedbackSink['debris'] => {
  const eng = (globalThis as { engine?: { debris?: DigFeedbackSink['debris'] } }).engine
  return eng?.debris ?? null
}

export interface Drill {
  /** Digs where a look from `eye` along `forward` met something `t` cells off. Null: out of reach, bedrock, or nothing to dig. */
  dig(eye: Vec3, forward: Vec3, t: number): { at: [number, number, number]; haul: Haul; gave: string; stratum: ExcavationStratum } | null
  /** All that was dug since the page opened, in cells. */
  readonly tally: Readonly<Haul>
}

/** `core` is asked for each time, for a new build may take its place. `make` puts an edit in the world for everyone. */
export function drill(
  core: () => DigCore,
  make: (edit: Edit, at: [number, number, number]) => void,
  feedback?: DigFeedbackSink,
): Drill {
  const tally = none()
  return {
    tally,
    dig(eye, forward, t) {
      if (!(t <= DRILL_REACH)) return null
      const now = performance.now()
      lastDigActivityAt = now
      const surf: [number, number, number] = [
        eye[0] + forward[0] * t,
        eye[1] + forward[1] * t,
        eye[2] + forward[2] * t,
      ]
      // The middle a little inside the face, so the bit bites and does not graze.
      const at = eye.map((e, a) => Math.round(e + forward[a] * (t + DRILL_RADIUS * 0.3))) as [number, number, number]
      const dir: [number, number, number] = [-forward[0], -forward[1], -forward[2]]
      const debris = feedback && 'debris' in feedback ? feedback.debris : liveDebris()
      const c = core()
      const dug = digAt(c, at)
      if (!dug) {
        const bedrockY = typeof c.world_bedrock_y === 'function' ? c.world_bedrock_y() : DEFAULT_BEDROCK_Y
        if (at[1] <= bedrockY + 1 || surf[1] <= bedrockY + 1) {
          const bounceAt: [number, number, number] = [
            surf[0] - forward[0] * 0.5,
            Math.max(bedrockY + 0.5, surf[1] - forward[1] * 0.5),
            surf[2] - forward[2] * 0.5,
          ]
          const event: DigFeedbackEvent = { stratum: 'bedrock', at: bounceAt, dir, amount: 0, bedrock: true, intensity: 1 }
          feedback?.onEvent?.(event)
          emitToDebris(debris, event)
          if (feedback?.ears) feedback.ears.excavate('bedrock', bounceAt, 1)
          else pendingDigAudio = { stratum: 'bedrock', at: bounceAt, intensity: 1, atMs: now }
        }
        return null
      }
      make(dug.edit, at)
      let total = 0
      for (const r of RESOURCES) {
        tally[r] += dug.haul[r]
        total += dug.haul[r]
      }
      const stratum = classifyStratum(dug.haul)
      const intensity = Math.max(0.55, Math.min(1, 0.55 + Math.sqrt(total / 400) * 0.45))
      const event: DigFeedbackEvent = { stratum, at, dir, amount: total, bedrock: false, intensity }
      feedback?.onEvent?.(event)
      emitToDebris(debris, event)
      if (feedback?.ears) feedback.ears.excavate(stratum, at, intensity)
      else pendingDigAudio = { stratum, at, intensity, atMs: now }
      return { at, haul: dug.haul, gave: told(dug.haul, tally), stratum }
    },
  }
}
