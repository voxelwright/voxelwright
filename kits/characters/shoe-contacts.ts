// World cells. Read only the shoe prefix of cacheSupportSkin, after the renderer
// has finished the current palette. No previous pose, clip flags or IK targets.
import type { Person, ShoeContact, ShoeContacts } from '../../engine/page/people.ts'

type Ground = NonNullable<Person['footGround']>
const CONTACT = 0.15, FADE_END = 2, NEAR_GROUND = 1
const MAX_GRADE = 0.45, RELIEF = 0.18

// A missing deck or unloaded column can echo the reference height. At that
// exact height check that the surface stays put when the reference moves.
export function surface(ground: Ground, x: number, z: number, ref: number): number {
  const y = ground(x, z, ref)
  return y === ref && ground(x, z, ref + 0.25) === ref + 0.25 ? NaN : y
}

// Octagon enclosing the round, including oblique kerbs. A flat decal cannot
// follow a riser, even when its centre and the shoe are both on the pavement.
const RIM = [1, 0, 0.7071, 0.7071, 0, 1, -0.7071, 0.7071, -1, 0, -0.7071, -0.7071, 0, -1, 0.7071, -0.7071]
function fits(ground: Ground, ref: number, x: number, y: number, z: number, gx: number, gz: number, radius: number): boolean {
  for (let i = 0; i < RIM.length; i += 2) {
    const dx = RIM[i] * radius * 1.09, dz = RIM[i+1] * radius * 1.09
    const rise = surface(ground, x + dx, z + dz, ref) - y
    if (!(Math.abs(rise - gx*dx - gz*dz) <= RELIEF)) return false
  }
  return true
}

// Reused across synchronous claims. A rig with extra toe joints can have
// more samples than the usual hundred across the two shoes.
let points = new Float64Array(128 * 4)
function contact(out: ShoeContact, ground: Ground, ref: number, count: number, side: number): boolean {
  out.radius = out.ambient = 0
  let cx = 0, cz = 0, n = 0
  for (let i = 0; i < count; i += 4) if (points[i] === side) {
    cx += points[i+1]; cz += points[i+3]; n++
  }
  if (!n) return false
  cx /= n; cz /= n
  // Rank samples in the local grade. At a sharp step or missing sample,
  // start with the lowest point in world Y and check its actual support.
  let gx = (ground(cx + 1, cz, ref) - ground(cx - 1, cz, ref)) / 2
  let gz = (ground(cx, cz + 1, ref) - ground(cx, cz - 1, ref)) / 2
  const slope = Math.hypot(gx, gz)
  if (!(slope <= MAX_GRADE)) gx = gz = 0
  let low = Infinity, at = -1
  for (let i = 0; i < count; i += 4) if (points[i] === side) {
    const h = points[i+2] - gx*(points[i+1] - cx) - gz*(points[i+3] - cz)
    if (h < low) { low = h; at = i }
  }
  if (at < 0) return false
  const floor = surface(ground, points[at+1], points[at+3], ref)
  const gap = points[at+2] - floor
  // A tread is in contact only within 1.5 cm. During a running step the
  // ground below the free shoe still darkens, fading out by 20 cm.
  if (!(gap >= -0.2 && gap < FADE_END)) return false
  const clearance = Math.min(CONTACT, Math.max(0, gap))
  // Blend the lowest 2 cm to avoid jumping between extremal vertices.
  // Narrow the band as the shoe rolls onto its last touching edge.
  const band = 0.2 - 0.5 * clearance
  let x = 0, z = 0, sum = 0
  for (let i = 0; i < count; i += 4) if (points[i] === side) {
    const h = points[i+2] - gx*(points[i+1] - cx) - gz*(points[i+3] - cz)
    const w = Math.max(0, 1 - (h - low) / band) ** 2
    x += w * points[i+1]; z += w * points[i+3]; sum += w
  }
  x /= sum; z /= sum
  const y = surface(ground, x, z, ref)
  if (!(Math.abs(y - floor - gx*(x - points[at+1]) - gz*(z - points[at+3])) <= RELIEF)) return false
  // Limit the change in ground height under the horizontal quad to 2 cm
  // on a grade. Pull the edge in as the foot lifts or approaches a gap.
  let radius = Math.min(1.4 - 3 * clearance, 0.2 / Math.hypot(gx, gz))
  if (!fits(ground, ref, x, y, z, gx, gz, radius)) {
    radius *= 0.5
    if (!fits(ground, ref, x, y, z, gx, gz, radius)) return false
  }
  out.x = x; out.y = y; out.z = z; out.radius = radius
  out.ambient = gap <= CONTACT ? 1 : (FADE_END - gap) / (FADE_END - CONTACT)
  return gap <= NEAR_GROUND
}

