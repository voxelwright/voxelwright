// Resolve a fleet car's driving core: the release's cars folder for a mesh car, else the page's own copy.
import { valetAsset } from '../../../../../engine/page/valet-assets.ts'
import { carsPackFetch } from '../../../../../engine/page/pack.ts'
import { fetchStored } from '../../../../../engine/page/stored.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import { parseHeroWheels } from '../../../../../engine/page/hero-vehicle.ts'
import type { Making } from '../../../../../engine/page/living.ts'
import type { SummonOptions } from '../../../../../engine/page/summon.ts'
import type { Kept } from './street-kept.ts'
import type { LocalRealmUiDeps } from './local-ui.ts'

/** Reads a fleet car's record by its id, and says where it was. */
function fleetRecords(meshFleet: readonly string[]) {
  const fetchCarAsset = carsPackFetch(LOCAL?.street?.cars, LOCAL?.packs, fetchStored)
  return async (id: string): Promise<{ url: string; record: Kept }> => {
    // A mesh car (#584) comes from the release's cars folder (via cars.pack when packed, #1112), beside its mesh files; the page's copy is its voxel look.
    const releaseCars = meshFleet.includes(id) && LOCAL?.street?.cars ? new URL(LOCAL.street.cars, location.href) : null
    let url = releaseCars ? new URL(`${id}.json`, releaseCars) : valetAsset(`${id}.json`)
    let response = await (releaseCars ? fetchCarAsset(url.href) : fetch(url))
    // A release built before the car was added has no record of it: the page's own copy, its voxel look, is driven.
    if (releaseCars && response.status === 404) {
      url = valetAsset(`${id}.json`)
      response = await fetch(url)
    }
    if (!response.ok) throw new Error(`Could not load Valet vehicle ${id} (${response.status})`)
    return { url: url.href, record: await response.json() as Kept }
  }
}

/** The box a mesh rests in when its record does not say: four cells to one of the body's. */
export const meshBox = (size: readonly number[]): NonNullable<Making['coarseMesh']> => ({ size: [size[0] * 4, size[1] * 4, size[2] * 4], per: 4, low: [0, 0, 0] })

/** What a page knows of a fleet car that a shared world's record of it leaves out (#2447): its wheels, and the box its mesh rests in. Each car's is read once. */
export function fleetKnowledge(meshFleet: readonly string[]) {
  const read = fleetRecords(meshFleet), known = new Map<string, Promise<Pick<Making, 'ownWheels' | 'coarseMesh'> | null>>()
  return (id: string): Promise<Pick<Making, 'ownWheels' | 'coarseMesh'> | null> => {
    if (!meshFleet.includes(id)) return Promise.resolve(null)
    const was = known.get(id)
    if (was) return was
    const next = read(id).then(({ url, record }) => {
      const m = { ...record, ...record.drive }, own = m.wheelProfile === undefined ? undefined : parseHeroWheels(m.wheelProfile, url)
      return { ...(own ? { ownWheels: own } : {}), coarseMesh: m.heroRestBox ?? meshBox(m.size) }
    })
    known.set(id, next)
    next.catch(() => known.delete(id))
    return next
  }
}

export function fleetCarLoader(meshFleet: readonly string[], decodeKept: LocalRealmUiDeps['decodeKept']): SummonOptions['loadFleetCar'] {
  const read = fleetRecords(meshFleet)
  return async (id, ...finish) => {
    const { url, record } = await read(id)
    // A bus or tram has no motor on its route. Its record keeps the body a player drives beside it.
    return decodeKept(url, { ...record, ...record.drive, modelId: id }, ...finish)
  }
}
