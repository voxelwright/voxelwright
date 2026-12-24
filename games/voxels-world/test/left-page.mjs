// A page that is left is not kept with all it holds (#2590): it holds a lock for as long as it is there, and a page that is
// kept all the same gives the card back and is loaded anew.
//
//   node games/voxels-world/test/left-page.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { goneWhenLeft } from '../../../engine/page/left-page.ts'

let n = 0
const ok = (what) => { n++; console.log(`  ok   ${what}`) }
const open = (locks) => {
  const window = new EventTarget(), did = []
  const undo = goneWhenLeft({ window, locks, letGo: () => did.push('let go'), reload: () => did.push('reload') })
  return { did, undo, say(type, persisted) { window.dispatchEvent(Object.assign(new Event(type), { persisted })) } }
}
const held = new Map()
const locks = { request(name, run) { assert.ok(!held.has(name), 'two pages do not ask for one lock'); const p = run(); held.set(name, p); return p.finally(() => held.delete(name)) } }

const a = open(locks), b = open(locks)
await new Promise((r) => setTimeout(r, 20))
assert.equal(held.size, 2)
ok('each open page holds a lock of its own')

a.say('pageshow', false); a.say('pagehide', false)
assert.deepEqual(a.did, [])
ok('a page that is shown first, or reloaded, does nothing')
a.say('pagehide', true); a.say('pageshow', true)
assert.deepEqual(a.did, ['let go', 'reload'])
ok('one that is kept gives the card back, and is loaded anew when somebody comes back to it')

a.undo(); b.undo()
await new Promise((r) => setTimeout(r, 0))
assert.equal(held.size, 0)
a.say('pagehide', true)
assert.equal(a.did.length, 2)
ok('undone, it holds nothing and hears nothing')

for (const none of [undefined, { request() { throw new Error('SecurityError') } }, { request: () => Promise.reject(new Error('InvalidStateError')) }]) { const p = open(none); p.say('pageshow', true); assert.deepEqual(p.did, ['reload']); p.undo() }
ok('without locks the rest stands')

assert.match(readFileSync(new URL('../places/sf/main/boot.ts', import.meta.url), 'utf8'), /goneWhenLeft\(\{/)
ok('the city is opened with it')
console.log(`left-page: ${n} ok`)
