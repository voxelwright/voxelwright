// @ts-nocheck
// What readers get at /blog/: pages composed from the post store and kept at Cloudflare's edge.
//
// Every change readers can see raises one number in the store (blog-store.ts `site.version`), and a page is kept
// under that number and the running build's name. Publishing therefore drops every old page everywhere at once, with
// no purge and no token that could make one; old copies are never asked for again and age out.
//
// If D1 does not answer, the last number read here or at this edge location within ten minutes still finds the
// pages that were kept. Without one the answer is 503: a page that might show an unpublished post is not guessed at.
import { ASSET_TYPES, extensionOf } from '../site/lib/editor/files.ts'

/** How long one Worker instance trusts the number it read: a publish shows everywhere within this. */
export const VERSION_TTL_MS = 5000
const KEPT_FOR = 'public, max-age=604800'

/**
 * @param {object} o
 * @param {(shell: object, posts: object[]) => { get(pathname: string): { body: string, type: string } | null }} o.compose
 *   services/site/generator/store.ts `composeBlog`
 * @param {string} o.shellPath  where the build left its half (`SHELL_FILE` under the base)
 */
export function createBlogPages({ compose, shellPath, now = Date.now, cache = () => globalThis.caches?.default }) {
  let shell = null
  let seen = null // { at, version }
  let blog = null // { version, site, files }

  async function loadShell(env, origin: string) {
    if (shell) return shell
    const res = await env.ASSETS.fetch(new Request(new URL(shellPath, origin)))
    if (!res.ok) throw new Error(`the build has no ${shellPath} (${res.status})`)
    return (shell = await res.json())
  }

  const versionKey = (origin: string) => new Request(new URL('/blog/-/version', origin))
  async function version(store, origin: string, ctx: { waitUntil: (arg0: Promise<void>) => void }) {
    if (seen && now() - seen.at < VERSION_TTL_MS) return seen.version
    try {
      const read = await store.version()
      if (seen?.version !== read || now() - seen.kept > 60_000) {
        const put = cache()?.put(versionKey(origin), new Response(JSON.stringify(read), { headers: { 'Cache-Control': 'public, max-age=600' } }))
        if (put) ctx?.waitUntil?.(put)
        seen = { kept: now() }
      }
      seen = { ...seen, at: now(), version: read }
    } catch (err) {
      console.error('blog: version', err)
      const kept = seen ?? (await cache()?.match(versionKey(origin)).then(async (r) => (r ? { version: await r.json(), kept: now() } : null)))
      if (!kept) throw err
      seen = { ...kept, at: now() }
    }
    return seen.version
  }

  async function current(store, env, origin: string, ctx: { waitUntil: (arg0: Promise<void>) => void }) {
    const at = await version(store, origin, ctx)
    if (at === null) throw new Error('the post store is empty')
    if (blog?.version !== at) {
      const built = await loadShell(env, origin), posts = await store.published()
      blog = { version: at, site: compose(built, posts), files: new Map(posts.map((p) => [p.slug, p.files])) }
    }
    return blog
  }

  /** A stored file, whole or the range asked for. Its bytes never change under one SHA, so the edge keeps it. */
  async function fileAnswer(request, store, { sha, name }, ctx: { waitUntil: (arg0: Promise<void>) => void }, headers) {
    const type = ASSET_TYPES[extensionOf(name)] ?? 'application/octet-stream'
    const base = { ...headers, 'Content-Type': type, ETag: `"${sha}"`, 'Accept-Ranges': 'bytes' }
    if ((request.headers.get('If-None-Match') ?? '').includes(sha)) return new Response(null, { status: 304, headers: base })
    const head = request.method === 'HEAD'
    const key = new Request(new URL(`/blog/-/media/${sha}${extensionOf(name)}`, request.url), request.headers.has('Range') ? { headers: { Range: request.headers.get('Range') } } : undefined)
    const kept = await cache()?.match(key)
    if (kept) {
      const answer = { ...base, 'Content-Length': kept.headers.get('Content-Length') }
      if (kept.status === 206) answer['Content-Range'] = kept.headers.get('Content-Range')
      return new Response(head ? null : kept.body, { status: kept.status, headers: answer })
    }
    const range = !head && /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '')
    const ranged = range && (range[1] || range[2])
    let object
    try {
      object = await store.file(sha, ranged ? { range: request.headers } : undefined)
    } catch (err) {
      if (!ranged) throw err
      return new Response(null, { status: 416, headers: base })
    }
    if (!object) return null
    if (ranged) {
      const { offset = 0, length = object.size - offset } = object.range ?? {}
      return new Response(object.body, { status: 206, headers: { ...base, 'Content-Length': String(length), 'Content-Range': `bytes ${offset}-${offset + length - 1}/${object.size}` } })
    }
    const answer = { ...base, 'Content-Length': String(object.size) }
    if (head) return new Response(null, { headers: answer })
    if (!cache()) return new Response(object.body, { headers: answer })
    const [mine, theirs] = object.body.tee()
    ctx?.waitUntil?.(cache().put(key, new Response(theirs, { headers: { ...answer, 'Cache-Control': 'public, max-age=2592000' } })).catch((err) => console.error('blog: keep', name, err)))
    return new Response(mine, { headers: answer })
  }

  return {
    shell: loadShell,
    /** What this instance knows is out of date: it just changed it. */
    changed() { seen = null },
    fileAnswer,

    /**
     * The answer for a public address under /blog/, or null when it is nothing of the store's.
     * @returns {Promise<{ page: { body: string, type: string, etag: string } } | { file: { sha: string, name: string } } | { redirect: string } | null>}
     */
    async find(request: { url: string | URL }, store, env, ctx: { waitUntil: (arg0: Promise<void>) => void }): Promise<{ page: { body: string; type: string; etag: string } } | { file: { sha: string; name: string } } | { redirect: string } | null> {
      const { pathname, origin } = new URL(request.url)
      const [, slug, rest] = /^\/blog\/([a-z0-9-]+)\/(.+)$/.exec(pathname) ?? []
      const at = await version(store, origin, ctx)
      const built = await loadShell(env, origin)
      const key = new Request(new URL(`/blog/-/page/${built.build}/${at}${pathname}`, origin))
      if (!(blog?.version === at)) {
        const kept = await cache()?.match(key)
        if (kept) return { page: { body: await kept.text(), type: kept.headers.get('Content-Type'), etag: kept.headers.get('ETag') } }
      }
      const { site, files } = await current(store, env, origin, ctx)
      const made = site.get(pathname)
      if (made) {
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(made.body)))
        const page = { ...made, etag: `"${Array.from(digest.subarray(0, 12), (b) => b.toString(16).padStart(2, '0')).join('')}"` }
        const put = cache()?.put(key, new Response(page.body, { headers: { 'Content-Type': page.type, ETag: page.etag, 'Cache-Control': KEPT_FOR } }))
        if (put) ctx?.waitUntil?.(put)
        return { page }
      }
      if (rest) {
        let name: string
        try { name = decodeURIComponent(rest) } catch { return null }
        const list = files.get(slug)
        if (list && Object.hasOwn(list, name)) return { file: { sha: list[name], name } }
      }
      if (!pathname.endsWith('/') && site.get(`${pathname}/`)) return { redirect: `${pathname}/` }
      return null
    },
  }
}
