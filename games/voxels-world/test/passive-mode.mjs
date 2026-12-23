// Passive mode as the city's page has it (#2447, places/sf/main/passive-mode.ts): who is drawn as a ghost, how soon, which
// cars go with them, and which cars nobody at this page can hurt. No browser and no server: people and cars by hand.
//
//   node games/voxels-world/test/passive-mode.mjs
import assert from 'node:assert/strict'

globalThis.location ??= new URL('http://localhost/')
const { sparedPassenger, wirePassive } = await import('../places/sf/main/passive-mode.ts')
const { passiveMode } = await import('../../../engine/page/passive.ts')
const { drawGhosts, farFrom, GHOST_SECONDS } = await import('../../../engine/page/ghost-look.ts')

let t = 1000, snapshots = 0
const people = new Map(), car = (ref) => ({ ref, alive: true, state: { speed: 0 } })
const his = car('his'), hers = car('hers'), own = car('own'), empty = car('empty')
let looks = 0
const all = [his, hers, own, empty], alive = { get things() { looks++; return all }, driving: null }
const others = {
  ghosts(out) { out.length = 0; for (const [by, p] of people) if (p.passive || p.ghost > 0) out.push({ by, drives: p.drives, passive: p.passive, ghost: p.ghost }) },
  driven: (ref) => [...people.values()].some((p) => p.drives === ref),
  everyone() { snapshots++; return [] },
}
const folk = { from: [], ownGhost: undefined }, far = { live: true, passive: async (what) => (what === 'on' ? { passive: true } : { passive: false }) }
wirePassive({ far, others, folk, alive, say() {}, prefs: { getItem: () => null, setItem() {}, removeItem() {} }, now: () => t })
// (What the view is handed is the time played, which grows for ever: it is no frame's length.)
const frame = (ms = 16, played = t / 1000) => { t += ms; return folk.from[0]({}, played) }
const settle = async () => { for (let i = 0; i < 4; i++) await null }
frame(); await settle()

// Nobody passive about: nothing of anybody is worked out.
people.set('bram', { drives: 'his', passive: false, ghost: 0 })
for (let i = 0; i < 10; i++) frame()
assert.equal(snapshots, 0, "nobody's full snapshot is made for it"); assert.equal(his.ghost, undefined)

// Their own fade takes its two seconds, however long they have played.
passiveMode().set(true); await settle()
frame(16); assert.ok(folk.ownGhost() < 0.05, `it does not snap (${folk.ownGhost()})`)
for (let ms = 0; ms < GHOST_SECONDS * 500; ms += 16) frame(16)
assert.ok(Math.abs(folk.ownGhost() - 0.5) < 0.05, `half way after half the time (${folk.ownGhost()})`)
for (let ms = 0; ms < GHOST_SECONDS * 1000; ms += 16) frame(16)
assert.equal(folk.ownGhost(), 1)
// Passive, they hurt no car another drives; one of nobody's they do.
assert.deepEqual([his.spared, empty.spared], [true, false])
assert.equal(sparedPassenger(true), true); assert.equal(sparedPassenger(false), false)
alive.driving = own; frame(); assert.deepEqual([own.ghost, own.spared], [1, false])
passiveMode().set(false); await settle()
for (let ms = 0; ms < GHOST_SECONDS * 1000 + 100; ms += 16) frame(16)
assert.deepEqual([folk.ownGhost(), own.ghost, his.spared], [0, 0, false]); alive.driving = null; frame()

// Another's car goes by the server's word, not by how they look: from the first, and until the last.
Object.assign(people.get('bram'), { passive: true, ghost: 0 }); frame()
assert.deepEqual([his.ghost, his.spared], [0, true], 'nobody can hurt it, though it looks whole still')
people.get('bram').ghost = 1; frame(); assert.deepEqual([his.ghost, his.spared], [1, true])
people.get('bram').passive = false; frame(); assert.deepEqual([his.ghost, his.spared], [1, false], 'and anybody can, though it is see-through still')

// Jumped out of, it is his until it stops, or until somebody else has it.
Object.assign(people.get('bram'), { passive: true, drives: undefined }); his.state.speed = 200
for (let i = 0; i < 100; i++) frame()
assert.deepEqual([his.ghost, his.spared], [1, true], 'it rolls on as he is')
his.state.speed = 0; frame(100); assert.equal(his.spared, true)
frame(600); assert.deepEqual([his.ghost, his.spared], [0, false], 'and is a car as any other when it stands')
people.get('bram').drives = 'hers'; hers.state.speed = -200; frame(); people.get('bram').drives = undefined; frame(); assert.equal(hers.spared, true)
people.set('cleo', { drives: 'hers', passive: false, ghost: 0 }); frame(); assert.deepEqual([hers.ghost, hers.spared], [0, false], 'somebody else has it')

// It rolls on for ever: his for a while, and then anyone's.
people.delete('cleo'); people.get('bram').drives = 'empty'; empty.state.speed = 90; frame(); people.get('bram').drives = undefined
for (let ms = 0; ms < 14_000; ms += 100) frame(100)
assert.deepEqual([empty.ghost, empty.spared], [1, true])
for (let ms = 0; ms < 2000; ms += 100) frame(100)
assert.deepEqual([empty.ghost, empty.spared], [0, false], 'a slope is no driver')

// Every ghost gone, there is nothing to do again: neither for one who drives, nor anything made for the frame.
alive.driving = own; frame(); people.delete('bram'); frame(); frame(); looks = 0
const nobody = frame(); for (let i = 0; i < 10; i++) assert.equal(frame(), nobody)
assert.deepEqual([looks, nobody.length], [0, 0], 'no car is looked at'); alive.driving = null

// What someone holds is as far as it is from the eye, wherever that is from the frame's anchor.
const eye = [60, 10, 60]
assert.ok(farFrom(eye, 61, 10, 60) < farFrom(eye, 0, 10, 0)); assert.equal(farFrom(eye, 60, 10, 63), 3)
const { readFileSync } = await import('node:fs'), drawnBy = readFileSync(new URL('../../../engine/page/people.ts', import.meta.url), 'utf8')
assert.match(drawnBy, /far: farFrom\(uniformData, weaponFrames/, 'and people.ts asks it so'); assert.match(drawnBy, /uniformData\[0\] = view\.eye\[0\] - anchor\[0\]/)

// Ghosts are drawn the farthest first, and once.
const drawn = [], list = [3, 90, 40].map((far) => ({ far, draw: () => drawn.push(far) }))
drawGhosts(null, list); drawGhosts(null, list)
assert.deepEqual(drawn, [90, 40, 3])
console.log('passive-mode: ok')
process.exit(0)
