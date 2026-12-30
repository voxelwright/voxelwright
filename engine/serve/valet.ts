// What a page asks of the valet of a shared world (#2447), checked: a car to be brought out, or the one it drives to be
// mended or put back on its wheels. Everything in it comes from a stranger. What comes of it is rules/valet.ts's.
import { controlsOf } from '../page/living.ts'
import type { Controls } from '../page/living/types.ts'
import type { ValetAsk } from '../rules/valet.ts'
import type { Vec3 } from '../rules/records.ts'
import { text } from '../text.mjs'
import { ID, strangerControls, whole } from './protocol.ts'

/** The id of a car the valet brought: nothing else in a world may be called so. */
export const VALET_ID = /^valet-[a-z0-9]{6,16}$/
/** How long a side of a car may be, in cells (a bus is longer than a thing a stranger makes), how many cells its box holds, how many rows its cells come in, and how many places are looked at. */
export const SIDE = 160, BOX = 96 ** 3, ROWS = 24_000, SPOTS = 12
/** The most bytes such an ask may be. */
export const VALET_MOST = 1 << 20

/** What a stranger sent, taken for an object here: `valetAsk` answers anything else in its first line. `strangerControls` checks `controls`. */
export interface ValetSent {
  controls: Controls
  [field: string]: unknown
}

/** An ask of the valet, checked. */
export type CheckedValetAsk = (ValetAsk & { op: 'bring' }) | { by: string; op: 'mend' | 'right'; id: string }

/**
 * `{by, id, name, size, cells, controls, spots}`: a car, its cells as rows in its own box (x0, x1, y, z, kind) and
 * places it may stand, best first ([x, y, z, heading]); or `{by, mend: id}`, or `{by, right: id}`. A string says what is wrong.
 */
export function valetAsk(body: ValetSent | null | undefined): CheckedValetAsk | string {
  if (!body || typeof body !== 'object') return 'an ask is an object'
  const by = typeof body.by === 'string' ? body.by.slice(0, 24) : ''
  if (!by || by.includes('/')) return 'say who you are: "by"'
  for (const op of ['mend', 'right'] as const) if (body[op] !== undefined) return typeof body[op] === 'string' && ID.test(body[op]) ? { by, op, id: body[op] } : 'a car is named by its id'
  const { id, size, cells, controls, spots } = body, name = text(body.name, 40)
  if (typeof id !== 'string' || !VALET_ID.test(id)) return 'a car of the valet has an id of its own'
  if (!name) return 'a car has a name'
  if (!Array.isArray(size) || size.length !== 3 || !size.every((v) => whole(v, SIDE) && v >= 1) || size[0] * size[1] * size[2] > BOX) return `a car is at most ${SIDE} cells along a side`
  if (!Array.isArray(cells) || !cells.length || cells.length % 5 || cells.length > ROWS * 5 || !cells.every((v) => whole(v, 65535))) return `a car's cells are at most ${ROWS} rows of five whole numbers`
  for (let i = 0; i < cells.length; i += 5) {
    if (!(cells[i] >= 0 && cells[i] < cells[i + 1] && cells[i + 1] <= size[0] && cells[i + 2] >= 0 && cells[i + 2] < size[1] && cells[i + 3] >= 0 && cells[i + 3] < size[2] && cells[i + 4] > 0)) return 'a car\'s cells lie in its own box'
  }
  const why = strangerControls(controls, size, SIDE)
  if (why) return why
  if (controls.scheme !== 'drive' || !controls.motor.feet.length) return 'what the valet brings is driven, on wheels'
  if (controls.fine !== undefined) return 'the valet brings a car by its mesh, not by finer cells'
  const { mass, sport, heavy } = controls.motor
  if ([sport, heavy].some((v) => v !== undefined && !(v >= 0 && v <= 1)) || (mass?.mass !== undefined && !(mass.mass >= 50 && mass.mass <= 40_000))) return 'a car weighs what a car does'
  if (!Array.isArray(spots) || !spots.length || spots.length > SPOTS || !spots.every((s) => Array.isArray(s) && s.length === 4 && s.slice(0, 3).every((v) => whole(v)) && Number.isFinite(s[3]) && Math.abs(s[3]) < 100)) return `where it may stand is 1 to ${SPOTS} places, each [x, y, z, heading]`
  return { by, op: 'bring', id, name, size: [...size] as Vec3, cells, controls: controlsOf(controls)!, spots: spots.map(([x, y, z, heading]) => ({ x, y, z, heading })) }
}
