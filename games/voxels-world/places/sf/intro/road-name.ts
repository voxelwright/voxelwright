// The road the intro's chase is on, by metres along its route (#712), for the place's name bottom left (bay.ts
// `nameRoad`). The map's nearest way does not know decks or carriageways: on the elevated I-80 it named the streets
// under it, and on 101 South the northbound side. The route does know, so while the chase is on it, it names the road.
//
// Strictly erasable TypeScript: Node tests it (test/intro-hud-rules.mjs).
import { CHASE_ROUTE } from './chase-route.ts'

/**
 * The road at `metres` along the chase's route: the Bay Bridge's west span to the Rincon anchorage, I-80 West through
 * SoMa and on the ramp until it joins 101, then US-101 South. The street comes first and the bridge after a " · ",
 * as the label's street and its place are written (play-hud.ts reads the part before the dot as the street, so
 * landing off the bridge onto I-80 West is not a new arrival).
 */
export function chaseRoadName(metres: number): string {
  const { anchorage, lick } = CHASE_ROUTE.marks
  if (!(metres >= anchorage)) return 'I-80 West · Bay Bridge'
  if (metres < lick) return 'I-80 West'
  return 'US-101 South'
}
