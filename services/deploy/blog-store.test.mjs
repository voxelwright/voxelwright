// The blog's posts through the Worker: saving, publishing, going back, files, agents and copies. D1 is a real SQLite;
// R2, the edge cache, GitHub and the site's composer are small stand-ins (services/site/test/store.test.mjs checks
// the composer itself).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, test } from 'node:test'
import { bytesToB64url, clearJwksCache } from './access.mjs'
import { blogStoreProblem } from './blog-db.mjs'
import { longValue, postSql, readPosts } from './blog-import.mjs'
import { createBlogStore, RENDER_MAX_BYTES } from './blog-store.mjs'
import { createZahynailoWorker } from './zahynailo-worker.mjs'
import { createClient } from '../site/scripts/blog.mjs'

const TEAM = 'https://owner.cloudflareaccess.com', AUD = 'aud', OWNER = 'owner@zahynailo.dev', ORIGIN = 'https://zahynailo.dev'
const te = new TextEncoder()
const sha256 = (v) => createHash('sha256').update(v).digest('hex')
const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k' }
const part = (v) => bytesToB64url(te.encode(JSON.stringify(v)))
const jwt = async (who) => {
  const head = `${part({ alg: 'RS256', kid: 'k' })}.${part({ iss: TEAM, aud: [AUD], exp: 4_000_000_000, ...who })}`
  return `${head}.${bytesToB64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, te.encode(head))))}`
}
const JWT = { owner: await jwt({ email: OWNER }), agent: await jwt({ common_name: 'agents.access' }), stranger: await jwt({ email: 'x@example.com' }) }

const md = (title, { draft = true, body = 'Words.', summary = 'S.' } = {}) => `---\ntitle: "${title}"\ndate: 2026-12-22\nsummary: "${summary}"\ntags: [ai]\ndraft: ${draft}\n---\n\n${body}\n`

/** D1 over node:sqlite, as far as the store uses it. */
function d1() {
  const db = new DatabaseSync(':memory:')
  const box = {
    raw: db, down: false, reads: 0,
    prepare(sql) {
      const statement = (args) => ({
        bind: (...next) => statement(next),
        async all() { box.check(); return { results: db.prepare(sql).all(...args) } },
        async first() { box.check(); return db.prepare(sql).get(...args) ?? null },
        async run() { box.check(); return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } } },
      })
      return statement([])
    },
    async batch(list) {
      db.exec('BEGIN')
      try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out } catch (err) { db.exec('ROLLBACK'); throw err }
    },
    check() { box.reads++; if (box.down) throw new Error('D1_ERROR: network') },
  }
  return box
}
/** R2, with its refusal of bytes that are not the hash they came with. */
function r2() {
  const held = new Map()
  return {
    held, gets: 0,
    async head(key) { return held.has(key) ? {} : null },
    async put(key, body, { sha256: want }) {
      const bytes = Buffer.from(await new Response(body).arrayBuffer())
      if (sha256(bytes) !== want) throw new Error('put: The SHA-256 checksum you specified did not match what we received.')
      held.set(key, bytes)
    },
    async get(key, { range } = {}) {
      this.gets++
      const all = held.get(key)
      if (!all) return null
      const [, a, b] = range ? /bytes=(\d*)-(\d*)/.exec(range.get('Range')) : []
      const offset = range ? Number(a) : 0, end = range && b ? Number(b) + 1 : all.length
      if (offset >= all.length) throw new Error('get: The requested range is not satisfiable')
      return { size: all.length, body: new Blob([all.subarray(offset, end)]).stream(), ...(range ? { range: { offset, length: end - offset } } : {}) }
    },
  }
}
function edge() {
  const held = new Map()
  return { held, async match(req) { return req.headers.has('Range') ? undefined : held.get(req.url)?.clone() }, async put(req, res) { held.set(req.url, new Response(await res.arrayBuffer(), res)) } }
}

