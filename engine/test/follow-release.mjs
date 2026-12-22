// A server that stands on a site's release by its address (server.mjs --release https://…/current.json, #2386) and is
// started again after the site has moved on: it reads the files beside the release that are there now, not the copies it
// kept, and lets the older release go. A small site on this machine; ground.mjs alone, no core.
//
//   node test/follow-release.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ground, onlyRelease } from '../ground.mjs'

const cache = mkdtempSync(join(tmpdir(), 'engine-follow-')), sha = (b) => createHash('sha256').update(b).digest('hex')
const site = new Map(), asked = []
const host = createServer((req, res) => { asked.push(req.url); const b = site.get(req.url); res.writeHead(b ? 200 : 404); res.end(b) })
await new Promise((r) => host.listen(0, '127.0.0.1', r))
const pointer = `http://127.0.0.1:${host.address().port}/current.json`
/** Puts a build on the site: its release, and what lies beside it. */
function publish(release, beside, listed = true) {
  const rules = Buffer.from(`rules of ${release[0]}`), files = { ...beside, [`rules-${sha(rules)}.bin`]: rules }
  site.clear()
  for (const [name, body] of Object.entries(files)) site.set(`/bay/${name}`, Buffer.from(body))
  site.set(`/releases/${release}/manifest.json`, Buffer.from('{}'))
  site.set('/current.json', Buffer.from(JSON.stringify({ version: 1, release, rulesSha256: sha(rules), manifest: `releases/${release}/manifest.json`, ...(listed ? { offline: { objects: Object.entries(files).map(([name, body]) => ({ path: `bay/${name}`, sha256: sha(body) })) } } : {}) })))
}
const all = (word) => Object.fromEntries(['heroes.json', 'marks-squares.bin', 'marks.bin', 'kerbs.bin', 'bridges.bin', 'landmarks.bin', 'tunnels.bin', 'map.bin'].map((n) => [n, `${n} ${word}`]))
const A = 'a'.repeat(64), B = 'b'.repeat(64)
try {
  publish(A, all('one'))
  assert.equal(String((await ground(pointer, { cache })).landmarks), 'landmarks.bin one')
  // Nothing changed: nothing but the pointer and the manifest is asked for again.
  asked.length = 0
  await ground(pointer, { cache })
  assert.deepEqual(asked.filter((p) => p.startsWith('/bay/')), [], 'what is kept and still listed is not fetched again')
  // A build with another landmark on the same release.
  publish(A, { ...all('one'), 'landmarks.bin': 'landmarks.bin two' })
  asked.length = 0
  const next = await ground(pointer, { cache })
  assert.equal(String(next.landmarks), 'landmarks.bin two', 'the landmarks are the ones the site has now')
  assert.equal(String(next.kerbs), 'kerbs.bin one')
  assert.deepEqual(asked.filter((p) => p.startsWith('/bay/')), ['/bay/landmarks.bin'], 'and only they are fetched')
  // Caught halfway through a deploy: the pointer is the new one and a file still the old.
  publish(A, all('three'))
  site.set('/bay/bridges.bin', Buffer.from('bridges.bin one, still'))
  await assert.rejects(ground(pointer, { cache }), /bridges\.bin is not the one .* lists/)
  // One it lists that does not come is no reason to stand on another world: the start fails, and says which.
  publish(A, all('four'))
  site.delete('/bay/tunnels.bin')
  await assert.rejects(ground(pointer, { cache }), /tunnels\.bin did not come \(404\), and .* lists it/)
  // A pointer that lists nothing (a plain static realm) is as it was, and so is what is not there.
  publish(B, all('four'), false)
  site.delete('/bay/map.bin')
  const plain = await ground(pointer, { cache: join(cache, 'empty') })
  assert.deepEqual([plain.release, plain.map], [B, null])
  const under = join(cache, '127.0.0.1', 'releases')
  for (const r of [A, B]) { mkdirSync(join(under, r), { recursive: true }); writeFileSync(join(under, r, 'manifest.json'), '{}') }
  assert.equal(onlyRelease(cache, B), 1)
  assert.deepEqual([existsSync(join(under, A)), existsSync(join(under, B))], [false, true], 'only the release it stands on is kept')
  assert.equal(onlyRelease(cache, 'c'.repeat(64)), 0, 'a release that is not there costs nothing')
  console.log('follow-release: ok')
} finally { host.close(); rmSync(cache, { recursive: true, force: true }) }
