// The opening owns the start only for a new solo game or an explicit replay.
// A visit from an older build without an intro record is a returning player too.
import { huskStreet, type HuskStreetPass } from '../../../../../engine/page/husk-car.ts'
import type { Living, Thing } from '../../../../../engine/page/living.ts'
import { replayIntro } from '../../../../../engine/page/remember.ts'
import type { IntroRecord, Save } from '../../../../../engine/page/save.ts'
import { introSession } from '../../../../../engine/page/driver.ts'

// Just under seven degrees above the horizon. Keep the same sun through
// the handoff so the street outside the workshop does not jump to noon.
export const BAY_DAWN_HOUR = 6.48
/** The opening's load budget for the first street and vehicle models, including a cold restart inside Bay 2. */
export const OPENING_WAIT_S = 90

/** On a fresh drive or a resumed visit the first car waits for the renderer's
 * initial pipelines. A failed or superseded model can be released right away. */
export async function waitForOpeningCar(alive: Pick<Living, 'heroStatus' | 'pieces'>, car: Thing, live: () => boolean = () => true) {
  const until = performance.now() + OPENING_WAIT_S * 1000
  while (car.alive && live()) {
    const factory = car.coarseMesh && car.husk && !car.hero
    const status = car.hero || factory ? alive.heroStatus(car).status : 'ready'
    // A streamed Factory pack can still be uploading after the solver
    // starts. The mesh pass hides this exact body's cells when it takes over.
    if (car.state && status === 'ready' && (!factory || alive.pieces(car).body?.meshDrawn)) return true
    if (status === 'failed' || performance.now() >= until) return false
    await new Promise(requestAnimationFrame)
  }
  return false
}

/** Whether a model's full mesh is on the GPU, or has failed and is not worth a wait. Until then its car is drawn as
 * the plain body it collides with. */
export const modelSettled = (street: Pick<HuskStreetPass, 'hasFullPackReady' | 'packError'> | null, id: string) =>
  !street || Boolean(street.packError?.(id)) || Boolean(street.hasFullPackReady?.(id, true))

/** Waits until a model's cars are drawn as themselves. False when its mesh has not come in time. A mesh that failed is asked
 * for again meanwhile and is no reason to go on: this is for a car that must not be a stand-in, such as the police's. Where
 * the page draws no mesh cars there is nothing to wait for; a mesh pass lost during the wait is waited for too. */
export async function waitForModel(id: string, live: () => boolean, until = performance.now() + OPENING_WAIT_S * 1000): Promise<boolean> {
  for (let known = false; live();) {
    const pass = huskStreet()
    if (pass?.knowsModel?.(id)) known = true
    else if (!known) return true
    if (known && pass?.hasFullPackReady?.(id, true)) return true
    if (performance.now() >= until) return false
    await new Promise(requestAnimationFrame)
  }
  return false
}

/** Off by the owner's call (2026-12-23): nobody is put into the opening unasked, a new player lands in the city as a
 * returning one does. `?intro=1`, `?newGame=1` and the settings' "Play the intro" still play it. True puts it back on a first visit. */
export const OPENING_ON_FIRST_VISIT = false

export function startOpening(query: URLSearchParams, saved: IntroRecord | null | undefined, returning: boolean, publicGame: boolean, firstVisit: boolean = OPENING_ON_FIRST_VISIT): boolean {
  if (query.get('delivery') === '1' || query.has('shared') || query.has('realm') || query.has('join') || query.has('lobbies') || query.has('scenario')) return false
  if (query.has('intro')) return query.get('intro') === '1'
  if (query.has('at') || query.has('ll') || query.has('first') || query.has('arrival') || query.has('boards') || query.has('studio') || query.has('headless')) return false
  if (saved ? saved.state !== 'unseen' : returning) return false
  return query.get('newGame') === '1' || (firstVisit && (publicGame || !query.size))
}

/** The old highway is retained for the long-distance driving checks only. */
export const highwayTest = (q: URLSearchParams) => q.get('route') === '101'

/** Decide on the run synchronously, before another tab can finish while the world loads. */
export function bindOpening(store: Save, play: boolean, stale: () => void) {
  const previous = store.get('intro')
  if (play) {
    if (!previous) {
      store.set('intro', { state: 'unseen' })
      store.flush()
    } else if (previous.state !== 'unseen') replayIntro(store)
  }
  return introSession(store, stale)
}

export function afterOpening(href: string): string {
  const url = new URL(href)
  for (const key of ['intro', 'newGame', 'from', 'handover', 'police', 'route']) url.searchParams.delete(key)
  return url.toString()
}
