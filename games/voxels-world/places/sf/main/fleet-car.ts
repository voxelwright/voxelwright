// Resolve both the driving core and the mesh URLs from the selected source.
// A broken local candidate must never silently show the installed car.
import { valetAsset } from '../../../../../engine/page/valet-assets.ts'
import { carsPackFetch } from '../../../../../engine/page/pack.ts'
import { fetchStored } from '../../../../../engine/page/stored.ts'
import { huskCandidate } from '../../../../../engine/page/husk-car.ts'
import { LOCAL } from '../../../../../engine/page/local.ts'
import type { SummonOptions } from '../../../../../engine/page/summon.ts'
import type { Kept } from './street-kept.ts'
import type { LocalRealmUiDeps } from './local-ui.ts'

export function fleetCarLoader(meshFleet: readonly string[], decodeKept: LocalRealmUiDeps['decodeKept']): SummonOptions['loadFleetCar'] {
  const fetchCarAsset = carsPackFetch(LOCAL?.street?.cars, LOCAL?.packs, fetchStored)
  const candidate = huskCandidate(location.href)
  return async (id, ...finish) => {
    if (candidate?.id === id) {
      const url = new URL(candidate.core, location.href)
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) throw new Error(`Missing Factory core for ${candidate.name} (${response.status})`)
      const record = await response.json() as Kept
      const wheel = record.motor?.wheels?.wheelId
      if (wheel) {
        const { loadWheelPack, assertValidWheelId } = await import('../../../../../engine/page/wheel-pack.ts')
        assertValidWheelId(wheel)
        if (!await loadWheelPack(wheel, { urls: [`/workbench/asset/wheels/${wheel}.bin`] })) throw new Error(`Missing Factory wheel ${wheel}`)
      }
      return decodeKept(url.href, { ...record, modelId: id, husk: { desktop: candidate.pack('desktop'), phone: candidate.pack('phone') } }, ...finish)
    }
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
    const record = await response.json() as Kept
    // A bus or tram has no motor on its route. Its record keeps the body a player drives beside it.
    return decodeKept(url.href, { ...record, ...record.drive, modelId: id }, ...finish)
  }
}
