// The zahynailo.dev Worker (`zahynailo`).
// Static files, `/` and `/lite/` are served directly by Cloudflare Static Assets (zero Worker invocations).
// The build holds no post and no page of the blog, so every other address under /blog/ comes through here: the public pages and the posts' files from the post
// store (blog-pages.ts), and the editor (`/blog/drafts/*`, `/blog/edit/*`, `/blog/api/*`) behind Cloudflare Zero Trust
// Access (`verifyAccessJwt`, fail-closed).
// A request no file matches runs here too, for a 404 no browser keeps (not-found.ts).
//
// Posts live in D1 and R2 (blog-store.ts). Saving, publishing and reading need no GitHub and no deploy; GitHub gets a
// copy of what is published afterwards (blog-backup.ts).
//
// Two may sign in. The owner does everything. An agent, with a service token of Access, reads and writes working copies:
// it can never change what readers see, or put a script where the owner's editor would run it.
import { hasUnsafePath, parseCookies, verifyAccessJwt } from './access.ts'
import { createBackup } from './blog-backup.ts'
import type { BlogEnv, EdgeCache, Fetch, RunContext } from './bindings.ts'
import { createBlogPages, type Compose } from './blog-pages.ts'
import { createBlogStore, fitsRender, renderedPost, type ListedRow, type PostFront, type RenderedPage, type SentPage } from './blog-store.ts'
import { orNotFoundPage } from './not-found.ts'
import siteWorker, { SECURITY_HEADERS } from '../site/src/worker.mjs'
import siteConfig from '../site/site.config.mjs'
import { ASSET_TYPES, extensionOf, FILE_MAX_BYTES, isPostFile } from '../site/lib/editor/files.ts'
import {
  countWords,
  isValidSlug,
  newDraftTemplate,
  parseFrontMatter,
  renderEditorBody,
  setDraftFlag,
  slugify,
  validatePostSource,
  type PostFields,
} from '../site/lib/editor/markdown.ts'
import {
  DRAFTS_CLIENT_JS,
  EDITOR_CLIENT_JS,
  editorSecurityHeaders,
  renderDraftsPage,
  renderEditorPage,
} from '../site/lib/editor/ui.ts'

/** The site's own Worker (services/site/src/worker.mjs), which is JavaScript still. */
interface PublicWorker { fetch(request: Request, env: BlogEnv, ctx?: RunContext): Promise<Response> }
/** A JSON body the editor or an agent sends: each field is asked what it is where it is used. */
interface SentBody extends SentPage { title?: unknown; slug?: unknown; tags?: unknown; source?: unknown; revision?: unknown }

function isEditorRoute(pathname: string) {
  return (
    pathname === '/blog/drafts' ||
    pathname.startsWith('/blog/drafts/') ||
    pathname === '/blog/edit' ||
    pathname.startsWith('/blog/edit/') ||
    pathname.startsWith('/blog/api/')
  )
}

function jsonAnswer(status: number, body: object, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...editorSecurityHeaders('application/json; charset=utf-8'), ...extraHeaders },
  })
}

function htmlAnswer(status: number, body: string, extraHeaders: Record<string, string> = {}) {
  return new Response(body, {
    status,
    headers: { ...editorSecurityHeaders('text/html; charset=utf-8'), ...extraHeaders },
  })
}

function jsAnswer(body: string) {
  return new Response(body, {
    status: 200,
    headers: editorSecurityHeaders('text/javascript; charset=utf-8'),
  })
}

/** A write from the owner's browser must come from the editor's own page. An agent has no browser, so only says it means to write. */
function mayWrite(request: Request, url: URL, role: 'owner' | 'agent') {
  if (request.headers.get('X-VW-Blog-Editor') !== '1') return false
  if (role === 'agent') return true
  const fetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = request.headers.get('Origin')
  return Boolean(origin) && origin!.toLowerCase() === url.origin.toLowerCase()
}

const publicUrl = (slug: string) => `${siteConfig.origin.replace(/\/+$/, '')}/blog/${encodeURIComponent(slug)}/`

/** A post as the dashboard and the CLI list it. `renderer` names what the site renders posts with now. */
function listed(row: ListedRow, renderer?: string) {
  const parsed = parseFrontMatter(row.source), data = parsed.data || {}
  return {
    slug: row.slug,
    title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : row.slug,
    date: typeof data.date === 'string' ? data.date : '',
    summary: typeof data.summary === 'string' ? data.summary : '',
    tags: Array.isArray(data.tags) ? data.tags : [],
    draft: !row.live,
    edited: Boolean(row.live) && row.live !== row.head,
    // the site renders posts differently now than when this one was published
    stale: Boolean(row.live) && Boolean(renderer) && row.renderer !== renderer,
    live: row.live,
    sha: row.head,
    savedAt: row.at,
    words: countWords(parsed.body),
  }
}

