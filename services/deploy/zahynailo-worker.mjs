// The zahynailo.dev Worker (`zahynailo`).
// Public routes (`/`, `/lite/`, `/blog/`, `/blog/<published>/`, `/blog/feed.xml`, static assets)
// are served directly by Cloudflare Static Assets (zero Worker invocations) unless `negotiateMarkdown`
// is enabled in site.config.mjs. A request no file matches runs here too, for a 404 no browser keeps (not-found.mjs).
//
// Owner-only blog editor routes (`/blog/drafts/*`, `/blog/edit/*`, `/blog/api/*`) run here behind
// Cloudflare Zero Trust Access (`verifyAccessJwt`, fail-closed) and read/write posts directly in
// GitHub (`services/site/posts/<slug>/index.md`), dispatching `deploy.yml` (`target: site`) on publish.
import { hasUnsafePath, parseCookies, verifyAccessJwt } from './access.mjs'
import { orNotFoundPage } from './not-found.mjs'
import siteWorker from '../site/src/worker.mjs'
import siteConfig from '../site/site.config.mjs'
import {
  countWords,
  isValidSlug,
  newDraftTemplate,
  parseFrontMatter,
  renderEditorBody,
  setDraftFlag,
  slugify,
  validatePostSource,
} from '../site/lib/editor/markdown.mjs'
import {
  DRAFTS_CLIENT_JS,
  EDITOR_CLIENT_JS,
  editorSecurityHeaders,
  renderDraftsPage,
  renderEditorPage,
} from '../site/lib/editor/ui.mjs'

export const BLOG_EDITOR_ROUTES = [
  '/blog/drafts',
  '/blog/drafts/*',
  '/blog/edit',
  '/blog/edit/*',
  '/blog/api/*',
]

const ASSET_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

const GITHUB_API = 'https://api.github.com'
const te = new TextEncoder()
const td = new TextDecoder()

function isEditorRoute(pathname) {
  return (
    pathname === '/blog/drafts' ||
    pathname.startsWith('/blog/drafts/') ||
    pathname === '/blog/edit' ||
    pathname.startsWith('/blog/edit/') ||
    pathname.startsWith('/blog/api/')
  )
}

function jsonAnswer(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...editorSecurityHeaders('application/json; charset=utf-8'), ...extraHeaders },
  })
}

function htmlAnswer(status, body, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { ...editorSecurityHeaders('text/html; charset=utf-8'), ...extraHeaders },
  })
}

function jsAnswer(body) {
  return new Response(body, {
    status: 200,
    headers: editorSecurityHeaders('text/javascript; charset=utf-8'),
  })
}

function isSameOriginEditorWrite(request, url) {
  const fetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = request.headers.get('Origin')
  if (!origin || origin.toLowerCase() !== url.origin.toLowerCase()) return false
  if (request.headers.get('X-VW-Blog-Editor') !== '1') return false
  return true
}

export function utf8ToBase64(text) {
  const bytes = te.encode(String(text ?? ''))
  let bin = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(bin)
}

export function base64ToUtf8(b64) {
  const clean = String(b64 ?? '').replace(/\s+/g, '')
  const bin = atob(clean)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return td.decode(bytes)
}

function githubConfig(env) {
  const token = String(env?.GITHUB_TOKEN || '').trim()
  const repo = String(env?.GITHUB_REPO || 'voxelwright/voxelwright').trim()
  const branch = String(env?.GITHUB_BRANCH || 'main').trim()
  const prefix = String(env?.GITHUB_POSTS_PREFIX || 'services/site/posts').trim().replace(/^\/+|\/+$/g, '')
  const workflow = String(env?.GITHUB_DEPLOY_WORKFLOW || 'deploy.yml').trim()
  return { token, repo, branch, prefix, workflow }
}

function ghHeaders(token, accept = 'application/vnd.github+json') {
  return {
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'User-Agent': 'zahynailo-blog-editor (https://zahynailo.dev)',
    'X-GitHub-Api-Version': '2022-11-28',
  }
}

async function ghJson(fetcher, url, { token, method = 'GET', body } = {}) {
  const headers = ghHeaders(token)
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8'
  const res = await fetcher(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { message: text.slice(0, 200) }
  }
  return { ok: res.ok, status: res.status, data }
}

