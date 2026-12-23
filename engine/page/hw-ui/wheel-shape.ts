// The weapon wheel's shape, once for both of its renderers (#2414): the SVG on the page (radial.ts) and the glass the
// hardware pass draws (wgsl/wheel.ts). Units are those of a 208 box round the middle. The pass draws under the page's
// silhouettes and names, so a wall that moved in one and not the other would leave a name on a wall.

/** Bays round the wheel. */
export const WHEEL_BAYS = 8
/** Apothems of its octagons: the chassis and its chamfer, the line of the LEDs, the bays' outer and inner walls, the hub's ring and its glass. */
export const CHASSIS = 104, CHAMFER = 101.2, GROOVE = 97, OUTER = 90.2, INNER = 46.6, RING = 42.4, GLASS = 38.4
/** The chassis from a joint to a bay's side, half an LED's length, a bay's corner radius, and where a joint's two screws stand from it, along the rim. */
export const SEAM = 4.6, LED = 26, ROUND = 4.4, SCREW = 34.8
/**
 * What a bay holds stands where its glass is widest: a corner bay's is out at its side, level with the hub's corner, the
 * top and bottom bays' by the rim. How far from the pane's middle, across and down the screen, to the side the bay is on.
 */
export const CORNER_WORDS = [3.6, -2.8] as const, UPRIGHT_WORDS = 2.6
/** Half the width of the channel an LED lies in, and of its lens. */
export const CHANNEL = 2, LENS = 1.3
/** What the pass draws past the chassis, for its shadow and the lit LED's light. */
export const WHEEL_MARGIN = 16

/** What the pass has to know of a wheel. Bays count from the top, clockwise; -1 is none. */
export interface WheelState {
  /** The bay whose walls glow. */
  readonly lit: number
  /** The bay of what is in hand: its LED stays lit. */
  readonly held: number
  /** One bit a bay, set for the empty ones. */
  readonly empty: number
}
/** The wheel says its state in attributes on its own element, so the pass reads it without the page handing it over. */
export const WHEEL_ATTR = Object.freeze({ lit: 'data-bay-lit', held: 'data-bay-held', empty: 'data-bay-empty' })
export function readWheelState(el: Pick<Element, 'getAttribute'>): WheelState {
  const bay = (name: string) => { const n = Number(el.getAttribute(name) ?? -1); return Number.isInteger(n) && n >= 0 && n < WHEEL_BAYS ? n : -1 }
  return { lit: bay(WHEEL_ATTR.lit), held: bay(WHEEL_ATTR.held), empty: (Number(el.getAttribute(WHEEL_ATTR.empty)) || 0) & 0xff }
}
