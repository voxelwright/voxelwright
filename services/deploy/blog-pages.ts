// What readers get at /blog/: pages composed from the post store and kept at Cloudflare's edge.
//
// Every change readers can see raises one number in the store (blog-store.ts `site.version`), and a page is kept
// under that number and the running build's name. Publishing therefore drops every old page everywhere at once, with
// no purge and no token that could make one; old copies are never asked for again and age out.
//
// If D1 does not answer, the last number read here or at this edge location within ten minutes still finds the
// pages that were kept. Without one the answer is 503: a page that might show an unpublished post is not guessed at.
import { ASSET_TYPES, extensionOf } from '../site/lib/editor/files.ts'
import type { composeBlog, Shell } from '../site/generator/store.ts'
import type { Assets, EdgeCache, RunContext } from './bindings.ts'
import type { BlogStore, PostFiles } from './blog-store.ts'

/** Makes the blog's pages of the build's half and the posts: services/site/generator/store.ts `composeBlog`. */
export type Compose = typeof composeBlog
/** One stored file under the name its post gives it. */
export interface PostFile { sha: string; name: string }
/** What an address under /blog/ is: a page, a post's file or another address. */
export type Found =
  | { page: { body: string; type: string; etag: string }; file?: undefined; redirect?: undefined }
  | { file: PostFile; page?: undefined; redirect?: undefined }
  | { redirect: string; page?: undefined; file?: undefined }
/** The store's version as this instance last knew it. Times are in milliseconds. */
interface SeenVersion { /** When it was read or trusted again. */ at: number; version: number | null; /** When the edge was last given it. */ kept: number }
type AssetsEnv = { ASSETS: Assets }

/** How long one Worker instance trusts the number it read: a publish shows everywhere within this. */
export const VERSION_TTL_MS = 5000
const KEPT_FOR = 'public, max-age=604800'

export interface BlogPagesOptions {
  /** Without it no page can be made: tests of the other addresses give none. */ compose: Compose | null
  /** Where the build left its half (`SHELL_FILE` under the base). */ shellPath: string
  /** Milliseconds since 1970. */ now?: () => number
  cache?: () => EdgeCache | null | undefined
}

export function createBlogPages({ compose, shellPath, now = Date.now, cache = () => (globalThis as typeof globalThis & { caches?: { default?: EdgeCache } }).caches?.default }: BlogPagesOptions) {
  let shell: Shell | null = null
  let seen: SeenVersion | null = null
  let blog: { version: number; site: ReturnType<Compose>; files: Map<string, PostFiles> } | null = null

  async function loadShell(env: AssetsEnv, origin: string): Promise<Shell> {
    if (shell) return shell
    const res = await env.ASSETS.fetch(new Request(new URL(shellPath, origin)))
    if (!res.ok) throw new Error(`the build has no ${shellPath} (${res.status})`)
    return (shell = await res.json() as Shell /* the build's own file */)
  }

  const versionKey = (origin: string) => new Request(new URL('/blog/-/version', origin))
  async function version(store: BlogStore, origin: string, ctx: RunContext | undefined): Promise<number | null> {
    if (seen && now() - seen.at < VERSION_TTL_MS) return seen.version
    try {
      const read = await store.version()
      if (seen?.version !== read || now() - seen.kept > 60_000) {
        const put = cache()?.put(versionKey(origin), new Response(JSON.stringify(read), { headers: { 'Cache-Control': 'public, max-age=600' } }))
        if (put) ctx?.waitUntil?.(put)
        seen = { kept: now() } as SeenVersion // the next statement gives it the rest
      }
      seen = { ...seen, at: now(), version: read }
    } catch (err) {
      console.error('blog: version', err)
      const kept = seen ?? (await cache()?.match(versionKey(origin)).then(async (r) => (r ? { version: await r.json() as number | null /* what was put there above */, kept: now() } : null)))
      if (!kept) throw err
      seen = { ...kept, at: now() }
    }
    return seen.version
  }

  async function current(store: BlogStore, env: AssetsEnv, origin: string, ctx: RunContext | undefined) {
    const at = await version(store, origin, ctx)
    if (at === null) throw new Error('the post store is empty')
    if (blog?.version !== at) {
      const built = await loadShell(env, origin), posts = await store.published()
      blog = { version: at, site: compose!(built, posts) /* zahynailo-entry.ts gives it */, files: new Map(posts.map((p) => [p.slug, p.files])) }
    }
    return blog
  }

  /** A stored file, whole or the range asked for. Its bytes never change under one SHA, so the edge keeps it. */
  async function fileAnswer(request: Request, store: BlogStore, { sha, name }: PostFile, ctx: RunContext | undefined, headers: Record<string, string>): Promise<Response | null> {
    const type = ASSET_TYPES[extensionOf(name)] ?? 'application/octet-stream'
    const base = { ...headers, 'Content-Type': type, ETag: `"${sha}"`, 'Accept-Ranges': 'bytes' }
    if ((request.headers.get('If-None-Match') ?? '').includes(sha)) return new Response(null, { status: 304, headers: base })
    const head = request.method === 'HEAD'
    const key = new Request(new URL(`/blog/-/media/${sha}${extensionOf(name)}`, request.url), request.headers.has('Range') ? { headers: { Range: request.headers.get('Range')! } } : undefined)
    const kept = await cache()?.match(key)
    if (kept) {
      // The copy kept below has its length, and the part of it Cloudflare answers a Range with has both.
      const answer: Record<string, string> = { ...base, 'Content-Length': kept.headers.get('Content-Length')! }
      if (kept.status === 206) answer['Content-Range'] = kept.headers.get('Content-Range')!
      return new Response(head ? null : kept.body, { status: kept.status, headers: answer })
    }
    const range = !head && /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('Range') ?? '')
    const ranged = range && (range[1] || range[2])
    let object: Awaited<ReturnType<BlogStore['file']>>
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
    ctx?.waitUntil?.(cache()!.put(key, new Response(theirs, { headers: { ...answer, 'Cache-Control': 'public, max-age=2592000' } })).catch((err: unknown) => console.error('blog: keep', name, err)))
    return new Response(mine, { headers: answer })
  }

  return {
    shell: loadShell,
    /** What this instance knows is out of date: it just changed it. */
    changed() { seen = null },
    fileAnswer,

    /**
     * The answer for a public address under /blog/, or null when it is nothing of the store's.
     */
    async find(request: Request, store: BlogStore, env: AssetsEnv, ctx: RunContext | undefined): Promise<Found | null> {
      const { pathname, origin } = new URL(request.url)
      const [, slug, rest] = /^\/blog\/([a-z0-9-]+)\/(.+)$/.exec(pathname) ?? []
      const at = await version(store, origin, ctx)
      const built = await loadShell(env, origin)
      const key = new Request(new URL(`/blog/-/page/${built.build}/${at}${pathname}`, origin))
      if (!(blog?.version === at)) {
        const kept = await cache()?.match(key)
        if (kept) return { page: { body: await kept.text(), type: kept.headers.get('Content-Type')!, etag: kept.headers.get('ETag')! /* both were put with it, below */ } }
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
