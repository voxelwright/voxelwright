// Pure initial character preloading helpers (#3286):
// Selects the exact nearby pedestrian skins around the spawn view so the first controllable frame shows a rigged
// animated player, visible rigged nearby pedestrians, and a pinned animated backup while the remaining resident roster
// streams lazily within phone GPU/memory caps (`PHONE_MAX_CHAR_MODELS = 8`, `PHONE_MAX_CHAR_TEX = 512`).
import type { CanonicalClipKey } from '../../engine/page/character-format.ts'
import type { View } from '../../engine/page/march.ts'
import { NAMED } from '../../engine/page/moves.ts'
import type { Person } from '../../engine/page/people.ts'
import { chance } from '../../engine/page/residents.ts'

/**
 * Stall wait (ms) for the primary player skin with zero progress before falling back to the animated backup
 * (`style-c`, #3286). While headers/bytes are actively arriving on healthy slow links (1.6–4 Mbps), the gate
 * keeps waiting up to `INITIAL_PRELOAD_SLOW_LINK_MAX_MS` instead of splitting bandwidth or falsely failing.
 */
export const INITIAL_PLAYER_GATE_WAIT_MS_DESKTOP = 12_000
export const INITIAL_PLAYER_GATE_WAIT_MS_PHONE = 15_000

/** Dedicated budget slice (ms) reserved for nearby spawn pedestrians so a slow optional backup never starves them (#3286). */
export const INITIAL_NEARBY_RESERVE_MS_DESKTOP = 4_000
export const INITIAL_NEARBY_RESERVE_MS_PHONE = 6_000

/** Per-attempt timeout (ms) for `/characters/manifest.json` during initial preload (#3286). */
export const INITIAL_MANIFEST_TIMEOUT_MS = 8_000

/** Base stall budget (ms) for initial character preload when downloads are stalled so a dead network never hangs the loader (#3286). */
export const INITIAL_PRELOAD_TIMEOUT_MS_DESKTOP = 20_000
export const INITIAL_PRELOAD_TIMEOUT_MS_PHONE = 30_000

/** Bounded slow-link ceiling (ms) when primary player or backup downloads are actively receiving bytes (#3286). */
export const INITIAL_PRELOAD_SLOW_LINK_MAX_MS = 120_000

/**
 * Maximum distinct nearby pedestrian skins preloaded before dismissing the loader (#3286).
 * Phone leaves headroom inside `PHONE_MAX_CHAR_MODELS = 8`: player (1) + pinned backup (1) + donors + nearby <= 8.
 */
export const INITIAL_NEARBY_PED_SKINS_DESKTOP = 8
export const INITIAL_NEARBY_PED_SKINS_PHONE = 4

/** Minimum seed resident skins to preload when no live pedestrians have spawned around the camera yet (#3286). */
export const INITIAL_SEED_PED_SKINS_DESKTOP = 3
export const INITIAL_SEED_PED_SKINS_PHONE = 2

/** Maximum distance (cells; 120 m) for a pedestrian to be considered nearby at initial spawn. */
const INITIAL_NEARBY_MAX_DIST_CELLS = 1200

export interface SelectNearbyPedestriansInput {
  readonly people: readonly Person[]
  readonly eye: readonly [number, number, number]
  readonly forward?: readonly [number, number, number]
}

/**
 * Returns non-player pedestrians within `INITIAL_NEARBY_MAX_DIST_CELLS` around `eye`,
 * sorted front-of-camera first and then nearest to `eye` (#3286).
 */
