// What the world's server takes of what a page says its own figure wears and does (rules/figure.mjs, #2447): only
// what has the one shape it may have, whoever sent it.
//
//   node test/figure.mjs
import assert from 'node:assert/strict'
import { skinTold } from '../rules/figure.mjs'
import { SKINS } from '../page/player-look.ts'

for (const { slug } of SKINS) assert.equal(skinTold(slug), slug, `${slug} is a body a player can choose, and the server does not pass it on`)
for (const bad of [undefined, null, 7, '', 'Style-C', '../secret', 'a/b', 'a--b', '-a', 'a-', 'a b', 'https://x', 'a'.repeat(41), ['style-c'], { slug: 'style-c' }, 'style-c\n']) assert.equal(skinTold(bad), null, `${JSON.stringify(bad)} was taken for a body`)
console.log(`figure: ok (${SKINS.length} bodies pass)`)
