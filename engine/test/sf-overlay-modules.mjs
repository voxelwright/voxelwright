// The live SF overlay (test/sf-overlay.mjs) serves every module the page asks for. When the walks moved to a module at
// the engine's root (#1430) it answered 404, street.ts failed to load, and every check through it ran a realm with no
// street life and a line in the console. Run with node --test engine/test/sf-overlay-modules.mjs.
// The last tests hold sf/index.html to the checkout's live page: served verbatim from --dist, every overlay playtest
// ran that build's old HTML and inline CSS under new modules (#1924). So are the characters and weapons, and what the
// realm's record says of them: over an older build a session had no player and no residents (#3004).
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize } from 'node:path'
import test from 'node:test'
import { loaderPage } from '../sf/loading-page.ts'
import { openTo } from '../serve/open.ts'
import { overlay } from './sf-overlay.mjs'

test('every module the page imports is served', async (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'overlay-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  mkdirSync(join(dist, 'sf'))
  writeFileSync(join(dist, 'sf', 'index.html'), '<!doctype html><body><script type="module" src="../assets/main-12345678.js"></script></body>')
  const site = await overlay(dist, new URL('..', import.meta.url).pathname, { allowMissingWasm: true })
  t.after(() => site.stop())
  const html = await fetch(site.url + '/sf/index.html')
  const src = (await html.text()).match(/type="module" src="([^"]+)"/)[1]
  const seen = new Set(), missing = [], asks = new Map(), next = [[new URL(src, html.url).pathname.slice(1), 'sf/index.html']]
  for (let at = next.shift(); at; at = next.shift()) {
    const [path, by] = at, url = new URL(path, site.url + '/').href
    if (seen.has(url)) continue
    seen.add(url)
    const r = await fetch(url), body = await r.text()
    if (!r.ok) { missing.push(`${path} (${r.status}), asked for by ${by}`); continue }
    // Imports as the page has them once its types are stripped; not those in a line of comment.
    for (const line of body.split('\n')) if (!/^\s*(\/\/|\*)/.test(line)) for (const m of line.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s*)['"](\.{1,2}\/[^'"$]+\.js)['"]/g)) {
      const to = new URL(m[1], url).pathname.slice(1)
      next.push([to, path])
      asks.set(path, [...asks.get(path) ?? [], to])
    }
  }
  assert.ok(seen.size > 200, `only ${seen.size} modules were walked`)
  assert.deepEqual(missing, [])
  // The checkout's own server (serve.ts: `npm run dev`, and every check that opens the city) lets each of them out too,
  // but for the maker in the page and what only it asks for: a realm with a world's server is made in by that.
  const engine = new URL('..', import.meta.url).pathname, refused = [], asked = new Set(['page/maker.js']), ways = [new URL(src, html.url).pathname.slice(1)]
  for (let path = ways.shift(); path; path = ways.shift()) {
    if (asked.has(path)) continue
    asked.add(path)
    ways.push(...asks.get(path) ?? [])
    const root = /^(kits|games)\//.test(path) ? join(engine, '..') : engine
    const ext = ['.ts', '.mjs', '.js'].find((e) => existsSync(join(root, path.replace(/\.js$/, e))))
    if (ext && !openTo(normalize(path.replace(/\.js$/, ext))).ok) refused.push(path)
  }
  assert.ok(asked.size > 200, `only ${asked.size} modules were asked for`)
  assert.deepEqual(refused, [], 'the page imports these and serve/open.ts keeps them in')
  for (const kit of ['vehicles', 'characters', 'combat', 'open-world']) {
    assert.ok([...seen].some(url => new URL(url).pathname.startsWith(`/kits/${kit}/`)), kit)
  }
})