const CHANGED = { error: 'This post was saved or published somewhere else since you opened it.' }

export interface ZahynailoOptions {
  fetchImpl?: Fetch | null; /** Seconds since 1970. */ nowSec?: () => number
  /** The site's page composer and where its half of the pages is (zahynailo-entry.ts). */ compose?: Compose | null; shellPath?: string
  cache?: () => EdgeCache | null | undefined
}

export function createZahynailoWorker({ fetchImpl = null, nowSec = () => Math.floor(Date.now() / 1000), compose = null, shellPath = '/blog/vendor/shell.json', cache }: ZahynailoOptions = {}) {
  const fetcher: Fetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args)
  const now = () => nowSec() * 1000
  const pages = createBlogPages({ compose, shellPath, now, ...(cache ? { cache } : {}) })
  const backup = createBackup({ fetcher })
  // The editor asks for both before it comes here. Without them the public pages' first read throws, and is answered 503.
  const storeOf = (env: BlogEnv) => createBlogStore({ db: env.BLOG_DB!, media: env.BLOG_MEDIA!, now })

  /** The public site: the build's own files, and the blog from the store. */
  async function publicSite(request: Request, env: BlogEnv, ctx: RunContext | undefined): Promise<Response> {
    const { pathname, search } = new URL(request.url)
    const inBlog = (request.method === 'GET' || request.method === 'HEAD') && pathname.startsWith('/blog/')
    if (inBlog) {
      try {
        const store = storeOf(env)
        const found = await pages.find(request, store, env, ctx)
        if (found?.redirect) return new Response(null, { status: 307, headers: { ...SECURITY_HEADERS, Location: found.redirect + search } })
        if (found?.page) {
          const { body, type, etag } = found.page
          const headers = { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'public, max-age=0, must-revalidate', ETag: etag }
          const known = (request.headers.get('If-None-Match') || '').split(',').map((t: string) => t.trim().replace(/^W\//, ''))
          if (known.includes(etag)) return new Response(null, { status: 304, headers })
          return new Response(request.method === 'HEAD' ? null : body, { headers })
        }
        if (found?.file) {
          // the address can hold another picture tomorrow, so only for a few minutes in a browser
          const answer = await pages.fileAnswer(request, store, found.file, ctx, { ...SECURITY_HEADERS, 'Cache-Control': 'public, max-age=300' })
          if (answer) return answer
          console.error('blog: a published file is not in R2', pathname, found.file.sha)
        }
      } catch (err) {
        console.error('blog', pathname, err)
        return new Response('The blog cannot be read right now. Try again in a minute.\n', { status: 503, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30', 'Cache-Control': 'no-store' } })
      }
    }
    if (siteConfig.negotiateMarkdown) return (siteWorker as PublicWorker).fetch(request, env, ctx)
    return orNotFoundPage(await env.ASSETS.fetch(request), request, env)
  }

  return {
    /** The hourly run (cloudflare.config.ts): copies GitHub missed. */
    async scheduled(_event: unknown, env: BlogEnv): Promise<void> {
      await backup.run(storeOf(env), env)
    },

    async fetch(request: Request, env: BlogEnv, ctx?: RunContext): Promise<Response> {
      const url = new URL(request.url)
      const pathname = url.pathname
      if (!isEditorRoute(pathname)) return publicSite(request, env, ctx)
      if (hasUnsafePath(pathname)) return jsonAnswer(400, { error: 'Invalid request path' })

      // Authenticate EVERY editor page, script, asset, and API request with Cloudflare Access.
      const token = request.headers.get('Cf-Access-Jwt-Assertion') || parseCookies(request.headers.get('Cookie')).CF_Authorization || ''
      const verified = await verifyAccessJwt(token, env, { fetchImpl: fetcher, nowSec: nowSec(), allowServiceToken: true })
      if (!verified.ok) {
        const status = verified.reason === 'unauthorized-principal' ? 403 : 401
        if (pathname.startsWith('/blog/api/')) return jsonAnswer(status, { error: 'Cloudflare Access authentication required', reason: verified.reason })
        return htmlAnswer(
          status,
          `<!doctype html><meta charset="utf-8"><title>Owner sign-in required</title><body style="font:16px/1.6 system-ui;max-width:34rem;margin:4rem auto;padding:0 1rem"><h1>Owner sign-in required</h1><p>This blog drafts area is restricted to the site owner via Cloudflare Access (${verified.reason}).</p><p><a href="/blog/">Return to the public blog</a></p></body>`,
        )
      }
      const role = verified.kind === 'user' ? 'owner' : 'agent'

      const method = request.method.toUpperCase()
      const reads = method === 'GET' || method === 'HEAD'

      if (reads && (pathname === '/blog/drafts' || pathname === '/blog/edit')) return new Response(null, { status: 307, headers: { Location: '/blog/drafts/', 'Cache-Control': 'no-store' } })
      if (reads && /^\/blog\/edit\/[a-z0-9-]+$/.test(pathname)) return new Response(null, { status: 307, headers: { Location: `${pathname}/`, 'Cache-Control': 'no-store' } })

      // Client JS bundles (served with script-src 'self', zero unsafe-inline)
      if (reads && pathname === '/blog/drafts/client.js') return jsAnswer(DRAFTS_CLIENT_JS)
      if (reads && pathname === '/blog/edit/client.js') return jsAnswer(EDITOR_CLIENT_JS)

      if (!reads && !mayWrite(request, url, role)) return jsonAnswer(403, { error: 'Cross-origin write refused' })

      // Stateless Markdown -> editor HTML preview conversion
      const previewMatch = /^\/blog\/api\/preview-blocks\/([a-z0-9-]+)$/.exec(pathname)
      if (method === 'POST' && previewMatch) {
        const slug = previewMatch[1]
        if (!isValidSlug(slug)) return jsonAnswer(400, { error: 'Invalid slug' })
        const source = await request.text()
        const parsed = parseFrontMatter(source)
        const data = parsed.data || {}
        const { html: bodyHtml, scripts } = renderEditorBody(parsed.body, {
          assetBase: `/blog/api/asset/${encodeURIComponent(slug)}/`,
        })
        return jsonAnswer(200, {
          title: data.title || '',
          date: data.date || '',
          summary: data.summary || '',
          tags: Array.isArray(data.tags) ? data.tags : [],
          draft: data.draft !== false,
          html: bodyHtml,
          scripts,
        })
      }

      if (!env.BLOG_DB || !env.BLOG_MEDIA) {
        const error = 'The post store is not connected to this Worker (BLOG_DB and BLOG_MEDIA).'
        return pathname.startsWith('/blog/api/') ? jsonAnswer(503, { error }) : htmlAnswer(503, renderDraftsPage({ mode: 'store', posts: [], error }))
      }
      const store = storeOf(env)
      const copyLater = () => { const run = backup.run(store, env); ctx?.waitUntil?.(run) }
      const json = async () => { try { return await request.json() as SentBody | null } catch { return null } }

      try {
        // Drafts dashboard
        if (reads && pathname === '/blog/drafts/') {
          const [rows, shell, copies] = await Promise.all([store.list(), pages.shell(env, url.origin), store.backupState()])
          return htmlAnswer(200, renderDraftsPage({ mode: 'store', posts: sorted(rows.map((r) => listed(r, shell.renderer))), copies }))
        }

        // Editor page: /blog/edit/<slug>/
        const editMatch = /^\/blog\/edit\/([a-z0-9-]+)\/$/.exec(pathname)
        if (reads && editMatch) {
          const slug = editMatch[1]
          const post = isValidSlug(slug) && (await store.get(slug))
          if (!post) return htmlAnswer(404, 'Draft not found')
          return htmlAnswer(200, renderEditorPage({
            mode: 'store', slug, source: post.source, sha: post.head,
            draft: !post.live, edited: Boolean(post.live) && post.live !== post.head,
            publishedUrl: publicUrl(slug),
          }))
        }

        // API: list or create posts
        if (pathname === '/blog/api/posts') {
          if (reads) return jsonAnswer(200, { role, posts: sorted((await store.list()).map((r) => listed(r))) })
          if (method !== 'POST') return jsonAnswer(405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
          const body = await json()
          if (!body) return jsonAnswer(400, { error: 'Body must be JSON' })
          const title = String(body.title ?? '').trim()
          const slug = slugify((body.slug || title) as string /* which it makes of anything */)
          const tags = Array.isArray(body.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean) : ['voxelwright']
          if (!title || !isValidSlug(slug) || (await pages.shell(env, url.origin)).reserved.includes(slug)) return jsonAnswer(422, { error: 'Title and valid lowercase slug are required, and the slug must not be a page of the site' })
          const source = newDraftTemplate({ title, date: new Date(now()).toISOString().slice(0, 10), tags })
          const sha = await store.create(slug, { source, author: role })
          if (!sha) return jsonAnswer(409, { error: `A post named "${slug}" already exists.` })
          return jsonAnswer(201, { slug, sha, source })
        }

        // API: a working copy's files, or an older revision's with ?revision=
        const assetMatch = /^\/blog\/api\/asset\/([a-z0-9-]+)\/(.+)$/.exec(pathname)
        if (assetMatch) {
          const slug = assetMatch[1]
          let name: string
          try { name = decodeURIComponent(assetMatch[2]) } catch { name = '' }
          if (!isValidSlug(slug) || !isPostFile(name)) return jsonAnswer(400, { error: 'Invalid file name, or a kind of file a post cannot have' })
          if (reads) {
            const revision = url.searchParams.get('revision')
            const held = revision ? await store.revision(slug, revision) : await store.get(slug)
            const sha = held && Object.hasOwn(held.files, name) ? held.files[name] : null
            const type = ASSET_TYPES[extensionOf(name)]
            const answer = sha && (await pages.fileAnswer(request, store, { sha, name }, ctx, { ...editorSecurityHeaders(type), 'Cache-Control': 'private, no-cache' }))
            return answer || jsonAnswer(404, { error: 'File not found' })
          }
          if (role === 'agent' && extensionOf(name) === '.js') return jsonAnswer(403, { error: 'A script runs with the owner signed in, so only the owner can add one: ask them to, with Files in the editor.' })
          if (method === 'DELETE') return (await store.removeFile(slug, name)) ? jsonAnswer(200, { ok: true }) : jsonAnswer(404, { error: 'Post not found' })
          if (method !== 'PUT') return jsonAnswer(405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT, DELETE' })
          const sha = (request.headers.get('X-Content-SHA256') || '').toLowerCase(), size = Number(request.headers.get('Content-Length'))
          if (!/^[0-9a-f]{64}$/.test(sha)) return jsonAnswer(400, { error: 'X-Content-SHA256 must be the SHA-256 of the file' })
          if (!(size > 0 && size <= FILE_MAX_BYTES)) return jsonAnswer(413, { error: `A file must hold 1 byte to ${FILE_MAX_BYTES / 1024 / 1024} MB` })
          if (!(await store.get(slug))) return jsonAnswer(404, { error: 'Post not found' })
          await store.putFile(slug, name, { sha, body: request.body! /* its size was asked above */, type: ASSET_TYPES[extensionOf(name)] })
          return jsonAnswer(200, { name, sha })
        }

        const match = /^\/blog\/api\/post\/([a-z0-9-]+)(?:\/(publish|unpublish|discard|restore|rollback|rendered|history|files|revision))?(?:\/(rev-[0-9a-f-]{36}))?$/.exec(pathname)
        if (!match || !isValidSlug(match[1])) return jsonAnswer(404, { error: 'Not found' })
        const [, slug, action, id] = match
        const from = String(request.headers.get('If-Match') || '').trim()

        if (reads) {
          if (action === 'history') return jsonAnswer(200, { revisions: await store.history(slug) })
          if (action === 'revision' && id) {
            const revision = await store.revision(slug, id)
            return revision ? jsonAnswer(200, revision) : jsonAnswer(404, { error: 'Revision not found' })
          }
          const post = await store.get(slug)
          if (!post) return jsonAnswer(404, { error: 'Post not found' })
          if (action === 'files') return jsonAnswer(200, { files: Object.keys(post.files) })
          if (action) return jsonAnswer(405, { error: 'Method not allowed' })
          return jsonAnswer(200, { slug, source: post.source, sha: post.head, live: post.live, files: post.files })
        }

        // Everything readers can see, and what is thrown away, is the owner's.
        if (role !== 'owner' && !(method === 'PUT' && !action)) return jsonAnswer(403, { error: 'An agent writes drafts. Publishing and restoring are the owner\'s.' })
        if (!from) return jsonAnswer(428, { error: 'If-Match must name the revision you opened' })

        if (method === 'PUT' && !action) {
          const post = await store.get(slug)
          if (!post) return jsonAnswer(404, { error: 'Post not found' })
          // `draft:` says what readers see, which saving never changes
          const next = setDraftFlag(await request.text(), !post.live)
          const checked = next.ok ? validatePostSource(next.source) : next
          if (!checked.ok) return jsonAnswer(422, { errors: checked.errors, error: checked.errors.join('; ') })
          const sha = await store.save(slug, { from, source: next.source! /* it passed the check above */, author: role })
          return sha ? jsonAnswer(200, { slug, sha, edited: Boolean(post.live) }) : jsonAnswer(409, CHANGED)
        }
        if (method !== 'POST' || !action) return jsonAnswer(405, { error: 'Method not allowed' })
        const body = await json()
        if (!body) return jsonAnswer(400, { error: 'Body must be JSON' })

        if (action === 'publish' || action === 'unpublish') {
          const hide = action === 'unpublish'
          const updated = setDraftFlag(typeof body.source === 'string' ? body.source : '', hide)
          if (!updated.ok) return jsonAnswer(422, { errors: updated.errors, error: updated.errors.join('; ') })
          const { source } = updated
          let sha: string | null
          if (hide) sha = await store.unpublish(slug, { from, source, author: role })
          else {
            const { page, post, error } = readable(updated, body)
            if (error) return jsonAnswer(422, { error })
            sha = await store.publish(slug, { from, source, author: role, post, page })
          }
          if (!sha) return jsonAnswer(409, CHANGED)
          pages.changed()
          copyLater()
          return jsonAnswer(200, { ok: true, slug, sha, draft: hide, source, live: true, url: publicUrl(slug) })
        }

        // A live post rendered again after the site's renderer changed; its words are the ones it was published with.
        if (action === 'rendered') {
          const revision = await store.revision(slug, from)
          const { page, post, error }: Readable = revision ? readable({ data: parseFrontMatter(revision.source).data as PostFields /* checked when it was published */, source: revision.source }, body) : { error: 'Revision not found' }
          if (error) return jsonAnswer(422, { error })
          if (!(await store.rerender(slug, { revision: from, post, page }))) return jsonAnswer(409, CHANGED)
          pages.changed()
          return jsonAnswer(200, { ok: true })
        }

        const post = await store.get(slug)
        if (!post) return jsonAnswer(404, { error: 'Post not found' })
        const wanted = action === 'discard' ? post.live : body.revision as string | null | undefined // String() makes one of whatever was sent
        const revision = wanted && (await store.revision(slug, String(wanted)))
        if (!revision) return jsonAnswer(404, { error: 'Revision not found' })
        if (action === 'rollback') {
          if (!revision.renderer) return jsonAnswer(422, { error: 'This version was never published. Restore it, then publish it.' })
          const sha = await store.rollback(slug, { from, revision, author: role })
          if (!sha) return jsonAnswer(409, CHANGED)
          pages.changed()
          copyLater()
          return jsonAnswer(200, { ok: true, sha })
        }
        if (action === 'restore' || action === 'discard') {
          const next = setDraftFlag(revision.source, !post.live)
          if (!next.ok) return jsonAnswer(422, { error: next.errors.join('; ') })
          const sha = action === 'discard' ? await store.discard(slug, { from, live: post.live }) : await store.restore(slug, { from, revision, source: next.source, author: role })
          return sha ? jsonAnswer(200, { ok: true, sha }) : jsonAnswer(409, CHANGED)
        }
        return jsonAnswer(404, { error: 'Not found' })
      } catch (err) {
        console.error('blog editor', pathname, err)
        const msg = err instanceof Error ? err.message : 'Unexpected server error'
        if (pathname.startsWith('/blog/api/')) return jsonAnswer(502, { error: msg })
        return htmlAnswer(502, renderDraftsPage({ mode: 'store', posts: [], error: msg }))
      }
    },
  }
}

const sorted = (posts: ReturnType<typeof listed>[]) => posts.sort((a, b) => (a.date === b.date ? a.slug.localeCompare(b.slug) : b.date.localeCompare(a.date)))

type Readable =
  | { page: RenderedPage; post: PostFront; error?: undefined }
  | { error: 'Revision not found' | 'The editor sent no rendered post. Reload the page and try again.' | 'The post is too large: its text and code must stay under 1.8 MB once rendered.'; page?: undefined; post?: undefined }

/** The front matter and rendered body a publish carries, or what is wrong with it. */
function readable({ data, source }: { data: PostFields; source: string }, body: SentPage): Readable {
  const page = renderedPost(body)
  if (!page) return { error: 'The editor sent no rendered post. Reload the page and try again.' }
  const { title, date, summary, tags = [] } = data
  const post = { title, date, summary, tags, hero: page.hero, body: parseFrontMatter(source).body }
  if (!fitsRender(page, post)) return { error: 'The post is too large: its text and code must stay under 1.8 MB once rendered.' }
  return { page, post }
}
