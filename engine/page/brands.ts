/** Fictional vehicle emblems shared by the page, asset pipelines, and vehicle sculpts. */
export const BRAND_IDS = ['adler', 'caliber', 'hoshi', 'jager', 'kensho', 'marconi', 'richter', 'steiner', 'toro', 'valor'] as const
export type BrandId = (typeof BRAND_IDS)[number]

export interface CarBrand {
  id: BrandId
  name: string
  iconUrl: string
  badgeUrl: string
}

// This path resolves from page/ in development and from assets/ in a bundled build.
const brandDir = new URL('../page/brands/', import.meta.url)
const brands = new Map<string, CarBrand>(BRAND_IDS.map((id) => [id, {
  id,
  name: id === 'jager' ? 'Jäger' : id[0].toUpperCase() + id.slice(1),
  iconUrl: new URL(`${id}-icon.webp`, brandDir).href,
  badgeUrl: new URL(`${id}-badge.webp`, brandDir).href,
}]))

const fleetAliases: ReadonlyMap<string, BrandId> = new Map([
  ['saloon', 'marconi'], ['polygon', 'marconi'], ['suv', 'richter'], ['patrol', 'caliber'],
  ['pious', 'kensho'], ['rove', 'kensho'], ['furia', 'toro'], ['paymo', 'jager'],
])

/** Maps fleet, Valet and vehicle library ids to their shipped emblems. */
export function brandForCar(id: string | null | undefined): CarBrand | null {
  if (!id) return null
  const brand = fleetAliases.get(id) ?? BRAND_IDS.find((prefix) => id.startsWith(prefix))
  return brand ? brands.get(brand)! : null
}

/** Some live and saved vehicles carry only a display name. Match a whole brand word there. */
export function brandForCarName(name: string): CarBrand | null {
  const make = name.trimStart().split(/\s+/, 1)[0].toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
  return brands.get(make) ?? null
}

/** Street paint and service variants can change the display name without changing the make. */
export function brandForVehicle({ modelId, name }: { modelId?: string; name: string }): CarBrand | null {
  return modelId ? brandForCar(modelId) : brandForCarName(name)
}

/** Resolve an encoded Podium bake path, including older records with a generic filename. */
export function brandForBake(car: string, carName: string): CarBrand | null {
  const file = car.slice(car.lastIndexOf('/') + 1)
  return brandForCar(file.replace(/\.json$/i, '')) ?? brandForCarName(carName)
}

/** Marks are decorative beside a visible model name. Remove the source when the selection is unbranded. */
export function setBrandMark(image: HTMLImageElement, url: string | undefined) {
  if (image.getAttribute('src') !== (url ?? null)) {
    if (url) image.src = url
    else image.removeAttribute('src')
  }
  image.hidden = !url
}
