// Audio Studio on voxels.world/studio/audio/. The Worker strips the mount only
// when forwarding to the VPS, whose API and media routes match the local workbench.
// Public reads can fall back to the assembled catalog and audio. The Worker
// verifies owner credentials before proxying edits, drafts, staging, SSE or MCP.

import {
  b64urlToBytes,
  bytesToB64url,
  clearJwksCache,
  hasUnsafePath,
  parseCookies,
  timingSafeStringEqual,
  verifyAccessJwt,
  type AccessOptions,
} from './access.ts'
import type { Fetch, StudioEnv } from './bindings.ts'
import { AUDIO_PREFIX } from './public-routes.ts'

export { clearJwksCache, hasUnsafePath, verifyAccessJwt }

/** Whom a session cookie names, or why it is refused. */
export type SessionVerdict = { ok: true; email: string; /** Seconds since 1970. */ exp: number; kind: 'session' } | { ok: false; reason: string }
/** Whether a request is the owner's, and how that is known. */
type Owner = { ok: true; email: string; exp?: number; kind: 'session' | 'user' | 'service-token' | 'mcp-bearer' } | { ok: false; email: null }
/** What this Worker's own cookie holds once its signature is checked. */
interface SessionClaims { v?: unknown; sub?: unknown; exp?: unknown }
/**
 * `_static/catalog.json`, which assemble-audio.ts writes from the workbench's `exportPublicSnapshot`
 * (engine/sound/workbench/library.ts): the parts of it read here.
 */
interface AudioCatalog {
  status: object; stations?: object[]; /** Each item in full, by its id. */ details?: Record<string, object>
  items?: { id: string; kind: string; cue?: string; title?: string; category?: string; provider?: string; stationId?: string | null; prompt?: string | null }[]
}

const SESSION_COOKIE = '__Host-vw_audio_session'
const SESSION_MAX_AGE_SEC = 24 * 60 * 60
const ORIGIN_API_TIMEOUT_MS = 8_000
const ORIGIN_WRITE_TIMEOUT_MS = 180_000

const te = new TextEncoder()
const td = new TextDecoder()

export function audioCsp(hashes: string[] = [], studioPage = false) {
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.map((h) => ` ${h}`).join('')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    studioPage ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
  ].join('; ')
}

export function audioSecurityHeaders(hashes: string[] = []) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': audioCsp(hashes),
  }
}

function withSecurity(res: Response, extraHeaders: Record<string, string> = {}) {
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(audioSecurityHeaders())) headers.set(k, v)
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

function jsonResponse(data: object, status = 200, extraHeaders: Record<string, string> = {}) {
  return withSecurity(
    new Response(JSON.stringify(data), {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }),
    extraHeaders,
  )
}

async function importSessionKey(secret: string | undefined) {
  if (typeof secret !== 'string' || secret.length < 32) return null
  return crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export async function signSessionToken({ email, exp }: { email: string; exp: number }, secret: string | undefined) {
  const key = await importSessionKey(secret)
  if (!key) throw new Error('SESSION_SECRET must be at least 32 characters')
  const payload = bytesToB64url(te.encode(JSON.stringify({ v: 1, sub: email.toLowerCase(), exp })))
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, te.encode(payload)))
  return `${payload}.${bytesToB64url(sig)}`
}

export async function verifySessionToken(token: string | null | undefined, env: Pick<StudioEnv, 'OWNER_EMAIL' | 'SESSION_SECRET'> | undefined, { nowSec = Math.floor(Date.now() / 1000) }: { nowSec?: number } = {}): Promise<SessionVerdict> {
  const ownerEmail = String(env?.OWNER_EMAIL || '').trim().toLowerCase()
  const key = await importSessionKey(env?.SESSION_SECRET)
  if (!key || !ownerEmail || typeof token !== 'string') return { ok: false, reason: 'no-session' }
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return { ok: false, reason: 'malformed-session' }
  const payloadB64 = token.slice(0, dot)
  const sigB64 = token.slice(dot + 1)
  let validSig = false
  try {
    validSig = await crypto.subtle.verify('HMAC', key, b64urlToBytes(sigB64), te.encode(payloadB64))
  } catch {
    validSig = false
  }
  if (!validSig) return { ok: false, reason: 'bad-session-sig' }

  let parsed: SessionClaims | null
  try {
    parsed = JSON.parse(td.decode(b64urlToBytes(payloadB64)))
  } catch {
    return { ok: false, reason: 'bad-session-json' }
  }
  if (parsed?.v !== 1 || typeof parsed?.exp !== 'number' || nowSec >= parsed.exp) {
    return { ok: false, reason: 'session-expired' }
  }
  if (String(parsed?.sub || '').toLowerCase() !== ownerEmail) {
    return { ok: false, reason: 'session-owner-mismatch' }
  }
  return { ok: true, email: ownerEmail, exp: parsed.exp, kind: 'session' }
}

