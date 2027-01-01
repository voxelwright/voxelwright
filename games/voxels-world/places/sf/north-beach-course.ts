// Union Street to Columbus Avenue. Metres on the city map. The two lines
// meet on Columbus, so the driver can always bypass the jump on the streets.
import { rampEdit, timberEdit, timber, type StreetSite } from './street-course.ts'
export { pickupSettled } from './street-course.ts'

export const PIZZA = { x: 52160.9, z: 66151.6 }
export const START = { x: 52150, z: 66136.6, yaw: Math.atan2(-1, -0.163) }
// Use the westbound lane of Union Street, 80 m beyond the pizza pickup.
// The pickup itself is on the Telegraph Hill side of the district boundary.
export const FREE_ROAM = { x: 52070, z: 66149.6, yaw: START.yaw }
export const FINISH = { x: 51764.2, z: 66026.2, address: 'Columbus Ave · North Beach', roadNx: 0.65, roadNz: -0.76, seed: 1455 }
export const TURN = { x: 52015, z: 66161 }
const dx = -167, dz = -79, len = Math.hypot(dx, dz)
const ax = dx / len, az = dz / len
export const FENCE = 31
export const RAMP = 62
const RUN = 12
export function acrossSquare(along: number, right = 0) {
  return { x: TURN.x + ax * along - az * right, z: TURN.z + az * along + ax * right }
}

export function inSquare(x: number, z: number) {
  const u = x - TURN.x, v = z - TURN.z
  return { along: u * ax + v * az, right: v * ax - u * az }
}

export const JUMP = 'Washington Square'
export const DRIFT = 'Union St'
export const JUMP_POINT = acrossSquare(RAMP + RUN)
export const EXIT = { x: 51844, z: 66085 }
export const NICO = acrossSquare(21, -6.4)
/** What Nico calls out to a player `metres` away. From farther off his words are wider than the street looks, and the houses cut them off. */
export const nicoSays = (metres: number, jumped: boolean): string | undefined =>
  metres > 45 ? undefined : jumped ? 'Show me that jump again!' : 'Smash the red fence from Stockton!'
export const PALMS = acrossSquare(145, 2.3)
export const GATE = acrossSquare(170, 4.5)

export function landmark(x: number, z: number) {
  if (x < 51845 || x > 52020 || z < 66070 || z > 66195) return ''
  const p = inSquare(x, z)
  return p.along >= 22 && p.along < 177 && Math.abs(p.right) < 26 ? JUMP : ''
}

const entry = { ...acrossSquare(FENCE), ax, az }
export const jumpEdit = (land: StreetSite['land']) => rampEdit(land, { ...acrossSquare(RAMP), ax, az })
export const fenceEdit = (land: StreetSite['land'], gap = 0) => timberEdit(land, entry, 'fence', gap)

export function createSquare(site: StreetSite, gap: () => number, discover: (cut: number) => void) {
  const middle = acrossSquare(51)
  const fence = timber(site, entry, 'fence')
  let ramp = 0
  function prepare() {
    if (!site.ready(middle.x, middle.z)) return false
    if (!ramp || !site.retained(ramp)) ramp = site.lay(jumpEdit(site.land))
    fence.prepare(gap())
    return true
  }
  return {
    prepare,
    reset() { ramp = 0; fence.reset() },
    check(x: number, z: number) {
      if (Math.abs(x - middle.x) <= 240 && Math.abs(z - middle.z) <= 240) prepare()
    },
    contact(driver: number, cuts: readonly Int32Array[]) {
      const opened = fence.hit(driver, cuts)
      if (opened) discover(gap() | opened)
    },
  }
}
