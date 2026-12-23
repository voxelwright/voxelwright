// A missing file is never kept by a browser (#2432). `_headers` matches a path whether or not its file is there, so the
// 404 for a chunk that is gone used to carry /assets/*'s "immutable" for a year. `edge` stands in for Cloudflare's
// routing, with the site's own config, Worker and header rules, as wrangler 4.163.0's dev server was seen to do it:
// a run-worker-first path runs the Worker, a file that is there never does, and a miss is the 404 page with the asked
// path's headers ("404-page") or runs the Worker ("none").
import assert from 'node:assert/strict'
import test from 'node:test'
import cloudflareConfig from './cloudflare.config.ts'
import { LANDING_HEADERS } from './landing.mjs'
import worldWorker, { securityHeaders } from './worker.mjs'
import { createZahynailoWorker } from './zahynailo-worker.mjs'

const siteWorker = createZahynailoWorker()
const YEAR = 'public, max-age=31536000, immutable'
const FILES = { '/': 'HOME', '/404': 'LOST', '/assets/l-real-0badf00d.js': 'CODE', '/view-0badf00d.json': 'VIEW', '/radio/song-0badf00d.mp3': 'SONG', '/releases/p/a.bin.br': 'SQUEEZED' }
const MISSING = ['/view-00000000.json', '/assets/l-gone-00000000.js', '/releases/p/gone.json', '/loader-gone.webp', '/kit/voxelmorphism-gone.css', '/kit/fonts/gone.woff2', '/gone']
const BLOG = ['/blog/', '/blog/index.md', '/blog/feed.xml', '/blog/new/', '/blog/new.md', '/blog/new/hero.jpg', '/blog/tags/ai.md', '/blog/drafts/', '/blog/api/posts', '/blog/site-gone.css', '/blog/vendor/village/kit/shared/chunk-gone.js']
const RULES = [...LANDING_HEADERS.matchAll(/^(\/\S+)\n {2}Cache-Control: (.+)$/gm)].map(([, path, value]) => [glob(path), value])
function glob(path) { return new RegExp(`^${path.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`) }

async function edge(mode, worker) {
  const { assets } = (await cloudflareConfig({ mode, isPreview: false })).worker
  const ran = []
  const answer = (pathname, body, status, method) => new Response(method === 'HEAD' ? null : body, {
    status,
    headers: { 'Content-Type': 'text/html', 'X-Frame-Options': 'SAMEORIGIN', 'Cache-Control': RULES.find(([re]) => re.test(pathname))?.[1] ?? 'public, max-age=0, must-revalidate', ...(status === 200 ? { ETag: '"e"' } : {}) },
  })
  const fromAssets = ({ url, method }) => {
    const { pathname } = new URL(url)
    if (pathname in FILES) return answer(pathname, FILES[pathname], 200, method)
    return answer(pathname, assets.notFoundHandling === '404-page' ? FILES['/404'] : null, 404, method)
  }
  const env = { ASSETS: { fetch: async (request) => fromAssets(request) } }
  const first = (path, negative) => assets.runWorkerFirst.some((rule) => rule.startsWith('!') === negative && glob(rule.replace(/^!/, '')).test(path))
  const get = (path, method = 'GET') => {
    const request = new Request(`https://example.test${path}`, { method })
    const runs = first(path, true) ? false : first(path, false) || (!(path in FILES) && assets.notFoundHandling !== '404-page')
    if (!runs) return fromAssets(request)
    ran.push(path)
    return worker.fetch(request, env)
  }
  return { get, ran }
}

for (const [name, mode, worker] of [['zahynailo.dev', undefined, siteWorker], ['voxels.world', 'world', worldWorker]]) {
  test(`${name}: a missing file answers the 404 page, kept by nobody`, async () => {
    const { get } = await edge(mode, worker)
    for (const path of MISSING) {
      const r = await get(path)
      assert.equal(r.status, 404, path)
      assert.equal(r.headers.get('cache-control'), 'no-store', path)
      assert.equal(r.headers.get('etag'), null, path)
      assert.match(r.headers.get('content-type'), /^text\/html/, path)
      assert.equal(await r.text(), 'LOST', path)
      const head = await get(path, 'HEAD')
      assert.deepEqual([head.status, head.headers.get('cache-control'), await head.text()], [404, 'no-store', ''], path)
    }
  })

  test(`${name}: a hashed file that is there keeps its year and runs no Worker`, async () => {
    const { get, ran } = await edge(mode, worker)
    for (const path of ['/assets/l-real-0badf00d.js', '/view-0badf00d.json', '/radio/song-0badf00d.mp3', '/releases/p/a.bin.br']) {
      const r = await get(path)
      assert.equal(r.headers.get('cache-control'), YEAR, path)
      assert.equal(await r.text(), FILES[path], path)
    }
    assert.equal((await get('/')).status, 200)
    assert.deepEqual(ran, [])
  })
}

test('the 404 page keeps its own site\'s security headers', async () => {
  const site = await (await edge(undefined, siteWorker)).get('/assets/l-gone-00000000.js')
  assert.equal(site.headers.get('x-frame-options'), 'SAMEORIGIN')
  const world = await (await edge('world', worldWorker)).get('/assets/l-gone-00000000.js')
  for (const [name, value] of Object.entries(securityHeaders())) assert.equal(world.headers.get(name), value, name)
})

test('zahynailo.dev: the blog, and a file of its own that is gone, run the Worker; one that is there does not (#2415)', async () => {
  FILES['/blog/site-0badf00d.css'] = 'STYLE'
  const { get, ran } = await edge(undefined, { fetch: async () => new Response('from the store') })
  for (const path of BLOG) assert.equal(await (await get(path)).text(), 'from the store', path)
  assert.deepEqual(ran, BLOG)
  assert.equal(await (await get('/blog/site-0badf00d.css')).text(), 'STYLE')
})
