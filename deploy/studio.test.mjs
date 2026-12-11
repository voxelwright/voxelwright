import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { matchRoutes, Miniflare, parseRoutes } from 'miniflare'
import { AUDIO_WORKER_ROUTES, DEV_WORLD_ORIGIN, EDGE_ROUTES, WORLD_ORIGIN } from './public-routes.mjs'
import studioWorker from './studio-worker.mjs'
import world from './world-worker.mjs'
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
  assert.match(headers, /^\/studio\/\*\n(  .+\n)*  Content-Security-Policy: /m)
  assert.match(headers, /^\/studio\/podium\/\*\n  Cache-Control: no-cache$/m)
})

test('the landing page shows the two named showcases, previews and destination links', () => {
  const html = landingHtml('/kit/voxelmorphism-00000000.css', { modelCount: 1, cueCount: 12 })
  assert.match(html, /<h1>VOXELWRIGHT \/ STUDIO<\/h1>/)
  assert.match(html, /LIVE WORKSHOP/)
  assert.match(html, /Where the game's cars and sound are made, open to look at and listen to\./)
  assert.match(html, /<h2[^>]*>01 \/\/ CAR PODIUM<\/h2>/)
  assert.match(html, /<h2[^>]*>02 \/\/ AUDIO STUDIO · AW-03<\/h2>/)
  assert.match(html, /<img[^>]*src="\.\/richter-k3\.webp"[^>]*alt="Red Richter K3 under studio lights"/)
  assert.match(html, /RICHTER K3 \/\/ CAR PODIUM <span class="studio-orbit">3D/)
  assert.match(html, /Explore the latest cars on a lit stage\. Pick a model, turn around it, repaint it, or change the lights\./)
  assert.match(html, /Every sound, song and radio station in the game: browse them, read how each was made, and play them\./)
  assert.match(html, /WebGPU · 1 model<\/p>/)
  assert.match(html, /\/studio\/audio\/ · 12 cues<\/p>/)
  assert.match(html, /class="studio-cta studio-cta-primary" href="\.\/podium\/">OPEN THE PODIUM →<\/a>/)
  assert.ok(html.includes(`class="studio-cta" href="${AUDIO_STUDIO}">OPEN AUDIO STUDIO →</a>`))
  assert.match(html, /class="channel-a"[^>]*>[\s\S]*class="channel-b"/)
  assert.match(html, /class="studio-vu"><span><\/span><span><\/span>/)
  assert.match(html, /class="studio-encoders"><span class="studio-encoder"><\/span><span class="studio-encoder">/)
  assert.match(html, /A part of <a[^>]*>Voxelwright<\/a> · <a[^>]*>Finish &amp; Fittings<\/a> · Car Podium requires WebGPU/)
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
  writeFileSync(join(dir, 'links.js'), 'const links = `<a href="/">Studio</a><a href="https://audio.voxelwright.world/">Audio Studio</a>`')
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
    const studio = join(out, 'studio')
    const made = await writeSite(out, [
      { dir: one, commit: sha('a1'), time: 2 },
      { dir: two, commit: sha('b2'), time: 3 },
      { dir: old, commit: sha('c3'), time: 1 },
    ], { includeWaveforms: false })
    for (const name of ['icon-192.png', 'icon-512.png']) assert.ok(readFileSync(join(studio, 'icons', name)).length > 0)
    assert.equal(made.commit, sha('b2'))
    assert.equal(JSON.parse(readFileSync(join(studio, 'index.json'))).latest, sha('b2'))
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/studio\/b\/b2b2b2b2b2b2\/\* \/studio\/podium\/:splat 200$/m)
    assert.equal(JSON.parse(readFileSync(join(studio, 'podium', 'build.json'))).commit, sha('b2'))
    assert.throws(() => readFileSync(join(studio, 'b', 'a1a1a1a1a1a1', 'car', 'suv.json')), /ENOENT/)
    const html = readFileSync(join(studio, 'index.html'), 'utf8')
    assert.match(html, /href="\.\/kit\/voxelmorphism-12345678\.css"/)
    assert.match(html, /WebGPU · 2 models/)
    assert.match(html, /\/studio\/audio\/ · [1-9][0-9]* cues/)
    assert.match(html, /src="\.\/richter-k3\.webp"/)
    const preview = readFileSync(join(studio, 'richter-k3.webp'))
    assert.equal(preview.toString('ascii', 8, 12), 'WEBP')
    assert.match(readFileSync(join(out, '_redirects'), 'utf8'), /^\/studio\/b\/:commit\/ \/studio\/podium\/ 302$/m)
    assert.match(readFileSync(join(out, '_headers'), 'utf8'), /Content-Security-Policy/)
    assert.throws(() => readFileSync(join(studio, 'landing.js')), /ENOENT/)

    const here = dirname(fileURLToPath(import.meta.url))
    const config = (await import('./cloudflare.config.ts')).default
    const { worker } = config({ mode: 'studio' })
    const { worker: staging } = config({ mode: 'studio-dev' })
    assert.deepEqual(EDGE_ROUTES.studio, ['voxels.world/studio*'])
    assert.deepEqual(EDGE_ROUTES['studio-dev'], ['dev.voxels.world/studio*'])
    assert.equal(worker.domains, undefined)
    assert.notEqual(worker.name, staging.name)
    assert.deepEqual(worker.assets.runWorkerFirst, ['/studio', ...AUDIO_WORKER_ROUTES])
    const mainModule = worker.entrypoint.slice(2)
    const modules = Object.fromEntries([mainModule, 'audio-worker.mjs', 'access.mjs', 'public-routes.mjs'].map((name) =>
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
    const routes = parseRoutes(new Map([
      [worker.name, EDGE_ROUTES.studio],
      [staging.name, EDGE_ROUTES['studio-dev']],
    ]))
    const get = (path, init, origin = WORLD_ORIGIN) => {
      const url = new URL(path, origin)
      if (matchRoutes(routes, url)) return mf.dispatchFetch(url.href, { redirect: 'manual', ...init })
      return world.fetch(new Request(url, init), { ASSETS: {
        fetch: () => url.pathname === '/' ? new Response('San Francisco') : new Response(null, { status: 404 }),
      } })
    }
    for (const origin of [WORLD_ORIGIN, DEV_WORLD_ORIGIN]) {
      assert.equal(await (await get('/', {}, origin)).text(), 'San Francisco')
      assert.match(await (await get('/studio/', {}, origin)).text(), /VOXELWRIGHT \/ STUDIO/)
      assert.equal((await get('/studio/audio/api/auth/me', {}, origin)).status, 200)
    }
    for (const file of ['index.html', 'releases', 'bay', 'page']) {
      assert.throws(() => readFileSync(join(out, file)), /ENOENT/)
    }
    for (const path of ['/studio', '/studio/podium', '/studio/audio', '/studio/finish']) {
      const moved = await get(`${path}?from=studio%20hub`)
      assert.equal(moved.status, 307, path)
      assert.equal(moved.headers.get('Location'), `${path}/?from=studio%20hub`)
    }
    for (const [path, heading] of [['/studio/', 'VOXELWRIGHT / STUDIO'], ['/studio/podium/', 'id="podium"'], ['/studio/finish/', 'Finish &amp; Fittings']]) {
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.ok((await res.text()).includes(heading), path)
      assert.equal(res.headers.get('Content-Security-Policy'), studioCsp(), path)
    }
    assert.equal((await get('/studio/b/b2b2b2b2b2b2/build.json')).status, 200)
    const podiumBundle = await get('/studio/podium/links.js')
    assert.ok((await podiumBundle.text()).includes('href="/studio/">Studio</a><a href="/studio/audio/">'))

    const audioPage = await get('/studio/audio/')
    assert.equal(audioPage.status, 200)
    const csp = audioPage.headers.get('Content-Security-Policy')
    assert.match(csp, /frame-ancestors 'none'/)
    assert.doesNotMatch(csp, /wasm-unsafe-eval|, default-src/)
    const audioHtml = await audioPage.text()
    assert.match(audioHtml, /AW-03/)
    const assets = [...audioHtml.matchAll(/(?:href|src)="(\.\/[^"]+)"/g)].map(([, url]) => url)
    assert.equal(assets.length, 3)
    for (const specifier of assets) {
      const path = new URL(specifier, WORLD_ORIGIN + '/studio/audio/').pathname
      const res = await get(path)
      assert.equal(res.status, 200, path)
      assert.match(res.headers.get('Cache-Control'), /immutable/)
    }

    const library = await get('/studio/audio/api/library?kind=sfx')
    assert.equal(library.status, 200)
    assert.equal(library.headers.get('X-VW-Audio-Origin'), null, 'bundled fallback is not a VPS health check')
    const { items } = await library.json()
    assert.ok(items.length)
    const previewPath = `/studio/audio/audio/${items.find((item) => item.files.length).files[0]}`
    const clip = await get(previewPath)
    assert.equal(clip.status, 200)
    assert.match(clip.headers.get('Content-Type'), /^audio\//)
    assert.ok((await clip.arrayBuffer()).byteLength > 0)
    for (const [method, path, expected] of [
      ['GET', '/studio/audio/auth/login', 401],
      ['GET', '/studio/audio/api/auth/me', 200],
      ['GET', '/studio/audio/api/drafts', 401],
      ['GET', '/studio/audio/staging/draft.mp3', 401],
      ['POST', '/studio/audio/mcp', 401],
      ['GET', '/api/library', 404],
      ['POST', '/mcp', 404],
    ]) {
      const res = await get(path, { method, headers: { 'Sec-Fetch-Mode': 'navigate' } })
      assert.equal(res.status, expected, `${method} ${path}`)
    }
  } finally {
    await mf?.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('the Studio route wildcard delegates unrelated prefixes to the game origin', async (t) => {
  const request = new Request('https://voxels.world/studio-news?from=game')
  const origin = t.mock.method(globalThis, 'fetch', async () => new Response('Game origin'))
  assert.equal(await (await studioWorker.fetch(request)).text(), 'Game origin')
  assert.deepEqual(origin.mock.calls[0].arguments, [request])
})
