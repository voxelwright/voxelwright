// Whose each letter key is (#246), with no page: every letter key the page's code listens for is written in
// page/keys.ts as the page's own or as one it gives way to an offer, none of them is handed to an offer that asked
// for no key, and the world refuses a rule's offer the page's own and grants the rest.
//
//   node test/keys.mjs
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { FREE, OWN, YIELDED } from '../page/keys.ts'
import { bodies } from '../rules/bodies.mjs'
import { built } from '../rules/built.mjs'
import { hands } from '../rules/hands.mjs'
import { holding } from '../rules/holding.mjs'
import { here } from './kit.mjs'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const own = new Set(Object.keys(OWN)), yielded = new Set(Object.keys(YIELDED)), free = new Set(FREE)

const letters = [...own, ...yielded, ...free]
check(letters.every((k) => /^Key[A-Z]$/.test(k)) && new Set(letters).size === letters.length, `each letter is in one list only (${own.size} the page's, ${yielded.size} given way, ${free.size} free)`)

// The page's code, read: a key it listens for is a 'KeyX' written in it. page/sound/ is left out: an instrument's
// keys are notes in a mode that is solid and takes every key while it is played, offers' and the page's alike.
const files = []
const walk = (dir) => { for (const e of readdirSync(join(here, dir), { withFileTypes: true })) { const rel = join(dir, e.name); if (e.isDirectory()) { if (rel !== join('page', 'sound')) walk(rel) } else if (e.name.endsWith('.ts') && rel !== join('page', 'keys.ts')) files.push(rel) } }
walk('page')
for (const p of readdirSync(join(here, 'plugins'), { withFileTypes: true })) if (p.isDirectory()) try { readFileSync(join(here, 'plugins', p.name, 'page.ts')); files.push(join('plugins', p.name, 'page.ts')) } catch { /* a plugin with no page side */ }
const heard = new Map()
for (const f of files) for (const [, k] of readFileSync(join(here, f), 'utf8').matchAll(/['"`](Key[A-Z])['"`]/g)) heard.set(k, [...(heard.get(k) ?? []), f])
const unwritten = [...heard].filter(([k]) => !own.has(k) && !yielded.has(k)).map(([k, f]) => `${k} in ${[...new Set(f)].join(', ')}`)
check(heard.size >= 15 && unwritten.length === 0, `every letter key the page listens for is written in keys.ts (${heard.size} keys in ${files.length} files${unwritten.length ? `; not written: ${unwritten.join('; ')}` : ''})`)
const handedOut = FREE.filter((k) => heard.has(k))
check(handedOut.length === 0, `no key handed to an offer is one the page listens for${handedOut.length ? ` (${handedOut.join(', ')})` : ''}`)

// The world's side: a rule asking for each key.
const told = []
const world = hands({ folk: new Map(), tall: 18, look: () => ({}), text: (t, n) => (typeof t === 'string' ? t.slice(0, n) : ''), tell: (m) => { if (m.offers) told.splice(0, told.length, ...m.offers) }, hear: () => {} })
const given = (key) => { const wrong = []; world.offer({ id: 'stall' }, { id: 'buy', word: 'Buy a pretzel', key }, 0, (w) => wrong.push(w)); return { key: told.find((o) => o.id === 'buy')?.key, wrong } }
const refused = [...own].filter((k) => { const g = given(k); return g.key !== '' || !/a key is/.test(g.wrong[0] ?? '') })
check(refused.length === 0, `the world gives no offer one of the page's own, and tells the rule (${refused.length ? `given: ${refused.join(', ')}` : [...own].map((k) => k.slice(3)).join(' ')})`)
const granted = [...yielded, ...free].filter((k) => { const g = given(k); return g.key === k && g.wrong.length === 0 })
check(granted.length === yielded.size + free.size, `and gives one it asks for of the rest (${granted.map((k) => k.slice(3)).join(' ')})`)

// ── #410 item 12: built.mjs adopt removes empty runs so other rules are not blocked by phantom [a, a) runs ──
{
  const cells = new Map()
  const key = (x, y, z) => `${x}|${y}|${z}`
  const fakeCore = { world_kind: (x, y, z) => cells.get(key(x, y, z)) ?? 0 }
  const apply = (echo) => {
    const e = echo.edit
    for (let i = 2; i < e.length; i += 5) for (let x = e[i]; x < e[i + 1]; x++) cells.set(key(x, e[i + 2], e[i + 3]), e[i + 4])
  }
  const b = built({ core: () => fakeCore, apply, settle: () => {}, folk: new Map(), lives: () => [], footing: () => null, stand: () => null, tell: () => {}, busy: () => false })
  b.put('rA', 'b1', 's1', [0, 10, 5, 0, 7])
  b.put('rA', 'b2', 's2', [0, 10, 5, 0, 8])
  b.clear('rA', 'b2')
  const rivalAll = b.put('rB', 'm1', 's3', [-2, 12, 5, 0, 9])
  check(!rivalAll.error && rivalAll.cells === 14, `built.adopt removes fully-covered empty run so another rule can build across it (${JSON.stringify(rivalAll)})`)
  b.clear('rB', 'm1')
  b.clear('rA', 'b1')
  b.put('rA', 'p1', 's4', [0, 10, 5, 0, 7])
  b.put('rA', 'p2', 's5', [0, 5, 5, 0, 8])
  b.clear('rA', 'p2')
  const rivalLeft = b.put('rB', 'm2', 's6', [-1, 5, 5, 0, 9])
  const rivalOverlap = b.put('rB', 'm3', 's7', [4, 7, 5, 0, 9])
  check(!rivalLeft.error && !!rivalOverlap.error, `built.adopt shrinks left-covered run cleanly without phantom overlap (left=${!rivalLeft.error}, overlapRefused=${!!rivalOverlap.error})`)
}

// ── #410 item 14: bodies.mjs tracks per-rule powers so dropping one rule preserves another's ──
{
  const folk = new Map([['p1', { by: 'p1', name: 'P1', seat: false }]])
  let last = null
  const bd = bodies({ folk, tell: (m) => { last = m.bodies }, limbs: () => {}, shown: () => {} })
  bd.person({ id: 'rA' }, { id: 'p1', pace: 40 }, 0, () => {})
  bd.person({ id: 'rB' }, { id: 'p1', fly: 80 }, 0, () => {})
  check(last.can.p1?.pace === 40 && last.can.p1?.fly === 80, `two rules' powers merge (${JSON.stringify(last.can.p1)})`)
  bd.dropped('rB')
  check(last.can.p1?.pace === 40 && last.can.p1?.fly === undefined, `dropping rule B preserves rule A's pace (${JSON.stringify(last.can.p1)})`)
  bd.dropped('rA')
  check(last.can.p1 === undefined, `dropping rule A removes remaining power (${JSON.stringify(last.can.p1)})`)
}

// ── #410 item 17: holding.mjs placed refuses truncated put under ceiling and preserves whole thing ──
{
  const folk = new Map([['p1', { by: 'p1', name: 'P1', at: [10, 1, 10] }]])
  let ceiling = true
  const kind = (x, y, z) => (y <= 0 ? 1 : ceiling && y === 12 ? 1 : 0)
  const gr = holding({ folk, kind, hear: () => {}, seen: () => {}, want: () => {} })
  const rows = []
  for (let y = 1; y <= 16; y++) rows.push(0, 2, y, 0, 12)
  const holdAsk = { by: 'p1', hold: 'lantern', name: 'Lantern' }
  check(gr.hold(holdAsk, rows) === '', 'holding picks up 16-cell lantern')
  const blockedPut = { by: 'p1', put: true, at: [10, 1, 10] }
  const why = gr.put(blockedPut)
  check(why === 'there is no room for it there' && gr.of('p1')?.thing === 'lantern', `holding refuses put under low ceiling without truncating thing (why="${why}", stillHeld=${gr.of('p1')?.thing})`)
  ceiling = false
  const okPut = { by: 'p1', put: true, at: [10, 1, 10] }
  const okWhy = gr.put(okPut)
  check(okWhy === '' && okPut.edit[1] === 16, `holding places all 16 rows intact when space is clear (why="${okWhy}", rows=${okPut.edit?.[1]})`)

  // Audit #451x#438: departing holder beside a wall uses near-fit search (`left().near`) to put the thing down whole;
  // completely sealed space refuses put and `drop()` clears `held` cleanly.
  let wallOnRight = true, sealedAll = false
  const kind2 = (x, y, z) => (y <= 0 ? 1 : sealedAll && y === 4 ? 1 : wallOnRight && x >= 11 && y >= 1 && y <= 20 ? 8 : 0)
  const folk2 = new Map([['p2', { by: 'p2', name: 'P2', at: [10, 1, 10] }]])
  const gr2 = holding({ folk: folk2, kind: kind2, hear: () => {}, seen: () => {}, want: () => {} })
  const crate = []
  for (let y = 1; y <= 3; y++) for (let z = 0; z < 4; z++) crate.push(0, 4, y, z, 10)
  check(gr2.hold({ by: 'p2', hold: 'crate-1', name: 'Crate' }, crate) === '', 'holding picks up 4x3x4 crate')
  // Interactive put right beside the wall at x=10 overlaps x=11..12 -> still refused.
  check(gr2.put({ by: 'p2', put: true, at: [10, 1, 10] }) === 'there is no room for it there', 'interactive put beside wall still refuses overlap')
  // Departing holder (`left`) gets `near: true` and shifts away from the wall to place all 12 rows intact.
  const leaveAsk = gr2.left(folk2.get('p2'))
  const leaveWhy = gr2.put(leaveAsk)
  check(leaveWhy === '' && !gr2.of('p2') && leaveAsk.edit[1] === 12 && leaveAsk.thing.held === null, `departing holder beside wall places crate whole nearby (why="${leaveWhy}", rows=${leaveAsk.edit?.[1]}, at=${leaveAsk.thing?.at})`)

  // Completely sealed ceiling at y=4 blocks every nearby spot and origin -> put refuses, drop() clears hand.
  sealedAll = true
  const tall = []
  for (let y = 1; y <= 8; y++) tall.push(0, 2, y, 0, 10)
  check(gr2.hold({ by: 'p2', hold: 'pillar-1', name: 'Pillar' }, tall) === '', 'holding picks up tall pillar')
  const sealedAsk = gr2.left(folk2.get('p2'))
  check(gr2.put(sealedAsk) === 'there is no room for it there' && gr2.of('p2')?.thing === 'pillar-1', 'completely sealed space refuses near-put')
  const dropped = gr2.drop('p2')
  check(dropped?.thing === 'pillar-1' && !gr2.of('p2'), `drop() clears unplaceable held thing cleanly (${JSON.stringify(dropped)})`)
}

// ── #410 item 22: hands.mjs arm's-length LOS check uses 3D direction and 3D distance (blocks hits through floors) ──
{
  const folk = new Map([
    ['p1', { by: 'p1', name: 'P1', at: [0, 0, 0], seat: false, down: 0 }],
    // Off the eye ray [1,0,0] by z=5 (> GIRTH=4) so meets() returns null and arm's-length fallback runs.
    // 2D far = hypot(4, 5) = 6.40, dy = 14, 3D dist3 = hypot(4, 14, 5) = 15.39.
    // Floor at y=19 sits at 3D ray distance t = (19 - 12.6) / (14 / 15.39) = 7.04 (> far - 1 = 5.40, < dist3 - 1 = 14.39).
    ['r1/a1', { by: 'r1/a1', short: 'a1', rule: 'r1', name: 'Upstairs', at: [4, 14, 5], seat: true, down: 0 }],
  ])
  let floorSolid = true
  const acts = []
  const h = hands({
    folk,
    tall: 18,
    look: (from, dir) => {
      const len = Math.hypot(...dir) || 1
      const d = dir.map((v) => v / len)
      if (floorSolid && d[1] > 0.1 && from[1] < 19) {
        const t = (19 - from[1]) / d[1]
        return { at: [Math.round(from[0] + d[0] * t), 19, Math.round(from[2] + d[2] * t)], kind: 7, far: t }
      }
      return { at: null, far: 800 }
    },
    text: (t, n) => String(t ?? '').slice(0, n),
    tell: () => {},
    hear: (_rule, _ev, e) => acts.push(e),
  })
  h.offer({ id: 'r1' }, { id: 'punch', word: 'Punch' }, 0, () => {})
  h.act({ by: 'p1', rule: 'r1', id: 'punch', from: [0, 16, 0], to: [1, 0, 0] })
  check(acts[0]?.met === null, `arm's-length punch blocked by floor between levels (met=${JSON.stringify(acts[0]?.met)})`)
  floorSolid = false
  h.act({ by: 'p1', rule: 'r1', id: 'punch', from: [0, 16, 0], to: [1, 0, 0] })
  check(acts[1]?.met?.id === 'a1', `arm's-length punch connects when no floor blocks it (met=${JSON.stringify(acts[1]?.met)})`)
}

if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
console.log('passed')
