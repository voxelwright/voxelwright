// The current street decoder reads individual GLBs. Keep the existing phone and
// base-only fallback until those builds have a compatible renderer.
import type { Local } from './local.ts'
import { hasSculptedCarManifest, sculptedCarsParam, type SculptedCarManifest } from './sculpted-car-manifest.ts'

export type ShippedSculpts = Local['sculpted']

export function streetSculptIds(
  query: Pick<URLSearchParams, 'get' | 'has'> | null,
  variant: 'desktop' | 'phone',
  names: readonly string[],
  shipped: ShippedSculpts,
): string[] {
  if (query?.has('sculptedCar')) return sculptedCarsParam(query)
  if (variant === 'phone') return []
  return (shipped ?? []).filter(s => s.lods?.length === 4 && names.includes(s.id) && hasSculptedCarManifest(s.id)).map(s => s.id)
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
