// The DOORSMASH PICKUP banner reads cleanly over its rack (#255): it hung in the rack's own plane, 18 cm below the
// rack's top, so the rack's top strip and shelves cut through its lettering. In every restaurant interior the page can
// synthesize (interior-blueprint.ts `synthesizeInteriorBlueprint`), the banner must hang in front of the rack's front face.
//
//   node test/pickup-banner.mjs
import { synthesizeInteriorBlueprint } from '../page/interior-blueprint.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
/** The pickup rack (interior-modules.ts `pickup_shelf`): 0.65 m deep about where it is placed, on a floor 0.1 m up, 1.94 m tall. */
const RACK_HALF_DEPTH = 0.325, RACK_TOP = 0.1 + 1.94

let rooms = 0, cut = []
for (const category of ['pizza', 'burger', 'coffee', 'restaurant', 'bakery', 'ramen']) for (const widthM of [6, 8, 10, 13]) for (const heightM of [7, 9, 12]) {
  const bp = synthesizeInteriorBlueprint({ id: `t-${category}-${widthM}-${heightM}`, name: 'Test Kitchen', category, x: 0, z: 0, widthM, heightM, style: { bg: '#222', ink: '#fff', accent: '#f80', trim: '#111', font: 'bold', glow: false } })
  const rack = bp.modules.find((m) => m.kind === 'pickup_shelf'), banner = bp.signs.find((s) => s.id === 'pickup-banner')
  if (!rack || !banner) continue
  rooms++
  // The banner faces the room's front (-z): clear of the rack when it is before its front face, or wholly over its top.
  const before = banner.z <= rack.z - RACK_HALF_DEPTH - 0.01, over = banner.y - banner.heightM / 2 >= RACK_TOP + 0.02
  if (!before && !over) cut.push(`${category} ${widthM}x${heightM}: banner at z ${banner.z.toFixed(2)}, rack front ${(rack.z - RACK_HALF_DEPTH).toFixed(2)}`)
}
check(rooms >= 40, `${rooms} restaurant interiors with a pickup rack and banner`)
check(cut.length === 0, `the pickup banner hangs clear of its rack (${cut.length}${cut.length ? `: ${cut.slice(0, 2).join('; ')}` : ''})`)

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\npickup banner: clear of its rack in every interior')