async function listGithubPosts(fetcher, cfg) {
  const dirUrl = `${GITHUB_API}/repos/${cfg.repo}/contents/${cfg.prefix}?ref=${encodeURIComponent(cfg.branch)}`
  const dirRes = await ghJson(fetcher, dirUrl, { token: cfg.token })
  if (!dirRes.ok) {
    throw new Error(`GitHub directory read failed (${dirRes.status}): ${dirRes.data?.message || 'unknown error'}`)
  }
  const slugs = (Array.isArray(dirRes.data) ? dirRes.data : [])
    .filter((entry) => entry?.type === 'dir' && isValidSlug(entry.name))
    .map((entry) => entry.name)

  const loaded = await Promise.all(
    slugs.map(async (slug) => {
      const fileUrl = `${GITHUB_API}/repos/${cfg.repo}/contents/${cfg.prefix}/${slug}/index.md?ref=${encodeURIComponent(cfg.branch)}`
      const res = await ghJson(fetcher, fileUrl, { token: cfg.token })
      if (!res.ok || !res.data?.content) return null
      const source = base64ToUtf8(res.data.content)
      const parsed = parseFrontMatter(source)
      const data = parsed.data || {}
      return {
        slug,
        title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : slug,
        date: typeof data.date === 'string' ? data.date : '',
        summary: typeof data.summary === 'string' ? data.summary : '',
        tags: Array.isArray(data.tags) ? data.tags : [],
        draft: data.draft !== false,
        sha: String(res.data.sha || ''),
        words: countWords(parsed.body),
      }
    }),
  )
  return loaded
    .filter(Boolean)
    .sort((a, b) => (a.date === b.date ? a.slug.localeCompare(b.slug) : b.date.localeCompare(a.date)))
}

async function getGithubPost(fetcher, cfg, slug) {
  const fileUrl = `${GITHUB_API}/repos/${cfg.repo}/contents/${cfg.prefix}/${slug}/index.md?ref=${encodeURIComponent(cfg.branch)}`
  const res = await ghJson(fetcher, fileUrl, { token: cfg.token })
  if (res.status === 404) return null
  if (!res.ok || !res.data?.content) {
    throw new Error(`GitHub post read failed (${res.status}): ${res.data?.message || 'unknown error'}`)
  }
  return {
    slug,
    source: base64ToUtf8(res.data.content),
    sha: String(res.data.sha || ''),
  }
}

async function putGithubPost(fetcher, cfg, slug, source, { sha = '', message }) {
  const fileUrl = `${GITHUB_API}/repos/${cfg.repo}/contents/${cfg.prefix}/${slug}/index.md`
  const payload = {
    message,
    content: utf8ToBase64(source),
    branch: cfg.branch,
    ...(sha ? { sha } : {}),
  }
  const res = await ghJson(fetcher, fileUrl, { token: cfg.token, method: 'PUT', body: payload })
  const ghMsg = String(res.data?.message || '')
  const isShaConflict =
    (res.status === 409 && /does not match|sha|conflict|reference/i.test(ghMsg)) ||
    (res.status === 422 && /does not match|already exists/i.test(ghMsg))
  if (isShaConflict) {
    return { ok: false, status: 409, error: 'Post changed in GitHub since you opened it.' }
  }
  if (!res.ok) {
    return { ok: false, status: res.status >= 500 ? 502 : res.status, error: ghMsg || `GitHub write failed (${res.status})` }
  }
  return {
    ok: true,
    sha: String(res.data?.content?.sha || ''),
    commitSha: String(res.data?.commit?.sha || ''),
  }
}

async function dispatchSiteDeploy(fetcher, cfg) {
  const url = `${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${encodeURIComponent(cfg.workflow)}/dispatches`
  const res = await ghJson(fetcher, url, {
    token: cfg.token,
    method: 'POST',
    body: { ref: cfg.branch, inputs: { target: 'site' } },
  })
  return { ok: res.ok || res.status === 204, status: res.status, error: res.data?.message || null }
}

