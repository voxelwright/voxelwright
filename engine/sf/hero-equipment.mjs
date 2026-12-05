// Declarative livery equipment for hero vehicles (#584): a slim roof light bar, whip antennas and flush LED strobe
// pods, built from a car's `equipment` spec (sf/cars/<id>-cuts.mjs) in fine cells of its rest grid (+x front, +y up,
// z across, `mid` the centreline). Everything is one bolt-on part (`part`, BOLT_ANTENNA by default) so a civilian
// paint hides it with the instance's part mask, and it rides the grille extras into both LOD0 and the coarse LOD1.
// Lenses are LAMP triangles with the strobe sub-roles hero-mesh.ts lights (`HERO_SUBROLES.LAMP.STROBE_*`); housings and
// antennas are matte trim.
import { HERO_PART_ID, HERO_SUBROLES } from '../page/hero-limits.mjs'

const TRIM_MATTE = 2
const LAMP = 4
/** LAMP sub-roles hero-mesh.ts draws as police strobes, by colour (page/hero-limits.mjs `HERO_SUBROLES.LAMP`). */
export const STROBE_SUBROLE = Object.freeze({ red: HERO_SUBROLES.LAMP.STROBE_RED, blue: HERO_SUBROLES.LAMP.STROBE_BLUE, amber: HERO_SUBROLES.LAMP.STROBE_AMBER })

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]

function builder(part) {
  const vertices = [], triangles = []
  /** One flat quad, corners in any winding: wound so it faces `n`, UVs (0,0)..(1,1) across it. */
  const quad = (corners, n, layer, role = 0) => {
    const [a, b, c] = corners
    const order = dot(cross(sub(b, a), sub(c, a)), n) >= 0 ? corners : [...corners].reverse()
    const uvs = [[0, 0], [1, 0], [1, 1], [0, 1]]
    const base = vertices.length
    order.forEach((p, i) => vertices.push({ p, n, layer, sub: role, part, uv: uvs[i] }))
    triangles.push({ ids: [base, base + 1, base + 2], layer, part, sub: role }, { ids: [base, base + 2, base + 3], layer, part, sub: role })
  }
  /** An axis-aligned box [x0, x1] x [y0, y1] x [z0, z1]; `faces` picks each face's layer and role (default trim). */
  const box = ([x0, x1], [y0, y1], [z0, z1], faces = () => [TRIM_MATTE, 0], { bottom = false } = {}) => {
    const sides = [
      ['+x', [1, 0, 0], [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]]],
      ['-x', [-1, 0, 0], [[x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]]],
      ['+y', [0, 1, 0], [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]]],
      ['+z', [0, 0, 1], [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]]],
      ['-z', [0, 0, -1], [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]]],
      ...(bottom ? [['-y', [0, -1, 0], [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]]]] : []),
    ]
    for (const [name, n, corners] of sides) {
      const [layer, role] = faces(name)
      quad(corners, n, layer, role)
    }
  }
  /** A thin vertical square-section rod from `base` up `height`, tapering from `r0` to `r1`. */
  const rod = ([x, y, z], height, r0, r1) => {
    const ring = (yy, r) => [[x - r, yy, z - r], [x + r, yy, z - r], [x + r, yy, z + r], [x - r, yy, z + r]]
    const lo = ring(y, r0), hi = ring(y + height, r1)
    const normals = [[0, 0, -1], [1, 0, 0], [0, 0, 1], [-1, 0, 0]]
    for (let i = 0; i < 4; i++) quad([lo[i], lo[(i + 1) % 4], hi[(i + 1) % 4], hi[i]], normals[i], TRIM_MATTE)
    quad(hi, [0, 1, 0], TRIM_MATTE)
  }
  return { vertices, triangles, box, rod, quad }
}

/**
 * Builds a car's equipment, or null for none. Spec (fine cells):
 *   { part?, mid, lightbar?: { x: [x0, x1], y, z: [z0, z1], height, base, segments: ['red', 'amber', ...] },
 *     antennas?: [{ at: [x, y, z], height, r }], strobes?: [{ x: [x0, x1], y: [y0, y1], z: [z0, z1], colour, face }] }
 * A light bar is a matte base `base` cells tall with a lens body over it split into `segments` along z, end caps
 * trim. A strobe is a small pod whose `face` ('+x', '-x', '+z' or '-z') is the lit lens; `mirror: true` repeats a
 * strobe across `mid` with `mirrorColour` (default its own).
 */
export function buildHeroEquipment(spec) {
  if (!spec) return null
  const b = builder(spec.part ?? HERO_PART_ID.BOLT_ANTENNA)
  const role = (colour) => {
    if (!Object.hasOwn(STROBE_SUBROLE, colour)) throw new Error(`unknown strobe colour ${colour}`)
    return STROBE_SUBROLE[colour]
  }
  const bar = spec.lightbar
  if (bar) {
    const [x0, x1] = bar.x, [z0, z1] = bar.z
    const yBase = bar.y + bar.base, yTop = bar.y + bar.height
    b.box([x0 + 0.3, x1 - 0.3], [bar.y - 0.6, yBase], [z0, z1])
    const n = bar.segments.length, step = (z1 - z0) / n
    bar.segments.forEach((colour, i) => {
      const za = z0 + i * step, zb = za + step
      b.box([x0, x1], [yBase, yTop], [za, zb], (face) => (face === '+z' || face === '-z'
        ? [i === n - 1 && face === '+z' || i === 0 && face === '-z' ? TRIM_MATTE : LAMP, role(colour)]
        : [LAMP, role(colour)]))
    })
  }
  for (const { at, height, r = 0.3 } of spec.antennas ?? []) {
    b.box([at[0] - r * 2.2, at[0] + r * 2.2], [at[1] - 0.4, at[1] + 0.35], [at[2] - r * 2.2, at[2] + r * 2.2])
    b.rod([at[0], at[1] + 0.35, at[2]], height, r, r * 0.45)
  }
  for (const strobe of spec.strobes ?? []) {
    const copies = [[strobe.z, strobe.colour, strobe.face]]
    if (strobe.mirror) {
      const flip = (f) => (f === '+z' ? '-z' : f === '-z' ? '+z' : f)
      copies.push([[2 * spec.mid - strobe.z[1], 2 * spec.mid - strobe.z[0]], strobe.mirrorColour ?? strobe.colour, flip(strobe.face)])
    }
    for (const [z, colour, face] of copies) {
      b.box(strobe.x, strobe.y, z, (f) => (f === face ? [LAMP, role(colour)] : [TRIM_MATTE, 0]))
    }
  }
  return { vertices: b.vertices, triangles: b.triangles }
}
