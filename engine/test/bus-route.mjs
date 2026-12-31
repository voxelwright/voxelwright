// A bus route's loaded roads (#958): street.ts busSpawn looked every piece's road keys up in the street's Map twice a
// second (4 to 6 ms of a frame on a ROG Ally, the line that laid each piece's roads). `createRouteSpans` keeps each
// piece's roads and lays a piece again only when one of its own keys is loaded, replaced or dropped. Through a random
// run of squares loading and dropping, every piece it gives must be what laying it afresh gives (the same road objects,
// beginnings and indices, and the same length); and it counts, not times, its look-ups: none while nothing changes,
// and after one key changes only the keys of the pieces that name it. Laid a share at a time (#2504: the city's at once
// took 10 to 23 ms of the frame the first bus came in), no call looks up more than its share, and all are laid in the end.
//
//   node engine/test/bus-route.mjs
import { createRouteSpans, UNLOADED_LEN } from '../page/bus-route.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

let seed = 958
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }

const KEYS = Array.from({ length: 3000 }, (_, i) => `w${i}/a/b`)
const pieces = Array.from({ length: 120 }, () => {
  const n = 5 + Math.floor(rand() * 60), start = Math.floor(rand() * (KEYS.length - n))
  // A run of keys, now and then one named twice.
  const keys = KEYS.slice(start, start + n)
  if (rand() < 0.2) keys.splice(Math.floor(rand() * n), 0, keys[0])
  return { keys }
})
const roads = new Map()
const spans = createRouteSpans((key) => roads.get(key))

/** What busSpawn did before, every time it was asked. */
const afresh = (p) => {
  let s0 = 0
  const here = []
  for (let i = 0; i < p.keys.length; i++) { const r = roads.get(p.keys[i]); if (!r) { s0 += UNLOADED_LEN; continue } here.push({ r, s0, i }); s0 += r.len }
  return { here, end: s0 }
}
const same = (a, b) => a.end === b.end && a.here.length === b.here.length && a.here.every((h, j) => h.r === b.here[j].r && h.s0 === b.here[j].s0 && h.i === b.here[j].i)

let asks = 0, agree = 0, steadyLookups = 0, oneChangeOk = 0, oneChanges = 0
for (let step = 0; step < 400; step++) {
  // A square loads or drops: a run of keys set, replaced or deleted, each told to the spans.
  const from = Math.floor(rand() * KEYS.length), n = 1 + Math.floor(rand() * 40), drop = rand() < 0.4
  for (let k = from; k < Math.min(KEYS.length, from + n); k++) {
    const key = KEYS[k]
    if (drop) { if (roads.delete(key)) spans.changed(key) }
    else { roads.set(key, { len: 20 + Math.floor(rand() * 900) }); spans.changed(key) }
  }
  for (const p of pieces) { asks++; if (same(spans.of(p), afresh(p))) agree++ }
  // Asked again with nothing changed: no look-ups at all.
  const before = spans.count.lookups
  for (const p of pieces) spans.of(p)
  steadyLookups += spans.count.lookups - before
  // One key changed: only the pieces that name it are laid again.
  if (step % 10 === 0) {
    const key = KEYS[Math.floor(rand() * KEYS.length)]
    roads.set(key, { len: 77 }); spans.changed(key)
    const was = spans.count.lookups
    for (const p of pieces) spans.of(p)
    const want = pieces.filter((p) => p.keys.includes(key)).reduce((sum, p) => sum + p.keys.length, 0)
    oneChanges++
    if (spans.count.lookups - was === want) oneChangeOk++
  }
}
check(agree === asks, `each piece's roads as laying it afresh gives them in ${agree} of ${asks} asks over 400 loads and drops`)
check(steadyLookups === 0, `no look-ups when nothing changed (${steadyLookups}; busSpawn made one for every key of every piece twice a second)`)
check(oneChangeOk === oneChanges, `one key changed lays again only the pieces that name it, in ${oneChangeOk} of ${oneChanges}`)

{
  const shared = createRouteSpans((key) => roads.get(key)), SHARE = 200
  let most = 0, calls = 0, done = false
  while (!done && calls < 1000) { const was = shared.count.lookups; done = shared.lay(pieces, SHARE); most = Math.max(most, shared.count.lookups - was); calls++ }
  const all = pieces.reduce((sum, p) => sum + p.keys.length, 0), laid = shared.count.lookups
  check(done && laid === all && most <= SHARE, `laid a share at a time: ${laid} of ${all} look-ups in ${calls} calls, ${most} in one at the most (${SHARE} allowed)`)
  check(pieces.every((p) => same(shared.of(p), afresh(p))) && shared.count.lookups === laid, 'and what it laid is what laying it afresh gives, with no more look-ups')
  const key = pieces[0].keys[0]
  shared.changed(key)
  const again = shared.lay(pieces, 1e9)
  check(again && shared.count.lookups - laid === pieces.filter((p) => p.keys.includes(key)).reduce((sum, p) => sum + p.keys.length, 0), 'a changed key has only its own pieces laid again')
}

console.log(failures.length ? `FAIL bus-route: ${failures.length}` : 'ok bus-route')
process.exit(failures.length ? 1 : 0)