async function queryDeployStatus(fetcher, cfg, commitSha) {
  const url = `${GITHUB_API}/repos/${cfg.repo}/actions/workflows/${encodeURIComponent(cfg.workflow)}/runs?branch=${encodeURIComponent(cfg.branch)}&event=workflow_dispatch&per_page=10`
  const res = await ghJson(fetcher, url, { token: cfg.token })
  if (!res.ok) return { status: 'unknown', conclusion: null, htmlUrl: null }
  const runs = Array.isArray(res.data?.workflow_runs) ? res.data.workflow_runs : []
  const match = (commitSha ? runs.find((r) => r.head_sha === commitSha) : null) || runs[0]
  if (!match) return { status: 'queued', conclusion: null, htmlUrl: null }
  return {
    status: match.status || 'queued',
    conclusion: match.conclusion || null,
    htmlUrl: match.html_url || null,
    headSha: match.head_sha || null,
  }
}

export function createZahynailoWorker({ fetchImpl = null, nowSec = () => Math.floor(Date.now() / 1000) } = {}) {
  const fetcher = (...args) => (fetchImpl ?? globalThis.fetch)(...args)

  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url)
      const pathname = url.pathname

      if (!isEditorRoute(pathname)) {
        if (siteConfig.negotiateMarkdown) return siteWorker.fetch(request, env, ctx)
        return orNotFoundPage(await env.ASSETS.fetch(request), request, env)
      }

      if (hasUnsafePath(pathname)) {
        return jsonAnswer(400, { error: 'Invalid request path' })
      }

      // Authenticate EVERY editor page, script, asset, and API request with Cloudflare Access.
      const token =
        request.headers.get('Cf-Access-Jwt-Assertion') ||
        parseCookies(request.headers.get('Cookie')).CF_Authorization ||
        ''
      const verified = await verifyAccessJwt(token, env, { fetchImpl: fetcher, nowSec: nowSec(), allowServiceToken: true })
      if (!verified.ok) {
        const status = verified.reason === 'unauthorized-principal' ? 403 : 401
        if (pathname.startsWith('/blog/api/')) {
          return jsonAnswer(status, { error: 'Cloudflare Access authentication required', reason: verified.reason })
        }
        return htmlAnswer(
          status,
          `<!doctype html><meta charset="utf-8"><title>Owner sign-in required</title><body style="font:16px/1.6 system-ui;max-width:34rem;margin:4rem auto;padding:0 1rem"><h1>Owner sign-in required</h1><p>This blog drafts area is restricted to the site owner via Cloudflare Access (${verified.reason}).</p><p><a href="/blog/">Return to the public blog</a></p></body>`,
        )
      }

      const method = request.method.toUpperCase()

      // Redirect bare paths to trailing slash
      if ((method === 'GET' || method === 'HEAD') && (pathname === '/blog/drafts' || pathname === '/blog/edit')) {
        return new Response(null, { status: 307, headers: { Location: '/blog/drafts/', 'Cache-Control': 'no-store' } })
      }
      if ((method === 'GET' || method === 'HEAD') && /^\/blog\/edit\/[a-z0-9-]+$/.test(pathname)) {
        return new Response(null, { status: 307, headers: { Location: `${pathname}/`, 'Cache-Control': 'no-store' } })
      }

      // Client JS bundles (served with script-src 'self', zero unsafe-inline)
      if ((method === 'GET' || method === 'HEAD') && pathname === '/blog/drafts/client.js') {
        return jsAnswer(DRAFTS_CLIENT_JS)
      }
      if ((method === 'GET' || method === 'HEAD') && pathname === '/blog/edit/client.js') {
        return jsAnswer(EDITOR_CLIENT_JS)
      }

      // Stateless Markdown -> editor HTML preview conversion (needs no GitHub token)
      const previewMatch = /^\/blog\/api\/preview-blocks\/([a-z0-9-]+)$/.exec(pathname)
      if (method === 'POST' && previewMatch) {
        if (!isSameOriginEditorWrite(request, url)) return jsonAnswer(403, { error: 'Cross-origin request refused' })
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

      const cfg = githubConfig(env)
      if (!cfg.token) {
        const msg = 'GITHUB_TOKEN secret is not configured on the zahynailo Worker yet.'
        if (pathname.startsWith('/blog/api/')) return jsonAnswer(503, { error: msg })
        return htmlAnswer(503, renderDraftsPage({ mode: 'github', repoLabel: `${cfg.repo} (${cfg.branch})`, posts: [], error: msg }))
      }

      try {
        // Drafts dashboard
        if ((method === 'GET' || method === 'HEAD') && pathname === '/blog/drafts/') {
          const posts = await listGithubPosts(fetcher, cfg)
          return htmlAnswer(200, renderDraftsPage({ mode: 'github', repoLabel: `${cfg.repo} (${cfg.branch})`, posts }))
        }

        // Editor page: /blog/edit/<slug>/
        const editMatch = /^\/blog\/edit\/([a-z0-9-]+)\/$/.exec(pathname)
        if ((method === 'GET' || method === 'HEAD') && editMatch) {
          const slug = editMatch[1]
          if (!isValidSlug(slug)) return htmlAnswer(400, 'Invalid slug')
          const post = await getGithubPost(fetcher, cfg, slug)
          if (!post) return htmlAnswer(404, 'Draft not found')
          return htmlAnswer(
            200,
            renderEditorPage({
              mode: 'github',
              slug,
              source: post.source,
              sha: post.sha,
              assetBase: `/blog/api/asset/${encodeURIComponent(slug)}/`,
              publishedUrl: `${siteConfig.origin.replace(/\/+$/, '')}/blog/${encodeURIComponent(slug)}/`,
            }),
          )
        }

        // API: list or create posts
        if (pathname === '/blog/api/posts') {
          if (method === 'GET' || method === 'HEAD') {
            const posts = await listGithubPosts(fetcher, cfg)
            return jsonAnswer(200, { mode: 'github', repo: cfg.repo, branch: cfg.branch, posts })
          }
          if (method === 'POST') {
            if (!isSameOriginEditorWrite(request, url)) return jsonAnswer(403, { error: 'Cross-origin write refused' })
            let body
            try {
              body = await request.json()
            } catch {
              return jsonAnswer(400, { error: 'Body must be JSON' })
            }
            const title = String(body?.title ?? '').trim()
            const slug = slugify(body?.slug || title)
            const tags = Array.isArray(body?.tags) ? body.tags.map((t) => String(t).trim()).filter(Boolean) : ['voxelwright']
            if (!title || !isValidSlug(slug)) return jsonAnswer(422, { error: 'Title and valid lowercase slug are required' })
            const existing = await getGithubPost(fetcher, cfg, slug)
            if (existing) return jsonAnswer(409, { error: `A post named "${slug}" already exists.` })
            const today = new Date().toISOString().slice(0, 10)
            const source = newDraftTemplate({ title, date: today, tags })
            const put = await putGithubPost(fetcher, cfg, slug, source, {
              message: `Draft blog post: ${slug} [skip ci]`,
            })
            if (!put.ok) return jsonAnswer(put.status, { error: put.error })
            return jsonAnswer(201, { slug, sha: put.sha, commitSha: put.commitSha })
          }
          return jsonAnswer(405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, POST' })
        }

        // API: draft assets served privately from GitHub raw contents
        const assetMatch = /^\/blog\/api\/asset\/([a-z0-9-]+)\/(.+)$/.exec(pathname)
        if ((method === 'GET' || method === 'HEAD') && assetMatch) {
          const slug = assetMatch[1]
          let rel
          try {
            rel = decodeURIComponent(assetMatch[2])
          } catch {
            return jsonAnswer(400, { error: 'Invalid asset path' })
          }
          if (!isValidSlug(slug) || !rel || rel.includes('..') || rel.includes('\\') || rel.startsWith('/') || rel === 'index.md') {
            return jsonAnswer(400, { error: 'Invalid asset path' })
          }
          const dot = rel.lastIndexOf('.')
          const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : ''
          const type = ASSET_TYPES[ext]
          if (!type) return jsonAnswer(403, { error: 'Unsupported asset type' })
          const encodedRel = rel.split('/').map(encodeURIComponent).join('/')
          const rawUrl = `${GITHUB_API}/repos/${cfg.repo}/contents/${cfg.prefix}/${slug}/${encodedRel}?ref=${encodeURIComponent(cfg.branch)}`
          const res = await fetcher(rawUrl, { headers: ghHeaders(cfg.token, 'application/vnd.github.raw+json') })
          if (res.status === 404) return jsonAnswer(404, { error: 'Asset not found' })
          if (!res.ok) return jsonAnswer(502, { error: `GitHub asset read failed (${res.status})` })
          return new Response(method === 'HEAD' ? null : res.body, {
            status: 200,
            headers: {
              ...editorSecurityHeaders(type),
              'Cache-Control': 'private, max-age=300',
            },
          })
        }

        // API: read or save a post
        const postMatch = /^\/blog\/api\/post\/([a-z0-9-]+)$/.exec(pathname)
        if (postMatch) {
          const slug = postMatch[1]
          if (!isValidSlug(slug)) return jsonAnswer(400, { error: 'Invalid slug' })
          if (method === 'GET' || method === 'HEAD') {
            const post = await getGithubPost(fetcher, cfg, slug)
            if (!post) return jsonAnswer(404, { error: 'Post not found' })
            return jsonAnswer(200, post)
          }
          if (method === 'PUT') {
            if (!isSameOriginEditorWrite(request, url)) return jsonAnswer(403, { error: 'Cross-origin write refused' })
            const baseSha = String(request.headers.get('If-Match') || '').trim()
            if (!baseSha) return jsonAnswer(428, { error: 'If-Match SHA header is required' })
            const next = await request.text()
            const checked = validatePostSource(next)
            if (!checked.ok) return jsonAnswer(422, { errors: checked.errors, error: checked.errors.join('; ') })
            const put = await putGithubPost(fetcher, cfg, slug, next, {
              sha: baseSha,
              message: `Edit blog draft: ${slug} [skip ci]`,
            })
            if (!put.ok) return jsonAnswer(put.status, { error: put.error })
            return jsonAnswer(200, { slug, sha: put.sha, commitSha: put.commitSha })
          }
          return jsonAnswer(405, { error: 'Method not allowed' }, { Allow: 'GET, HEAD, PUT' })
        }

        // API: publish or unpublish a post
        const pubMatch = /^\/blog\/api\/post\/([a-z0-9-]+)\/(publish|unpublish)$/.exec(pathname)
        if (method === 'POST' && pubMatch) {
          if (!isSameOriginEditorWrite(request, url)) return jsonAnswer(403, { error: 'Cross-origin write refused' })
          const [, slug, action] = pubMatch
          if (!isValidSlug(slug)) return jsonAnswer(400, { error: 'Invalid slug' })
          let body
          try {
            body = await request.json()
          } catch {
            return jsonAnswer(400, { error: 'Body must be JSON' })
          }
          const baseSha = String(request.headers.get('If-Match') || body?.sha || '').trim()
          if (!baseSha) return jsonAnswer(428, { error: 'Base SHA is required' })
          const targetDraft = action === 'unpublish'
          const updated = setDraftFlag(typeof body?.source === 'string' ? body.source : '', targetDraft)
          if (!updated.ok) return jsonAnswer(422, { errors: updated.errors, error: updated.errors.join('; ') })

          const commitMsg = targetDraft
            ? `Unpublish blog post: ${slug} [skip ci]`
            : `Publish blog post: ${slug} [skip ci]`
          const put = await putGithubPost(fetcher, cfg, slug, updated.source, {
            sha: baseSha,
            message: commitMsg,
          })
          if (!put.ok) return jsonAnswer(put.status, { error: put.error })

          const deploy = await dispatchSiteDeploy(fetcher, cfg)
          return jsonAnswer(200, {
            ok: true,
            slug,
            draft: targetDraft,
            sha: put.sha,
            commitSha: put.commitSha,
            source: updated.source,
            url: `${siteConfig.origin.replace(/\/+$/, '')}/blog/${encodeURIComponent(slug)}/`,
            deployTriggered: deploy.ok,
            deployError: deploy.ok ? null : deploy.error,
            workflowUrl: `https://github.com/${cfg.repo}/actions/workflows/${cfg.workflow}`,
          })
        }

        // API: poll site deploy workflow status
        if ((method === 'GET' || method === 'HEAD') && pathname === '/blog/api/deploy-status') {
          const sha = url.searchParams.get('sha') || ''
          const status = await queryDeployStatus(fetcher, cfg, sha)
          return jsonAnswer(200, status)
        }

        return jsonAnswer(404, { error: 'Not found' })
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unexpected server error'
        if (pathname.startsWith('/blog/api/')) return jsonAnswer(502, { error: msg })
        return htmlAnswer(502, renderDraftsPage({ mode: 'github', repoLabel: `${cfg.repo} (${cfg.branch})`, posts: [], error: msg }))
      }
    },
  }
}

export default createZahynailoWorker()