test('serves static wheels, css, wav, fonts, and AI audio manifest from the local checkout', async (t) => {
  const dist = mkdtempSync(join(tmpdir(), 'overlay-assets-'))
  t.after(() => rmSync(dist, { recursive: true, force: true }))
  mkdirSync(join(dist, 'sf'))
  writeFileSync(join(dist, 'sf', 'index.html'), '<!doctype html><body></body>')
  const codeDir = new URL('..', import.meta.url).pathname
  const site = await overlay(dist, codeDir, { allowMissingWasm: true })
  t.after(() => site.stop())

  const routes = [
    ['page/wheels/caliber_hawk.bin', 'application/octet-stream'],
    ['page/wheels/marconi_polygon.bin', 'application/octet-stream'],
    ['page/minimap/minimap.css', 'text/css; charset=utf-8'],
    ['page/realm-ui/realm-ui.css', 'text/css; charset=utf-8'],
    ['page/play-hud/play-hud.css', 'text/css; charset=utf-8'],
    ['kit/voxelmorphism.css', 'text/css; charset=utf-8'],
    ['kit/src/core/audio/press.wav', 'audio/wav'],
    ['kit/src/core/audio/release.wav', 'audio/wav'],
    ['page/sound/ai/manifest.json', 'application/json'],
    ['page/sound/ai/music/town.mp3', 'audio/mpeg'],
    ['kit/fonts/ibm-plex-sans/ibm-plex-sans-latin-wght-normal.woff2', 'font/woff2'],
  ]
  for (const [rel, expectedType] of routes) {
    const res = await fetch(`${site.url}/${rel}`)
    assert.equal(res.status, 200, `${rel} returned ${res.status}`)
    assert.equal(res.headers.get('content-type'), expectedType, `${rel} content-type`)
    const got = Buffer.from(await res.arrayBuffer())
    const expected = readFileSync(join(codeDir, rel))
    assert.deepEqual(got, expected, `${rel} body mismatch`)
  }
})

