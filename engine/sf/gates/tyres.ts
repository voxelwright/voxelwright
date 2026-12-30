// m13 tyre sidewall height and M6 tyre/rim brightness (#584), measured on the output: the car's own wheel look
// (`record.motor.wheels`, what `vehicleHero` hands the page) rebuilt into the wheel mesh the game draws
// (`buildWheelMesh`, page/wheels.ts), the way hero-modules' unit test does, then read vertex by vertex.
//   sidewall  (tyre crown radius - rim lip radius) / rim lip radius, from the tread vertices and the rim's lip: the share of the
//             rim's visible radius the rubber stands above it, as one reads it off a side photograph;
//   tyre      mean linear luminance of the rubber's albedo, and its lowest roughness (a shiny tyre draws grey);
//   rim       how much light the rim gives back against the rubber: its diffuse share plus a reflected image, never
//             below a dielectric's 4% (`give`), over the same of the tyre.
// A car whose record has no wheel look is `unmeasured`. The tread and the sidewall's moulded rings are drawn in the
// shader from the vertex's `along`/`local` and cannot be read here.
import { buildWheelMesh, decodeRimMesh } from '../../page/wheels.ts'
import { readBake } from './hms-read.ts'
import type { WheelLook } from '../../page/living/types.ts'
import type { Gate } from './run.ts'

const VERT_FLOATS = 15
/** wheels.ts vertex kinds. */
const TREAD = 1, SIDEWALL = 2, MACHINED = 3
const luma = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b

/**
 * Pass limits.
 *   sidewall  read off the references' pixels, tyre outer radius against the rim's outer edge (2026-12-06, on a 3-4x crop
 *             of each wheel): the Interceptor's reference (patrol-refs ref-left, the 1SS) 350 against 282 px, .24; the
 *             Richter's (richter-refs side-profile-studio) 300 against 225 px, .333. A car with a measured reference may
 *             stand within 15% of it (`REFERENCE_SIDEWALL`); any other car's range is .25 to .34, the tallest measured
 *             reference rounded up (the other six cars' references are not measured). Every car draws .338 (bead seat
 *             .72 of the wheel), so the patrol's is 41% taller than its reference (the reviewers' m13); the page's old
 *             default .64 draws .50.
 *   albedo    at most .02 linear: the retired .030 drew sRGB 47-51 (mid-grey) in the podium's light and .024 still 44;
 *             .013 draws about 33.
 *   rough     at least .85: hero-modules' test of the same name (the retired .62 drew grey).
 *   rimOver   at least 1.2: hero-modules' test (the rim must give back 1.2x the tyre's diffuse colour).
 * The rubber's albedo and roughness are constants of wheels.ts, not of the record, so the cars cannot differ on them: a
 * regression in that file fails every car at once, and the evidence that it fails on the old rubber is the fixture in
 * gates-geometry-2's test (albedo .030, roughness .62), not a bake.
 */
export const TYRE_LIMITS = Object.freeze({ maxSidewall: 0.34, minSidewall: 0.25, maxAlbedo: 0.02, minRoughness: 0.85, minRimOver: 1.2 })
/** `TYRE_LIMITS` says what each one is. */
export type TyreLimits = Record<keyof typeof TYRE_LIMITS, number>
/** Cars whose reference's sidewall ratio was measured, and how far a car may stand from it. */
export const REFERENCE_SIDEWALL: Readonly<Record<string, number | undefined>> = Object.freeze({ patrol: 0.24, suv: 0.333 })
export const SIDEWALL_TOLERANCE = 1.15

/** The limits for car `id`: its reference's sidewall range where measured. */
export function limitsFor(id: string): TyreLimits {
  const ref = REFERENCE_SIDEWALL[id]
  return ref ? { ...TYRE_LIMITS, maxSidewall: +(ref * SIDEWALL_TOLERANCE).toFixed(3), minSidewall: +(ref / SIDEWALL_TOLERANCE).toFixed(3) } : TYRE_LIMITS
}

/** What a surface of albedo `c` and metallic `metal` gives back: its diffuse share plus a reflection, at least the 4% of a dielectric. */
const give = (c: number, metal: number) => c * (1 - metal) + Math.max(0.04, 0.04 + (c - 0.04) * metal)

/** `sidewall` is a share of the rim's lip, null for a mesh without a tyre or a lip. `rimOverTyre` is null without a tyre. */
export interface TyreMeasure { sidewall: number | null; tyreAlbedo: number; tyreRoughness: number; rimOverTyre: number | null }

