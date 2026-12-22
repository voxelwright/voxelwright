import { huskVariantFor } from '../../../../../engine/page/husk-car.ts'
import type { Local } from '../../../../../engine/page/local.ts'
import { fetchCarsAhead } from '../../../../../engine/page/sculpted-car-runtime/fetch-ahead.ts'
import { MARKED_PATROL } from '../../../../../engine/page/traffic-ai.ts'
import { TORO } from '../intro/act-zero.ts'

/** The car the player drives in the opening, then the police car behind it: the page does not open until both are drawn. */
export const OPENING_CARS = [TORO.model, MARKED_PATROL] as const

/** Asks for the opening's cars while the shaders compile, and not once they are done: about 30 MB on a desktop (#2385). */
export function fetchOpeningCars(page: { query: URLSearchParams; phone: boolean; budgetTier: string; shipped: Local['sculpted'] }, signal: AbortSignal): Promise<void> {
  const variant = huskVariantFor(page.query, page.phone, page.budgetTier)
  return fetchCarsAhead(OPENING_CARS, { query: page.query, variant, shipped: page.shipped, baseHref: location.href }, signal)
}
