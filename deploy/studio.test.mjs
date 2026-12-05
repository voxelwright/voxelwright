import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AUDIO_STUDIO, buildEntry, buildPath, checkBuild, isStudioTag, landingHtml, studioCsp, studioHeaders, studioIndex, studioRedirects, tagOf, writeSite } from './studio.mjs'

const sha = (c) => c.repeat(40).slice(0, 40)
const raw = (commit, branch, builtAt, extra = {}) => ({ commit, branch, subject: `work on ${branch}`, date: '2026-12-05T08:00:00Z', carName: 'Richter K3', car: 'car/suv.json', builtAt, ...extra })

test('a tag names a full commit by its first 12 hex', () => {
  assert.equal(tagOf(sha('a1')), 'studio-a1a1a1a1a1a1')
  assert.throws(() => tagOf('a1a1a1'), /not a full commit/)
  assert.throws(() => tagOf(`${sha('a1').slice(0, 39)}G`), /not a full commit/)
  assert.ok(isStudioTag('studio-0123456789ab'))
  for (const t of ['studio-0123', 'v2026.12.05.1', 'sf-data-0123456789ab', 'studio-0123456789AB']) assert.equal(isStudioTag(t), false, t)
  assert.equal(buildPath(sha('b2')), '/b/b2b2b2b2b2b2/')
})

test('a build entry keeps what the podium shows and refuses a record that is not a build', () => {
  const e = buildEntry(raw(sha('c3'), 'feature/studio-site', '2026-12-05T09:00:00Z'), '2026-12-05T09:05:00Z')
  assert.deepEqual(e, { commit: sha('c3'), branch: 'feature/studio-site', subject: 'work on feature/studio-site', date: '2026-12-05T08:00:00Z', publishedAt: '2026-12-05T09:05:00.000Z', carName: 'Richter K3', path: '/b/c3c3c3c3c3c3/' })
  // Without a release's time, the build's own.
  assert.equal(buildEntry(raw(sha('c3'), 'main', '2026-12-05T09:00:00Z')).publishedAt, '2026-12-05T09:00:00.000Z')
  assert.throws(() => buildEntry(raw('abc', 'main', '2026-12-05T09:00:00Z')), /full commit/)
  assert.throws(() => buildEntry(raw(sha('c3'), 'main; rm -rf', '2026-12-05T09:00:00Z')), /strange branch/)
  assert.throws(() => buildEntry(raw(sha('c3'), '../up', '2026-12-05T09:00:00Z')), /strange branch/)
  assert.throws(() => buildEntry(raw(sha('c3'), 'main', 'yesterday')), /publish time/)
  assert.throws(() => buildEntry(null), /not an object/)
})

test('the index lists builds newest first, one a commit, at most keep, and names the newest latest', () => {
  const e = (c, branch, at) => buildEntry(raw(sha(c), branch, at))
  const index = studioIndex([
    e('a1', 'main', '2026-12-01T00:00:00Z'),
    e('b2', 'feature/podium', '2026-12-03T00:00:00Z'),
    e('a1', 'main', '2026-12-04T00:00:00Z'), // published again: the later one stands
    e('c3', 'feature/podium', '2026-12-02T00:00:00Z'),
    e('d4', 'main', '2026-11-20T00:00:00Z'),
  ], { keep: 3 })
  assert.equal(index.version, 1)
  assert.equal(index.latest, sha('a1'))
  assert.deepEqual(index.builds.map((b) => [b.commit.slice(0, 2), b.branch, b.publishedAt.slice(0, 10)]), [
    ['a1', 'main', '2026-12-04'], ['b2', 'feature/podium', '2026-12-03'], ['c3', 'feature/podium', '2026-12-02'],
  ])
  assert.throws(() => studioIndex([]), /no podium builds/)
})

