// Resolves which shipped sculpted vehicles activate in the street runtime (#2161, #2208).
// Supports both 5-GLB release sets (`hi` + `lods[0..3]` on desktop) and two-file VLOD1 packages
// (`_base.vlod` L1..L4 at boot + on-demand `_hi.glb` L0 on desktop, L1..L4 only on phone).
import type { Local } from './local.ts'
import { getSculptedCarManifest, resolveSculptedCarAssets, sculptedCarsParam, type ResolvedSculptedCarAssets, type SculptedCarManifest, type ShippedSculptedPackage } from './sculpted-car-manifest.ts'

export type ShippedSculpts = Local['sculpted']

/** Activation and loading must agree when a release contains both formats. */
export function streetSculptSource(car: ShippedSculptedPackage, variant: 'desktop' | 'phone') {
  if (variant === 'desktop' && car.lods?.length === 4) return 'glb'
  return car.format === 'vlod1' && car.base?.url ? 'vlod1' : null
}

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
    const manifest = getSculptedCarManifest(s.id)
    if (!manifest) continue
    const source = streetSculptSource(s, variant)
    if (source === 'glb' || (source === 'vlod1' && manifest.vlodStreetReady)) add(s.id)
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

export interface StreetCarAssetOptions {
  readonly query: Pick<URLSearchParams, 'get' | 'has'> | null
  readonly variant: 'desktop' | 'phone'
  readonly shipped: ShippedSculpts
  readonly baseHref?: string
}

/** The files the street loads for a car this release ships, or null when it draws no such car. */
export function streetCarAssets(id: string, { query, variant, shipped, baseHref }: StreetCarAssetOptions): ResolvedSculptedCarAssets | null {
  const manifest = getSculptedCarManifest(id)
  const car = shipped?.find(s => s.id === id)
  if (!manifest || !car || !streetSculptIds(query, variant, [id], shipped).includes(id)) return null
  const packed = streetSculptSource(car, variant) === 'vlod1'
  return resolveSculptedCarAssets(packed ? manifest : withReleaseAssets(manifest, shipped), query, baseHref, packed ? car : null, variant === 'phone')
}