async function resolveBrowserOwner(request: Request, env: StudioEnv, opts: AccessOptions = {}): Promise<Owner> {
  const cookies = parseCookies(request.headers.get('Cookie'))
  if (cookies[SESSION_COOKIE]) {
    const sess = await verifySessionToken(cookies[SESSION_COOKIE], env, opts)
    if (sess.ok) return sess
  }
  const accessHeader = request.headers.get('Cf-Access-Jwt-Assertion')
  if (accessHeader) {
    const verified = await verifyAccessJwt(accessHeader, env, opts)
    if (verified.ok) return verified
  }
  if (cookies.CF_Authorization) {
    const verified = await verifyAccessJwt(cookies.CF_Authorization, env, opts)
    if (verified.ok) return verified
  }
  return { ok: false, email: null }
}

async function resolveMcpOwner(request: Request, env: StudioEnv, opts: AccessOptions = {}): Promise<Owner> {
  const ownerEmail = String(env?.OWNER_EMAIL || '').trim().toLowerCase()
  const authz = request.headers.get('Authorization') || ''
  if (authz.startsWith('Bearer ') && env?.AUDIO_MCP_TOKEN && ownerEmail) {
    const supplied = authz.slice('Bearer '.length).trim()
    if (timingSafeStringEqual(supplied, String(env.AUDIO_MCP_TOKEN))) {
      return { ok: true, email: ownerEmail, kind: 'mcp-bearer' }
    }
  }
  const accessHeader = request.headers.get('Cf-Access-Jwt-Assertion')
  if (accessHeader) {
    const verified = await verifyAccessJwt(accessHeader, env, { ...opts, allowServiceToken: true })
    if (verified.ok) return verified
  }
  return { ok: false, email: null }
}

function isSameOriginMutation(request: Request, url: URL) {
  const fetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = request.headers.get('Origin')
  if (!origin) return false
  return origin.toLowerCase() === url.origin.toLowerCase()
}

function isPublicReadPath(method: string, pathname: string) {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (pathname === '/api/status' || pathname === '/api/library' || pathname === '/api/item' || pathname === '/api/radio/stations') {
    return true
  }
  if (pathname.startsWith('/audio/')) return true
  return false
}

function buildAuthPayload(owner: Owner) {
  const ok = Boolean(owner?.ok)
  return {
    mode: 'access',
    authenticated: ok,
    canEdit: ok,
    email: ok ? owner.email : null,
    loginUrl: `${AUDIO_PREFIX}/auth/login`,
    logoutUrl: `${AUDIO_PREFIX}/auth/logout`,
  }
}