// If suspension leaves the displayed root above the grade, check the
// same 10 cm proximity at a shoe instead, but only if the road continues
// to and across the displayed root.
function continuousRoad(ground: Ground, ref: number, x: number, y: number, z: number, shoe: ShoeContact): boolean {
  const gx = (surface(ground, x + 1, z, ref) - surface(ground, x - 1, z, ref)) / 2
  const gz = (surface(ground, x, z + 1, ref) - surface(ground, x, z - 1, ref)) / 2
  if (!(Math.hypot(gx, gz) <= MAX_GRADE && fits(ground, ref, x, y, z, gx, gz, 1.4))) return false
  const dx = shoe.x - x, dz = shoe.z - z, rise = shoe.y - y
  if (!(Math.abs(rise - gx*dx - gz*dz) <= RELIEF)) return false
  const steps = Math.ceil(Math.hypot(dx, dz))
  for (let i = 1; i < steps; i++) {
    const t = i / steps
    if (!(Math.abs(surface(ground, x + t*dx, z + t*dz, ref) - y - t*rise) <= RELIEF)) return false
  }
  return true
}

const buffer = { points, count: 0 }
/** World positions of the skinned shoe samples, packed as side, x, y, z. Reused on the next call. */
export function skinShoes(samples: Float32Array, joints: Float32Array, base: number, model: Float32Array, anchor: ArrayLike<number>) {
  let count = 0
  for (let i = 0; i < samples.length && samples[i] >= 3; i += 12) {
    if (count === points.length) {
      const larger = new Float64Array(count * 2)
      larger.set(points); points = larger
    }
    const a = samples[i+1], b = samples[i+2], c = samples[i+3], fixed = samples[i+4] < 0
    let x = fixed ? a : 0, y = fixed ? b : 0, z = fixed ? c : 0
    if (!fixed) for (let k = i+4; k < i+12; k += 2) {
      const j = base + samples[k], w = samples[k+1]
      if (!w) continue
      x += w * (joints[j]*a + joints[j+4]*b + joints[j+8]*c + joints[j+12])
      y += w * (joints[j+1]*a + joints[j+5]*b + joints[j+9]*c + joints[j+13])
      z += w * (joints[j+2]*a + joints[j+6]*b + joints[j+10]*c + joints[j+14])
    }
    points[count++] = samples[i]
    for (let k = 0; k < 3; k++) points[count++] = anchor[k] + model[12+k] + model[k]*x + model[4+k]*y + model[8+k]*z
  }
  buffer.points = points
  buffer.count = count
  return buffer
}

export function sampleShoeContacts(out: ShoeContacts, samples: Float32Array, joints: Float32Array, base: number,
  model: Float32Array, anchor: readonly number[], ground: Ground): void {
  const { count } = skinShoes(samples, joints, base, model, anchor)
  if (!count) return
  out.known = true
  const ref = anchor[1] + model[13]
  const nearLeft = contact(out.left, ground, ref, count, 3)
  const nearRight = contact(out.right, ground, ref, count, 4)

  // Check support independently of the body projection. Only inspect the
  // map on an echo with no usable shoe samples.
  const hasRound = out.left.radius > 0 || out.right.radius > 0
  if (out.sun || !hasRound) {
    out.x = anchor[0] + model[12]
    out.z = anchor[2] + model[14]
    const y = surface(ground, out.x, out.z, ref)
    const gap = Math.abs(y - ref)
    out.y = gap <= NEAR_GROUND ? y : NaN
    if (gap > NEAR_GROUND && gap < FADE_END && out.grounded && hasRound) {
      // A rising kerb can put the displayed root inside the step. The
      // motor and either valid shoe round still establish support. Above
      // a drop, keep requiring a near shoe on the same continuous grade.
      if (y > ref ||
          nearLeft && continuousRoad(ground, ref, out.x, y, out.z, out.left) ||
          nearRight && continuousRoad(ground, ref, out.x, y, out.z, out.right)) out.y = y
    }
    if (!hasRound && Number.isNaN(y) && ground(out.x, out.z, ref) === ref) {
      // footGroundAt cannot resolve a laid floor more than four cells
      // from the map. The raw map height can identify that case, but
      // cannot establish support at either shoe.
      const map = ground(out.x, out.z)
      // A missing deck can also echo the reference (zero by default).
      // Require a real, stable map surface at the distant height.
      out.offMap = Number.isFinite(map) && Math.abs(map - ref) > 4 && surface(ground, out.x, out.z, map) === map
    }
  }
}
