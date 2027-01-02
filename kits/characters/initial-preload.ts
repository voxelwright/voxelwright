// Pure initial character preloading helpers (#3286):
// Selects the exact nearby pedestrian skins around the spawn view so the first controllable frame shows a rigged
// animated player, visible rigged nearby pedestrians, and a pinned animated backup while the remaining resident roster
// streams lazily within phone GPU/memory caps (`PHONE_MAX_CHAR_MODELS = 8`, `PHONE_MAX_CHAR_TEX = 512`).
import type { View } from '../../engine/page/march.ts'
import type { Person } from '../../engine/page/people.ts'
import { chance } from '../../engine/page/residents.ts'

/** Per-pack fetch timeout (ms) during initial character preload on desktop and phone (#3286). */
export const INITIAL_CHAR_FETCH_TIMEOUT_MS_DESKTOP = 12_000
export const INITIAL_CHAR_FETCH_TIMEOUT_MS_PHONE = 15_000

/** Per-attempt timeout (ms) for `/characters/manifest.json` during initial preload (#3286). */
export const INITIAL_MANIFEST_TIMEOUT_MS = 8_000

/** Overall bounded deadline (ms) for initial character preload so a stalled network never hangs the loader (#3286). */
export const INITIAL_PRELOAD_TIMEOUT_MS_DESKTOP = 20_000
export const INITIAL_PRELOAD_TIMEOUT_MS_PHONE = 30_000

/**
 * Maximum distinct nearby pedestrian skins preloaded before dismissing the loader (#3286).
 * Phone leaves headroom inside `PHONE_MAX_CHAR_MODELS = 8`: player (1) + pinned backup (1) + up to 4 nearby (4) = 6 <= 8.
 */
export const INITIAL_NEARBY_PED_SKINS_DESKTOP = 8
export const INITIAL_NEARBY_PED_SKINS_PHONE = 4

/** Minimum seed resident skins to preload when no live pedestrians have spawned around the camera yet (#3286). */
export const INITIAL_SEED_PED_SKINS_DESKTOP = 3
export const INITIAL_SEED_PED_SKINS_PHONE = 2

/** Maximum distance (cells; 120 m) for a pedestrian to be considered nearby at initial spawn. */
const INITIAL_NEARBY_MAX_DIST_CELLS = 1200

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

  const [ex, ey, ez] = input.eye
  const fwd = input.forward
  const hasFwd = Boolean(fwd && Math.hypot(fwd[0], fwd[1], fwd[2]) > 1e-4)
  const fallbackSkin = (p: Person): string | null => {
    if (p.own) return null
    if (p.avatar) return p.avatar
    if (p.sfSpecialist) return p.sfSpecialist
    if (input.residents.length === 0) return null
    return input.residents[Math.floor(chance(p.seed, 1037) * input.residents.length)] ?? null
  }

  const candidates: Array<{ readonly slug: string; readonly inFront: boolean; readonly dist: number }> = []
  for (const p of input.people) {
    if (p.own) continue
    const dx = p.at[0] - ex
    const dy = p.at[1] - ey
    const dz = p.at[2] - ez
    const dist = Math.hypot(dx, dy, dz)
    if (!Number.isFinite(dist) || dist > INITIAL_NEARBY_MAX_DIST_CELLS) continue
    const slug = input.resolveSkin ? input.resolveSkin(p) : fallbackSkin(p)
    if (!slug) continue
    let inFront = true
    if (hasFwd && fwd && dist > 1e-3) {
      const dot = (dx * fwd[0] + dy * fwd[1] + dz * fwd[2]) / dist
      inFront = dot > -0.15
    }
    candidates.push({ slug, inFront, dist })
  }

  // Prioritize pedestrians in front of the spawn camera first, then nearest to the spawn eye.
  candidates.sort((a, b) => {
    if (a.inFront !== b.inFront) return a.inFront ? -1 : 1
    return a.dist - b.dist
  })

  const out: string[] = []
  const seen = new Set<string>()
  for (const c of candidates) {
    if (seen.has(c.slug)) continue
    seen.add(c.slug)
    out.push(c.slug)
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
