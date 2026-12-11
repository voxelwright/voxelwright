import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Miniflare } from 'miniflare'
import { AUDIO_WORKER_ROUTES, STUDIO_ORIGIN } from './public-routes.mjs'
import { AUDIO_STUDIO, checkBuild, isStudioTag, landingHtml, studioCsp, studioHeaders, tagOf, writeSite } from './studio.mjs'

const sha = (c) => c.repeat(40).slice(0, 40)
const raw = (commit, branch, builtAt, extra = {}) => ({ commit, branch, subject: `work on ${branch}`, date: '2026-12-05T08:00:00Z', carName: 'Richter K3', car: 'car/suv.json', builtAt, ...extra })

test('a tag names a full commit by its first 12 hex', () => {
  assert.equal(tagOf(sha('a1')), 'studio-a1a1a1a1a1a1')
  assert.throws(() => tagOf('a1a1a1'), /not a full commit/)
  assert.throws(() => tagOf(`${sha('a1').slice(0, 39)}G`), /not a full commit/)
  assert.ok(isStudioTag('studio-0123456789ab'))
  for (const t of ['studio-0123', 'v2026.12.05.1', 'sf-data-0123456789ab', 'studio-0123456789AB']) assert.equal(isStudioTag(t), false, t)
})

test('the studio policy permits its packaged assets and revalidates the latest showroom', () => {
  const csp = studioCsp()
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'(;|$)/)
  // The workbench fetches its detail atlas as a data: URL; 'self' alone left the podium on "Failed to fetch".
  assert.match(csp, /connect-src 'self' data: blob:(;|$)/)
  assert.doesNotMatch(csp, /connect-src[^;]*(https?:|\*)/)
  assert.match(csp, /worker-src 'self' blob:/)
  assert.doesNotMatch(csp, /unsafe-eval'[^;]*unsafe-inline|script-src[^;]*unsafe-inline/)
  const headers = studioHeaders()
  assert.match(headers, /^\/\*\n(  .+\n)*  Content-Security-Policy: /m)
  assert.match(headers, /^\/podium\/\*\n  Cache-Control: no-cache$/m)
})

test('the landing page shows the two named showcases, previews and destination links', () => {
  const html = landingHtml('/kit/voxelmorphism-00000000.css', { modelCount: 1, cueCount: 12 })
  assert.match(html, /<h1>VOXELWRIGHT \/ STUDIO<\/h1>/)
  assert.match(html, /LIVE WORKSHOP/)
  assert.match(html, /Where the game's cars and sound are made, open to look at and listen to\./)
  assert.match(html, /<h2[^>]*>01 \/\/ CAR PODIUM<\/h2>/)
  assert.match(html, /<h2[^>]*>02 \/\/ AUDIO STUDIO · AW-03<\/h2>/)
  assert.match(html, /<img[^>]*src="\/richter-k3\.webp"[^>]*alt="Red Richter K3 under studio lights"/)
  assert.match(html, /RICHTER K3 \/\/ CAR PODIUM <span class="studio-orbit">3D/)
  assert.match(html, /Explore the latest cars on a lit stage\. Pick a model, turn around it, repaint it, or change the lights\./)
  assert.match(html, /Every sound, song and radio station in the game: browse them, read how each was made, and play them\./)
  assert.match(html, /WebGPU · 1 model<\/p>/)
  assert.match(html, /\/audio\/ · 12 cues<\/p>/)
  assert.match(html, /class="studio-cta studio-cta-primary" href="\/podium\/">OPEN THE PODIUM →<\/a>/)
  assert.ok(html.includes(`class="studio-cta" href="${AUDIO_STUDIO}">OPEN AUDIO STUDIO →</a>`))
  assert.match(html, /class="channel-a"[^>]*>[\s\S]*class="channel-b"/)
  assert.match(html, /class="studio-vu"><span><\/span><span><\/span>/)
  assert.match(html, /class="studio-encoders"><span class="studio-encoder"><\/span><span class="studio-encoder">/)
  assert.match(html, /A part of <a[^>]*>Voxelwright<\/a> · Car Podium requires WebGPU/)
  assert.doesNotMatch(html, /<(script|canvas)\b|landing\.js|\bvx-(card|button|deck|plate|screw|page)\b|AW-02|Open the audio studio|The podium needs a browser/i)
  assert.doesNotMatch(html, /nfs|need for speed/i)
})

test('the studio pairs solid v1 finishes with shrinkable columns and full-width touch targets', () => {
  const html = landingHtml('/kit/voxelmorphism-00000000.css')
  assert.match(html, /--studio-obsidian:\s*#252321;/)
  assert.match(html, /--studio-graphite:\s*#373532;/)
  assert.match(html, /--studio-vermilion:\s*var\(--vx-vermilion,\s*#ff4f24\);/i)
  assert.match(html, /\.studio-module\s*\{[^}]*min-inline-size:\s*0;[^}]*background:\s*var\(--studio-obsidian\)/)
  assert.match(html, /\.studio-cta\s*\{[^}]*min-block-size:\s*44px;[^}]*background:[^;]*var\(--studio-graphite\)/)
  assert.match(html, /\.studio-cta-primary\s*\{[^}]*background:\s*var\(--vx-vermilion-cap, [^;]*var\(--studio-vermilion\)/)
  assert.match(html, /\.channel-a\s*\{\s*stroke:\s*var\(--studio-vermilion\)/)
  assert.match(html, /\.channel-b\s*\{\s*stroke:\s*var\(--studio-emerald\)/)
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/)
  assert.match(html, /\.studio-preview\s*\{[^}]*aspect-ratio:\s*16 \/ 9;/)
  assert.match(html, /\.studio-modules\s*\{[^}]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(html, /@media \(max-width: 44rem\)\s*\{\s*\.studio-modules\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)[^}]*\}\s*\.studio-cta\s*\{\s*inline-size:\s*100%/)
  assert.match(html, /env\(safe-area-inset-left, 0px\)[^}]*env\(safe-area-inset-right, 0px\)/)
  assert.match(html, /\.studio a:focus-visible\s*\{\s*outline:\s*2px solid/)
})

/** A build folder as engine/podium/build.mjs writes it, small. */
const fakeBuild = (dir, commit, extra = {}) => {
  mkdirSync(join(dir, 'kit'), { recursive: true })
  mkdirSync(join(dir, 'car'), { recursive: true })
  writeFileSync(join(dir, 'kit', 'voxelmorphism-12345678.css'), ':root{}')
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

test('the assembled site serves the hub, latest showroom, hardware route and Audio Studio', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-test-'))
  let mf
  try {
    const one = join(root, 'one'), two = join(root, 'two'), old = join(root, 'old')
    fakeBuild(one, sha('a1'))
    fakeBuild(two, sha('b2'), { cars: [{ car: 'car/suv.json' }, { car: 'car/2/coupe.json' }] })
    fakeBuild(old, sha('c3'))
    const out = join(root, 'site')
    const made = await writeSite(out, [
      { dir: one, commit: sha('a1'), time: 2 },
      { dir: two, commit: sha('b2'), time: 3 },
      { dir: old, commit: sha('c3'), time: 1 },
    ], { includeWaveforms: false })
    for (const name of ['icon-192.png', 'icon-512.png']) assert.ok(readFileSync(join(out, 'icons', name)).length > 0)
    assert.equal(made.commit, sha('b2'))
    assert.equal(JSON.parse(readFileSync(join(out, 'index.json'))).latest, sha('b2'))
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/b\/b2b2b2b2b2b2\/\* \/podium\/:splat 200$/m)
    assert.equal(JSON.parse(readFileSync(join(out, 'podium', 'build.json'))).commit, sha('b2'))
    assert.throws(() => readFileSync(join(out, 'b', 'a1a1a1a1a1a1', 'car', 'suv.json')), /ENOENT/)
    const html = readFileSync(join(out, 'index.html'), 'utf8')
    assert.match(html, /href="\/kit\/voxelmorphism-12345678\.css"/)
    assert.match(html, /WebGPU · 2 models/)
    assert.match(html, /\/audio\/ · [1-9][0-9]* cues/)
    assert.match(html, /src="\/richter-k3\.webp"/)
    const preview = readFileSync(join(out, 'richter-k3.webp'))
    assert.equal(preview.toString('ascii', 8, 12), 'WEBP')
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/b\/:commit\/ \/podium\/ 302$/m)
    assert.match(readFileSync(join(out, '_headers'), 'utf8'), /Content-Security-Policy/)
    assert.throws(() => readFileSync(join(out, 'landing.js')), /ENOENT/)

    const here = dirname(fileURLToPath(import.meta.url))
    const { worker } = (await import('./cloudflare.config.ts')).default({ mode: 'studio' })
    assert.deepEqual(worker.domains, ['studio.voxels.world'])
    assert.deepEqual(worker.assets.runWorkerFirst, AUDIO_WORKER_ROUTES)
    const mainModule = worker.entrypoint.slice(2)
    const modules = Object.fromEntries([mainModule, 'access.mjs', 'public-routes.mjs'].map((name) =>
      [name, { type: 'esm', contents: readFileSync(join(here, name), 'utf8') }],
    ))
    mf = new Miniflare({
      enableDevRegistry: false,
      cf: false,
      workers: [{ config: {
        name: worker.name,
        manifest: { mainModule, modules },
        compatibilityDate: worker.compatibilityDate,
        env: worker.env,
        assets: { ...worker.assets, directory: out, hasUserWorker: true },
      } }],
    })
    const get = (path, init) => mf.dispatchFetch(STUDIO_ORIGIN + path, { redirect: 'manual', ...init })
    for (const path of ['/podium', '/audio', '/finish']) {
      const moved = await get(`${path}?from=studio%20hub`)
      assert.equal(moved.status, 307, path)
      assert.equal(moved.headers.get('Location'), `${path}/?from=studio%20hub`)
    }
    for (const [path, heading] of [['/', 'VOXELWRIGHT / STUDIO'], ['/podium/', 'id="podium"'], ['/finish/', 'Finish &amp; Fittings']]) {
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.ok((await res.text()).includes(heading), path)
      assert.equal(res.headers.get('Content-Security-Policy'), studioCsp(), path)
    }
    assert.equal((await get('/b/b2b2b2b2b2b2/build.json')).status, 200)

    const audioPage = await get('/audio/')
    assert.equal(audioPage.status, 200)
    const csp = audioPage.headers.get('Content-Security-Policy')
    assert.match(csp, /frame-ancestors 'none'/)
    assert.doesNotMatch(csp, /wasm-unsafe-eval|, default-src/)
    const audioHtml = await audioPage.text()
    assert.match(audioHtml, /AW-03/)
    const assets = [...audioHtml.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)].map(([, url]) => url)
    assert.equal(assets.length, 3)
    for (const specifier of assets) {
      const path = new URL(specifier, STUDIO_ORIGIN + '/audio/').pathname
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.match(res.headers.get('Cache-Control'), /immutable/)
    }

    const library = await get('/audio/api/library?kind=sfx')
    assert.equal(library.status, 200)
    const { items } = await library.json()
    assert.ok(items.length)
    const previewPath = `/audio/audio/${items.find((item) => item.files.length).files[0]}`
    const clip = await get(previewPath)
    assert.equal(clip.status, 200)
    assert.match(clip.headers.get('Content-Type'), /^audio\//)
    assert.ok((await clip.arrayBuffer()).byteLength > 0)
    for (const [method, path, expected] of [
      ['GET', '/audio/auth/login', 401],
      ['GET', '/audio/api/auth/me', 200],
      ['GET', '/audio/api/drafts', 401],
      ['GET', '/audio/staging/draft.mp3', 401],
      ['POST', '/audio/mcp', 401],
      ['GET', '/api/library', 404],
      ['POST', '/mcp', 405],
    ]) {
      const res = await get(path, { method, headers: { 'Sec-Fetch-Mode': 'navigate' } })
      assert.equal(res.status, expected, `${method} ${path}`)
    }
  } finally {
    await mf?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
