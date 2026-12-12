// No two storefront signs share a slot on a wall (#255): every shop of San Francisco's places (sf/places.mjs) is laid
// out as the page lays it out (page/sign-slots.ts) against a plain wall where it stands, with no awning, and every
// sign of the city is checked against the signs beside it (`signConflicts`). The Caffe Trieste Annex's blade sign
// hung 13 cm past the end of its own fascia at the fascia's height, so from along Vallejo Street it covered "ANNEX".
// The page checks the signs it has really placed in the QA sweep (#05, `neighborhood.signConflicts()`).
//
//   node test/storefront-slots.mjs
import { buildPlaces } from '../sf/places.mjs'
import { bladePlace, bladeSpec, fasciaSize, fasciaSpec, signFits, signConflicts } from '../page/sign-slots.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const { data } = buildPlaces()
const style = { bg: '#000', ink: '#fff', accent: '#fff', trim: '#000', font: 'clean', glow: false }
const specs = []
for (const s of data.shops) {
  // A plain wall: the ground at 0, the fascia where buildShop puts it with no awning, 24 cm proud of the wall.
  const anchor = s.c === 'supermarket' && (!!s.br || s.w >= 14)
  const bldgH = Math.max(4.0, s.h || 8.0), { h } = fasciaSize(s)
  const m = { groundM: 0, centerY: Math.min(bldgH - h * 0.65 - 0.3, anchor ? 3.95 : 3.35), outOffsetM: 0.24, awningTopM: 0, bldgH }
  if (fasciaSize(s).w > 0) specs.push(fasciaSpec(s, style, m))
  const blade = bladePlace(s, m)
  if (blade) specs.push(bladeSpec(s, style, m, blade))
}
const conflicts = signConflicts(specs)
check(specs.length > 10_000, `laid out ${specs.length} signs for ${data.shops.length} storefronts`)
check(conflicts.length === 0, `no two signs share a slot (${conflicts.length}${conflicts.length ? `: ${conflicts.slice(0, 4).join('; ')}` : ''})`)
const trieste = conflicts.filter((c) => /Trieste/.test(c))
check(trieste.length === 0, `Caffe Trieste's signs read cleanly (${trieste.join('; ') || 'clear'})`)

// The check itself: two fascias laid over each other, and a blade beside a fascia at its height, are both caught.
const shop = { n: 'Test', c: 'coffee', t: '', x: 100, z: 100, nx: 0, nz: -1, w: 8, sw: 4, h: 8, s: 0, p: 'none', bl: 1 }
const m0 = { groundM: 0, centerY: 3.35, outOffsetM: 0.24, awningTopM: 0, bldgH: 8 }
check(signConflicts([fasciaSpec(shop, style, m0), fasciaSpec({ ...shop, n: 'Other', x: 101 }, style, m0)]).length === 1, 'two fascias on one wall overlapping are caught')
const beside = { ...bladeSpec(shop, style, m0, { along: fasciaSize(shop).w / 2 + 0.13, y: 3.23 }) }
check(signConflicts([fasciaSpec(shop, style, m0), beside]).length === 1, 'a blade at a fascia\'s end and height is caught')

const first = fasciaSpec(shop, style, m0)
check(!signFits([first, beside], 0, first), 'a refitted fascia cannot move across a blade')
check(signFits([first, beside], 0, { ...first, at: [first.at[0], 63, first.at[2]] }), 'a separate sign band remains usable')

const angle = Math.PI / 9, c = Math.cos(angle), s = Math.sin(angle)
const fixed = { ...first, at: [0,0,0], normal: [1,0,0], hu: [0,0,-11] }
const moved = { ...first, id: 'turn', at: [17.9,0,15], normal: [c,0,s], hu: [11*s,0,-11*c] }
check(signConflicts([fixed, moved]).length === 1 && !signFits([fixed, first], 1, moved),
  'refitting the later sign agrees with the same-wall check at a bend')

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\nstorefront signs: every slot holds one sign')