const engine = new URL('..', import.meta.url).pathname
const escaped = (value) => JSON.stringify(value).replace(/</g, '\\u003c')
const scratch = (t, files) => {
  const root = mkdtempSync(join(tmpdir(), 'overlay-page-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return root
}
const STUNTS = '[data-panel="stunts"] { position: absolute;'
const OLD_STUNTS = '[data-panel="stunts"] { max-width: 210px; position: absolute;'
const REALM = escaped({ name: 'San Francisco', release: 'current.json', note: '</script> $& $1' })
const LOADER = '<!-- The loader (#450): the dist build\'s own. -->\n<div id="vw-loading"></div>\n<script>\nwindow.vwLoader = 1\n</script>\n'
const PRELOADS = '<link rel="preload" href="../assets/core-0123abcd.wasm" as="fetch" crossorigin fetchpriority="low">'
/** A page as a build of `template` writes it. */
const built = (template) => template
  .replace('<title>Village engine</title>', () => `<title>San Francisco</title><link rel="icon" href="data:,"><link rel="modulepreload" href="../assets/main-0123abcd.js"><!--vw-preloads-->${PRELOADS}<!--/vw-preloads-->`)
  .replace('<body>\n<canvas></canvas>\n', () => `<body data-egg-media>\n<canvas></canvas>\n${LOADER}\n`)
  .replace('<script type="module" src="/games/voxels-world/places/sf/client.ts">', () => `<script type="application/json" id="place-manifest">{"id":"stale"}</script>\n<script type="application/json" id="realm">${REALM}</script>\n<script type="module" src="../assets/main-0123abcd.js">`)

test('sf/index.html is the checkout\'s live page with the build\'s realm, loader and city scripts', async (t) => {
  const template = readFileSync(join(engine, 'page/index.html'), 'utf8')
  assert.ok(template.includes(STUNTS), 'the stunts panel rule moved: pick another inline rule')
  const root = scratch(t, {
    'dist/sf/index.html': built(template.replace(STUNTS, OLD_STUNTS)),
    'dist/assets/old-0123abcd.js': 'export {}',
    'dist/assets/old-0123abcd.js.br': 'br',
    'engine/page/index.html': template,
    'engine/page/core.wasm': 'wasm',
    'games/voxels-world/places/sf/client.ts': 'export {}',
    'games/voxels-world/places/sf/place.json': '{"id":"sf"}',
  })
  const site = await overlay(join(root, 'dist'), join(root, 'engine'))
  t.after(() => site.stop())
  const get = async (path) => (await fetch(`${site.url}/${path}`)).text()

  const html = await get('sf/index.html')
  assert.ok(html.includes(STUNTS), 'the checkout\'s inline style is served')
  assert.ok(!html.includes(OLD_STUNTS), 'the build\'s stale inline style is not')
  assert.ok(html.includes(`<script type="application/json" id="realm">${REALM}</script>`), 'the realm is the build\'s, byte for byte')
  assert.ok(html.includes(`<canvas></canvas>\n${LOADER}\n`), 'the loader')
  assert.ok(html.includes('<body data-egg-media>'))
  assert.ok(html.includes('<title>San Francisco</title>'))
  assert.ok(html.includes('<script type="application/json" id="place-manifest">{"id":"sf"}</script>'), 'the checkout\'s place manifest')
  assert.ok(!html.includes('"stale"'))
  assert.ok(html.includes('<script type="module" src="../games/voxels-world/places/sf/client.js">'))
  assert.ok(html.includes('<link rel="modulepreload" href="../games/voxels-world/places/sf/client.js">'))
  assert.ok(html.includes('href="../page/core.wasm" as="fetch"'), 'the core asked for early is the one the page loads')
  assert.ok(!html.includes('assets/'), 'nothing in the page points at the build\'s bundles')

  writeFileSync(join(root, 'engine/page/index.html'), template.replace('<style>', '<style>\n  .edited-after-start {}'))
  assert.ok((await get('sf/index.html')).includes('.edited-after-start {}'), 'an edit shows on the next request')

  // The static server has no type for `.br`: a file it refuses did not come from the build.
  assert.equal((await fetch(`${site.url}/assets/old-0123abcd.js.br`)).status, 404)
  await get('assets/old-0123abcd.js')
  assert.deepEqual([...site.served.dist], ['assets/old-0123abcd.js'])
  assert.ok(site.served.code.has('sf/index.html'))
  assert.match(site.report(), /template from code/)
  assert.match(site.report(), /assets\/old-0123abcd\.js/)

  // A template gone mid-run is an error, never a quiet return to the build's page.
  rmSync(join(root, 'engine/page/index.html'))
  assert.equal((await fetch(`${site.url}/sf/index.html`)).status, 500)
})

test('a snapshot without page/index.html serves the build\'s page and says so', async (t) => {
  const template = readFileSync(join(engine, 'page/index.html'), 'utf8')
  const root = scratch(t, { 'dist/sf/index.html': built(template.replace(STUNTS, OLD_STUNTS)), 'engine/page/main.ts': 'export {}' })
  const site = await overlay(join(root, 'dist'), join(root, 'engine'), { allowMissingWasm: true })
  t.after(() => site.stop())
  const html = await (await fetch(`${site.url}/sf/index.html`)).text()
  assert.ok(html.includes(OLD_STUNTS))
  assert.ok(html.includes('src="../page/main.js"'))
  assert.ok(site.served.dist.has('sf/index.html'))
  assert.match(site.report(), /template from dist/)
})

test('a frozen snapshot loads the overlay without the page assembly', async (t) => {
  const root = scratch(t, { 'dist/sf/index.html': built(readFileSync(join(engine, 'page/index.html'), 'utf8')), 'engine/page/main.ts': 'export {}' })
  for (const file of ['test/sf-overlay.mjs', 'player/serve.ts', 'build/page-paths.ts']) {
    mkdirSync(dirname(join(root, 'engine', file)), { recursive: true })
    copyFileSync(join(engine, file), join(root, 'engine', file))
  }
  const frozen = await import(join(root, 'engine/test/sf-overlay.mjs'))
  const site = await frozen.overlay(join(root, 'dist'), join(root, 'engine'), { allowMissingWasm: true })
  t.after(() => site.stop())
  assert.equal((await fetch(`${site.url}/sf/index.html`)).status, 200)
})

test('a page whose shape the build no longer knows is refused, not served stale', async (t) => {
  const root = scratch(t, { 'dist/sf/index.html': built(readFileSync(join(engine, 'page/index.html'), 'utf8')), 'engine/page/index.html': '<!doctype html><body></body>' })
  const started = overlay(join(root, 'dist'), join(root, 'engine'), { allowMissingWasm: true })
  t.after(() => started.then((site) => site.stop(), () => {}))
  await assert.rejects(started, /page\/index\.html/)
})

test('the build and the overlay share one assembly of sf/index.html', async () => {
  const { assembleSfPage, sfPageParts, scriptJson } = await import('../sf/page-html.ts')
  const template = readFileSync(join(engine, 'page/index.html'), 'utf8')
  const loader = loaderPage({ root: engine, name: 'San Francisco', release: '0'.repeat(64), put: () => {}, say: () => {} })
  const realm = { name: 'San Francisco', signs: ['<b>'] }, placeManifestTag = '<script type="application/json" id="place-manifest">{"id":"sf"}</script>\n'
  const mainScriptHref = '../assets/main-0123abcd.js', preloads = PRELOADS
  // What sf/build.ts wrote before the assembly had one owner (sf/landing.ts reads this shape).
  const before = template.replace('<title>Village engine</title>', `<title>${realm.name}</title><link rel="icon" href="data:,"><link rel="modulepreload" href="${mainScriptHref}"><!--vw-preloads-->${preloads}<!--/vw-preloads-->`).replace('<body>\n<canvas></canvas>\n', () => `<body data-egg-media>\n<canvas></canvas>\n${loader}\n`).replace('<script type="module" src="/games/voxels-world/places/sf/client.ts">', `${placeManifestTag}<script type="application/json" id="realm">${escaped(realm)}</script>\n<script type="module" src="${mainScriptHref}">`)
  const after = assembleSfPage(template, { title: realm.name, mainScriptHref, preloads, eggMedia: true, loader, placeManifest: placeManifestTag, realmJson: scriptJson(realm) })
  assert.equal(after, before)
  assert.equal(assembleSfPage(template, { ...sfPageParts(after), mainScriptHref }), after, 'the parts read back make the same page')
})

/** The realm's record in a page, as its text and as the page reads it. */
const realmOf = (html) => {
  const text = /<script type="application\/json" id="realm">([\s\S]*?)<\/script>/.exec(html)[1]
  return { text, realm: JSON.parse(text) }
}
const STALE = built(readFileSync(join(engine, 'page/index.html'), 'utf8'))

test('characters and weapons are the checkout\'s over a build from before them', async (t) => {
  const root = scratch(t, { 'dist/sf/index.html': STALE })
  const site = await overlay(join(root, 'dist'), engine, { allowMissingWasm: true })
  t.after(() => site.stop())
  for (const [rel, type] of [
    ['characters/manifest.json', 'application/json'],
    ['characters/player-one.chr', 'application/octet-stream'],
    ['characters/player.mot', 'application/octet-stream'],
    ['weapons/manifest.json', 'application/json'],
    ['weapons/sixSeven.glb', 'model/gltf-binary'],
  ]) {
    const res = await fetch(`${site.url}/${rel}`)
    assert.equal(res.status, 200, rel)
    assert.equal(res.headers.get('content-type'), type, rel)
    assert.equal(res.headers.get('cache-control'), 'no-store', rel)
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(readFileSync(join(engine, 'sf', rel))), `${rel} body mismatch`)
    assert.ok(site.served.code.has(rel), `${rel} is counted as the checkout's`)
  }
  for (const rel of ['characters/clip-sources.json', 'weapons/normalize_weapon.py', 'weapons/silhouettes.ts']) {
    assert.ok(existsSync(join(engine, 'sf', rel)), `${rel} moved: pick another file the build does not ship`)
    assert.equal((await fetch(`${site.url}/${rel}`)).status, 404, rel)
  }
  const { text, realm } = realmOf(await (await fetch(`${site.url}/sf/index.html`)).text())
  assert.equal(realm.residentSkins, true)
  assert.equal(realm.playerAvatar, 'player-one')
  assert.equal(realm.note, '</script> $& $1', 'the rest of the record is the build\'s')
  assert.ok(text.includes('\\u003c/script>'), 'nothing in the record can close its tag')
})

test('the realm\'s character flags follow the packs the checkout has', async (t) => {
  const residents = Array.from({ length: 15 }, (_, i) => `resident-${String(i + 1).padStart(2, '0')}-someone`), specialist = 'npc-s01-sfpd-patrol'
  const manifest = JSON.stringify({ characters: [...residents, specialist, 'player-one'].map((name) => ({ name, file: `${name}.chr` })) })
  const advertised = STALE.replace(REALM, () => escaped({ ...JSON.parse(REALM), playerAvatar: 'player-one' }))
  const root = scratch(t, {
    'dist/sf/index.html': advertised,
    'engine/page/index.html': readFileSync(join(engine, 'page/index.html'), 'utf8'),
    ...Object.fromEntries(residents.slice(1).map((name) => [`engine/sf/characters/${name}.chr`, 'chr'])),
  })
  const site = await overlay(join(root, 'dist'), join(root, 'engine'), { allowMissingWasm: true })
  t.after(() => site.stop())
  const characters = join(root, 'engine/sf/characters')
  const flags = async () => {
    const { realm } = realmOf(await (await fetch(`${site.url}/sf/index.html`)).text())
    return [realm.residentSkins, realm.playerAvatar]
  }
  // No manifest: the record is the build's, byte for byte.
  assert.equal(realmOf(await (await fetch(`${site.url}/sf/index.html`)).text()).text, realmOf(advertised).text)
  // Each edit below shows on the next request.
  writeFileSync(join(characters, 'manifest.json'), manifest)
  assert.deepEqual(await flags(), [false, undefined], '14 of 15 residents, and a player neither side has')
  writeFileSync(join(characters, `${specialist}.chr`), 'chr')
  assert.deepEqual(await flags(), [true, undefined], 'a specialist is enough')
  rmSync(join(characters, `${specialist}.chr`))
  writeFileSync(join(characters, `${residents[0]}.chr`), 'chr')
  assert.deepEqual(await flags(), [true, undefined], 'all 15 residents')
  mkdirSync(join(root, 'dist/characters'))
  writeFileSync(join(root, 'dist/characters/player-one.chr'), 'chr')
  assert.deepEqual(await flags(), [true, 'player-one'], 'the build\'s own player is still served')
  writeFileSync(join(root, 'dist/sf/index.html'), STALE)
  assert.deepEqual(await flags(), [true, undefined], 'no player in the checkout, and a build that names none')
  writeFileSync(join(characters, 'player-one.chr'), 'chr')
  assert.deepEqual(await flags(), [true, 'player-one'], 'the checkout\'s player')
})

test('a realm record rewritten for other far tiles stays closed in its tag', async (t) => {
  const root = scratch(t, {
    'dist/sf/index.html': STALE,
    'dist/sf/current.json': '{"release":"old","manifest":"releases/old/manifest.json"}',
    'dist/sf/releases/old/manifest.json': '{}',
    'engine/page/index.html': readFileSync(join(engine, 'page/index.html'), 'utf8'),
  })
  const site = await overlay(join(root, 'dist'), join(root, 'engine'), { allowMissingWasm: true, far: { listing: {} } })
  t.after(() => site.stop())
  assert.equal(realmOf(await (await fetch(`${site.url}/sf/index.html`)).text()).text, REALM)
})

test('an address that cannot be read is a 404, and the server stays up', async (t) => {
  const root = scratch(t, { 'dist/sf/index.html': STALE })
  const site = await overlay(join(root, 'dist'), engine, { allowMissingWasm: true })
  t.after(() => site.stop())
  for (const path of ['/%E0%A4%A', '//']) {
    assert.equal((await fetch(site.url + path, { signal: AbortSignal.timeout(5000) })).status, 404, path)
  }
  assert.equal((await fetch(`${site.url}/sf/index.html`)).status, 200)
})