test('the page asks for nothing off the site, and builds and the index are cached as they change', () => {
  const csp = studioCsp()
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'(;|$)/)
  // The workbench fetches its detail atlas as a data: URL; 'self' alone left the podium on "Failed to fetch".
  assert.match(csp, /connect-src 'self' data: blob:(;|$)/)
  assert.doesNotMatch(csp, /connect-src[^;]*(https?:|\*)/)
  assert.match(csp, /worker-src 'self' blob:/)
  assert.doesNotMatch(csp, /unsafe-eval'[^;]*unsafe-inline|script-src[^;]*unsafe-inline/)
  const headers = studioHeaders()
  assert.match(headers, /^\/\*\n(  .+\n)*  Content-Security-Policy: /m)
  assert.match(headers, /^\/index\.json\n  Cache-Control: no-cache$/m)
  assert.match(headers, /^\/b\/\*\n  Cache-Control: public, max-age=600/m)
  assert.equal(studioRedirects({ latest: sha('e5') }), '/podium /b/e5e5e5e5e5e5/ 302\n/podium/ /b/e5e5e5e5e5e5/ 302\n')
})

test('the landing page has both doors and never says the name the scenes nod to', () => {
  const index = studioIndex([buildEntry(raw(sha('f6'), 'main', '2026-12-05T00:00:00Z'))])
  const html = landingHtml(index, '/kit/voxelmorphism-00000000.css')
  assert.match(html, /<h2>Car Podium<\/h2>/)
  assert.match(html, /href="\/b\/f6f6f6f6f6f6\/"/)
  assert.match(html, /<h2>Audio Studio<\/h2>/)
  assert.ok(html.includes(`href="${AUDIO_STUDIO}"`))
  // One script, from the site itself (the CSP allows no inline script).
  assert.deepEqual([...html.matchAll(/<script[^>]*>/g)].map((m) => m[0]), ['<script type="module" src="/landing.js">'])
  assert.doesNotMatch(html, /nfs|need for speed/i)
})

/** A build folder as engine/podium/build.mjs writes it, small. */
const fakeBuild = (dir, commit, extra = {}) => {
  mkdirSync(join(dir, 'kit'), { recursive: true })
  mkdirSync(join(dir, 'car'), { recursive: true })
  writeFileSync(join(dir, 'kit', 'voxelmorphism-12345678.css'), ':root{}')
  mkdirSync(join(dir, 'assets'), { recursive: true })
  writeFileSync(join(dir, 'assets', 'kit-87654321.js'), 'export const adopt = () => {}')
  writeFileSync(join(dir, 'car', 'suv.json'), '{}')
  writeFileSync(join(dir, 'index.html'), `<script type="application/json" id="podium">${JSON.stringify({ commit })}</script>`)
  writeFileSync(join(dir, 'build.json'), JSON.stringify(raw(commit, 'main', '2026-12-05T00:00:00Z', extra)))
}

test('a build is served only when it is plain files and its page carries its own commit', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-test-'))
  try {
    const ok = join(root, 'ok')
    fakeBuild(ok, sha('a1'))
    assert.equal(checkBuild(ok, sha('a1')).commit, sha('a1'))
    assert.throws(() => checkBuild(ok, sha('b2')), /filed as/)
    const linked = join(root, 'linked')
    fakeBuild(linked, sha('a1'))
    symlinkSync('/etc/passwd', join(linked, 'car', 'x.hms'))
    assert.throws(() => checkBuild(linked, sha('a1')), /not a plain file/)
    const wrongPage = join(root, 'wrong')
    fakeBuild(wrongPage, sha('a1'))
    writeFileSync(join(wrongPage, 'index.html'), `<script type="application/json" id="podium">${JSON.stringify({ commit: sha('c3') })}</script>`)
    assert.throws(() => checkBuild(wrongPage, sha('a1')), /podium record/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('the site holds each kept build under /b/, the index, the landing, headers and redirects', () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-test-'))
  try {
    const one = join(root, 'one'), two = join(root, 'two'), old = join(root, 'old')
    fakeBuild(one, sha('a1')); fakeBuild(two, sha('b2')); fakeBuild(old, sha('c3'))
    const out = join(root, 'site')
    const made = writeSite(out, [
      { dir: one, entry: buildEntry(raw(sha('a1'), 'main', '2026-12-04T00:00:00Z')) },
      { dir: two, entry: buildEntry(raw(sha('b2'), 'feature/podium', '2026-12-05T00:00:00Z')) },
      { dir: old, entry: buildEntry(raw(sha('c3'), 'main', '2026-11-01T00:00:00Z')) },
    ], { keep: 2 })
    for (const name of ['icon-192.png', 'icon-512.png']) assert.ok(readFileSync(join(out, 'icons', name)).length > 0)
    assert.equal(made.index.latest, sha('b2'))
    const index = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'))
    assert.deepEqual(index.builds.map((b) => b.path), ['/b/b2b2b2b2b2b2/', '/b/a1a1a1a1a1a1/'])
    assert.equal(readFileSync(join(out, 'b', 'a1a1a1a1a1a1', 'car', 'suv.json'), 'utf8'), '{}')
    assert.throws(() => readFileSync(join(out, 'b', 'c3c3c3c3c3c3', 'index.html')), /ENOENT/)
    assert.match(readFileSync(join(out, 'index.html'), 'utf8'), /href="\/kit\/voxelmorphism-12345678\.css"/)
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/podium \/b\/b2b2b2b2b2b2\/ 302$/m)
    assert.match(readFileSync(join(out, '_headers'), 'utf8'), /Content-Security-Policy/)
    assert.equal(readFileSync(join(out, 'landing.js'), 'utf8'), 'import { adopt } from "/b/b2b2b2b2b2b2/assets/kit-87654321.js"\nadopt()\n')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
