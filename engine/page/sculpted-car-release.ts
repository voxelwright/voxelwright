// Resolves which shipped sculpted vehicles activate in the street runtime (#2161, #2208).
// Supports both 5-GLB release sets (`hi` + `lods[0..3]` on desktop) and two-file VLOD1 packages
// (`_base.vlod` L1..L4 at boot + on-demand `_hi.glb` L0 on desktop, L1..L4 only on phone).
import type { Local } from './local.ts'
import { getSculptedCarManifest, hasSculptedCarManifest, sculptedCarsParam, type SculptedCarManifest } from './sculpted-car-manifest.ts'

export type ShippedSculpts = Local['sculpted']

export function streetSculptIds(
  query: Pick<URLSearchParams, 'get' | 'has'> | null,
  variant: 'desktop' | 'phone',
  names: readonly string[],
  shipped: ShippedSculpts,
): string[] {
  const raw = query?.get('sculptedCar')?.trim() ?? ''
  if (raw === '0' || raw === 'false') return []
  const out: string[] = []
  const seen = new Set<string>()
  const add = (id: string) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push(id)
  }
  for (const s of shipped ?? []) {
    if (!s || !names.includes(s.id)) continue
    const hasVlod = s.format === 'vlod1' && Boolean(s.base?.url)
    const hasFullLods = s.lods?.length === 4
    if (hasFullLods && variant !== 'phone' && hasSculptedCarManifest(s.id)) {
      add(s.id)
    } else if (hasVlod && (!s.lods || variant === 'phone') && getSculptedCarManifest(s.id)?.vlodStreetReady) {
      add(s.id)
    }
  }
  if (query?.has('sculptedCar')) {
    for (const id of sculptedCarsParam(query)) add(id)
  }
  return out
}

export function withReleaseAssets(manifest: SculptedCarManifest, shipped: ShippedSculpts): SculptedCarManifest {
  const car = shipped?.find(s => s.id === manifest.id)
  if (car?.lods?.length !== 4) return manifest
  const spec = (asset: typeof car.hi) => ({ urls: [asset.url], sha256: asset.sha256 })
  const understructure = car.understructure ? spec(car.understructure) : undefined
  return {
    ...manifest,
    assets: {
      near: spec(car.hi),
      traffic: spec(car.lods[0]),
      coarse: car.lods.slice(1).map(spec),
      ...(understructure ? { understructure } : {}),
    },
  }
}
