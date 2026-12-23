// Which body a player wears (player-look.ts, #2447): what they chose, else the face on their ID, else the first.
//   node test/player-look.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'

const kept = new Map()
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)), removeItem: (k) => void kept.delete(k) }
const { SKINS, chosenSkin, isSkin, mySkin, onSkin, setSkin, skinOf } = await import('../page/player-look.ts')

assert.equal(new Set(SKINS.map((s) => s.name)).size, SKINS.length, 'every body has a name of its own')
for (const s of SKINS) assert.ok(existsSync(join(here, '..', 'engine/sf/characters', `${s.slug}.chr`)), `${s.slug} is a file of the realm`)
assert.ok(!isSkin('../../secret') && !isSkin(null) && isSkin('player-one'))
assert.ok(!isSkin('style-c'), 'the body he had before (#2498) is worn by nobody: a choice of it goes to the first')

const store = (pref, avatar) => ({ prefs: { getItem: () => pref }, get: () => avatar ? { avatar } : null })
const [first, second, third] = SKINS.map((s) => s.slug)
assert.equal(skinOf(store(null, null)), first, 'nobody yet: the first')
assert.equal(skinOf(store(null, second)), second, 'the face on the ID')
assert.equal(skinOf(store(third, second)), third, 'a choice made since')
assert.equal(skinOf(store('gone-since', second)), second, 'a body that is no longer in the game')
assert.equal(skinOf({ prefs: { getItem() { throw new Error('blocked') } }, get: () => null }), first, 'a browser that keeps nothing')

assert.equal(chosenSkin(store(null, second)), null, 'the face on the ID is not one they chose')
assert.equal(chosenSkin(store('gone-since', second)), null)

const told = [], stop = onSkin((s) => told.push(s))
setSkin(first); assert.equal(chosenSkin(), first, 'the one worn already, picked, is kept as a choice')
setSkin(second); setSkin(second); assert.equal(mySkin(), second)
assert.throws(() => setSkin('nobody'), /not a body/)
stop(); setSkin(third)
assert.deepEqual(told, [second], 'each change is told once, and not after the listener left')
console.log(`player-look: ok (${SKINS.length} bodies: ${SKINS.map((s) => s.name).join(', ')})`)
