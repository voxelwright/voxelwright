// m13 tyre sidewall height and M6 tyre/rim brightness (#584), measured on the output: the car's own wheel look
// (`record.motor.wheels`, what `vehicleHero` hands the page) rebuilt into the wheel mesh the game draws
// (`buildWheelMesh`, page/wheels.ts), the way hero-modules' unit test does, then read vertex by vertex.
//   sidewall  (tyre crown radius - bead radius) / bead radius, from the tread and sidewall vertices: the share of the
//             rim's radius the rubber stands above it (a low-profile sports tyre .30-.35, an SUV's .50);
//   tyre      mean linear luminance of the rubber's albedo, and its lowest roughness (a shiny tyre draws grey);
//   rim       how much light the rim gives back against the rubber: its diffuse share plus a reflected image, never
//             below a dielectric's 4% (`give`), over the same of the tyre.
// A car whose record has no wheel look is `unmeasured`. The tread and the sidewall's moulded rings are drawn in the
// shader from the vertex's `along`/`local` and cannot be read here.
import { buildWheelMesh, decodeRimMesh } from '../../page/wheels.ts'
import { readBake } from './hms-read.mjs'

const VERT_FLOATS = 15
/** wheels.ts vertex kinds. */
const TREAD = 1, SIDEWALL = 2, MACHINED = 3
const luma = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b

/**
 * Pass limits.
 *   sidewall  at most .42, at least .25: the Interceptor's real tyres (285/30R20 rear .33, 245/40R20 front .39 of a
 *             254 mm rim radius; the Camaro 1LE the reference photo shows) and a low-profile car's range; the bake of
 *             every car draws .357 (bead seat .72 of the wheel) and the page's old default .64 draws .525.
 *   albedo    at most .02 linear: the retired .030 drew sRGB 47-51 (mid-grey) in the podium's light and .024 still 44;
 *             .013 draws about 33 (vehicle-pipeline skill, drawn tyres).
 *   rough     at least .85: hero-modules' test of the same name (the retired .62 drew grey).
 *   rimOver   at least 1.2: hero-modules' test (the rim must give back 1.2x the tyre's diffuse colour).
 */
export const TYRE_LIMITS = Object.freeze({ maxSidewall: 0.42, minSidewall: 0.25, maxAlbedo: 0.02, minRoughness: 0.85, minRimOver: 1.2 })

/** What a surface of albedo `c` and metallic `metal` gives back: its diffuse share plus a reflection, at least the 4% of a dielectric. */
const give = (c, metal) => c * (1 - metal) + Math.max(0.04, 0.04 + (c - 0.04) * metal)

/** The measures of a wheel mesh (`buildWheelMesh`'s floats) of `look`. */
export function measureWheelMesh(mesh, look = {}) {
  let outer = 0, bead = Infinity, tyre = 0, tyres = 0, roughest = 1, rim = 0, rims = 0
  const addRim = (r, g, b, metal) => { rim += luma(give(r, metal), give(g, metal), give(b, metal)); rims++ }
  for (let o = 0; o < mesh.length; o += VERT_FLOATS) {
    const kind = mesh[o + 13], radius = Math.hypot(mesh[o], mesh[o + 1])
    if (kind === TREAD || kind === SIDEWALL) {
      if (kind === TREAD) outer = Math.max(outer, radius)
      if (kind === SIDEWALL) bead = Math.min(bead, radius)
      tyre += luma(mesh[o + 6], mesh[o + 7], mesh[o + 8]); tyres++
      roughest = Math.min(roughest, mesh[o + 12])
    } else if (kind === MACHINED) addRim(mesh[o + 6], mesh[o + 7], mesh[o + 8], mesh[o + 11])
  }
  // A baked alloy centre replaces the procedural spokes with its own vertices (colour at +6, metallic at +11).
  if (look.rimMesh) {
    const data = decodeRimMesh(look.rimMesh)
    for (let o = 0; o < data.length; o += VERT_FLOATS) addRim(data[o + 6], data[o + 7], data[o + 8], data[o + 11])
  }
  const tyreAlbedo = tyres ? tyre / tyres : 0, rimGive = rims ? rim / rims : 0
  return {
    sidewall: tyres ? +((outer - bead) / bead).toFixed(3) : null,
    tyreAlbedo: +tyreAlbedo.toFixed(4), tyreRoughness: +roughest.toFixed(2),
    // The tyre gives back its diffuse colour, its sheen spread thin by its roughness.
    rimOverTyre: tyreAlbedo ? +(rimGive / tyreAlbedo).toFixed(2) : null,
  }
}

/** The faults of a `measureWheelMesh` result, as sentences. */
export function tyreFaults(m, limits = TYRE_LIMITS) {
  const faults = []
  if (m.sidewall === null) return ['the wheel mesh has no tyre']
  if (m.sidewall > limits.maxSidewall) faults.push(`tyre sidewall is ${m.sidewall} of the rim radius (limit ${limits.maxSidewall}): taller than the references' low-profile tyres (m13)`)
  if (m.sidewall < limits.minSidewall) faults.push(`tyre sidewall is ${m.sidewall} of the rim radius (at least ${limits.minSidewall}): a rubber band`)
  if (m.tyreAlbedo > limits.maxAlbedo) faults.push(`tyre albedo ${m.tyreAlbedo} is lighter than ${limits.maxAlbedo}: it draws mid-grey (M6)`)
  if (m.tyreRoughness < limits.minRoughness) faults.push(`tyre roughness ${m.tyreRoughness} is under ${limits.minRoughness}: it wears a grey sheen (M6)`)
  if (m.rimOverTyre !== null && m.rimOverTyre < limits.minRimOver) faults.push(`the rim gives back ${m.rimOverTyre}x the tyre's light (at least ${limits.minRimOver}): the tyre reads lighter than the rim (M6)`)
  return faults
}

export const gate = {
  id: 'tyres',
  defects: ['m13', 'M6'],
  reads: 'bake',
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: TYRE_LIMITS, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const look = bake.record.motor?.wheels
    if (!look) return { status: 'unmeasured', measure: null, limit: TYRE_LIMITS, where: null, note: `${id}'s record has no wheel look (motor.wheels)` }
    const measure = measureWheelMesh(buildWheelMesh(look), look), faults = tyreFaults(measure)
    return { status: faults.length ? 'fail' : 'pass', measure, limit: TYRE_LIMITS, where: null, note: faults.join('; ') }
  },
}
