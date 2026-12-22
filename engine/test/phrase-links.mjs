// A friend's link, voxels.world/foggy-pelican-trolley (#2386): what the page makes of its own address, and who may name
// the master a server is found through. No page and no server.
//
//   node test/phrase-links.mjs
import assert from 'node:assert/strict'

let n = 0
/** local.ts as a page at `address` reads it: the public game or a preview, whose realm has `lobbies` for a rule. */
async function page(address, lobbies, { isPublic = true } = {}) {
  globalThis.location = new URL(address)
  globalThis.document = {
    documentElement: { dataset: isPublic ? { publicRelease: '' } : {} },
    getElementById: (id) => (id === 'realm' ? { textContent: JSON.stringify({ name: 'SF', rules: { lobbies } }) } : null),
  }
  return import(`../page/local.ts?at=${n++}`)
}
const OURS = { master: 'https://master.example' }, SITE = 'https://game.example'

// The link itself, as people type it; and what is not one.
for (const path of ['/foggy-pelican-trolley', '/foggy-pelican-trolley/', '/Foggy-Pelican-TROLLEY', '/foggy-pelican-trolley?utm_source=chat#x', '/?join=foggy-pelican-trolley', '/sf/?join=Foggy-pelican-trolley']) {
  const l = await page(`${SITE}${path}`, OURS)
  assert.equal(l.JOIN, 'foggy-pelican-trolley', path)
  assert.equal(l.realmQuery().get('join'), 'foggy-pelican-trolley', `${path}: the rest of the page reads it from the query`)
}
for (const path of ['/', '/foggy-pelican', '/foggy-pelican-trolley-car', '/a-b-c', '/foggy-pel1can-trolley', '/foggy-pelican-trolley/x', '/?join=../../x', '/?join=%3Cb%3E-pelican-trolley', '/?join=', '/studio']) {
  const l = await page(`${SITE}${path}`, OURS)
  assert.equal(l.JOIN, null, path)
  assert.equal(l.realmQuery().has('join'), false, `${path}: nothing else passes for a phrase`)
}

// The public game finds servers through the master its deploy named, whatever a link says; with none named there are none.
const hostile = '?lobbies=1&master=https://evil.example&join=foggy-pelican-trolley'
assert.equal((await page(`${SITE}/${hostile}`, OURS)).MASTER, 'https://master.example')
assert.equal((await page(`${SITE}/${hostile}`, OURS)).MASTER_NAMED, false)
for (const rule of ['preview', false, undefined]) {
  const l = await page(`${SITE}/foggy-pelican-trolley${hostile}`, rule)
  assert.equal(l.MASTER, null, `the public game, rule ${rule}`)
  assert.equal(l.RULES.lobbies, false)
  assert.equal(l.JOIN, null, 'with no master a link just opens the city')
}
// A preview takes the address's, says so, and joins by a phrase through it (how the checks do it).
const preview = await page(`${SITE}/${hostile}`, 'preview', { isPublic: false })
assert.equal(preview.MASTER, 'https://evil.example')
assert.equal(preview.MASTER_NAMED, true)
assert.equal(preview.JOIN, 'foggy-pelican-trolley')
assert.equal((await page(`${SITE}/?master=https://evil.example&join=foggy-pelican-trolley`, 'preview', { isPublic: false })).JOIN, null, 'not without lobbies=1')
console.log('phrase-links: ok')
