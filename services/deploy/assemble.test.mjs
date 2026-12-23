import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import cloudflareConfig from './cloudflare.config.ts'
import { landingFront } from './landing.mjs'
import { DEV_WORLD_MASTER, masterOf, phraseRedirects, WORLD_MASTER } from './public-routes.mjs'
import { securityHeaders } from './worker.mjs'
import { importSave } from './save-transfer/transfer.mjs'

const DEPLOY_FILES = ['assemble.mjs', 'carry.mjs', 'landing.mjs', 'world-launch.mjs', 'worker.mjs', 'access.mjs', 'feedback-store.mjs', 'jev-classifier.mjs', 'encoding.mjs', 'not-found.mjs', 'og-world.png', 'logo-world.png', 'manifest.webmanifest', 'public-routes.mjs', 'sw.js', 'icons', 'save-transfer']

test('save transfer copies a versioned save to an empty browser store only', () => {
  const values = new Map()
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  const raw = JSON.stringify({ v: 1, records: { loader: { at: 1, value: { id: 'synthetic' } } } })
  assert.match(importSave(storage, '{"records":[]}'), /Choose a Voxelwright save/)
  assert.equal(values.size, 0)
  assert.match(importSave(storage, raw), /Save imported/)
  assert.match(importSave(storage, '{"v":1,"records":{}}'), /was kept/)
  assert.equal(values.get('voxelwright.save'), raw)
})

