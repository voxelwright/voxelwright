// The hero vehicles (#584): one table of what each curve-sliced car is baked from and how, read by every caller
// that bakes, serves or checks one (sf/cars.mjs, serve.mjs's workbench bake, sf/workbench.mjs and its diff oracle),
// so a new car is one entry here plus its reviewed masks (sf/masks/<id>/) and cut spec (sf/cars/<id>-cuts.mjs).
// Plain data only: importing it loads no wasm.
import { homedir } from 'node:os'
import { join } from 'node:path'

const BENCH = join(homedir(), '.village', 'engine', 'asset-bench')

/**
 * `pose` is what `bakeGlbToCar` poses the source with and what the reviewed mask's `projection.pose` is bound to;
 * `glbs` are the file names `sf/cars.mjs --baked <dir>` looks for; `glb` the workbench's default source; `refs` the
 * reference pack (`manifest.json`) its `--refs` crops compare against.
 */
export const HERO_VEHICLES = Object.freeze({
  suv: Object.freeze({
    id: 'suv',
    name: 'Richter K3',
    pose: Object.freeze({ long: 184, pad: 2, fitTall: 0.357, fitWide: 0.4013, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 }),
    cabin: 'suv',
    panoramicRoof: false,
    tail: 'loop',
    colours: Object.freeze(['white', 'black', 'green', 'beige', 'navy', 'red']),
    glbs: Object.freeze(['richter-k3-lci.glb', 'richter-k3.glb', 'suv.glb', 'bmw-views2-colour.glb', 'bmw-views2.glb']),
    glb: join(BENCH, 'richter-k3-v2', 'out', 'richter-k3-lci.glb'),
    refs: join(BENCH, 'richter-refs'),
  }),
  // Car #2: the Caliber Interceptor, a two-door V8 muscle coupe, by default in Bay Highway Patrol black-and-white.
  patrol: Object.freeze({
    id: 'patrol',
    name: 'Caliber Interceptor',
    pose: Object.freeze({ long: 191, pad: 2, fitTall: 0.282, fitWide: 0.397, flipFront: false, symmetrize: true, bilateralIters: 5, creaseCos: 0.72 }),
    cabin: 'patrol',
    panoramicRoof: false,
    powertrain: 'combustion',
    handling: 'patrol',
    badges: false,
    colours: Object.freeze(['patrol', 'black', 'white', 'red', 'blue', 'silver']),
    glbs: Object.freeze(['patrol-v1-split.glb', 'patrol.glb']),
    glb: join(BENCH, 'patrol-v1', 'out', 'patrol-v1-split.glb'),
    refs: join(BENCH, 'patrol-refs'),
  }),
})

/** The hero entry for `id`, or null for a car that is not a hero. */
export const heroVehicle = (id) => (Object.hasOwn(HERO_VEHICLES, id) ? HERO_VEHICLES[id] : null)

/**
 * `bakeGlbToCar` options for hero `id` (its pose, cabin, wheels and paints, name, powertrain and handling), or null
 * for a car that is not a hero. Callers spread their own overrides after it.
 */
export function heroBakeOptions(id) {
  const h = heroVehicle(id)
  if (!h) return null
  return {
    hero: true,
    name: h.name,
    ...h.pose,
    cabin: h.cabin,
    panoramicRoof: h.panoramicRoof,
    colours: [...h.colours],
    ...(h.tail ? { tail: h.tail } : {}),
    ...(h.powertrain ? { powertrain: h.powertrain } : {}),
    ...(h.handling ? { handling: h.handling } : {}),
    ...(h.badges === false ? { badges: false } : {}),
  }
}

/** Bake presets for cars baked in a style that is no hero's (serve.mjs's workbench bake). */
const STYLE_PRESETS = Object.freeze({
  saloon: Object.freeze({ long: 184, fitTall: 0.307, fitWide: 0.3945, cabin: 'saloon', bilateralIters: 3, panoramicRoof: true, colours: Object.freeze(['white', 'black', 'red', 'navy', 'silver']) }),
})

/**
 * The bake options a workbench bake of asset `id` in `style` starts from: hero `id`'s own entry; else the shape,
 * cabin, paints, tail and handling of the hero or preset named `style`, without becoming that hero (no `hero` flag, no
 * name); else none. A custom asset baked in the `suv` style takes the Richter K3's proportions and paints this way.
 */
export function bakeDefaults(id, style) {
  const own = heroBakeOptions(id)
  if (own) return own
  const shaped = heroBakeOptions(style)
  if (shaped) {
    const { hero: _hero, name: _name, ...shape } = shaped
    return shape
  }
  if (!Object.hasOwn(STYLE_PRESETS, style)) return {}
  const { colours, ...preset } = STYLE_PRESETS[style]
  return { ...preset, colours: [...colours] }
}