async function serveStaticFallback(request: Request, env: StudioEnv, url: URL, path: string, owner: Owner) {
  if (path.startsWith('/audio/')) {
    const res = await env.ASSETS.fetch(request)
    return withSecurity(res)
  }
  const snapRes = await env.ASSETS.fetch(new Request(new URL(`${AUDIO_PREFIX}/_static/catalog.json`, url.origin), { method: 'GET' }))
  if (!snapRes.ok) {
    return jsonResponse({ error: 'Audio catalog snapshot unavailable' }, 503)
  }
  const snap = await snapRes.json() as AudioCatalog // the build's own file
  const auth = buildAuthPayload(owner)

  if (path === '/api/status') {
    return jsonResponse({ ...snap.status, auth })
  }
  if (path === '/api/radio/stations') {
    return jsonResponse({ stations: snap.stations })
  }
  if (path === '/api/item') {
    const id = url.searchParams.get('id') || ''
    const detail = snap.details && Object.hasOwn(snap.details, id) ? snap.details[id] : null
    if (!detail) return jsonResponse({ error: `Audio item not found: ${id}` }, 404)
    return jsonResponse(detail)
  }
  if (path === '/api/library') {
    const kind = url.searchParams.get('kind') || 'all'
    const category = url.searchParams.get('category') || ''
    const provider = url.searchParams.get('provider') || ''
    const stationId = url.searchParams.get('stationId') || ''
    const q = (url.searchParams.get('query') || '').trim().toLowerCase()
    const items = (snap.items || []).filter((it) => {
      if (kind !== 'all' && it.kind !== kind) return false
      if (category && it.category !== category) return false
      if (provider && it.provider !== provider) return false
      if (stationId && it.stationId !== stationId) return false
      if (q && !`${it.id} ${it.cue} ${it.title} ${it.category} ${it.prompt || ''}`.toLowerCase().includes(q)) return false
      return true
    })
    return jsonResponse({
      status: { ...snap.status, auth },
      items,
      stations: snap.stations || [],
      drafts: [],
    })
  }
  return jsonResponse({ error: 'Not found' }, 404)
}

async function proxyToOrigin(request: Request, env: StudioEnv, pathAndQuery: string, owner: Owner, { fetchImpl = fetch, timeoutMs = ORIGIN_API_TIMEOUT_MS }: { fetchImpl?: Fetch; timeoutMs?: number } = {}): Promise<Response | null> {
  const originBase = String(env?.AUDIO_ORIGIN_URL || '').trim().replace(/\/+$/, '')
  const originSecret = String(env?.AUDIO_ORIGIN_SECRET || '').trim()
  if (!originBase || !originSecret) return null

  const targetUrl = `${originBase}${pathAndQuery}`
  const headers = new Headers()
  for (const name of ['accept', 'content-type', 'content-length', 'range', 'if-none-match', 'if-modified-since']) {
    const v = request.headers.get(name)
    if (v) headers.set(name, v)
  }
  headers.set('X-VW-Origin-Secret', originSecret)
  if (owner?.ok && owner.email) {
    headers.set('X-VW-Auth-User', owner.email)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const init: RequestInit = {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: controller.signal,
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      init.body = request.body
    }
    const upstream = await fetchImpl(targetUrl, init)
    return upstream
  } finally {
    clearTimeout(timer)
  }
}

