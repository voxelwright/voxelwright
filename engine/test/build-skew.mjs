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

// The decision: main scripts first (one commit, two asset sets is two builds), then commits.
const A = { main: 'assets/main-aaaaaaaa.js', commit: 'e9189aef47b1' }
assert.equal(skewOf(A, { main: 'assets/main-bbbbbbbb.js', commit: '995bffc0a1b2' }), 'skew')
assert.equal(skewOf(A, { main: 'assets/main-bbbbbbbb.js', commit: 'e9189aef47b1' }), 'skew', 'a redeploy of one commit with other chunks')
assert.equal(skewOf(A, { ...A }), 'same')
assert.equal(skewOf({ main: null, commit: 'e9189aef47b1' }, { main: 'assets/main-bbbbbbbb.js', commit: '995bffc0a1b2' }), 'skew', 'commits decide where a main is unknown')
assert.equal(skewOf({ main: null, commit: null }, { main: 'assets/main-bbbbbbbb.js', commit: '995bffc0a1b2' }), 'unknown', 'a page with no stamp cannot tell')
assert.equal(skewOf(A, null), 'unknown', 'no answer from the site is no telling')

// This page's build from its main script and realm record; the live one from /build.json, past every cache.
const page = (record, src) => ({ getElementById: () => (record === null ? null : { textContent: record }), querySelector: () => (src ? { getAttribute: () => src } : null) })
assert.deepEqual(ownBuild(page('{"name":"SF","commit":"e9189aef47b1"}', '../assets/main-aaaaaaaa.js')), A, 'the built page names its script ../assets/ from /')
assert.deepEqual(ownBuild(page(null, null)), { main: null, commit: null })
assert.deepEqual(ownBuild(page('{not json', '/page/main.ts')), { main: null, commit: null }, 'the unbundled page has no main under assets/')
const answer = (status, body) => async (url, init) => {
  assert.equal(url, '/build.json'); assert.equal(init.cache, 'no-store')
  return { ok: status === 200, json: async () => JSON.parse(body) }
}
assert.deepEqual(await liveBuild(answer(200, '{"version":2,"main":"assets/main-bbbbbbbb.js","commit":"995bffc0a1b2","builds":[]}')), { main: 'assets/main-bbbbbbbb.js', commit: '995bffc0a1b2' })
assert.equal(await liveBuild(answer(200, '{"version":2}')), null)
assert.equal(await liveBuild(answer(404, '')), null)
assert.equal(await liveBuild(async () => { throw new TypeError('offline') }), null)

// The flow: a skewed build shows the notice once, however many features fail; the same build shows nothing.
{
  resetBuildSkew()
  const shown = []
  let asked = 0
  const fetcher = async (...a) => { asked++; return answer(200, '{"main":"assets/main-bbbbbbbb.js","commit":"995bffc0a1b2"}')(...a) }
  const gone = new TypeError('Importing a module script failed.')
  assert.equal(await noteLazyFailure('GTAO', gone, { fetcher, own: A, show: (f) => shown.push(f) }), 'skew')
  assert.equal(await noteLazyFailure('GI voxelizer', gone, { fetcher, own: A, show: (f) => shown.push(f) }), 'skew')
  assert.deepEqual(shown, ['GTAO'], 'one notice a page load')
  assert.equal(asked, 1, 'one probe a page load once the build is known to be old')
}
{
  resetBuildSkew()
  const shown = []
  const fetcher = answer(200, '{"main":"assets/main-aaaaaaaa.js","commit":"e9189aef47b1"}')
  assert.equal(await noteLazyFailure('GTAO', new TypeError('Importing a module script failed.'), { fetcher, own: A, show: (f) => shown.push(f) }), 'same')
  assert.equal(await noteLazyFailure('GTAO', new Error('shader compile failed'), { fetcher, own: A, show: (f) => shown.push(f) }), 'unknown', 'not a chunk: never probed')
  assert.deepEqual(shown, [])
}
console.log('build-skew: chunk errors, skew decision, build probes and the one-notice flow hold')