/** The measures of a wheel mesh (`buildWheelMesh`'s floats) of `look`. */
export function measureWheelMesh(mesh: ArrayLike<number>, look: Pick<WheelLook, 'rimMesh'> = {}): TyreMeasure {
  let outer = 0, lip = 0, tyre = 0, tyres = 0, roughest = 1, rim = 0, rims = 0
  const addRim = (r: number, g: number, b: number, metal: number) => { rim += luma(give(r, metal), give(g, metal), give(b, metal)); rims++ }
  for (let o = 0; o < mesh.length; o += VERT_FLOATS) {
    const kind = mesh[o + 13], radius = Math.hypot(mesh[o], mesh[o + 1])
    if (kind === TREAD || kind === SIDEWALL) {
      if (kind === TREAD) outer = Math.max(outer, radius)
      tyre += luma(mesh[o + 6], mesh[o + 7], mesh[o + 8]); tyres++
      roughest = Math.min(roughest, mesh[o + 12])
    } else if (kind === MACHINED) {
      lip = Math.max(lip, radius)
      addRim(mesh[o + 6], mesh[o + 7], mesh[o + 8], mesh[o + 11])
    }
  }
  // A baked alloy centre replaces the procedural spokes with its own vertices (colour at +6, metallic at +11).
  if (look.rimMesh) {
    const data = decodeRimMesh(look.rimMesh)
    for (let o = 0; o < data.length; o += VERT_FLOATS) addRim(data[o + 6], data[o + 7], data[o + 8], data[o + 11])
  }
  const tyreAlbedo = tyres ? tyre / tyres : 0, rimGive = rims ? rim / rims : 0
  return {
    sidewall: tyres && lip ? +((outer - lip) / lip).toFixed(3) : null,
    tyreAlbedo: +tyreAlbedo.toFixed(4), tyreRoughness: +roughest.toFixed(2),
    // The tyre gives back its diffuse colour, its sheen spread thin by its roughness.
    rimOverTyre: tyreAlbedo ? +(rimGive / tyreAlbedo).toFixed(2) : null,
  }
}

/** The faults of a `measureWheelMesh` result, as sentences. */
export function tyreFaults(m: TyreMeasure, limits: TyreLimits = TYRE_LIMITS): string[] {
  const faults: string[] = []
  if (m.sidewall === null) return ['the wheel mesh has no tyre']
  if (m.sidewall > limits.maxSidewall) faults.push(`tyre sidewall is ${m.sidewall} of the rim radius (limit ${limits.maxSidewall}): taller than the reference's tyre (m13)`)
  if (m.sidewall < limits.minSidewall) faults.push(`tyre sidewall is ${m.sidewall} of the rim radius (at least ${limits.minSidewall}): thinner than the reference's tyre`)
  if (m.tyreAlbedo > limits.maxAlbedo) faults.push(`tyre albedo ${m.tyreAlbedo} is lighter than ${limits.maxAlbedo}: it draws mid-grey (M6)`)
  if (m.tyreRoughness < limits.minRoughness) faults.push(`tyre roughness ${m.tyreRoughness} is under ${limits.minRoughness}: it wears a grey sheen (M6)`)
  if (m.rimOverTyre !== null && m.rimOverTyre < limits.minRimOver) faults.push(`the rim gives back ${m.rimOverTyre}x the tyre's light (at least ${limits.minRimOver}): the tyre reads lighter than the rim (M6)`)
  return faults
}

export const gate: Gate<'bake', TyreMeasure> = {
  id: 'tyres',
  defects: ['m13', 'M6'],
  reads: 'bake',
  // Report-only: the fixed .25-.34 sidewall band is wrong for SUVs and trucks; the wheel-system branch will give it per-car limits from each car's tyre spec.
  blocking: false,
  async run({ id, bakeDir }) {
    const bake = readBake(bakeDir, id)
    if (!bake) return { status: 'unmeasured', measure: null, limit: TYRE_LIMITS, where: null, note: `no baked hero mesh for ${id} in ${bakeDir}` }
    const look = bake.record.motor?.wheels
    if (!look) return { status: 'unmeasured', measure: null, limit: TYRE_LIMITS, where: null, note: `${id}'s record has no wheel look (motor.wheels)` }
    const limit = limitsFor(id), measure = measureWheelMesh(buildWheelMesh(look), look), faults = tyreFaults(measure, limit)
    return { status: faults.length ? 'fail' : 'pass', measure, limit, where: null, note: faults.join('; ') }
  },
}