export function createAudioWorker({ fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000) }: { fetchImpl?: Fetch; nowSec?: () => number } = {}) {
  return {
    async fetch(request: Request, env: StudioEnv): Promise<Response> {
      const url = new URL(request.url)
      if (!url.pathname.startsWith(`${AUDIO_PREFIX}/`)) return env.ASSETS.fetch(request)
      const method = request.method.toUpperCase()
      const path = url.pathname.slice(AUDIO_PREFIX.length)
      const pathAndQuery = path + url.search
      const now = nowSec()

      if (hasUnsafePath(path)) {
        return jsonResponse({ error: 'Invalid request path' }, 400)
      }

      // ── Cloudflare Access Login / Logout ──────────────────────────────────
      if (path === '/auth/login') {
        if (method !== 'GET' && method !== 'HEAD') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD' })
        }
        const accessToken = request.headers.get('Cf-Access-Jwt-Assertion') || parseCookies(request.headers.get('Cookie')).CF_Authorization || ''
        const verified = await verifyAccessJwt(accessToken, env, { fetchImpl, nowSec: now })
        if (!verified.ok) {
          return jsonResponse({ error: 'Cloudflare Access authentication required', reason: verified.reason }, 401)
        }
        const exp = Math.min(verified.exp, now + SESSION_MAX_AGE_SEC)
        const maxAge = Math.max(0, exp - now)
        let sessionCookie: string
        try {
          const token = await signSessionToken({ email: verified.email, exp }, env.SESSION_SECRET)
          sessionCookie = `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`
        } catch {
          return jsonResponse({ error: 'Session signing is not configured' }, 503)
        }
        return withSecurity(
          new Response(null, {
            status: 302,
            headers: {
              Location: `${AUDIO_PREFIX}/`,
              'Set-Cookie': sessionCookie,
              'Cache-Control': 'no-store',
            },
          }),
        )
      }

      if (path === '/auth/logout') {
        if (method !== 'GET' && method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'GET, POST' })
        }
        const fetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase()
        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
          return jsonResponse({ error: 'Cross-site logout rejected' }, 403)
        }
        const clearCookie = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
        return withSecurity(
          new Response(null, {
            status: 302,
            headers: {
              Location: '/cdn-cgi/access/logout',
              'Set-Cookie': clearCookie,
              'Cache-Control': 'no-store',
            },
          }),
        )
      }

      // ── Streamable HTTP MCP Endpoint (`POST /mcp`) ────────────────────────
      if (path === '/mcp') {
        if (method !== 'POST') {
          return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' })
        }
        const mcpOwner = await resolveMcpOwner(request, env, { fetchImpl, nowSec: now })
        if (!mcpOwner.ok) {
          return jsonResponse({ error: 'Owner MCP authentication required' }, 401)
        }
        try {
          const upstream = await proxyToOrigin(request, env, pathAndQuery, mcpOwner, { fetchImpl, timeoutMs: ORIGIN_WRITE_TIMEOUT_MS })
          if (!upstream) return jsonResponse({ error: 'Audio backend origin is not configured' }, 503)
          return withSecurity(upstream, { 'Cache-Control': 'no-store' })
        } catch {
          return jsonResponse({ error: 'Audio backend origin unreachable' }, 503)
        }
      }

      // ── Auth Status Probe ─────────────────────────────────────────────────
      if (path === '/api/auth/me' && (method === 'GET' || method === 'HEAD')) {
        const owner = await resolveBrowserOwner(request, env, { fetchImpl, nowSec: now })
        return jsonResponse(buildAuthPayload(owner))
      }

      // ── Static Assets (everything outside /api, /audio, /staging, /auth, /mcp) ──
      const dynamicRoute =
        path.startsWith('/api/') ||
        path.startsWith('/audio/') ||
        path.startsWith('/staging/')
      if (!dynamicRoute) {
        return env.ASSETS.fetch(request)
      }

      const owner = await resolveBrowserOwner(request, env, { fetchImpl, nowSec: now })

      // ── Public Read-Only Listening Routes ─────────────────────────────────
      if (isPublicReadPath(method, path)) {
        try {
          const upstream = await proxyToOrigin(request, env, pathAndQuery, owner, { fetchImpl, timeoutMs: ORIGIN_API_TIMEOUT_MS })
          if (upstream && (upstream.ok || upstream.status === 206 || upstream.status === 304 || upstream.status === 404)) {
            const extra: Record<string, string> = path.startsWith('/audio/') ? {} : { 'Cache-Control': 'no-store', 'X-VW-Audio-Origin': 'live' }
            return withSecurity(upstream, extra)
          }
        } catch {
          // Fall back to static edge assets below when the VPS origin is unavailable.
        }
        return serveStaticFallback(request, env, url, path, owner)
      }

      // ── Owner-Only Routes (mutations, drafts, staging audio, SSE events) ──
      if (!owner.ok) {
        return jsonResponse({ error: 'Owner login required to modify audio', loginUrl: `${AUDIO_PREFIX}/auth/login` }, 401)
      }
      if (method !== 'GET' && method !== 'HEAD' && !isSameOriginMutation(request, url)) {
        return jsonResponse({ error: 'Cross-origin mutation rejected' }, 403)
      }

      const isSse = path === '/api/events'
      try {
        const upstream = await proxyToOrigin(request, env, pathAndQuery, owner, {
          fetchImpl,
          timeoutMs: isSse ? 30_000 : ORIGIN_WRITE_TIMEOUT_MS,
        })
        if (!upstream) return jsonResponse({ error: 'Audio backend origin is not configured' }, 503)
        return withSecurity(upstream, { 'Cache-Control': 'no-store' })
      } catch {
        return jsonResponse({ error: 'Audio backend origin unreachable' }, 503)
      }
    },
  }
}

export default createAudioWorker()
