// What is under a point of the full map (#3160): one answer, which the pointer's hover and its click both go by.
import type { PinClusterItem } from "../map-search.ts"
import type { MapPlace } from "../nav-data.ts"
import type { FullMark, MapMarker } from "./types.ts"

/** Left, top, right and bottom, in the map's own CSS pixels. */
export type PickBox = readonly [number, number, number, number]

/** What a point can pick. `mark` is another player or the player's own car, `chosen` is the pin of the place already chosen. */
export type MapTarget =
  | { readonly kind: 'north' }
  | { readonly kind: 'mark'; readonly mark: FullMark }
  | { readonly kind: 'result'; readonly cluster: PinClusterItem }
  | { readonly kind: 'marker'; readonly marker: MapMarker }
  | { readonly kind: 'place'; readonly place: MapPlace }
  | { readonly kind: 'chosen' }

/**
 * Something the full map drew in its last frame. The code that draws it adds it, in the order it is drawn, so its area is
 * never worked out twice. A thing pointed at is drawn larger, but its area here is the one it has when it is not: an area
 * that grew under the pointer would move from under it again.
 */
export interface DrawnTarget {
  readonly target: MapTarget
  /** The pin: its middle, how far out it is drawn, and how far from its middle a press still counts. Null for a name alone. */
  readonly pin: { readonly x: number; readonly y: number; readonly r: number; readonly reach: number } | null
  /** Its name's box, or null if no name was drawn. */
  readonly name: PickBox | null
}

export interface MapHit { readonly target: MapTarget; readonly by: 'pin' | 'name' }

/** How near a pin's middle counts, in CSS pixels. */
export const PIN_REACH = 24
/** How far outside a name a finger still counts: a 20 px name is then 34 px tall. A mouse has to be on it. More than this, and a phone's map has too little left to set a free point on. */
export const FINGER_REACH = 7

/** The more important first. */
const ORDER: Record<MapTarget['kind'], number> = { north: 0, mark: 1, result: 2, marker: 3, place: 4, chosen: 5 }
/** These lie over the rest of the map, so their names as well as their pins come before everything else. */
const OVER = new Set<MapTarget['kind']>(['north', 'mark'])

const outside = ([x0, y0, x1, y1]: PickBox, x: number, y: number) => Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1))

/**
 * What is under a point, and whether by its pin or its name; null is empty map.
 *
 * Where things overlap: the compass, the other players and the player's own car come first. Then a pin beats a name; of
 * two pins the more important kind wins (`ORDER`), then the nearer; of two names the one drawn on top. Where nothing is
 * drawn right under the point, being near still counts: the nearest edge wins, a pin's or a name's alike, and the more
 * important kind only where two are as near.
 */
export function targetAt(drawn: readonly DrawnTarget[], x: number, y: number, finger = false): MapHit | null {
  let best: MapHit | null = null, rank = Infinity, least = Infinity, kind = Infinity
  const offer = (target: MapTarget, by: MapHit['by'], r: number, d: number) => {
    const k = ORDER[target.kind]
    if (r < rank || (r === rank && (d < least || (d === least && k < kind)))) { rank = r; least = d; kind = k; best = { target, by } }
  }
  drawn.forEach(({ target, pin, name }, i) => {
    const order = ORDER[target.kind], over = OVER.has(target.kind)
    if (pin) {
      const d = Math.hypot(pin.x - x, pin.y - y)
      if (d <= pin.r) offer(target, 'pin', over ? order : 10 + order, d)
      else if (d < pin.reach) offer(target, 'pin', 30, d - pin.r)
    }
    if (name) {
      const d = outside(name, x, y)
      if (d === 0) offer(target, 'name', over ? order + 0.5 : 20, -i)
      else if (finger && d <= FINGER_REACH) offer(target, 'name', 30, d)
    }
  })
  return best
}
