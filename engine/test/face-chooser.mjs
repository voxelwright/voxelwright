// The portraits a player picks their body from (#2447, page/face-chooser.ts), in plain Node:
//   - every body in player-look.ts `SKINS` has one, as a small see-through webp of the one size, and there is none for
//     a body that is gone (`node ../kits/characters/face-portraits.mjs` draws them);
//   - the arrows, Home and End step the list, round its ends, and no other key does.
//
//   node test/face-chooser.mjs
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { here } from './kit.mjs'

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
const { SKINS } = await import('../page/player-look.ts')
const { faceKey, faceMarkup, faceUrl, stepped } = await import('../page/face-chooser.ts')

const FOLDER = join(here, 'page', 'faces'), KB = 11
const missing = SKINS.filter((s) => !existsSync(join(FOLDER, `${s.slug}.webp`))).map((s) => s.slug)
assert.deepEqual(missing, [], `no portrait of ${missing.join(', ')}: draw it with \`node kits/characters/face-portraits.mjs ${missing.join(' ')}\``)
assert.deepEqual(readdirSync(FOLDER).sort(), SKINS.map((s) => `${s.slug}.webp`).sort(), 'and none of a body nobody can wear')
/** The size of an extended webp and whether it has alpha (RIFF, then VP8X). */
const read = (file) => { const b = readFileSync(file); assert.equal(b.toString('latin1', 0, 4) + b.toString('latin1', 8, 16), 'RIFFWEBPVP8X', file); return { bytes: b.length, alpha: (b[20] & 16) !== 0, size: [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1] } }
const sizes = SKINS.map((s) => {
  const f = read(join(FOLDER, `${s.slug}.webp`))
  assert.ok(f.alpha, `${s.slug} is see-through behind`)
  assert.deepEqual(f.size, [240, 280], `${s.slug} is in the one frame`)
  assert.ok(f.bytes > 2000 && f.bytes <= KB * 1024, `${s.slug} is ${(f.bytes / 1024).toFixed(1)} KB, of ${KB} at most`)
  assert.ok(new URL(faceUrl(s.slug)).pathname.endsWith(`/page/faces/${s.slug}.webp`))
  return f.bytes
})

const [first, second] = SKINS.map((s) => s.slug), last = SKINS.at(-1).slug
assert.equal(stepped(first, 1), second)
assert.equal(stepped(first, -1), last, 'back from the first is the last')
assert.equal(stepped(last, 1), first, 'on from the last is the first')
let at = first
for (let i = 0; i < SKINS.length; i++) at = faceKey('ArrowRight', at)
assert.equal(at, first, 'a whole round comes back')
assert.equal(faceKey('ArrowLeft', second), first)
assert.equal(faceKey('End', first), last)
assert.equal(faceKey('Home', last), first)
for (const k of ['Enter', ' ', 'Tab', 'Escape', 'a', 'j']) assert.equal(faceKey(k, first), null, `${k} is somebody else's`)
assert.match(faceMarkup((words, cls, label) => `<button class="${cls}" aria-label="${label}">${words}</button>`), /role="spinbutton"[^>]*aria-label="Character"[^>]*aria-valuemax="16"/)
console.log(`face-chooser: ok (${sizes.length} portraits, ${(sizes.reduce((a, b) => a + b) / 1024).toFixed(0)} KB in all, ${(Math.max(...sizes) / 1024).toFixed(1)} at most)`)
