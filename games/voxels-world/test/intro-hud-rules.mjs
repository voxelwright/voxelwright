// The intro chase's HUD rules without a GPU (#712): the road it names by metres (page/intro/road-name.ts), and the
// judge test/sf-intro-chase.mjs runs on the live page (test/intro-hud.mjs), each fault failing on what the chase's
// frames showed before it was fixed (PR #768's cold look) and passing on what it shows now.
//
//   node test/intro-hud-rules.mjs
import { CHASE_ROUTE } from '../places/sf/intro/chase-route.ts'
import { chaseRoadName } from '../places/sf/intro/road-name.ts'
import { freewayLabel, judgeHud } from '../../../engine/test/intro-hud.mjs'

let passed = 0
const failures = []
const check = (ok, what) => { if (ok) { passed++; console.log(`  ok  ${what}`) } else { failures.push(what); console.log(`  FAIL ${what}`) } }

// The road by metres.
const { anchorage, interchange, lick } = CHASE_ROUTE.marks
const named = [0, 1000, anchorage - 1, anchorage, interchange, lick - 1, lick, 9000, CHASE_ROUTE.metres].map((m) => [m, chaseRoadName(m)])
for (const [m, n] of named) check(freewayLabel(n), `${m} m is "${n}", a freeway's name the label rule takes`)
check(chaseRoadName(0).includes('Bay Bridge') && !chaseRoadName(anchorage).includes('Bay Bridge'), 'the bridge is named until the Rincon anchorage, and not after')
check(chaseRoadName(interchange).includes('I-80') && chaseRoadName(lick - 1).includes('I-80'), 'I-80 West is named on the ramp, until it joins 101')
check(chaseRoadName(lick) === 'US-101 South' && chaseRoadName(12_000) === 'US-101 South', '101 South from where the ramp joins it')
check(chaseRoadName(0).split('·')[0].trim() === chaseRoadName(anchorage), "landing off the bridge keeps the label's street (play-hud.ts reads the part before the dot), so it is no new arrival")

// The judge, on what the frames showed (old) and on what is right (new).
const box = (left, top, right, bottom) => ({ left, top, right, bottom })
const right = { stunts: { state: null, shown: false, text: '' }, minimap: box(18, 740, 158, 826), drive: box(167, 760, 372, 826), where: 'US-101 South', gear: '5', kmh: 150, viewport: [390, 844] }
const judged = (patch, opts = { onFreeway: true, phone: true }) => judgeHud({ ...right, ...patch }, opts)
check(judged({}).length === 0, `nothing is a fault in a right HUD (${judged({}).join('; ') || 'none'})`)
check(judged({ where: 'I-80 West · Bay Bridge' }).length === 0, 'the bridge\'s name passes')

const old = [
  ['stunts', { stunts: { state: 'active', shown: true, text: 'CLOSE NEAR MISS 120 ×2' } }],
  ['stunts', { stunts: { state: 'banked', shown: false, text: 'BANKED +480' } }],
  ['overlap', { minimap: box(18, 676, 262, 826) }],
  ['label', { where: 'Hwy 101 Northbound' }],
  ['label', { where: 'Morris St · 120 Morris St' }],
  ['label', { where: 'Meade Ave' }],
  ['label', { where: '' }],
  ['label', { where: 'Bayshore Blvd · 101 Bayshore Blvd' }],
  ['gear', { gear: '1', kmh: 150 }],
]
for (const [kind, patch] of old) {
  const f = judged(patch)
  check(f.length === 1 && f[0].startsWith(`${kind}:`), `old ${kind} (${JSON.stringify(patch)}) is a fault: ${f.join('; ') || 'none'}`)
}
check(judged({ minimap: box(18, 676, 262, 826) }, { onFreeway: true, phone: false }).length === 0, 'overlap is only judged on a phone')
check(judged({ where: 'Morris St' }, { onFreeway: false, phone: true }).length === 0, 'the label is only judged on the freeway')
check(judged({ gear: '1', kmh: 40 }).length === 0 && judged({ gear: '1', kmh: 150, drive: null }).length === 0, 'gear 1 is fine slow, and not judged with the speed panel not drawn')

console.log(failures.length ? `\n${failures.length} failed, ${passed} passed` : `\n${passed} passed`)
process.exit(failures.length ? 1 : 0)
