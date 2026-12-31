// The paints a vehicle's voxel looks are repainted in (#450, #584): for each name, the colour a cell of paint takes
// for its step of grey (0 white to 14 black), the same light in a new colour. One table for the kept library
// (sf/cars.ts) and the GLB bake (sf/bake-mesh.mjs). A hero may name paints of its own (`paints` in
// sf/hero-vehicles.ts), each drawn in one of these; every hero's colours must resolve, or this module throws at load.
// Navy, green and beige take their lighter tone only for the lightest steps (chrome, a highlight): the SUV's paint was
// photographed across five steps of grey, and a step in the middle of them striped a navy or beige SUV in two tones.
import { HERO_VEHICLES } from './hero-vehicles.ts'

const BASE: Readonly<Record<string, (g: number) => number>> = Object.freeze({
  white: (g: number) => 1 + Math.max(0, Math.min(14, g - 7)),
  silver: (g: number) => 1 + Math.max(0, Math.min(14, g - 3)),
  black: (g: number) => 1 + Math.min(14, g + 4),
  red: (g: number) => 16 + 0 * 10 + (g < 5 ? 3 : g < 9 ? 4 : g < 11 ? 5 : 6),
  navy: (g: number) => 16 + 16 * 10 + (g < 4 ? 5 : 6),
  green: (g: number) => 16 + 9 * 10 + (g < 4 ? 8 : 9),
  beige: (g: number) => 16 + 3 * 10 + (g < 4 ? 0 : g < 9 ? 7 : 8),
  blue: (g: number) => 16 + 15 * 10 + (g < 5 ? 3 : g < 9 ? 4 : 5),
  taxi: (g: number) => 16 + 4 * 10 + (g < 9 ? 4 : 5),
})

const ALIASES = new Map<string, string>()
for (const h of Object.values(HERO_VEHICLES)) {
  for (const [name, base] of Object.entries(h.paints ?? {})) {
    if (Object.hasOwn(BASE, name)) throw new Error(`Hero vehicle "${h.id}" paint "${name}" shadows a base paint`)
    if (!Object.hasOwn(BASE, base)) throw new Error(`Hero vehicle "${h.id}" paint "${name}" is drawn in "${base}", which is no paint`)
    if (ALIASES.has(name) && ALIASES.get(name) !== base) throw new Error(`Hero vehicle "${h.id}" paint "${name}" is "${ALIASES.get(name)}" elsewhere`)
    ALIASES.set(name, base)
  }
  for (const c of h.colours) if (!Object.hasOwn(BASE, c) && !ALIASES.has(c)) throw new Error(`Hero vehicle "${h.id}" colour "${c}" is no paint`)
}

/** The base paint `name` is drawn in (itself, or a hero paint's base), or undefined for no paint. */
export const paintBase = (name: string) => (Object.hasOwn(BASE, name) ? name : ALIASES.get(name))

/** The colour a paint cell of grey step `g` takes in paint `name`; throws on a name that is no paint. */
export function paintColour(name: string, g: number) {
  const base = paintBase(name)
  if (!base) throw new Error(`no paint "${name}"`)
  return BASE[base](g)
}
