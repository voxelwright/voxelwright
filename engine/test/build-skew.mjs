// A lazy feature that fails to load because a newer build is live says so (#1732, page/build-skew.ts). On 2026-12-13
// a dev deploy removed the open page's chunks and GTAO and the GI voxelizer went off for the session without a word.
import assert from 'node:assert/strict'
import { isChunkLoadError, liveBuild, noteLazyFailure, ownBuild, resetBuildSkew, skewOf } from '../page/build-skew.ts'

// The browsers' words for a module that would not load, and not a feature's own failure.
assert.ok(isChunkLoadError(new TypeError('Importing a module script failed.')), 'WebKit')
assert.ok(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://dev.voxels.world/assets/c-gtao-1.js')), 'Chromium')
assert.ok(isChunkLoadError(new TypeError('error loading dynamically imported module: https://x/assets/c.js')), 'Firefox')
assert.ok(!isChunkLoadError(new Error('GPUValidationError: binding size too small')))
assert.ok(!isChunkLoadError(null))

// The decision.
assert.equal(skewOf('e9189aef47b1', '995bffc0a1b2'), 'skew')
assert.equal(skewOf('e9189aef47b1', 'e9189aef47b1'), 'same')
assert.equal(skewOf(null, '995bffc0a1b2'), 'unknown', 'a page with no stamp cannot tell')
assert.equal(skewOf('e9189aef47b1', null), 'unknown', 'no answer from the site is no telling')

// This page's build from its realm record; the live one from /build.json, past every cache.
assert.equal(ownBuild({ getElementById: () => ({ textContent: '{"name":"SF","commit":"e9189aef47b1"}' }) }), 'e9189aef47b1')
assert.equal(ownBuild({ getElementById: () => null }), null)
assert.equal(ownBuild({ getElementById: () => ({ textContent: '{not json' }) }), null)
const answer = (status, body) => async (url, init) => {
  assert.equal(url, '/build.json'); assert.equal(init.cache, 'no-store')
  return { ok: status === 200, json: async () => JSON.parse(body) }
}
assert.equal(await liveBuild(answer(200, '{"commit":"995bffc0a1b2","builds":[]}')), '995bffc0a1b2')
assert.equal(await liveBuild(answer(404, '')), null)
assert.equal(await liveBuild(async () => { throw new TypeError('offline') }), null)

// The flow: a skewed build shows the notice once, however many features fail; the same build shows nothing.
{
  resetBuildSkew()
  const shown = []
  let asked = 0
  const fetcher = async (...a) => { asked++; return answer(200, '{"commit":"995bffc0a1b2"}')(...a) }
  const gone = new TypeError('Importing a module script failed.')
  assert.equal(await noteLazyFailure('GTAO', gone, { fetcher, own: 'e9189aef47b1', show: (f) => shown.push(f) }), 'skew')
  assert.equal(await noteLazyFailure('GI voxelizer', gone, { fetcher, own: 'e9189aef47b1', show: (f) => shown.push(f) }), 'skew')
  assert.deepEqual(shown, ['GTAO'], 'one notice a page load')
  assert.equal(asked, 1, 'one probe a page load once the build is known to be old')
}
{
  resetBuildSkew()
  const shown = []
  const fetcher = answer(200, '{"commit":"e9189aef47b1"}')
  assert.equal(await noteLazyFailure('GTAO', new TypeError('Importing a module script failed.'), { fetcher, own: 'e9189aef47b1', show: (f) => shown.push(f) }), 'same')
  assert.equal(await noteLazyFailure('GTAO', new Error('shader compile failed'), { fetcher, own: 'e9189aef47b1', show: (f) => shown.push(f) }), 'unknown', 'not a chunk: never probed')
  assert.deepEqual(shown, [])
}
console.log('build-skew: chunk errors, skew decision, build probes and the one-notice flow hold')