test('assemble separates the personal site from the public realm', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const read = (path) => readFileSync(join(root, path), 'utf8')
  const loader = '\n(() => { document.title = "loading" })()\n'
  const realm = `<html><head><title>San Francisco</title><link rel="icon" href="data:,"></head><body data-egg-media><script>${loader}</script><script type="application/json">{"to":"/blog/"}</script><script type="module" src="../page/main.js"></script></body></html>`
  put('realm/sf/index.html', realm)
  put('realm/sf/eggs/clip.mp4', 'clip')
  put('realm/sf/sculpted/valor_duelist_base.vlod', 'VLOD1base')
  put('realm/sf/sculpted/valor_duelist_hi.glb', 'GLB2hi')
  put('realm/sf/releases/p/cars/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.vlod', 'plain vlod')
  put('realm/sf/releases/p/cars/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.vlod.br', 'br vlod')
  put('realm/sf/races/courses.json', '{}')
  put('realm/sf/current.json', JSON.stringify({ release: 'p', offline: { objects: [{ path: 'races/courses.json' }, { path: 'bay/map.bin' }] } }))
  put('realm/sf/releases/p/manifest.json', '{"version":1}')
  put('realm/sf/releases/p/manifest.json.br', 'compressed release')
  put('realm/sf/releases/p/tiles/0/1_2.bay', 'uncompressed tile')
  put('realm/sf/releases/p/tiles/0/1_2.bay.br', 'compressed tile')
  put('realm/sf/releases/p/far/0/1_2.far', 'uncompressed far')
  put('realm/sf/releases/p/far/0/1_2.far.br', 'compressed far')
  put('realm/sf/releases/p/packs/landing.pack', 'uncompressed pack')
  put('realm/sf/releases/p/packs/landing.pack.br', 'compressed pack')
  put('realm/assets/main-deadbeef.js', 'console.log("hi")')
  put('realm/assets/core-cafebabe.wasm', 'wasm')
  put('realm/kit/voxelmorphism-12345678.css', 'body{}')
  put('realm/sf/releases/p/graph/1_2.json', '{"graph":1}')
  put('realm/sf/releases/p/graph/1_2.json.br', 'compressed graph')
  put('realm/sf/loader-card-wide-0-0123456789ab.webp', 'picture')
  put('realm/sf/loader-card-wide-1-0123456789ab.webp', 'picture')
  put('realm/bay/map.bin', 'uncompressed map')
  put('realm/bay/map.bin.br', 'compressed map')
  put('realm/bay/plain-only.bin', 'plain only')
  put('realm/landing/index.html', '<!doctype html>\n<html lang="en" data-play="https://voxels.world/">\n<head>\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<style>canvas{position:fixed}</style>\n</head>\n<body>\n<canvas></canvas>\n<script type="application/json" id="realm">{"to":"/blog/"}</script>\n<script type="module" src="./assets/landing-0badf00d.js"></script>\n</body>\n</html>\n')
  put('realm/landing/assets/landing-0badf00d.js', 'console.log("landing")')
  const frontHtml = '<!doctype html>\n<html lang="en">\n<head>\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<style>.front-page{color:red}</style>\n<script>void 0</script>\n</head>\n<body>\n<main class="front-column">Personal</main>\n<script type="module" src="/blog/front/front.js"></script>\n</body>\n</html>\n'
  put('site/index.html', frontHtml)
  put('site/lite/index.html', frontHtml)
  put('site/index.md', '# Personal\n')
  put('site/blog/vendor/shell.json', '{}')
  put('site/blog/favicon.svg', '<svg/>')
  put('site/404.html', '<html><body>Not found</body></html>')
  put('site/robots.txt', 'personal robots')
  put('site/_headers', '/blog/*\n  Example: personal\n')
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site')])
  assert.match(read('dist-world/save-transfer/index.html'), /Move your saved game/)
  assert.match(read('dist-world/save-transfer/transfer.mjs'), /voxelwright\.save/)
  assert.match(read('dist-world/robots.txt'), /Disallow: \/studio\/audio\/auth\//)

  // deploy/dist: site plus landing, no realm sf/ files, no alpha notice
  assert.match(read('dist/index.html'), /Personal/)
  assert.match(read('dist/index.html'), /landing-live/)
  assert.equal(read('dist/lite/index.html'), frontHtml)
  assert.equal(read('dist/index.md'), '# Personal\n')
  assert.equal(read('dist/blog/vendor/shell.json'), '{}')
  assert.equal(read('dist/404.html'), '<html><body>Not found</body></html>')
  assert.equal(read('dist/robots.txt'), 'personal robots')
  assert.match(read('dist/_headers'), /^\/blog\/\*\n {2}Example: personal$/m)
  for (const absent of ['dist/alpha.js', 'dist/alpha-sign.webp', 'dist/eggs', 'dist/releases']) {
    assert.equal(existsSync(join(root, absent)), false, `${absent} must not be in dist`)
  }
  for (const html of ['dist/index.html', 'dist/404.html']) {
    assert.doesNotMatch(read(html), /alpha\.js/, `${html} must not get the realm alpha notice`)
  }

  // deploy/dist-world: single-player realm with browser fallback and social metadata
  assert.equal(existsSync(join(root, 'dist-world/blog')), false)
  assert.doesNotMatch(read('dist-world/_headers'), /Example: personal/)
  assert.match(read('dist-world/_headers'), /\/current\.json/)
  assert.match(read('dist-world/index.html'), /"to":"https:\/\/zahynailo\.dev\/blog\/"/)
  assert.match(read('dist-world/index.html'), /rel="canonical" href="https:\/\/voxels\.world\/"/)
  assert.match(read('dist-world/index.html'), /<html data-public-release data-opens="map"/)
  assert.match(read('dist-world/index.html'), /<main id="public-fallback"/)
  assert.doesNotMatch(read('dist-world/index.html'), /alpha\.js|<script type="module" src=/)
  assert.match(read('dist-world/404.html'), /href="https:\/\/zahynailo\.dev\/blog\/"/)
  assert.doesNotMatch(read('dist-world/404.html'), /<script/)
  assert.match(read('dist-world/index.html'), /<body data-egg-media>/)
  assert.equal(read('dist-world/eggs/clip.mp4'), 'clip')
  assert.doesNotMatch(read('dist-world/_headers'), /\/husk\/\*/, 'the retired HSK1 pack route is gone (#2239)')
  assert.equal(read('dist-world/sculpted/valor_duelist_base.vlod'), 'VLOD1base')
  assert.equal(read('dist-world/sculpted/valor_duelist_hi.glb'), 'GLB2hi')
  assert.match(read('dist-world/_headers'), /\/sculpted\/\*\n  Cache-Control: public, max-age=86400/)
  assert.equal(existsSync(join(root, 'dist-world/releases/p/cars/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.vlod')), false, 'plain .vlod skipped when .br exists')
  assert.equal(read('dist-world/releases/p/cars/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.vlod.br'), 'br vlod')
  assert.equal(read('dist-world/releases/p/manifest.json'), '{"version":1}')
  assert.equal(read('dist-world/releases/p/manifest.json.br'), 'compressed release')
  assert.equal(existsSync(join(root, 'dist-world/releases/p/tiles/0/1_2.bay')), false, 'plain .bay skipped when .br exists')
  assert.equal(read('dist-world/releases/p/tiles/0/1_2.bay.br'), 'compressed tile')
  assert.equal(existsSync(join(root, 'dist-world/releases/p/far/0/1_2.far')), false, 'plain .far skipped when .br exists')
  assert.equal(read('dist-world/releases/p/far/0/1_2.far.br'), 'compressed far')
  assert.equal(existsSync(join(root, 'dist-world/releases/p/packs/landing.pack')), false, 'plain .pack skipped when .br exists')
  assert.equal(read('dist-world/releases/p/packs/landing.pack.br'), 'compressed pack')
  assert.equal(existsSync(join(root, 'dist-world/bay/map.bin')), false, 'plain .bin skipped when .br exists')
  assert.equal(read('dist-world/bay/map.bin.br'), 'compressed map')
  assert.equal(read('dist-world/bay/plain-only.bin'), 'plain only')
  for (const path of ['alpha.js', 'alpha-sign.webp', 'races']) {
    assert.equal(existsSync(join(root, 'dist-world', path)), false, `${path} is excluded from the public build`)
  }

  assert.deepEqual(JSON.parse(read('dist-world/current.json')), { release: 'p', offline: { objects: [{ path: 'bay/map.bin' }] } })

  // the street graphs stay out, plain and Brotli
  assert.equal(existsSync(join(root, 'dist-world/releases/p/graph')), false)

  // its own share card, favicon, title and social metadata
  const og = readFileSync(join(root, 'dist-world/og.png'))
  assert.deepEqual(og, readFileSync(new URL('og-world.png', import.meta.url)))
  assert.deepEqual([og.readUInt32BE(16), og.readUInt32BE(20)], [1200, 630])
  const ogHash = createHash('sha256').update(og).digest('hex').slice(0, 8)
  assert.equal(read('dist/blog/favicon.svg'), '<svg/>')
  const index = read('dist-world/index.html')
  const logo = readFileSync(join(root, 'dist-world/logo.png'))
  const icon = readFileSync(join(root, 'dist-world/icons/favicon.png'))
  assert.deepEqual([logo.readUInt32BE(16), logo.readUInt32BE(20)], [869, 136])
  assert.deepEqual([icon.readUInt32BE(16), icon.readUInt32BE(20)], [32, 32])
  assert.match(index, /<title>voxels\.world — San Francisco<\/title>/)
  assert.match(index, /<link rel="icon" href="\/icons\/favicon\.png" sizes="32x32" type="image\/png">/)
  assert.match(index, /<img class="world-logo" src="\/logo\.png"[^>]* alt="voxels\.world">/)
  assert.doesNotMatch(index, /href="data:,"/)
  for (const [key, value] of [
    ['og:site_name', 'voxels.world'], ['og:title', 'voxels.world — San Francisco'], ['og:image', `https://voxels.world/og.png?v=${ogHash}`],
    ['og:image:type', 'image/png'], ['og:image:width', '1200'], ['og:image:height', '630'],
    ['twitter:card', 'summary_large_image'], ['twitter:title', 'voxels.world — San Francisco'], ['twitter:image', `https://voxels.world/og.png?v=${ogHash}`],
  ]) assert.ok(index.includes(`="${key}" content="${value}"`), `${key} is ${value}`)
  for (const key of ['description', 'og:description', 'og:image:alt', 'twitter:description', 'twitter:image:alt']) {
    assert.match(index, new RegExp(`="${key}" content="[^"]{20,}"`), `${key} is set`)
  }
  assert.doesNotMatch(index, /zahynailo\.dev\/blog\/og/, 'the world no longer borrows the blog\'s card')

  // a dark 404 with no inline script
  const missing = read('dist-world/404.html')
  assert.match(missing, /background: #10141a/)
  assert.doesNotMatch(missing, /<script>/)

  // security headers on everything; the CSP allows the page's inline scripts by hash and nothing inline otherwise
  const headers = read('dist-world/_headers')
  const all = headers.slice(headers.indexOf('/*\n'), headers.indexOf('/current.json'))
  // The stored .br copies are static assets (#1113): they get the caching the Worker gives their plain addresses.
  assert.match(headers, /^\/releases\/\*\n {2}Cache-Control: public, max-age=31536000, immutable$/m)
  assert.match(headers, /^\/bay\/\*\n {2}Cache-Control: public, max-age=86400, stale-while-revalidate=604800$/m)
  const sha = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
  const csp = all.match(/^ {2}Content-Security-Policy: (.+)$/m)[1]
  const gate = /<script>(\(function startRealm[\s\S]*?)<\/script>/.exec(index)?.[1]
  assert.ok(gate && csp.includes(sha(gate)), 'the compatibility gate is allowed by its hash')
  const entry = /<script type="module">(\(async function loadRealm[\s\S]*?)<\/script>/.exec(index)?.[1]
  assert.ok(entry && csp.includes(sha(entry)), 'the guarded module import is allowed by its hash')
  assert.ok(csp.includes(sha(loader)), 'the loader script is allowed by its hash')
  assert.ok(csp.includes(sha('{"to":"https://zahynailo.dev/blog/"}')), 'hashes are of the published bytes, after the blog links move')
  const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src '))
  assert.match(scriptSrc, /^script-src 'self' 'wasm-unsafe-eval' 'sha256-/)
  assert.doesNotMatch(scriptSrc, /unsafe-inline/)
  assert.match(csp, /frame-ancestors 'self' https:\/\/zahynailo\.dev/)
  for (const [name, value] of Object.entries(securityHeaders())) {
    if (name !== 'Content-Security-Policy') assert.ok(all.includes(`  ${name}: ${value}\n`), `${name} on /*`)
  }
  assert.doesNotMatch(headers, /Link:.*rel=modulepreload/)
  assert.match(headers, /\/sw\.js\n {2}Cache-Control: no-cache/)
  assert.match(headers, /\/manifest\.webmanifest\n {2}Content-Type: application\/manifest\+json; charset=utf-8\n {2}Cache-Control: public, max-age=3600/)
  assert.match(headers, /\/icons\/\*\n {2}Cache-Control: public, max-age=604800, stale-while-revalidate=2592000/)
  assert.match(headers, /\/loading-\*\.webp\n {2}Cache-Control: public, max-age=31536000, immutable/)
  assert.match(headers, /\/loader-\*\n {2}Cache-Control: public, max-age=31536000, immutable/)
  assert.match(headers, /\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/)
  assert.match(headers, /\/kit\/voxelmorphism-\*\.css\n {2}Cache-Control: public, max-age=31536000, immutable/)
  assert.match(headers, /\/kit\/fonts\/\*\n {2}Cache-Control: public, max-age=604800, stale-while-revalidate=2592000/)
  assert.match(csp, /manifest-src 'self'/)
  for (const line of headers.split('\n')) assert.ok(line.length < 2000, `dist-world/_headers line length ${line.length} >= 2000`)
  for (const line of read('dist/_headers').split('\n')) assert.ok(line.length < 2000, `dist/_headers line length ${line.length} >= 2000`)
  assert.doesNotMatch(read('dist/_headers'), /Content-Security-Policy: script-src/, 'zahynailo.dev keeps its own headers')

  // PWA assets, manifest, service worker and iOS/mobile meta tags live on voxels.world only
  assert.equal(existsSync(join(root, 'dist/manifest.webmanifest')), false)
  assert.equal(existsSync(join(root, 'dist/sw.js')), false)
  const manifest = JSON.parse(read('dist-world/manifest.webmanifest'))
  assert.equal(manifest.display, 'fullscreen')
  assert.deepEqual(manifest.display_override, ['fullscreen', 'standalone'])
  assert.deepEqual(manifest.launch_handler, { client_mode: 'focus-existing' })
  assert.deepEqual(manifest.shortcuts.map(s => s.name), ['Garage', 'Resume'])
  for (const icon of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
    assert.equal(existsSync(join(root, `dist-world/icons/${icon}`)), true, `icons/${icon} present`)
  }
  assert.match(index, /<meta name="theme-color" content="#10141a">/)
  assert.match(index, /<link rel="manifest" href="\/manifest\.webmanifest">/)
  assert.match(index, /<link rel="apple-touch-icon" sizes="180x180" href="\/icons\/apple-touch-icon\.png">/)
  assert.match(index, /<meta name="apple-mobile-web-app-capable" content="yes">/)
  assert.match(index, /<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">/)
  const sw = read('dist-world/sw.js')
  assert.match(sw, /const SHELL_VERSION = "[0-9a-f]{12}"/)
  assert.ok(sw.includes('"/loader-card-wide-0-0123456789ab.webp"') && !sw.includes('loader-card-wide-1-'), 'sw precaches the first postcard, and not the rest')
  assert.ok(sw.includes('"/assets/main-deadbeef.js"'), 'sw precaches content-hashed main bundle')
  assert.ok(sw.includes('"/assets/core-cafebabe.wasm"'), 'sw precaches content-hashed core wasm')
  assert.ok(sw.includes('"/kit/voxelmorphism-12345678.css"'), 'sw precaches content-hashed kit stylesheet')
  assert.ok(sw.includes('"/manifest.webmanifest"'), 'sw precaches manifest')
  assert.ok(sw.includes('"/icons/favicon.png"'), 'sw precaches the favicon')
  assert.ok(sw.includes('"/logo.png"'), 'sw precaches the wordmark')
  assert.doesNotMatch(sw, /alpha-sign|alpha\.js/, 'sw excludes the early-alpha notice')
  assert.doesNotMatch(sw, /clip\.mp4/, 'sw never precaches egg video clips')
})

test('assemble refuses a site build missing its personal page at /', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-missing-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  put('realm/sf/index.html', '<html><body>Realm</body></html>')
  put('site/blog/vendor/shell.json', '{}')
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  assert.throws(
    () => execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site')], { stdio: 'pipe' }),
    /holds no personal page at \//,
  )
  put('site/index.html', '<html></html>')
  put('site/blog/index.html', '<html></html>')
  assert.throws(
    () => execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site')], { stdio: 'pipe' }),
    /built with posts in it/,
  )
})

test('cloudflare.config.ts deploys zahynailo with Worker routes for the blog and voxelwright with the realm Worker', async () => {
  const prevFeedbackStorage = process.env.FEEDBACK_STORAGE
  const prevFeedbackR2 = process.env.FEEDBACK_R2
  try {
    delete process.env.FEEDBACK_STORAGE
    delete process.env.FEEDBACK_R2
    const personal = (await cloudflareConfig({ mode: undefined, isPreview: false })).worker
    const world = (await cloudflareConfig({ mode: 'world', isPreview: false })).worker
    assert.equal(personal.name, 'zahynailo')
    assert.equal(personal.entrypoint, './zahynailo-entry.mjs')
    assert.equal(personal.env.ASSETS.type, 'assets')
    assert.deepEqual(personal.assets.runWorkerFirst, ['/blog/drafts', '/blog/drafts/*', '/blog/edit', '/blog/edit/*', '/blog/api/*'])
    assert.deepEqual([personal.env.BLOG_DB.name, personal.env.BLOG_MEDIA.name], ['zahynailo-blog', 'zahynailo-blog-media'])
    assert.equal(personal.triggers.length, 1)
    assert.equal(personal.assets.notFoundHandling, 'none')
    assert.equal(world.name, 'voxelwright')
    assert.deepEqual(world.domains, ['voxels.world', 'www.voxels.world', 'voxelwright.world', 'www.voxelwright.world'])
    assert.equal(world.entrypoint, './world-worker.mjs')
    assert.deepEqual(world.assets.runWorkerFirst, ['/releases/*', '/bay/*', '!/releases/*.br', '!/bay/*.br', '/weather', '/api/feedback', '/api/admin/*'])
    assert.equal(world.env.ASSETS.type, 'assets')
    assert.equal(world.env.FEEDBACK_DB.type, 'd1')
    assert.equal(world.env.FEEDBACK_DB.id, '3b394a2f-5733-4822-bc01-3be5bfc7e57d')
    assert.equal(world.env.FEEDBACK_DB.name, 'voxelwright-feedback')
    assert.equal(world.env.AI.type, 'ai')
    assert.equal(world.env.FEEDBACK_R2, undefined)
    assert.equal(personal.workersDev, false)
    assert.equal(world.workersDev, false)

    process.env.FEEDBACK_R2 = 'on'
    const worldWithR2 = (await cloudflareConfig({ mode: 'world', isPreview: false })).worker
    assert.equal(worldWithR2.env.FEEDBACK_DB.type, 'd1')
    assert.equal(worldWithR2.env.FEEDBACK_R2.type, 'r2')
    assert.equal(worldWithR2.env.AI.type, 'ai')

    const publishScript = readFileSync(new URL('./publish.sh', import.meta.url), 'utf8')
    assert.match(publishScript, /publish voxelwright world https:\/\/voxels\.world dist-world/)
    assert.match(publishScript, /publish voxelwright-dev world-dev https:\/\/dev\.voxels\.world dist-world-dev/)
    // Both realm Workers must show they can take a bug report before the deploy counts (#1187).
    assert.match(publishScript, /--data '\{\}' "\$origin\/api\/feedback"[\s\S]*\n    \[\[ "\$status" == 400 \|\| "\$status" == 429 \]\]\n/)
  } finally {
    if (prevFeedbackStorage === undefined) delete process.env.FEEDBACK_STORAGE
    else process.env.FEEDBACK_STORAGE = prevFeedbackStorage
    if (prevFeedbackR2 === undefined) delete process.env.FEEDBACK_R2
    else process.env.FEEDBACK_R2 = prevFeedbackR2
  }
})

test('cloudflare.config.ts world-dev binds its own feedback D1, never prod D1/R2, and deploy.yml splits push vs manual prod release', async () => {
  const prevDbId = process.env.DEV_FEEDBACK_DB_ID
  const prevDbName = process.env.DEV_FEEDBACK_DB_NAME
  const prevR2 = process.env.FEEDBACK_R2
  const prevDevR2 = process.env.DEV_FEEDBACK_R2_NAME
  try {
    delete process.env.DEV_FEEDBACK_DB_ID
    delete process.env.DEV_FEEDBACK_DB_NAME
    delete process.env.FEEDBACK_R2
    delete process.env.DEV_FEEDBACK_R2_NAME
    const devWorker = (await cloudflareConfig({ mode: 'world-dev', isPreview: false })).worker
    assert.equal(devWorker.name, 'voxelwright-dev')
    assert.deepEqual(devWorker.domains, ['dev.voxels.world'])
    assert.equal(devWorker.workersDev, false)
    assert.equal(devWorker.entrypoint, './world-worker.mjs')
    // Dev takes bug reports with nothing configured (#1187), into a database that is not production's.
    const prodWorker = (await cloudflareConfig({ mode: 'world', isPreview: false })).worker
    assert.equal(devWorker.env.FEEDBACK_DB.type, 'd1')
    assert.equal(devWorker.env.FEEDBACK_DB.name, 'voxelwright-feedback-dev')
    assert.match(devWorker.env.FEEDBACK_DB.id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    assert.notEqual(devWorker.env.FEEDBACK_DB.id, prodWorker.env.FEEDBACK_DB.id)
    assert.equal(devWorker.env.FEEDBACK_R2, undefined)
    assert.equal(devWorker.env.AI.type, 'ai')

    // The deploy workflow passes unset repository variables as empty strings.
    process.env.DEV_FEEDBACK_DB_ID = ''
    process.env.DEV_FEEDBACK_DB_NAME = ''
    const devWithEmptyVars = (await cloudflareConfig({ mode: 'world-dev', isPreview: false })).worker
    assert.deepEqual(devWithEmptyVars.env.FEEDBACK_DB, devWorker.env.FEEDBACK_DB)

    process.env.DEV_FEEDBACK_DB_ID = 'dev-d1-uuid'
    process.env.DEV_FEEDBACK_DB_NAME = 'voxelwright-feedback-dev'
    process.env.FEEDBACK_R2 = 'on'
    process.env.DEV_FEEDBACK_R2_NAME = 'voxelwright-feedback-dev'
    const devWithStorage = (await cloudflareConfig({ mode: 'world-dev', isPreview: false })).worker
    assert.equal(devWithStorage.env.FEEDBACK_DB.id, 'dev-d1-uuid')
    assert.equal(devWithStorage.env.FEEDBACK_DB.name, 'voxelwright-feedback-dev')
    assert.equal(devWithStorage.env.FEEDBACK_R2.name, 'voxelwright-feedback-dev')

    const wranglerSrc = readFileSync(new URL('./wrangler.config.ts', import.meta.url), 'utf8')
    assert.match(wranglerSrc, /mode === "world-dev" \? "dist-world-dev"/)

    const workflowSrc = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8')
    // A recording the pinned bank lacks must stop the dev deploy, before it can stop a production one (#2359).
    assert.match(workflowSrc, /fetch private game recordings\n\s+if: inputs\.target != 'site' &&/)
    for (const out of ['dist-world', 'dist-world-dev']) assert.ok(workflowSrc.includes(`game-bank.mjs ${out}/page/sound/ai`), `${out} is checked for its recordings`)
    assert.match(workflowSrc, /workflow_dispatch:\s*\n\s+inputs:/)
    assert.match(workflowSrc, /environment: \$\{\{ github\.event_name == 'workflow_dispatch' && \(inputs\.target \|\| 'production'\) != 'dev' && 'production' \|\| 'staging' \}\}/)
    assert.match(workflowSrc, /release:\s*\n\s+needs: deploy\s*\n\s+if: >-\s*\n\s+github\.ref == 'refs\/heads\/main' &&\s*\n\s+github\.event_name == 'workflow_dispatch' &&\s*\n\s+\(inputs\.target \|\| 'production'\) == 'production'/)
  } finally {
    if (prevDbId === undefined) delete process.env.DEV_FEEDBACK_DB_ID
    else process.env.DEV_FEEDBACK_DB_ID = prevDbId
    if (prevDbName === undefined) delete process.env.DEV_FEEDBACK_DB_NAME
    else process.env.DEV_FEEDBACK_DB_NAME = prevDbName
    if (prevR2 === undefined) delete process.env.FEEDBACK_R2
    else process.env.FEEDBACK_R2 = prevR2
    if (prevDevR2 === undefined) delete process.env.DEV_FEEDBACK_R2_NAME
    else process.env.DEV_FEEDBACK_R2_NAME = prevDevR2
  }
})

test("a friend's link is the game at its own address, and never hides a file of the site's (#2386)", () => {
  const rules = phraseRedirects(['index.html', 'sw.js', 'loader-0a1b2c3d.webp', 'some-old-file.png', 'assets/main-a-b.js', 'page/x-y-z.wasm']).trim().split('\n')
  assert.deepEqual(rules, ['/some-old-file.png /some-old-file.png 200', '/:one-:two-:three/ /:one-:two-:three 302', '/:one-:two-:three / 200'])
  // As the static assets read them (workers-shared rules-engine.ts): exact paths first, then a placeholder is all but a slash.
  const answer = (path) => {
    for (const rule of rules) { const [from, to, status] = rule.split(' '); if (from === path) return [to, Number(status)] }
    for (const rule of rules) {
      const [from, to, status] = rule.split(' ')
      const m = new RegExp(`^${from.replace(/[-/.]/g, '\\$&').replace(/:([a-z]+)/g, '(?<$1>[^/]+)')}$`).exec(path)
      if (m) return [to.replace(/:([a-z]+)/g, (_, k) => m.groups[k]), Number(status)]
    }
    return null
  }
  assert.deepEqual(answer('/foggy-pelican-trolley'), ['/', 200])
  assert.deepEqual(answer('/foggy-pelican-trolley/'), ['/foggy-pelican-trolley', 302])
  assert.deepEqual(answer('/some-old-file.png'), ['/some-old-file.png', 200])
  for (const path of ['/', '/sw.js', '/loader-0a1b2c3d.webp', '/assets/main-a-b.js', '/page/x-y-z.wasm', '/releases/a-b-c/x.bay', '/blog/one-two-three']) assert.equal(answer(path), null, path)
})

test('the assembled game names one master, or none, and refuses an address that is not an https origin (#2386)', (t) => {
  assert.equal(masterOf(undefined), null)
  assert.equal(masterOf(' '), null)
  assert.equal(masterOf('https://master.example/'), 'https://master.example')
  for (const no of ['http://master.example', 'https://user:word@master.example', 'https://master.example/path', 'https://master.example?x=1', 'master.example', 'javascript:alert(1)']) assert.throws(() => masterOf(no), /https origin/, no)
  // What this commit ships: whichever it is, it is one of those two.
  for (const said of [WORLD_MASTER, DEV_WORLD_MASTER]) assert.equal(masterOf(said), said)

  const root = mkdtempSync(join(tmpdir(), 'world-assembly-master-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  put('realm/sf/index.html', '<!doctype html><html lang="en"><head><title>SF</title></head><body><script type="application/json" id="realm">{"about":"a\\u003c/script>b","rules":{"models":false,"making":true,"lobbies":"preview"}}</script><script type="module" src="../assets/main-deadbeef.js"></script></body></html>')
  put('realm/assets/main-deadbeef.js', '')
  put('realm/sf/current.json', '{"release":"p"}')
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  const built = (master) => {
    execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--world-only'], { env: { ...process.env, WORLD_MASTER: master } })
    const html = readFileSync(join(root, 'dist-world/index.html'), 'utf8')
    const json = /<script type="application\/json" id="realm">([\s\S]*?)<\/script>/.exec(html)[1]
    const hash = createHash('sha256').update(json, 'utf8').digest('base64')
    assert.ok(readFileSync(join(root, 'dist-world/_headers'), 'utf8').includes(`'sha256-${hash}'`), 'the policy covers the page as it is served')
    return JSON.parse(json)
  }
  const on = built('https://master.example')
  assert.deepEqual(on.rules, { models: false, making: true, lobbies: { master: 'https://master.example' } })
  assert.equal(on.about, 'a</script>b')
  assert.match(readFileSync(join(root, 'dist-world/_redirects'), 'utf8'), /^\/:one-:two-:three \/ 200$/m)
  assert.equal(built('').rules.lobbies, 'preview')
  assert.throws(() => built('http://master.example'))
})

test('assemble --dev --world-only builds dist-world-dev with dev origin and noindex guards', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-dev-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const read = (path) => readFileSync(join(root, path), 'utf8')
  put('realm/sf/index.html', '<!doctype html><html lang="en"><head><title>San Francisco</title></head><body><script type="module" src="../assets/main-deadbeef.js"></script></body></html>')
  put('realm/assets/main-deadbeef.js', 'console.log("hi")')
  put('realm/sf/races/courses.json', '{}')
  put('realm/sf/current.json', JSON.stringify({ release: 'p', offline: { objects: [{ path: 'races/courses.json' }, { path: 'bay/map.bin' }] } }))
  put('site/index.html', '<html><body>Personal</body></html>')
  put('site/blog/vendor/shell.json', '{}')
  put('site/blog/favicon.svg', '<svg/>')
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--dev', '--world-only'])

  assert.equal(existsSync(join(root, 'dist')), false, '--world-only skips dist/')
  assert.equal(existsSync(join(root, 'dist-world')), false, '--dev writes dist-world-dev instead of dist-world')
  assert.equal(read('dist-world-dev/robots.txt'), 'User-agent: *\nDisallow: /\n')
  assert.deepEqual(JSON.parse(read('dist-world-dev/manifest.webmanifest')).shortcuts.map(s => s.name), ['Quick Race', 'Garage', 'Resume'])
  const ogHash = createHash('sha256').update(readFileSync(new URL('og-world.png', import.meta.url))).digest('hex').slice(0, 8)
  const index = read('dist-world-dev/index.html')
  assert.match(index, /<title>Voxelwright \(Dev\) — San Francisco<\/title>/)
  assert.match(index, /<meta name="robots" content="noindex, nofollow">/)
  assert.match(index, /rel="canonical" href="https:\/\/dev\.voxels\.world\/"/)
  assert.ok(index.includes(`"og:image" content="https://dev.voxels.world/og.png?v=${ogHash}"`))
  assert.ok(index.includes(`"twitter:image" content="https://dev.voxels.world/og.png?v=${ogHash}"`))
  assert.match(index, /id="public-fallback"/)
  assert.match(index, /rel="icon" href="\/icons\/favicon\.png"/)
  assert.doesNotMatch(index, /data-public-release/, 'staging keeps developer mode available')
  assert.equal(read('dist-world-dev/races/courses.json'), '{}')
  assert.equal(JSON.parse(read('dist-world-dev/current.json')).offline.objects[0].path, 'races/courses.json')
  const headers = read('dist-world-dev/_headers')
  assert.match(headers, /  X-Robots-Tag: noindex, nofollow\n/)
})

test('the two zahynailo-realm rules use only Free-plan constructs and redirect only realm queries at /', () => {
  // Two rules, not one: the cf CLI is killed when one --body carries all 69 keys. Together they are the whole list.
  const rules = ['a', 'b'].map((part) => JSON.parse(readFileSync(new URL(`./zahynailo-realm-rule-${part}.json`, import.meta.url), 'utf8')))
  const inner = (rule) => rule.expression.match(/any\(http\.request\.uri\.args\.names\[\*\] in \{([^}]+)\}\)/)[1]
  for (const other of rules) {
    assert.equal(other.expression.replace(inner(other), ''), rules[0].expression.replace(inner(rules[0]), ''), 'the rules differ only in their keys')
    assert.deepEqual(other.action_parameters, rules[0].action_parameters)
    assert.ok(JSON.stringify(other).length < 900, 'each body stays small enough for the cf CLI')
  }
  assert.notEqual(rules[0].ref, rules[1].ref)
  const rule = { ...rules[0], expression: rules[0].expression.replace(inner(rules[0]), rules.map(inner).join(' ')) }
  assert.equal(rule.action, 'redirect')
  assert.equal(rule.action_parameters.from_value.status_code, 301)
  assert.equal(rule.action_parameters.from_value.target_url.value, 'https://voxels.world/')
  assert.equal(rule.action_parameters.from_value.preserve_query_string, true)
  assert.ok(rule.expression.length <= 4096, `expression length ${rule.expression.length} exceeds 4096`)
  assert.doesNotMatch(rule.expression, /\bmatches\b|~/, 'Free plan forbids regex matching')

  // Parse the inline key set directly out of the rule expression and evaluate its exact Cloudflare semantics.
  const hostMatch = rule.expression.match(/http\.host in \{([^}]+)\}/)
  const keyMatch = rule.expression.match(/any\(http\.request\.uri\.args\.names\[\*\] in \{([^}]+)\}\)/)
  assert.ok(hostMatch && keyMatch, 'expression must match host set, path "/", and any(http.request.uri.args.names[*] in {...})')
  assert.match(rule.expression, /http\.request\.uri\.path eq "\/"/)
  const hosts = new Set([...hostMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]))
  const keys = new Set([...keyMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]))
  assert.equal(keys.size, 69)

  // Cloudflare http.request.uri.args.names: raw query parameter names (no decoding, case preserved).
  const evalRule = (rawUrl) => {
    const u = new URL(rawUrl)
    if (!hosts.has(u.hostname) || u.pathname !== '/') return null
    const rawQuery = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?') + 1).split('#')[0] : ''
    const names = rawQuery ? rawQuery.split('&').filter(Boolean).map((p) => p.split('=')[0]) : []
    if (!names.some((n) => keys.has(n))) return null
    return {
      status: rule.action_parameters.from_value.status_code,
      location: rule.action_parameters.from_value.target_url.value + (rawQuery ? `?${rawQuery}` : ''),
    }
  }

  assert.deepEqual(evalRule('https://zahynailo.dev/?lobbies=1&master=https://m.example'), {
    status: 301,
    location: 'https://voxels.world/?lobbies=1&master=https://m.example',
  })
  assert.deepEqual(evalRule('https://zahynailo.dev/?at=1,2,3'), {
    status: 301,
    location: 'https://voxels.world/?at=1,2,3',
  })
  assert.deepEqual(evalRule('https://www.zahynailo.dev/?lobby=abc&utm_source=x'), {
    status: 301,
    location: 'https://voxels.world/?lobby=abc&utm_source=x',
  })
  assert.equal(evalRule('https://zahynailo.dev/'), null)
  assert.equal(evalRule('https://zahynailo.dev/?utm_source=x'), null)
  assert.equal(evalRule('https://zahynailo.dev/?utm_source=at'), null)
  assert.equal(evalRule('https://zahynailo.dev/?view=2d'), null)
  assert.equal(evalRule('https://zahynailo.dev/blog/?at=1'), null)
})

test('assemble lays the realm\'s first view over zahynailo.dev\'s front page, and voxels.world opens on the map (#708)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-landing-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  const read = (path) => readFileSync(join(root, path), 'utf8')
  const page = (attrs, body) => `<!doctype html>\n<html lang="en"${attrs}>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, user-scalable=no">\n<title>San Francisco</title>\n<style>\n  canvas { position: fixed; }\n</style>\n</head>\n<body>\n${body}\n</body>\n</html>\n`
  const loader = '<link rel="preload" href="../kit/fonts/face.woff2" as="font" type="font/woff2" crossorigin>\n<div id="loading"></div>\n<script>\n(() => {\n  document.title = "loading"\n})()\n</script>'
  put('realm/sf/index.html', page('', `<canvas></canvas>\n${loader}\n<script type="application/json" id="realm">{"to":"/blog/"}</script>\n<script type="module" src="../assets/main-deadbeef.js"></script>`))
  put('realm/landing/index.html', page(' data-play="https://voxels.world/"', `<canvas></canvas>\n${loader}\n<script type="application/json" id="realm">{"to":"/blog/"}</script>\n<script type="module" src="./assets/landing-0badf00d.js"></script>`))
  put('realm/landing/assets/landing-0badf00d.js', 'console.log("landing")')
  put('realm/landing/releases/p/tiles/0/1_2.bay.br', 'stored brotli tile')
  put('realm/landing/current.json', '{"version":1}')
  put('realm/assets/main-deadbeef.js', 'console.log("hi")')
  const front = (at) => `<!doctype html>\n<html lang="en" data-vx-look="lit">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Personal</title>\n<link rel="canonical" href="https://zahynailo.dev${at}">\n<style>.front-page{color:red}</style>\n<script>document.documentElement.dataset.early = "1"</script>\n</head>\n<body class="front-page" data-page="front">\n<main class="front-column"><h1>Personal</h1></main>\n<script type="module" src="/blog/front/front.js"></script>\n</body>\n</html>\n`
  put('site/index.html', front('/'))
  put('site/lite/index.html', front('/lite/'))
  put('site/blog/vendor/shell.json', '{}')
  put('site/blog/favicon.svg', '<svg/>')
  put('site/_headers', '/blog/*\n  Example: personal\n')
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site')])

  // zahynailo.dev: "/" holds both pages, the gate choosing one; /lite/ is the front page as it was
  const index = read('dist/index.html')
  assert.match(index, /<html lang="en" data-vx-look="lit" data-play="https:\/\/voxels\.world\/">/)
  assert.match(index, /<main class="front-column"><h1>Personal<\/h1><\/main>/, 'the front page\'s words are in it, for crawlers and as the plain page')
  assert.match(index, /<style id="front-style">\.front-page\{color:red\}<\/style>/)
  assert.match(index, /<style id="landing-style" media="not all">/)
  assert.match(index, /classList\.add\("landing-live"\)/)
  assert.match(index, /import\("\.\/assets\/landing-0badf00d\.js"\)/)
  assert.match(index, /import\("\/blog\/front\/front\.js"\)/)
  assert.doesNotMatch(index, /<script type="module" src=/, 'neither page\'s code is fetched before the gate chooses')
  assert.doesNotMatch(index, /<link rel="preload"/, 'the loader\'s face is asked for only when live')
  assert.match(index, /if \(document\.documentElement\.classList\.contains\("landing-live"\)\) \{\n\(\(\) => \{/, 'the loader draws only when live')
  assert.ok(index.indexOf('document.documentElement.dataset.early') < index.indexOf('classList.add("landing-live")'), 'the gate runs after the front page\'s own early script')
  assert.match(index, /<script type="application\/json" id="realm">\{"to":"\/blog\/"\}<\/script>/, 'BLOG stays on zahynailo.dev')
  assert.equal(read('dist/lite/index.html'), front('/lite/'))
  assert.equal(read('dist/assets/landing-0badf00d.js'), 'console.log("landing")')
  assert.equal(read('dist/releases/p/tiles/0/1_2.bay.br'), 'stored brotli tile')
  assert.match(read('dist/_headers'), /\/releases\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/)
  assert.match(read('dist/_headers'), /\/current\.json\n {2}Cache-Control: no-cache/)
  assert.match(read('dist/_headers'), /Example: personal/)

  // Public realm: opens on the map and leaves module preloads to the compatibility gate.
  assert.equal(existsSync(join(root, 'dist-world/landing')), false)
  assert.equal(existsSync(join(root, 'dist-world/assets/landing-0badf00d.js')), false)
  assert.match(read('dist-world/index.html'), /<html data-public-release data-opens="map" lang="en">/)
  assert.doesNotMatch(read('dist-world/_headers'), /Link:.*rel=modulepreload/)
  assert.doesNotMatch(read('dist/_headers'), /Link:.*rel=modulepreload/, 'zahynailo.dev / chooses its bundle inside the head gate')
  for (const file of ['dist/_headers', 'dist-world/_headers']) {
    for (const line of read(file).split('\n')) assert.ok(line.length < 2000, `${file} line length ${line.length} >= 2000`)
  }
})

test('landingFront gate imports landing bundle immediately in <head> when live and keeps DOMContentLoaded for plain', () => {
  const front = '<!doctype html>\n<html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>.f{}</style><script>void 0</script></head><body><main class="front-column">Hi</main><script type="module" src="/blog/front/front.js"></script></body></html>'
  const landing = '<!doctype html>\n<html lang="en" data-play="https://voxels.world/"><head><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>.l{}</style></head><body><canvas></canvas><script type="application/json" id="realm">{}</script><script type="module" src="./assets/landing-0badf00d.js"></script></body></html>'
  const merged = landingFront(front, landing)
  const gateMatch = merged.match(/<script>\n(\{\n  const r = document\.documentElement[\s\S]*?\n\})\n<\/script>/)
  assert.ok(gateMatch, 'head gate script found')

  const runGate = ({ gpu }) => {
    const imported = []
    const domReady = []
    const classes = new Set()
    const dataset = {}
    const styles = { 'front-style': { media: 'all' }, 'landing-style': { media: 'not all' } }
    const viewport = { content: 'width=device-width, initial-scale=1' }
    const sandbox = {
      URLSearchParams,
      location: { search: '' },
      navigator: gpu ? { gpu: {} } : {},
      matchMedia: () => ({ matches: false }),
      MutationObserver: class { observe() {} },
      addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') domReady.push(fn) },
      document: {
        readyState: 'loading',
        documentElement: {
          dataset,
          hasAttribute: () => false,
          classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) },
        },
        getElementById: (id) => styles[id],
        querySelector: () => viewport,
        createElement: () => ({}),
        head: { append() {} },
      },
    }
    const code = gateMatch[1].replace(/\bimport\(/g, '__import(')
    sandbox.__import = (spec) => { imported.push(spec); return Promise.resolve() }
    vm.runInNewContext(code, sandbox)
    return { imported, domReady, classes, styles }
  }

  const liveRun = runGate({ gpu: true })
  assert.deepEqual(liveRun.imported, ['./assets/landing-0badf00d.js'], 'live visit starts importing landing bundle before DOMContentLoaded')
  assert.equal(liveRun.domReady.length, 0, 'live visit registers no DOMContentLoaded wait for landing bundle')

  const plainRun = runGate({ gpu: false })
  assert.deepEqual(plainRun.imported, [], 'plain visit fetches nothing before DOMContentLoaded')
  assert.equal(plainRun.domReady.length, 1, 'plain visit defers front.js to DOMContentLoaded')
  plainRun.domReady[0]()
  assert.deepEqual(plainRun.imported, ['/blog/front/front.js'], 'plain visit loads front.js on DOMContentLoaded')
})

// #1732: each Workers deploy replaces the whole asset set, so a page still open on the previous build asked for a lazy
// chunk only that build had and got the 404 page ("Importing a module script failed"): GTAO and the GI voxelizer died.
// Build A, then B, then C, each carrying from the last one's output: an A page must still find its chunk in C.
test('assemble carries the earlier builds\' /assets/ chunks forward so an open page keeps loading its own (#1732)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-carry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  put('site/index.html', '<html><body>Personal</body></html>')
  put('site/blog/vendor/shell.json', '{}')
  const build = (commit, chunk, from) => {
    rmSync(join(root, 'realm'), { recursive: true, force: true })
    put('realm/sf/index.html', `<!doctype html><html><head><title>SF</title></head><body><script type="application/json" id="realm">{"name":"SF","commit":"${commit}"}</script><script type="module" src="../assets/main-${commit}.js"></script></body></html>`)
    put(`realm/assets/main-${commit}.js`, `import('./${chunk}')`)
    put(`realm/assets/core-${commit}.wasm`, `wasm ${commit}`)
    put(`realm/assets/${chunk}`, `export const gtao = '${commit}'`)
    put('realm/sf/current.json', JSON.stringify({ release: 'p' }))
    const args = [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--dev', '--world-only']
    if (from) args.push('--carry', from)
    execFileSync(process.execPath, args, { stdio: 'pipe' })
    const kept = join(root, `out-${commit}`)
    cpSync(join(root, 'dist-world-dev'), kept, { recursive: true })
    return kept
  }
  const a = build('aaaaaaaaaaaa', 'c-gtao-a1a1a1a1.js', null)
  const b = build('bbbbbbbbbbbb', 'c-gtao-b2b2b2b2.js', a)
  const c = build('cccccccccccc', 'c-gtao-c3c3c3c3.js', b)
  const readAt = (dir, path) => readFileSync(join(dir, path), 'utf8')

  assert.equal(readAt(b, 'assets/c-gtao-a1a1a1a1.js'), "export const gtao = 'aaaaaaaaaaaa'", 'B still serves A\'s chunk')
  assert.equal(readAt(c, 'assets/c-gtao-a1a1a1a1.js'), "export const gtao = 'aaaaaaaaaaaa'", 'C still serves A\'s chunk, carried through B')
  assert.equal(readAt(c, 'assets/c-gtao-b2b2b2b2.js'), "export const gtao = 'bbbbbbbbbbbb'")
  assert.equal(readAt(c, 'assets/main-aaaaaaaaaaaa.js'), "import('./c-gtao-a1a1a1a1.js')")

  // The live build and the builds still served, newest first: the page reads `commit` to tell it is out of date.
  const listed = JSON.parse(readAt(c, 'build.json'))
  assert.equal(listed.commit, 'cccccccccccc')
  assert.deepEqual(listed.builds.map((x) => x.commit), ['cccccccccccc', 'bbbbbbbbbbbb', 'aaaaaaaaaaaa'])
  assert.ok(listed.builds[2].files['assets/c-gtao-a1a1a1a1.js'], 'A\'s files stay listed so the next build can carry them')
  assert.match(readAt(c, '_headers'), /\n\/build\.json\n  Cache-Control: no-cache\n/)

  // Carried shells never enter the service worker's precache or its shell hash: only C's main and core do.
  const sw = readAt(c, 'sw.js')
  assert.match(sw, /\/assets\/main-cccccccccccc\.js/)
  assert.doesNotMatch(sw, /main-aaaaaaaaaaaa|main-bbbbbbbbbbbb|core-aaaaaaaaaaaa/)

  // A carried file whose bytes do not match what its build listed (a login or 404 page) is never shipped.
  writeFileSync(join(b, 'assets/c-gtao-a1a1a1a1.js'), '<!doctype html><title>Sign in</title>')
  const d = build('dddddddddddd', 'c-gtao-d4d4d4d4.js', b)
  assert.equal(existsSync(join(d, 'assets/c-gtao-a1a1a1a1.js')), false)
  assert.equal(readAt(d, 'assets/c-gtao-b2b2b2b2.js'), "export const gtao = 'bbbbbbbbbbbb'")
})

test('carry keeps earlier builds for a day after they stopped being live, within a file cap (#1732)', async () => {
  const { planCarry, CARRY_FOR_MS } = await import('./carry.mjs')
  const sha = 'a'.repeat(64), hour = 3600_000, now = Date.parse('2026-12-14T12:00:00Z')
  const at = (h) => new Date(now - h * hour).toISOString()
  const previous = {
    version: 2,
    builds: [
      { id: 'p0', commit: 'p0', live: at(30), files: { 'assets/p0.js': sha } }, // live until now: kept however old
      { id: 'p1', commit: 'p1', live: at(40), files: { 'assets/p1.js': sha } }, // replaced 30 h ago: dropped
      { id: 'p2', commit: 'p2', live: at(50), files: { 'assets/p2.js': sha } },
    ],
  }
  assert.equal(CARRY_FOR_MS, 24 * hour)
  assert.deepEqual(planCarry(previous, { current: 'new', now }).map((b) => b.commit), ['p0'])
  const recent = { version: 2, builds: [0.5, 1, 2, 3].map((h, i) => ({ id: `r${i}`, commit: `r${i}`, live: at(h), files: { [`assets/r${i}-a.js`]: sha, [`assets/r${i}-b.js`]: sha } })) }
  assert.deepEqual(planCarry(recent, { current: 'new', now }).map((b) => b.commit), ['r0', 'r1', 'r2', 'r3'])
  assert.deepEqual(planCarry(recent, { current: 'new', now, maxFiles: 5 }).map((b) => b.commit), ['r0', 'r1'], 'the oldest go first past the cap')
  assert.deepEqual(planCarry(recent, { current: 'r0', now }).map((b) => b.commit), ['r1', 'r2', 'r3'], 'a redeploy of the live commit is not carried as its own build')
  assert.deepEqual(planCarry(null, { current: 'new', now }), [])
  assert.deepEqual(planCarry({ version: 2, builds: 'nonsense' }, { current: 'new', now }), [])
})

test('fetchCarry names why nothing was carried and never keeps bytes that do not match (#1732)', async (t) => {
  const { fetchCarry, readCarry, sha256 } = await import('./carry.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'carry-fetch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const reply = (status, body = '') => ({ status, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer })
  const now = Date.now()
  assert.match(await fetchCarry('https://dev.example', dir, { current: 'n', now, fetcher: async () => reply(302) }), /302 \(a redirect: is the Access service token set\?\)/)
  assert.match(await fetchCarry('https://dev.example', dir, { current: 'n', now, fetcher: async () => reply(404) }), /not there yet/)
  const good = 'export const a = 1', list = { version: 2, builds: [{ id: 'o', commit: 'o', live: new Date(now - 60_000).toISOString(), files: { 'assets/good.js': sha256(good), 'assets/login.js': sha256('real chunk') } }] }
  const asked = []
  const fetcher = async (url, init) => {
    asked.push([url.pathname, init.redirect])
    if (url.pathname === '/build.json') return reply(200, JSON.stringify(list))
    if (url.pathname === '/assets/good.js') return reply(200, good)
    return reply(200, '<!doctype html><title>Sign in</title>')
  }
  assert.equal(await fetchCarry('https://dev.example', dir, { current: 'n', now, fetcher }), null)
  assert.ok(asked.every(([, redirect]) => redirect === 'manual'))
  const read = readCarry(dir, { current: 'n', now })
  assert.deepEqual([...read.files.keys()], ['assets/good.js'])
  assert.deepEqual(read.dropped, ['assets/login.js (o)'])
})

// Review of #1746: one test per finding, each failing on the first carry.
const hex = (c) => c.repeat(64)
const iso = (ms) => new Date(ms).toISOString()

test('carry never prints an Access secret, and refuses one with a line break before use (#1732 review 1)', async (t) => {
  const { fetchCarry } = await import('./carry.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'carry-secret-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let called = 0
  const leaky = async () => { called++; throw new TypeError('Headers.append: "tok\nSECRETVALUE" is an invalid header value.') }
  const broken = await fetchCarry('https://dev.example', dir, { current: 'n', now: Date.now(), headers: { 'CF-Access-Client-Secret': 'tok\nSECRETVALUE' }, fetcher: leaky })
  assert.doesNotMatch(broken, /SECRETVALUE|tok/)
  assert.match(broken, /line break/)
  assert.equal(called, 0, 'a header with a line break is never sent')
  const thrown = await fetchCarry('https://dev.example', dir, { current: 'n', now: Date.now(), headers: { 'CF-Access-Client-Secret': 'SECRETVALUE' }, fetcher: async () => { throw Object.assign(new TypeError('fetch failed for SECRETVALUE'), { cause: { code: 'ECONNRESET' } }) } })
  assert.doesNotMatch(thrown, /SECRETVALUE/)
  assert.match(thrown, /ECONNRESET/)
})

test('carry counts each distinct chunk once against the file cap (#1732 review 2)', async () => {
  const { planCarry } = await import('./carry.mjs')
  const now = Date.parse('2026-12-14T12:00:00Z')
  const shared = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`assets/c-shared-${i}.js`, hex('a')]))
  const builds = Array.from({ length: 81 }, (_, i) => ({ id: `b${i}`, commit: `b${i}`, live: iso(now - (i + 1) * 60_000), files: { ...shared, [`assets/c-own-${i}.js`]: hex('b') } }))
  assert.equal(planCarry({ version: 2, builds }, { current: 'new', now }).length, 81, '130 distinct files is far under 4,000')
})

test('a redeploy of the same commit with other chunks still carries the earlier chunks (#1732 review 3)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-same-commit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  put('site/index.html', '<html></html>')
  put('site/blog/vendor/shell.json', '{}')
  const build = (main, chunk, from) => {
    rmSync(join(root, 'realm'), { recursive: true, force: true })
    put('realm/sf/index.html', `<!doctype html><html><head><title>SF</title></head><body><script type="application/json" id="realm">{"commit":"aaaaaaaaaaaa"}</script><script type="module" src="../assets/${main}"></script></body></html>`)
    put(`realm/assets/${main}`, `import('./${chunk}')`)
    put(`realm/assets/${chunk}`, `export const v = '${chunk}'`)
    put('realm/sf/current.json', JSON.stringify({ release: 'p' }))
    const args = [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--dev', '--world-only']
    if (from) args.push('--carry', from)
    execFileSync(process.execPath, args, { stdio: 'pipe' })
    const kept = join(root, `out-${main}`)
    cpSync(join(root, 'dist-world-dev'), kept, { recursive: true })
    return kept
  }
  const first = build('main-11111111.js', 'c-x-11111111.js', null)
  const second = build('main-22222222.js', 'c-x-22222222.js', first)
  assert.equal(readFileSync(join(second, 'assets/c-x-11111111.js'), 'utf8'), "export const v = 'c-x-11111111.js'")
  const listed = JSON.parse(readFileSync(join(second, 'build.json'), 'utf8'))
  assert.equal(listed.builds.length, 2)
  assert.notEqual(listed.builds[0].id, listed.builds[1].id, 'one commit, two asset sets: two builds')
  assert.equal(listed.main, 'assets/main-22222222.js', 'the page tells its build by its main script')
})

test('carry checks each build\'s own digest for a path two builds list differently (#1732 review 4)', async (t) => {
  const { fetchCarry, readCarry, sha256 } = await import('./carry.mjs')
  const now = Date.now(), newer = 'export const v = 2', older = 'export const v = 1'
  const list = { version: 2, builds: [
    { id: 'b', commit: 'b', live: iso(now - 60_000), files: { 'assets/c-p.js': sha256(newer) } },
    { id: 'a', commit: 'a', live: iso(now - 120_000), files: { 'assets/c-p.js': sha256(older) } },
  ] }
  const local = mkdtempSync(join(tmpdir(), 'carry-digest-local-'))
  t.after(() => rmSync(local, { recursive: true, force: true }))
  mkdirSync(join(local, 'assets'))
  writeFileSync(join(local, 'build.json'), JSON.stringify(list))
  writeFileSync(join(local, 'assets/c-p.js'), newer)
  const read = readCarry(local, { current: 'n', now })
  assert.deepEqual(read.builds.map((b) => Object.keys(b.files)), [['assets/c-p.js'], []], 'only the build whose digest matches keeps the path listed')
  assert.deepEqual([...read.files.keys()], ['assets/c-p.js'])

  const remote = mkdtempSync(join(tmpdir(), 'carry-digest-remote-'))
  t.after(() => rmSync(remote, { recursive: true, force: true }))
  const body = (status, text) => ({ status, text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer })
  const fetcher = async (url) => url.pathname === '/build.json' ? body(200, JSON.stringify(list)) : body(200, newer)
  assert.equal(await fetchCarry('https://dev.example', remote, { current: 'n', now, fetcher }), null)
  assert.equal(readFileSync(join(remote, 'assets/c-p.js'), 'utf8'), newer, 'the newer build\'s bytes are kept')
})

test('a build keeps the time it was first replaced, so a redeploy does not stretch the day (#1732 review 5)', async () => {
  const { planCarry } = await import('./carry.mjs')
  const hour = 3600_000, now = Date.parse('2026-12-14T12:00:00Z')
  const previous = { version: 2, builds: [
    { id: 'b', commit: 'b', live: iso(now - hour), files: { 'assets/b.js': hex('b') } },
    { id: 'a', commit: 'a', live: iso(now - 30 * hour), replaced: iso(now - 26 * hour), files: { 'assets/a.js': hex('a') } },
  ] }
  assert.deepEqual(planCarry(previous, { current: 'b', now }), [], 'B redeployed: A was replaced 26 h ago')
  const kept = planCarry(previous, { current: 'c', now })
  assert.deepEqual(kept.map((b) => [b.id, b.replaced]), [['b', iso(now)]], 'B is replaced now and says so')
})

test('carry says so when the live list is in a schema it does not know (#1732 review 6)', async (t) => {
  const { fetchCarry } = await import('./carry.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'carry-schema-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fetcher = async () => ({ status: 200, text: async () => '{"version":1,"builds":[]}' })
  assert.match(await fetchCarry('https://dev.example', dir, { current: 'n', now: Date.now(), fetcher }), /schema/)
})

// #1732 review: the manifest named the alphabetically first main-*.js while the page reads the script it loads, so a
// realm holding two main bundles told every current page it was out of date. `main` must be the entry script.
test('build.json names the realm page\'s entry script as main, not the first main-*.js (#1732)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-main-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  put('site/index.html', '<html><body>Personal</body></html>')
  put('site/blog/vendor/shell.json', '{}')
  put('realm/sf/index.html', '<!doctype html><html><head><title>SF</title></head><body><script type="application/json" id="realm">{"name":"SF","commit":"eeeeeeeeeeee","proto":7}</script><script type="module" src="../assets/main-zz999999.js"></script></body></html>')
  put('realm/assets/main-aa111111.js', 'console.log("an unused second main bundle")')
  put('realm/assets/main-zz999999.js', 'console.log("entry")')
  put('realm/sf/current.json', JSON.stringify({ release: 'p' }))
  execFileSync(process.execPath, [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--dev', '--world-only'], { stdio: 'pipe' })
  const listed = JSON.parse(readFileSync(join(root, 'dist-world-dev', 'build.json'), 'utf8'))
  assert.equal(listed.main, 'assets/main-zz999999.js')
  assert.equal(listed.proto, 7, 'and the protocol its pages speak, for the servers that follow the site (#2386)')
})

// #2264: a dev deploy replaces the whole asset set; without carrying the previous live release's `releases/<hash>/`
// tree, a tab open on release A gets 404s on A's tiles after release B deploys.
test('assemble carries the previous live release\'s releases/<A>/tiles/* forward when release B deploys (#2264)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-carry-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  put('site/index.html', '<html><body>Personal</body></html>')
  put('site/blog/vendor/shell.json', '{}')
  const relA = 'a'.repeat(64)
  const relB = 'b'.repeat(64)
  const build = (commit, release, tileBodies, from) => {
    rmSync(join(root, 'realm'), { recursive: true, force: true })
    put('realm/sf/index.html', `<!doctype html><html><head><title>SF</title></head><body><script type="application/json" id="realm">{"name":"SF","commit":"${commit}"}</script><script type="module" src="../assets/main-${commit}.js"></script></body></html>`)
    put(`realm/assets/main-${commit}.js`, `console.log('${commit}')`)
    put(`realm/assets/core-${commit}.wasm`, `wasm ${commit}`)
    put('realm/sf/current.json', JSON.stringify({ version: 1, release, manifest: `releases/${release}/manifest.json` }))
    put(`realm/sf/releases/${release}/manifest.json`, JSON.stringify({ version: 1, release }))
    put(`realm/sf/releases/${release}/manifest.json.br`, `br-manifest-${release.slice(0, 8)}`)
    for (const [relPath, body] of Object.entries(tileBodies)) {
      put(`realm/sf/releases/${release}/${relPath}`, body)
    }
    const args = [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--dev', '--world-only']
    if (from) args.push('--carry', from)
    execFileSync(process.execPath, args, { stdio: 'pipe' })
    const kept = join(root, `out-${commit}`)
    cpSync(join(root, 'dist-world-dev'), kept, { recursive: true })
    return kept
  }

  const outA = build('aaaaaaaaaaaa', relA, {
    'tiles/0/10_20.bay.br': 'tile-A-10-20',
    'tiles/0/10_22.bay.br': 'tile-A-10-22',
    'tiles/1/4_8.bay.br': 'tile-A-4-8',
    'far/0/1_2.far.br': 'far-A-1-2',
  }, null)
  const outB = build('bbbbbbbbbbbb', relB, {
    'tiles/0/10_20.bay.br': 'tile-B-10-20',
    'tiles/1/4_8.bay.br': 'tile-B-4-8',
  }, outA)

  const readAt = (dir, path) => readFileSync(join(dir, path), 'utf8')
  assert.equal(existsSync(join(outB, `releases/${relA}/tiles/0/10_20.bay.br`)), true, 'release A tile 0/10_20 must remain in B\'s output')
  assert.equal(readAt(outB, `releases/${relA}/tiles/0/10_20.bay.br`), 'tile-A-10-20')
  assert.equal(readAt(outB, `releases/${relA}/tiles/0/10_22.bay.br`), 'tile-A-10-22')
  assert.equal(readAt(outB, `releases/${relA}/tiles/1/4_8.bay.br`), 'tile-A-4-8')
  assert.equal(readAt(outB, `releases/${relA}/far/0/1_2.far.br`), 'far-A-1-2')
  assert.equal(readAt(outB, `releases/${relA}/manifest.json`), JSON.stringify({ version: 1, release: relA }))
  assert.equal(readAt(outB, `releases/${relB}/tiles/0/10_20.bay.br`), 'tile-B-10-20')

  // A subsequent code-only deploy C on the same release B must keep carrying A within the carry window.
  const outC = build('cccccccccccc', relB, {
    'tiles/0/10_20.bay.br': 'tile-B-10-20',
    'tiles/1/4_8.bay.br': 'tile-B-4-8',
  }, outB)
  assert.equal(readAt(outC, `releases/${relA}/tiles/0/10_20.bay.br`), 'tile-A-10-20', 'code-only deploy on B keeps carrying A')
  assert.equal(readAt(outC, `releases/${relB}/tiles/0/10_20.bay.br`), 'tile-B-10-20')

  // Carried release files never enter the service worker's precache list.
  const sw = readAt(outB, 'sw.js')
  assert.doesNotMatch(sw, new RegExp(relA))
})

test('planReleaseCarry, fetchCarry and readCarry enforce 24 h window, file caps, digests, and path safety (#2264)', async (t) => {
  const { planReleaseCarry, fetchCarry, readCarry, releaseCarryIndex, releaseCarryIndexPath, sha256, CARRY_FOR_MS, CARRY_MAX_RELEASE_FILES } = await import('./carry.mjs')
  const hour = 3600_000, now = Date.parse('2026-12-21T12:00:00Z')
  const at = (h) => new Date(now - h * hour).toISOString()
  const rel = (c) => c.repeat(64)
  const makeEntry = (id, h, files, replacedH = null) => ({
    id,
    live: at(h),
    ...(replacedH !== null ? { replaced: at(replacedH) } : {}),
    index: releaseCarryIndexPath(id),
    sha256: hex('d'),
    files,
  })
  assert.equal(CARRY_FOR_MS, 24 * hour)
  assert.equal(CARRY_MAX_RELEASE_FILES, 9000)

  // Window & cap: current release skipped, 26h-replaced release dropped, second release past maxFiles dropped whole.
  const previous = {
    version: 2,
    builds: [],
    releases: [
      makeEntry(rel('b'), 1, 6500),
      makeEntry(rel('a'), 10, 6500, 2),
      makeEntry(rel('9'), 40, 6500, 26),
    ],
  }
  assert.deepEqual(planReleaseCarry(previous, { currentRelease: rel('b'), now }).map((r) => r.id), [rel('a')], 'code-only deploy on B keeps carrying A')
  assert.deepEqual(planReleaseCarry(previous, { currentRelease: rel('c'), now }).map((r) => r.id), [rel('b')], 'deploying C carries B and drops A past the 9,000-file release cap')
  assert.deepEqual(planReleaseCarry(previous, { currentRelease: rel('c'), now, maxFiles: 14000 }).map((r) => r.id), [rel('b'), rel('a')], 'both B and A fit when maxFiles allows, while 26h-old release is still dropped')
  assert.deepEqual(planReleaseCarry(previous, { currentRelease: rel('c'), now, maxFiles: 6500 }), [], 'no partial release when files + carry.json exceeds cap')

  // fetchCarry + readCarry over HTTP: verifies carry.json and tile digests, retries transient 502, rejects bad bytes and unsafe paths.
  const dir = mkdtempSync(join(tmpdir(), 'carry-release-fetch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const relA = rel('a')
  const goodTile = 'compressed-bay-bytes'
  const idxText = releaseCarryIndex(relA, {
    'tiles/0/1_2.bay.br': sha256(goodTile),
    'tiles/0/3_4.bay.br': sha256('expected-tile-2'),
    '../escape.bay.br': sha256('evil'),
    'graph/1_2.json': sha256('unused-graph'),
  })
  const list = {
    version: 2,
    builds: [],
    releases: [{ id: relA, live: at(2), index: releaseCarryIndexPath(relA), sha256: sha256(idxText), files: 2 }],
  }
  const reply = (status, body = '') => ({ status, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer })
  let tileAttempts = 0
  const fetcher = async (url, init) => {
    assert.equal(init.redirect, 'manual')
    if (url.pathname === '/build.json') return reply(200, JSON.stringify(list))
    if (url.pathname === `/${releaseCarryIndexPath(relA)}`) return reply(200, idxText)
    if (url.pathname === `/releases/${relA}/tiles/0/1_2.bay.br`) {
      tileAttempts++
      return tileAttempts === 1 ? reply(502, 'bad gateway') : reply(200, goodTile)
    }
    if (url.pathname === `/releases/${relA}/tiles/0/3_4.bay.br`) return reply(200, '<!doctype html><title>Sign in</title>')
    return reply(404)
  }
  assert.equal(await fetchCarry('https://dev.example', dir, { current: 'n', currentRelease: rel('b'), now, fetcher }), null)
  assert.equal(tileAttempts, 2, 'transient 502 on a release tile is retried once')
  const carried = readCarry(dir, { current: 'n', currentRelease: rel('b'), now })
  assert.deepEqual([...carried.files.keys()], [`releases/${relA}/tiles/0/1_2.bay.br`])
  assert.deepEqual(carried.dropped, [`releases/${relA}/tiles/0/3_4.bay.br (${relA})`])
  assert.equal(carried.releases.length, 1)
  assert.equal(carried.releases[0].files, 1, 'carry.json count shrinks to only verified tiles')
  assert.equal(carried.releases[0].sha256, sha256(carried.releases[0].indexText))

  // versionHeadroom prevents carried releases from ever pushing a deploy over the 20,000-file Workers cap.
  const tight = readCarry(dir, { current: 'n', currentRelease: rel('b'), now, versionHeadroom: 2 })
  assert.equal(tight.releases.length, 0)
  assert.equal(tight.files.size, 0)
})

test('fetchCarry enforces an overall carry deadline, aborts stalled requests/bodies, and publishes verified files (#2264 review 1)', async (t) => {
  const { fetchCarry, readCarry, releaseCarryIndex, releaseCarryIndexPath, sha256 } = await import('./carry.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'carry-deadline-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = Date.parse('2026-12-21T12:00:00Z')
  const relA = 'a'.repeat(64)
  const relB = 'b'.repeat(64)
  const fastBytes = 'verified-fast-tile'
  const indexEntries = {
    'tiles/0/fast.bay.br': sha256(fastBytes),
    'tiles/0/stalled-fetch.bay.br': sha256('never-arrives-fetch'),
    'tiles/0/stalled-body.bay.br': sha256('never-arrives-body'),
  }
  // More than 32 workers so later tiles stay queued and must not be dequeued once the deadline fires.
  for (let i = 0; i < 40; i++) indexEntries[`tiles/0/slow-${i}.bay.br`] = sha256(`slow-${i}`)
  const idxText = releaseCarryIndex(relA, indexEntries)
  const list = {
    version: 2,
    builds: [],
    releases: [{ id: relA, live: new Date(now - 3600_000).toISOString(), index: releaseCarryIndexPath(relA), sha256: sha256(idxText), files: Object.keys(indexEntries).length }],
  }
  const reply = (status, body = '') => ({ status, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer })
  let abortedSignals = 0
  let tileRequests = 0
  const timers = []
  t.after(() => { for (const id of timers) clearTimeout(id) })
  const slowWait = (ms, signal) => new Promise((resolve, reject) => {
    const id = setTimeout(resolve, ms)
    timers.push(id)
    if (signal) {
      if (signal.aborted) { clearTimeout(id); abortedSignals++; reject(new Error('aborted')); return }
      signal.addEventListener('abort', () => { clearTimeout(id); abortedSignals++; reject(new Error('aborted')) }, { once: true })
    }
  })
  const fetcher = async (url, init) => {
    if (url.pathname === '/build.json') return reply(200, JSON.stringify(list))
    if (url.pathname === `/${releaseCarryIndexPath(relA)}`) return reply(200, idxText)
    tileRequests++
    if (url.pathname === `/releases/${relA}/tiles/0/fast.bay.br`) return reply(200, fastBytes)
    if (url.pathname === `/releases/${relA}/tiles/0/stalled-body.bay.br`) {
      // Simulate a response whose body read hangs without observing AbortSignal.
      return {
        status: 200,
        arrayBuffer: () => new Promise((resolve) => {
          const id = setTimeout(() => resolve(new TextEncoder().encode('late-body').buffer), 1500)
          timers.push(id)
        }),
      }
    }
    await slowWait(1500, init?.signal)
    return reply(503, 'slow origin')
  }

  const started = Date.now()
  const why = await fetchCarry('https://dev.example', dir, { current: 'n', currentRelease: relB, now, timeoutMs: 80, fetcher })
  const elapsed = Date.now() - started

  assert.match(why ?? '', /timed out|deadline/i, 'fetchCarry warns when the carry deadline is hit')
  assert.ok(elapsed < 600, `carry should abort promptly at the deadline (took ${elapsed} ms)`)
  assert.ok(abortedSignals > 0, 'in-flight requests must receive AbortSignal abort')
  assert.ok(tileRequests < Object.keys(indexEntries).length, `should stop dequeuing after deadline (${tileRequests}/${Object.keys(indexEntries).length})`)

  const carried = readCarry(dir, { current: 'n', currentRelease: relB, now })
  assert.deepEqual([...carried.files.keys()], [`releases/${relA}/tiles/0/fast.bay.br`], 'verified files fetched before deadline stay published')
  assert.equal(carried.releases.length, 1)
  assert.equal(carried.releases[0].files, 1)
})

test('malformed release index with conflicting path prefixes and non-regular carry entries never abort assembly (#2264 review 2)', async (t) => {
  const { fetchCarry, readCarry, releaseCarryIndex, releaseCarryIndexPath, sha256 } = await import('./carry.mjs')
  const { symlinkSync } = await import('node:fs')
  const now = Date.parse('2026-12-21T12:00:00Z')
  const relA = 'a'.repeat(64)
  const relB = 'b'.repeat(64)

  // 1. fetch -> read sequence where carry.json lists both `tiles` and `tiles/1.bay.br`.
  const dir = mkdtempSync(join(tmpdir(), 'carry-prefix-conflict-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tileBytes = 'tile-bytes'
  const badIdx = releaseCarryIndex(relA, {
    tiles: sha256('pretend-file'),
    'tiles/1.bay.br': sha256(tileBytes),
  })
  const list = {
    version: 2,
    builds: [],
    releases: [{ id: relA, live: new Date(now - 3600_000).toISOString(), index: releaseCarryIndexPath(relA), sha256: sha256(badIdx), files: 2 }],
  }
  const reply = (status, body = '') => ({ status, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer })
  const fetcher = async (url) => {
    if (url.pathname === '/build.json') return reply(200, JSON.stringify(list))
    if (url.pathname === `/${releaseCarryIndexPath(relA)}`) return reply(200, badIdx)
    if (url.pathname === `/releases/${relA}/tiles/1.bay.br`) return reply(200, tileBytes)
    return reply(404)
  }
  assert.equal(await fetchCarry('https://dev.example', dir, { current: 'n', currentRelease: relB, now, fetcher }), null)
  const carried = readCarry(dir, { current: 'n', currentRelease: relB, now })
  assert.equal(carried.releases.length, 0, 'conflicting path prefix index is rejected rather than throwing EISDIR')
  assert.equal(carried.files.size, 0)

  // 2. Direct readCarry with a directory or symlink where a regular file is expected drops them without throwing.
  const local = mkdtempSync(join(tmpdir(), 'carry-nonregular-'))
  t.after(() => rmSync(local, { recursive: true, force: true }))
  const goodTile = 'regular-tile'
  const goodChunk = 'export const ok = 1'
  const localIdx = releaseCarryIndex(relA, {
    'tiles/0/good.bay.br': sha256(goodTile),
    'tiles/0/is-dir.bay.br': sha256('dir-not-file'),
    'tiles/0/is-link.bay.br': sha256(goodTile),
  })
  const relC = 'c'.repeat(64)
  const localList = {
    version: 2,
    builds: [{
      id: 'old-build',
      commit: 'old',
      live: new Date(now - 3600_000).toISOString(),
      files: {
        'assets/good.js': sha256(goodChunk),
        'assets/is-dir.js': sha256('dir-not-chunk'),
      },
    }],
    releases: [
      { id: relA, live: new Date(now - 3600_000).toISOString(), index: releaseCarryIndexPath(relA), sha256: sha256(localIdx), files: 3 },
      { id: relC, live: new Date(now - 7200_000).toISOString(), index: releaseCarryIndexPath(relC), sha256: sha256('dir-index'), files: 1 },
    ],
  }
  mkdirSync(join(local, 'assets/is-dir.js'), { recursive: true })
  writeFileSync(join(local, 'assets/good.js'), goodChunk)
  mkdirSync(join(local, `releases/${relA}/tiles/0/is-dir.bay.br`), { recursive: true })
  writeFileSync(join(local, `releases/${relA}/tiles/0/good.bay.br`), goodTile)
  symlinkSync(join(local, `releases/${relA}/tiles/0/good.bay.br`), join(local, `releases/${relA}/tiles/0/is-link.bay.br`))
  writeFileSync(join(local, releaseCarryIndexPath(relA)), localIdx)
  mkdirSync(join(local, releaseCarryIndexPath(relC)), { recursive: true })
  writeFileSync(join(local, 'build.json'), JSON.stringify(localList))

  const read = readCarry(local, { current: 'new-build', currentRelease: relB, now })
  assert.deepEqual([...read.files.keys()].sort(), ['assets/good.js', `releases/${relA}/tiles/0/good.bay.br`])
  assert.ok(read.dropped.includes('assets/is-dir.js (old-build)'))
  assert.ok(read.dropped.includes(`releases/${relA}/tiles/0/is-dir.bay.br (${relA})`))
  assert.ok(read.dropped.includes(`releases/${relA}/tiles/0/is-link.bay.br (${relA})`))
  assert.ok(read.dropped.includes(`${releaseCarryIndexPath(relC)} (${relC})`))
})

test('fetchCarry and readCarry clamp carried /assets/ chunks to versionHeadroom (#2264 review 3)', async (t) => {
  const { fetchCarry, readCarry, sha256 } = await import('./carry.mjs')
  const now = Date.parse('2026-12-21T12:00:00Z')
  const chunkBody = (b, i) => `export const c = '${b}-${i}'`
  // 4 builds x 100 chunks = 400 chunks (< 4,000 CARRY_MAX_FILES), plus versionHeadroom = 150.
  const builds = Array.from({ length: 4 }, (_, b) => ({
    id: `b${b}`,
    commit: `c${b}`,
    live: new Date(now - (b + 1) * 60_000).toISOString(),
    files: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`assets/c-${b}-${i}.js`, sha256(chunkBody(b, i))])),
  }))
  const list = { version: 2, builds }
  const dir = mkdtempSync(join(tmpdir(), 'carry-headroom-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const reply = (status, body = '') => ({ status, text: async () => body, arrayBuffer: async () => new TextEncoder().encode(body).buffer })
  let fetchedChunks = 0
  const fetcher = async (url) => {
    if (url.pathname === '/build.json') return reply(200, JSON.stringify(list))
    const m = /^\/assets\/c-(\d+)-(\d+)\.js$/.exec(url.pathname)
    if (m) { fetchedChunks++; return reply(200, chunkBody(Number(m[1]), Number(m[2]))) }
    return reply(404)
  }

  assert.equal(await fetchCarry('https://dev.example', dir, { current: 'new', now, versionHeadroom: 150, fetcher }), null)
  assert.equal(fetchedChunks, 100, 'fetchCarry must not plan chunks past versionHeadroom')

  // Even when all 400 files exist on disk, readCarry must clamp to versionHeadroom.
  for (let b = 0; b < 4; b++) {
    for (let i = 0; i < 100; i++) writeFileSync(join(dir, `assets/c-${b}-${i}.js`), chunkBody(b, i))
  }
  const read = readCarry(dir, { current: 'new', now, versionHeadroom: 150 })
  assert.equal(read.files.size, 100, 'readCarry must clamp carried /assets/ chunks to versionHeadroom')
  assert.deepEqual(read.builds.map((b) => b.id), ['b0'])
})

test('assemble removes its temporary --carry-from directory even when assembly fails (#2264 review 4)', async (t) => {
  const { createServer } = await import('node:http')
  const { spawn } = await import('node:child_process')
  const { readdirSync } = await import('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'world-assembly-cleanup-'))
  const isolatedTmp = mkdtempSync(join(tmpdir(), 'world-assembly-tmp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  t.after(() => rmSync(isolatedTmp, { recursive: true, force: true }))
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text) }
  for (const file of DEPLOY_FILES) cpSync(new URL(file, import.meta.url), join(root, file), { recursive: true })
  put('site/index.html', '<html></html>')
  put('site/lite/index.html', '<html></html>')
  put('site/blog/vendor/shell.json', '{}')
  put('site/dup.txt', 'from-site')
  put('realm/sf/index.html', '<!doctype html><html><head><title>SF</title></head><body><script type="application/json" id="realm">{"commit":"aaaaaaaaaaaa"}</script><script type="module" src="../assets/main-aaaaaaaaaaaa.js"></script></body></html>')
  put('realm/assets/main-aaaaaaaaaaaa.js', 'console.log(1)')
  put('realm/sf/current.json', JSON.stringify({ release: 'p' }))
  // Triggers fail() after tempCarryDir has been created by --carry-from.
  put('realm/landing/index.html', '<html></html>')
  put('realm/landing/dup.txt', 'from-landing')

  const server = createServer((req, res) => { res.writeHead(404, { connection: 'close' }); res.end('not found') })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const { port } = server.address()

  const run = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [join(root, 'assemble.mjs'), '--realm', join(root, 'realm'), '--site', join(root, 'site'), '--dev', '--carry-from', `http://127.0.0.1:${port}`],
      { env: { ...process.env, TMPDIR: isolatedTmp }, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (status) => resolve({ status, stderr }))
  })
  assert.equal(run.status, 1, 'assemble exits 1 on colliding landing/site file')
  assert.match(run.stderr, /assemble: \/dup\.txt comes from both/)
  const leaked = readdirSync(isolatedTmp).filter((name) => name.startsWith('vw-carry-'))
  assert.deepEqual(leaked, [], 'temporary --carry-from directory must be cleaned up before exiting')
})

test('recorder marks tile_load_failure with reason release_gone only when the failing release is no longer live (#2264)', async () => {
  const { createRecorder } = await import('../../engine/page/recorder.ts')
  const makeRec = ({ ownRelease, liveRelease, getFails, getLastError }) => createRecorder({
    build: 'test',
    localRealm: 'sf',
    bay: false,
    env: () => ({}),
    release: async () => ownRelease,
    liveRelease,
    gpuFaults: () => [],
    input: { held: () => false, turn: () => [0, 0], stick: [0, 0], push: () => () => {}, live: () => false, top: 'moving', locked: false, always: () => {}, use: () => {}, hold: () => {}, thumb: null, stickSide: 'left' },
    pose: { x: 100, y: 12, z: 200, yaw: 0, pitch: 0 },
    fov: () => 70,
    view: () => ({ eye: [1000, 120, 2000], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }),
    march: { pickDrawn: async () => null },
    me: { on: false, feet: null, aloft: false, canopy: false },
    alive: { riding: null, rider: null, things: [], where: () => null, telemetry: null, damage: () => null, struck: [] },
    street: () => null,
    worldStats: () => ({ wanted: 0, stale: 0, ready: 32, poolUsed: 100, poolWords: 1000, full: 0, crashed: 0 }),
    mended: () => ({ movers: 0, makers: 0 }),
    tileFails: getFails,
    tileLastError: getLastError,
    perf: () => ({ frameMs: 8.3, gpuMs: 4, cpuMs: 2, scale: 1, bodies: 0, loose: 0, burning: 0, resting: false, paused: false, mapOpen: false, firstStill: false }),
    settings: () => ({ hour: 12, rain: 0, fog: 0, graphics: 'high', hud: null }),
    clock: () => 10,
    groundAt: () => 0,
    topAt: () => 6,
    worldKind: () => 0,
    whereLabel: () => 'Market St',
    endpointBase: null,
    storage: null,
    locks: null,
    probeTargets: { console: null, window: null, document: null },
  })

  const relA = 'a'.repeat(64)
  const relB = 'b'.repeat(64)

  // 1. 404 on old release when live release moved on -> reason: 'release_gone'.
  let fails = 1
  let lastError = `/releases/${relA}/tiles/0/10_20.bay: 404`
  const recGone = makeRec({ ownRelease: relA, liveRelease: async () => relB, getFails: () => fails, getLastError: () => lastError })
  await Promise.resolve()
  recGone.frame(0.016, 8.3, 1000)
  await new Promise((r) => setTimeout(r, 0))
  const goneAnom = recGone.snapshotSync().anomalies.find((a) => a.kind === 'tile_load_failure')
  assert.ok(goneAnom, 'tile_load_failure anomaly recorded')
  assert.equal(goneAnom.detail.reason, 'release_gone')
  assert.equal(goneAnom.detail.liveRelease, relB)
  assert.match(goneAnom.summary, /release_gone/)
  recGone.dispose()

  // 2. 404 when the release is still live -> no release_gone reason.
  const recLive = makeRec({ ownRelease: relA, liveRelease: async () => relA, getFails: () => 1, getLastError: () => `/releases/${relA}/tiles/0/10_20.bay: 404` })
  await Promise.resolve()
  recLive.frame(0.016, 8.3, 1000)
  await new Promise((r) => setTimeout(r, 0))
  const liveAnom = recLive.snapshotSync().anomalies.find((a) => a.kind === 'tile_load_failure')
  assert.ok(liveAnom)
  assert.equal(liveAnom.detail.reason, undefined)
  recLive.dispose()

  // 3. Timeout error -> never probes liveRelease and never sets release_gone.
  let probed = 0
  const recTimeout = makeRec({ ownRelease: relA, liveRelease: async () => { probed++; return relB }, getFails: () => 1, getLastError: () => `/releases/${relA}/tiles/0/10_20.bay: timeout` })
  await Promise.resolve()
  recTimeout.frame(0.016, 8.3, 1000)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(probed, 0)
  assert.equal(recTimeout.snapshotSync().anomalies.find((a) => a.kind === 'tile_load_failure')?.detail.reason, undefined)
  recTimeout.dispose()
})