export function selectNearbyPedestrians(input: SelectNearbyPedestriansInput): Person[] {
  const [ex, ey, ez] = input.eye
  const fwd = input.forward
  const hasFwd = Boolean(fwd && Math.hypot(fwd[0], fwd[1], fwd[2]) > 1e-4)
  const ranked: Array<{ readonly person: Person; readonly inFront: boolean; readonly dist: number }> = []
  for (const p of input.people) {
    if (p.own) continue
    const dx = p.at[0] - ex
    const dy = p.at[1] - ey
    const dz = p.at[2] - ez
    const dist = Math.hypot(dx, dy, dz)
    if (!Number.isFinite(dist) || dist > INITIAL_NEARBY_MAX_DIST_CELLS) continue
    let inFront = true
    if (hasFwd && fwd && dist > 1e-3) {
      const dot = (dx * fwd[0] + dy * fwd[1] + dz * fwd[2]) / dist
      inFront = dot > -0.15
    }
    ranked.push({ person: p, inFront, dist })
  }
  ranked.sort((a, b) => {
    if (a.inFront !== b.inFront) return a.inFront ? -1 : 1
    return a.dist - b.dist
  })
  return ranked.map((r) => r.person)
}

/** Returns canonical donor clips actively needed by nearby pedestrians on frame 1 so `claim()` never declines them (#3286). */
export function requiredDonorClipsForPeople(people: readonly Person[]): CanonicalClipKey[] {
  const needed = new Set<CanonicalClipKey>()
  for (const p of people) {
    if (p.own) continue
    if (p.inCar) needed.add('drive')
    if (p.move?.move === NAMED.sit) needed.add('sit')
    if ((p.reading ?? 0) > 0.05 || (p.filming ?? 0) > 0.05) needed.add('phoneRead')
    if ((p.down ?? 0) > 0.35 && p.struck?.pronePhase === undefined) {
      needed.add('getUpProne')
      needed.add('fall')
    }
  }
  return [...needed]
}

export interface SelectNearbyPedestrianSkinsInput {
  readonly people: readonly Person[]
  readonly eye: readonly [number, number, number]
  readonly forward?: readonly [number, number, number]
  readonly residents: readonly string[]
  readonly resolveSkin?: (p: Person) => string | null
  readonly maxSkins: number
  readonly minSeedSkins: number
}

/**
 * Picks up to `maxSkins` distinct character slugs needed by pedestrians visible/nearby around the spawn view,
 * prioritizing people in front of the initial camera and closest to `eye`. Tops up to `minSeedSkins` from
 * `residents` (starting with `residents[0]`, also a clip donor) when fewer live pedestrians are present.
 */
export function selectNearbyPedestrianSkins(input: SelectNearbyPedestrianSkinsInput): string[] {
  const maxSkins = Math.max(0, Math.floor(input.maxSkins))
  if (maxSkins === 0) return []

  const fallbackSkin = (p: Person): string | null => {
    if (p.own) return null
    if (p.avatar) return p.avatar
    if (p.sfSpecialist) return p.sfSpecialist
    if (input.residents.length === 0) return null
    return input.residents[Math.floor(chance(p.seed, 1037) * input.residents.length)] ?? null
  }

  const ordered = selectNearbyPedestrians(input)
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of ordered) {
    const slug = input.resolveSkin ? input.resolveSkin(p) : fallbackSkin(p)
    if (!slug || seen.has(slug)) continue
    seen.add(slug)
    out.push(slug)
    if (out.length >= maxSkins) return out
  }

  const targetMin = Math.min(maxSkins, Math.max(0, Math.floor(input.minSeedSkins)))
  for (const slug of input.residents) {
    if (out.length >= targetMin) break
    if (seen.has(slug)) continue
    seen.add(slug)
    out.push(slug)
  }

  return out
}

/** Safely collects live `Person` records from registered `folk.from` providers for a spawn view (#3286). */
export function collectPeopleFromProviders(
  providers: readonly ((view: View, seconds: number) => readonly Person[])[],
  view: View,
  seconds: number,
): Person[] {
  const out: Person[] = []
  for (const provider of providers) {
    try {
      const list = provider(view, seconds)
      for (let i = 0; i < list.length; i++) {
        const p = list[i]
        if (p && !p.own) out.push(p)
      }
    } catch {
      // Ignore a half-initialized provider during boot; live rendering collects again on warmup frames.
    }
  }
  return out
}