let world
beforeEach(() => {
  clearJwksCache()
  const w = world = { clock: 1_800_000_000, db: d1(), media: r2(), cache: edge(), copies: new Map(), branch: false, githubDown: false, githubCalls: [], composed: 0, later: [] }
  w.net = async (url, init = {}) => {
    if (String(url) === `${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] })
    const { pathname } = new URL(url), method = init.method ?? 'GET', body = init.body && JSON.parse(init.body)
    w.githubCalls.push(`${method} ${pathname} ${init.body ?? ''}`)
    if (w.githubDown) return Response.json({ message: 'down' }, { status: 503 })
    const at = pathname.replace('/repos/voxelwright/voxelwright', '')
    if (at === '/git/ref/heads/blog-backup') return w.branch ? Response.json({}) : Response.json({}, { status: 404 })
    if (at === '/git/trees' || at === '/git/commits') return Response.json({ sha: 's' })
    if (at === '/git/refs') { w.branch = body.ref === 'refs/heads/blog-backup'; return Response.json({}) }
    const file = at.replace('/contents/', '')
    if (body && body.branch !== 'blog-backup') throw new Error('a copy went to another branch')
    if (method === 'PUT') { w.copies.set(file, Buffer.from(body.content, 'base64').toString()); return Response.json({}) }
    if (method === 'DELETE') { w.copies.delete(file); return Response.json({}) }
    return w.copies.has(file) ? Response.json({ sha: 'x', content: Buffer.from(w.copies.get(file)).toString('base64') }) : Response.json({}, { status: 404 })
  }
  w.shell = { build: 'b1', renderer: 'r1', reserved: ['about', 'fonts'] }
  w.env = {
    ASSETS: { async fetch(request) { const { pathname } = new URL(request.url); return pathname === '/blog/vendor/shell.json' ? Response.json(w.shell) : pathname === '/' || pathname === '/blog/site.css' ? new Response(`static ${pathname}`) : new Response('fog', { status: 404 }) } },
    BLOG_DB: w.db, BLOG_MEDIA: w.media, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, OWNER_EMAIL: OWNER, ACCESS_SERVICE_TOKEN_CN: 'agents.access', GITHUB_TOKEN: 't',
  }
  // the pages of a site that lists its posts
  const compose = (shell, posts) => {
    w.composed++
    const pages = new Map([['/blog/', posts.map((p) => p.slug).sort().join()], ...posts.map((p) => [`/blog/${p.slug}/`, `${p.title}: ${p.rendered.html}`])])
    return { get: (p) => (pages.has(p) ? { body: pages.get(p), type: 'text/html' } : null) }
  }
  w.instance = (cache = w.cache) => createZahynailoWorker({ fetchImpl: w.net, nowSec: () => w.clock, compose, cache: () => cache })
  w.worker = w.instance()
  w.ctx = { waitUntil: (p) => w.later.push(p) }
})
const settle = async () => { while (world.later.length) await world.later.shift() }
const read = async (path, { worker = world.worker, ...init } = {}) => {
  const res = await worker.fetch(new Request(ORIGIN + path, init), world.env, world.ctx), text = await res.text()
  await settle()
  return { status: res.status, headers: res.headers, text }
}
const as = (who) => async (method, path, { sha, body, headers = {} } = {}) => {
  const sent = { 'Cf-Access-Jwt-Assertion': JWT[who], 'X-VW-Blog-Editor': '1', ...(who === 'owner' ? { Origin: ORIGIN } : {}), ...(sha ? { 'If-Match': sha } : {}), ...headers }
  const res = await world.worker.fetch(new Request(ORIGIN + path, { method, headers: sent, body: body && typeof body === 'object' && !(body instanceof Uint8Array) ? JSON.stringify(body) : body }), world.env, world.ctx)
  const text = await res.text()
  await settle()
  return { status: res.status, text, headers: res.headers, ...(text.startsWith('{') ? JSON.parse(text) : {}) }
}
const own = as('owner'), agent = as('agent')
const page = (html, renderer = 'r1') => ({ rendered: { html, feedHtml: html, markdown: html }, hero: null, renderer })
const publish = (slug, sha, source, html = 'body') => own('POST', `/blog/api/post/${slug}/publish`, { sha, body: { source, ...page(html) } })
const upload = (as, slug, name, bytes, sha = sha256(bytes)) => as('PUT', `/blog/api/asset/${slug}/${name}`, { body: te.encode(bytes), headers: { 'X-Content-SHA256': sha, 'Content-Length': String(bytes.length) } })
const start = async (title = 'Fresh') => { const made = await own('POST', '/blog/api/posts', { body: { title } }); assert.equal(made.status, 201, made.text); return made.sha }

test('a deploy is refused while the store has no database', () => {
  assert.match(blogStoreProblem({ id: '' }), /has not been made yet/)
  assert.equal(blogStoreProblem({ id: '3b394a2f-5733-4822-bc01-3be5bfc7e57d' }), null)
})

test('a draft is saved and published with GitHub down, and readers see only what was published', async () => {
  world.githubDown = true
  const first = await start()
  assert.equal((await read('/blog/fresh/')).status, 404)
  const saved = await own('PUT', '/blog/api/post/fresh', { sha: first, body: md('Fresh') })
  assert.deepEqual([saved.status, saved.edited], [200, false])
  const live = await publish('fresh', saved.sha, md('Fresh'), '<p>New</p>')
  assert.deepEqual([live.status, live.draft], [200, false])
  const got = await read('/blog/fresh/')
  assert.deepEqual([got.status, got.text, got.headers.get('Cache-Control'), got.headers.get('X-Frame-Options')], [200, 'Fresh: <p>New</p>', 'public, max-age=0, must-revalidate', 'SAMEORIGIN'])
  assert.equal((await read('/blog/fresh/', { headers: { 'If-None-Match': got.headers.get('ETag') } })).status, 304)
  assert.equal((await read('/blog/fresh')).headers.get('Location'), '/blog/fresh/')

  // changes to it stay private
  const edit = await own('PUT', '/blog/api/post/fresh', { sha: live.sha, body: md('Fresh, better', { draft: true }) })
  assert.equal(edit.edited, true)
  assert.equal((await read('/blog/fresh/')).text, 'Fresh: <p>New</p>')
  assert.match((await own('GET', '/blog/drafts/')).text, /Unpublished changes/)
  assert.match((await own('GET', '/blog/edit/fresh/')).text, /Fresh, better/)
  assert.match((await own('GET', '/blog/api/post/fresh')).source, /^draft: false$/m, 'saving never says it is a draft again')
  // and can be thrown away
  assert.equal((await own('POST', '/blog/api/post/fresh/discard', { sha: edit.sha, body: {} })).status, 200)
  assert.match((await own('GET', '/blog/edit/fresh/')).text, /"edited":false/)
  assert.equal((await own('GET', '/blog/api/post/fresh/history')).revisions.length, 4, 'but stay in the history')
})

test('another tab or an agent never overwrites a save it has not seen', async () => {
  const first = await start()
  const second = await own('PUT', '/blog/api/post/fresh', { sha: first, body: md('Two') })
  for (const again of [own('PUT', '/blog/api/post/fresh', { sha: first, body: md('Three') }), agent('PUT', '/blog/api/post/fresh', { sha: first, body: md('Three') }), publish('fresh', first, md('Three')), own('POST', '/blog/api/post/fresh/unpublish', { sha: first, body: { source: md('Three') } })]) assert.equal((await again).status, 409)
  assert.match((await own('GET', '/blog/api/post/fresh')).source, /Two/)
  assert.equal((await own('PUT', '/blog/api/post/fresh', { body: md('Three') })).status, 428)
  assert.equal((await publish('fresh', second.sha, md('Two'))).status, 200)
  assert.equal((await publish('fresh', second.sha, md('Two'))).status, 409, 'published once')
  assert.equal(world.db.raw.prepare('SELECT COUNT(*) AS n FROM renders').get().n, 1, 'a refused publish leaves nothing behind')
})

test('an older version can go live again as it was, pictures included, or come back as a draft', async () => {
  const first = await start()
  await upload(own, 'fresh', 'hero.jpg', 'OLD')
  const one = await publish('fresh', first, md('One'), '1')
  await upload(own, 'fresh', 'hero.jpg', 'NEW')
  assert.equal((await read('/blog/fresh/hero.jpg')).text, 'OLD', 'a replaced picture waits for the publish too')
  const two = await publish('fresh', one.sha, md('Two'), '2')
  assert.equal((await read('/blog/fresh/hero.jpg')).text, 'NEW')

  assert.equal((await own('POST', '/blog/api/post/fresh/rollback', { sha: two.sha, body: { revision: first } })).status, 422, 'never published')
  const back = await own('POST', '/blog/api/post/fresh/rollback', { sha: two.sha, body: { revision: one.sha } })
  assert.equal(back.status, 200)
  assert.deepEqual([(await read('/blog/fresh/')).text, (await read('/blog/fresh/hero.jpg')).text], ['One: 1', 'OLD'])

  const draft = await own('POST', '/blog/api/post/fresh/restore', { sha: back.sha, body: { revision: two.sha } })
  assert.equal(draft.status, 200)
  assert.equal((await read('/blog/fresh/')).text, 'One: 1', 'restoring shows readers nothing')
  assert.match((await own('GET', '/blog/api/post/fresh')).source, /Two/)
  assert.equal((await own('GET', '/blog/api/asset/fresh/hero.jpg')).text, 'NEW')
  const { revisions } = await own('GET', '/blog/api/post/fresh/history')
  assert.deepEqual(revisions.map((r) => [r.action, r.live, r.head]), [['restore', false, true], ['rollback', true, false], ['publish', false, false], ['publish', false, false], ['save', false, false]])
})

test("a draft's files have no public address, and an unpublished post's lose theirs", async () => {
  const first = await start()
  assert.equal((await upload(own, 'fresh', 'views/a%20b.jpg', 'PICTURE')).status, 200)
  assert.equal((await read('/blog/fresh/views/a%20b.jpg')).status, 404)
  const live = await publish('fresh', first, md('Fresh'))
  const got = await read('/blog/fresh/views/a%20b.jpg')
  assert.deepEqual([got.status, got.text, got.headers.get('Content-Type'), got.headers.get('Content-Length')], [200, 'PICTURE', 'image/jpeg', '7'])
  const gets = world.media.gets
  assert.equal((await read('/blog/fresh/views/a%20b.jpg')).text, 'PICTURE')
  assert.equal(world.media.gets, gets, 'kept at the edge')
  for (const p of ['/blog/fresh/views/other.jpg', '/blog/fresh/index.md', '/blog/fresh/constructor', '/blog/nope/a.jpg', `/blog/-/media/${sha256('PICTURE')}.jpg`]) assert.equal((await read(p)).status, 404, p)
  await own('POST', '/blog/api/post/fresh/unpublish', { sha: live.sha, body: { source: md('Fresh') } })
  assert.deepEqual([(await read('/blog/fresh/')).status, (await read('/blog/fresh/views/a%20b.jpg')).status, (await read('/blog/')).text], [404, 404, ''])
})

test('a clip can be asked for in parts, as a browser plays it', async () => {
  await upload(own, 'fresh', 'a.mp4', '0123456789') // no such post yet
  const first = await start()
  await upload(own, 'fresh', 'a.mp4', '0123456789')
  await publish('fresh', first, md('Fresh'))
  const some = await read('/blog/fresh/a.mp4', { headers: { Range: 'bytes=2-5' } })
  assert.deepEqual([some.status, some.text, some.headers.get('Content-Range'), some.headers.get('Content-Length')], [206, '2345', 'bytes 2-5/10', '4'])
  assert.equal((await read('/blog/fresh/a.mp4', { headers: { Range: 'bytes=99-' } })).status, 416)
})

test('damaged, oversized and unexpected files are refused', async () => {
  await start()
  assert.equal((await upload(own, 'fresh', 'a.jpg', 'X', sha256('Y'))).status, 502)
  assert.equal((await upload(own, 'fresh', 'a.jpg', 'X', 'nope')).status, 400)
  for (const name of ['index.md', 'a.html', '.env.json', '%2e%2e/a.jpg', 'a%22b.jpg']) assert.notEqual((await upload(own, 'fresh', name, 'X')).status, 200, name)
  assert.equal((await own('PUT', '/blog/api/asset/fresh/a.jpg', { body: 'X', headers: { 'X-Content-SHA256': sha256('X'), 'Content-Length': String(60 * 1024 * 1024) } })).status, 413)
  assert.deepEqual((await own('GET', '/blog/api/post/fresh/files')).files, [])
})

test('an agent writes drafts and nothing readers or the owner run', async () => {
  const first = await start(), live = await publish('fresh', first, md('Fresh'), 'v1')
  const saved = await agent('PUT', '/blog/api/post/fresh', { sha: live.sha, body: md('By an agent') })
  assert.deepEqual([saved.status, saved.edited], [200, true])
  assert.equal((await upload(agent, 'fresh', 'a.jpg', 'X')).status, 200)
  assert.equal((await upload(agent, 'fresh', 'a.js', 'X')).status, 403)
  for (const [action, body] of [['publish', { source: md('X'), ...page('x') }], ['unpublish', { source: md('X') }], ['rollback', { revision: live.sha }], ['restore', { revision: live.sha }], ['discard', {}], ['rendered', page('x')]]) assert.equal((await agent('POST', `/blog/api/post/fresh/${action}`, { sha: saved.sha, body })).status, 403, action)
  assert.equal((await read('/blog/fresh/')).text, 'Fresh: v1')
  assert.equal((await own('GET', '/blog/api/post/fresh/history')).revisions[0].author, 'agent')
  world.env.ACCESS_SERVICE_TOKEN_CN = ''
  assert.equal((await agent('GET', '/blog/api/posts')).status, 403, 'only the service token that was named')
})

test('nobody else reads or writes, and another site cannot write for the owner', async () => {
  await start()
  for (const [method, path] of [['GET', '/blog/drafts/'], ['GET', '/blog/edit/fresh/'], ['GET', '/blog/edit/client.js'], ['GET', '/blog/api/posts'], ['GET', '/blog/api/post/fresh/history'], ['GET', '/blog/api/asset/fresh/a.jpg'], ['PUT', '/blog/api/post/fresh']]) {
    const none = await read(path, { method })
    assert.deepEqual([none.status, none.headers.get('X-Robots-Tag')], [401, 'noindex, nofollow'], path)
    assert.equal((await as('stranger')(method, path)).status, 403, path)
  }
  for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'X-VW-Blog-Editor': '' }]) assert.equal((await own('PUT', '/blog/api/post/fresh', { sha: 'x', body: md('X'), headers })).status, 403)
  for (const title of ['Drafts', 'About', '']) assert.equal((await own('POST', '/blog/api/posts', { body: { title } })).status, 422, title)
  assert.equal((await own('POST', '/blog/api/posts', { body: { title: 'Fresh' } })).status, 409)
  delete world.env.BLOG_MEDIA
  assert.equal((await own('GET', '/blog/api/posts')).status, 503)
})

test('pages are kept at the edge until a change readers can see, everywhere', async () => {
  const first = await start(), one = await publish('fresh', first, md('Fresh'), '1')
  const elsewhere = world.instance(edge())
  assert.equal((await read('/blog/fresh/', { worker: elsewhere })).text, 'Fresh: 1')
  await read('/blog/fresh/')
  const composed = world.composed
  assert.equal((await read('/blog/fresh/', { worker: world.instance() })).text, 'Fresh: 1')
  assert.equal(world.composed, composed, 'a new instance finds the page kept')
  const saved = await own('PUT', '/blog/api/post/fresh', { sha: one.sha, body: md('Fresh') })
  world.clock += 6
  await read('/blog/fresh/', { worker: world.instance() })
  assert.equal(world.composed, composed, 'a private save keeps it')
  await publish('fresh', saved.sha, md('Fresh'), '2')
  world.clock += 6
  for (const worker of [world.worker, elsewhere, world.instance()]) assert.equal((await read('/blog/fresh/', { worker })).text, 'Fresh: 2')
  world.shell = { ...world.shell, build: 'b2' }
  const before = world.composed
  await read('/blog/fresh/', { worker: world.instance() })
  assert.equal(world.composed, before + 1, 'a new design is not hidden by a page kept from the last one')
})

test('with D1 down, pages already kept still answer; anything else says to come back', async (t) => {
  t.mock.method(console, 'error', () => {})
  await publish('fresh', await start(), md('Fresh'), '1')
  await read('/blog/fresh/')
  world.db.down = true
  world.clock += 60
  assert.equal((await read('/blog/fresh/', { worker: world.instance() })).text, 'Fresh: 1')
  const cold = await read('/blog/fresh/', { worker: world.instance(edge()) })
  assert.deepEqual([cold.status, cold.headers.get('Retry-After'), cold.headers.get('Cache-Control')], [503, '30', 'no-store'])
  assert.equal((await read('/')).text, 'static /')
})

test('a store no post was ever put in answers 503, so a deploy before the import rolls back', async (t) => {
  t.mock.method(console, 'error', () => {})
  assert.equal((await read('/blog/')).status, 503)
})

test('published posts are copied to GitHub afterwards; drafts and private changes never are', async () => {
  const first = await start('Secret plans')
  await own('PUT', '/blog/api/post/secret-plans', { sha: first, body: md('Secret plans', { body: 'DRAFT WORDS' }) })
  await world.worker.scheduled({}, world.env)
  assert.deepEqual(world.githubCalls, [], 'a draft makes no request at all')

  world.githubDown = true
  const live = await publish('secret-plans', (await own('GET', '/blog/api/post/secret-plans')).sha, md('Secret plans', { body: 'PUBLIC WORDS' }))
  assert.equal(live.status, 200)
  assert.match((await own('GET', '/blog/drafts/')).text, /no up-to-date copy on GitHub/)
  world.githubDown = false
  const edit = await own('PUT', '/blog/api/post/secret-plans', { sha: live.sha, body: md('Secret plans', { body: 'PRIVATE CHANGE' }) })
  await world.worker.scheduled({}, world.env)
  assert.deepEqual([...world.copies.keys()], ['posts/secret-plans/index.md'])
  assert.match(world.copies.get('posts/secret-plans/index.md'), /PUBLIC WORDS/)
  assert.doesNotMatch((await own('GET', '/blog/drafts/')).text, /no up-to-date copy/)

  await own('POST', '/blog/api/post/secret-plans/unpublish', { sha: edit.sha, body: { source: md('Secret plans', { body: 'PRIVATE CHANGE' }) } })
  assert.equal(world.copies.size, 0, 'an unpublished post is taken off the branch')
  assert.doesNotMatch(world.githubCalls.join('\n'), new RegExp(['DRAFT WORDS', 'PRIVATE CHANGE'].flatMap((w) => [w, Buffer.from(w).toString('base64').slice(2, -4)]).join('|')))
})

test("a post made by an older version of the site is named, and refreshed without touching its words", async () => {
  const live = await publish('fresh', await start(), md('Fresh'), 'old look')
  world.shell = { ...world.shell, renderer: 'r2' }
  world.worker = world.instance()
  assert.match((await own('GET', '/blog/drafts/')).text, /made by an older version of the site/)
  assert.equal((await own('POST', '/blog/api/post/fresh/rendered', { sha: live.sha, body: page('new look', 'r2') })).status, 200)
  assert.equal((await read('/blog/fresh/')).text, 'Fresh: new look')
  assert.doesNotMatch((await own('GET', '/blog/drafts/')).text, /older version of the site/)
  assert.equal((await own('GET', '/blog/api/post/fresh/history')).revisions.length, 2)
})

test('what cannot be shown is not published', async () => {
  const first = await start()
  assert.equal((await own('POST', '/blog/api/post/fresh/publish', { sha: first, body: { source: md('Fresh') } })).status, 422)
  assert.equal((await publish('fresh', first, md('Fresh'), 'x'.repeat(RENDER_MAX_BYTES))).status, 422)
  assert.equal((await publish('fresh', first, md('Fresh', { summary: '' }))).status, 422)
  assert.equal((await own('GET', '/blog/api/post/fresh')).live, null)
})

test('the CLI pulls, pushes and exports through the same Worker, and overwrites nobody', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blog-cli-'))
  try {
    const blog = createClient({
      origin: ORIGIN, id: 'i', secret: 's',
      // Access swaps the service token for a signed statement of who it is
      fetchImpl: (url, init) => world.worker.fetch(new Request(url, { ...init, headers: { ...init.headers, 'Cf-Access-Jwt-Assertion': JWT.agent, ...(init.body && typeof init.body !== 'string' ? { 'Content-Length': String(init.body.length) } : {}) } }), world.env, world.ctx),
    })
    const at = join(dir, 'fresh')
    mkdirSync(join(at, 'views'), { recursive: true })
    writeFileSync(join(at, 'index.md'), md('Fresh'))
    writeFileSync(join(at, 'views/a b.jpg'), 'PICTURE')
    assert.deepEqual((await blog.push('fresh', at)).sent, ['views/a b.jpg'])
    assert.deepEqual((await blog.push('fresh', at)).sent, [], 'a file already there is not sent again')
    assert.deepEqual((await blog.list()).map((p) => [p.slug, p.draft]), [['fresh', true]])

    const post = await own('GET', '/blog/api/post/fresh')
    const live = await publish('fresh', post.sha, md('Fresh, by the owner'))
    writeFileSync(join(at, 'index.md'), md('Mine'))
    await assert.rejects(blog.push('fresh', at), /saved somewhere else/)
    await assert.rejects(blog.pull('fresh', at), /not pushed/)
    await blog.pull('fresh', at, { force: true })
    assert.match(readFileSync(join(at, 'index.md'), 'utf8'), /by the owner/)
    await own('PUT', '/blog/api/post/fresh', { sha: live.sha, body: md('Next') })
    assert.equal(await blog.export(join(dir, 'all')), 1)
    assert.match(readFileSync(join(dir, 'all/fresh/index.md'), 'utf8'), /Next/)
    assert.match(readFileSync(join(dir, 'all/fresh/published/index.md'), 'utf8'), /by the owner/)
    assert.equal(readFileSync(join(dir, 'all/fresh/views/a b.jpg'), 'utf8'), 'PICTURE')
    writeFileSync(join(at, 'x.js'), 'X')
    await blog.pull('fresh', at)
    await assert.rejects(blog.push('fresh', at), /only the owner can add one/)
    assert.equal(existsSync(join(at, '.blog.json')), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the import writes what the store reads, in statements D1 takes, and leaves a post changed since alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blog-import-test-'))
  try {
    const long = "It's “long” 🌁 ".repeat(9000)
    for (const [slug, text] of [['live', md('Live', { draft: false, body: long })], ['wip', md('Wip')]]) { mkdirSync(join(dir, slug)); writeFileSync(join(dir, slug, 'index.md'), text) }
    writeFileSync(join(dir, 'live/a.jpg'), 'A')
    const { posts, problems } = readPosts(dir)
    assert.deepEqual([problems, posts.map((p) => [p.slug, p.live, p.files.map((f) => f.name)])], [[], [['live', true, ['a.jpg']], ['wip', false, []]]])
    const store = createBlogStore({ db: world.db, media: world.media })
    await store.list() // makes the tables
    const run = (id) => { for (const p of posts) for (const sql of postSql(p, { id: `rev-${p.slug}-${id}`, at: '2026-12-22', renderer: 'r1', rendered: { html: long, feedHtml: 'f', markdown: 'm', post: { title: 'Live' } } })) { assert.ok(te.encode(sql).length < 100_000); world.db.raw.exec(sql) } }
    run(1)
    const [live] = await store.published()
    assert.deepEqual([live.slug, live.title, live.rendered.html === long, live.files], ['live', 'Live', true, { 'a.jpg': sha256('A') }])
    assert.equal((await store.get('live')).source, posts[0].source)
    assert.deepEqual((await store.backupsDue(9)).map((b) => b.slug), ['live'], 'a draft is not to be copied')
    const saved = await store.save('wip', { from: 'rev-wip-1', source: 'mine', author: 'owner' })
    run(2)
    assert.deepEqual([(await store.get('wip')).head, (await store.get('live')).head], [saved, 'rev-live-2'])
    assert.deepEqual(longValue('t', 'c', 'x', '🌁a🌁', 1).map((s) => /'(.*)'/.exec(s)[1]), ['🌁', 'a', '🌁'])
    assert.ok(longValue('t', 'c', 'x', '海'.repeat(90_000)).every((s) => te.encode(s).length < 100_000))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a deploy is kept when the live blog lists a post, also late or in a long answer, and rolled back when it lists none (publish.sh)', () => {
  const script = readFileSync(new URL('./publish.sh', import.meta.url), 'utf8')
  const check = /^ {4}local attempt listed=\n[\s\S]*?^ {4}fi\n/m.exec(script)?.[0]
  assert.ok(check, 'publish.sh looks for a published post')
  assert.ok(script.indexOf(check) > script.indexOf('landing-check.mjs "$origin" "$folder"'), 'after the check that waits for the version just deployed')
  const cwd = mkdtempSync(join(tmpdir(), 'publish-blog-'))
  const passes = (answers) => {
    const run = spawnSync('bash', ['-c', `set -euo pipefail
      asked=0
      sleep() { :; }
      curl() { asked=$((asked + 1)); local out=/dev/stdout; while (( $# )); do [[ "$1" == -o ]] && out="$2"; shift; done; ${answers} }
      look() { local worker=z origin=https://x; ${check} }
      look`], { cwd, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: join(cwd, 'summary') } })
    return run.status === 0
  }
  try {
    assert.equal(passes(`printf '[{"url":"/blog/a/"}]' > "$out";`), true)
    assert.equal(passes(`if (( asked < 3 )); then return 22; fi; printf '[{"url":"/blog/a/"}]' > "$out";`), true, 'the third time')
    assert.equal(passes(`{ printf '[{"url":"/blog/a/"}'; head -c 3000000 /dev/zero | tr "\\0" x; } > "$out";`), true, 'three megabytes')
    assert.equal(passes(`printf '[]' > "$out";`), false)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
