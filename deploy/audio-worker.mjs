// Cloudflare Worker for `audio.voxelwright.world` (#275).
//
// Cloudflare Static Assets (`deploy/dist-audio`, built by `deploy/assemble-audio.mjs`) serves the slim
// Voxelmorphism web app, styles, fonts, and bundled fallback audio directly from the edge.
//
// This Worker runs only on `/auth/*`, `/api/*`, `/audio/*`, `/staging/*`, and `/mcp` (`runWorkerFirst`):
//   - Public listening (`GET`/`HEAD` `/api/status`, `/api/library`, `/api/item`, `/api/radio/stations`,
//     `/api/auth/me`, `/audio/*`): open to everyone with zero login; proxies to the live VPS backend when
//     configured so owner edits appear immediately, and falls back to bundled static catalog/audio if the
//     origin is unreachable.
//   - Owner modifications (`POST`/`PUT`/`PATCH`/`DELETE` `/api/*`, `GET /api/drafts`, `GET /api/events`,
//     `GET /staging/*`, `POST /mcp`): strictly gated by Cloudflare Zero Trust Access JWT verification
//     (RS256 against `<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, checking `iss`, `aud`, `exp`, `nbf`, and
//     `OWNER_EMAIL`) plus signed `__Host-vw_audio_session` cookies and same-origin CSRF checks.
//   - Upstream VPS requests carry a shared `X-VW-Origin-Secret` and verified `X-VW-Auth-User` after
//     stripping all client-supplied `x-vw-*`, `cookie`, `authorization`, and `cf-access-*` headers.

const SESSION_COOKIE = '__Host-vw_audio_session'
const SESSION_MAX_AGE_SEC = 24 * 60 * 60
const JWKS_TTL_MS = 10 * 60 * 1000
const JWKS_FORCE_COOLDOWN_MS = 60 * 1000
const ORIGIN_API_TIMEOUT_MS = 8_000
const ORIGIN_WRITE_TIMEOUT_MS = 180_000

const te = new TextEncoder()
const td = new TextDecoder()

const jwksCache = new Map() // teamDomain -> { fetchedAt, lastForceRefreshAt, keys: Map<kid, CryptoKey> }

export function audioCsp(hashes = []) {
  return [
    "default-src 'self'",
    `script-src 'self'${hashes.map((h) => ` ${h}`).join('')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}

/** Rejects dot-segments, encoded slashes/backslashes, double slashes, and null bytes before routing or proxying. */
export function hasUnsafePath(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/')) return true
  if (rawPathname.includes('//') || rawPathname.includes('\\') || /%(?:2f|5c|00|2e)/i.test(rawPathname)) return true
  let decoded
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return true
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('//') || /%(?:2f|5c|00|2e)/i.test(decoded)) return true
  if (/(^|\/)\.\.?(\/|$)/.test(rawPathname) || /(^|\/)\.\.?(\/|$)/.test(decoded)) return true
  return false
}

export function audioSecurityHeaders(hashes = []) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': audioCsp(hashes),
  }
}

function withSecurity(res, extraHeaders = {}) {
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(audioSecurityHeaders())) headers.set(k, v)
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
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

function b64urlToBytes(str) {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/')
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4))
  const bin = atob(norm + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function bytesToB64url(bytes) {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function timingSafeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ba = te.encode(a)
  const bb = te.encode(b)
  if (ba.length !== bb.length || ba.length === 0) return false
  let diff = 0
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i]
  return diff === 0
}

function parseCookies(header) {
  const out = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (name) out[name] = value
  }
  return out
}

function normalizeTeamDomain(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

async function loadJwks(teamDomain, { fetchImpl = fetch, forceRefresh = false } = {}) {
  const now = Date.now()
  const cached = jwksCache.get(teamDomain)
  if (!forceRefresh && cached && now - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.keys
  }
  if (forceRefresh && cached && now - (cached.lastForceRefreshAt || 0) < JWKS_FORCE_COOLDOWN_MS) {
    return cached.keys
  }
  const res = await fetchImpl(`${teamDomain}/cdn-cgi/access/certs`, {
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`Access certs HTTP ${res.status}`)
  const body = await res.json()
  const keys = new Map()
  for (const jwk of body?.keys ?? []) {
    if (!jwk?.kid || jwk.kty !== 'RSA') continue
    try {
      const key = await crypto.subtle.importKey(
        'jwk',
        jwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['verify'],
      )
      keys.set(jwk.kid, key)
    } catch {
      // Skip malformed/unsupported JWKs.
    }
  }
  jwksCache.set(teamDomain, {
    fetchedAt: now,
    lastForceRefreshAt: forceRefresh ? now : (cached?.lastForceRefreshAt || 0),
    keys,
  })
  return keys
}

export function clearJwksCache() {
  jwksCache.clear()
}

/**
 * Cryptographically verifies a Cloudflare Access JWT (`Cf-Access-Jwt-Assertion` or `CF_Authorization`).
 * Fails closed when any Access config (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `OWNER_EMAIL`) is missing.
 */
export async function verifyAccessJwt(token, env, { fetchImpl = fetch, nowSec = Math.floor(Date.now() / 1000), allowServiceToken = false } = {}) {
  const teamDomain = normalizeTeamDomain(env?.ACCESS_TEAM_DOMAIN)
  const expectedAud = String(env?.ACCESS_AUD || '').trim()
  const ownerEmail = String(env?.OWNER_EMAIL || '').trim().toLowerCase()
  if (!teamDomain || !expectedAud || !ownerEmail) {
    return { ok: false, reason: 'access-not-configured' }
  }
  if (typeof token !== 'string' || !token.trim()) {
    return { ok: false, reason: 'missing-token' }
  }
  const parts = token.trim().split('.')
  if (parts.length !== 3) return { ok: false, reason: 'malformed-jwt' }

  let header
  let payload
  try {
    header = JSON.parse(td.decode(b64urlToBytes(parts[0])))
    payload = JSON.parse(td.decode(b64urlToBytes(parts[1])))
  } catch {
    return { ok: false, reason: 'invalid-json' }
  }

  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) {
    return { ok: false, reason: 'unsupported-alg' }
  }

  const iss = normalizeTeamDomain(payload?.iss)
  if (iss !== teamDomain) return { ok: false, reason: 'issuer-mismatch' }

  const audList = Array.isArray(payload?.aud) ? payload.aud : typeof payload?.aud === 'string' ? [payload.aud] : []
  if (!audList.includes(expectedAud)) return { ok: false, reason: 'aud-mismatch' }

  if (typeof payload?.exp !== 'number' || nowSec >= payload.exp) {
    return { ok: false, reason: 'expired' }
  }
  if (typeof payload?.nbf === 'number' && nowSec + 60 < payload.nbf) {
    return { ok: false, reason: 'not-yet-valid' }
  }

  let keys
  try {
    keys = await loadJwks(teamDomain, { fetchImpl })
    if (!keys.has(header.kid)) {
      keys = await loadJwks(teamDomain, { fetchImpl, forceRefresh: true })
    }
  } catch {
    return { ok: false, reason: 'jwks-fetch-failed' }
  }
  const key = keys.get(header.kid)
  if (!key) return { ok: false, reason: 'unknown-kid' }

  let validSig = false
  try {
    const sig = b64urlToBytes(parts[2])
    const data = te.encode(`${parts[0]}.${parts[1]}`)
    validSig = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, data)
  } catch {
    validSig = false
  }
  if (!validSig) return { ok: false, reason: 'invalid-signature' }

  const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : ''
  if (email && email === ownerEmail) {
    return { ok: true, email, exp: payload.exp, kind: 'user' }
  }

  if (allowServiceToken) {
    const allowedCns = String(env?.ACCESS_SERVICE_TOKEN_CN || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    const cn = typeof payload?.common_name === 'string' ? payload.common_name.trim() : ''
    if (cn && allowedCns.includes(cn)) {
      return { ok: true, email: ownerEmail, exp: payload.exp, kind: 'service-token' }
    }
  }

  return { ok: false, reason: 'unauthorized-principal' }
}

async function importSessionKey(secret) {
  if (typeof secret !== 'string' || secret.length < 32) return null
  return crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

export async function signSessionToken({ email, exp }, secret) {
  const key = await importSessionKey(secret)
  if (!key) throw new Error('SESSION_SECRET must be at least 32 characters')
  const payload = bytesToB64url(te.encode(JSON.stringify({ v: 1, sub: email.toLowerCase(), exp })))
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, te.encode(payload)))
  return `${payload}.${bytesToB64url(sig)}`
}

export async function verifySessionToken(token, env, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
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

  let parsed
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

async function resolveBrowserOwner(request, env, opts = {}) {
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

async function resolveMcpOwner(request, env, opts = {}) {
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

function isSameOriginMutation(request, url) {
  const fetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const origin = request.headers.get('Origin')
  if (!origin) return false
  return origin.toLowerCase() === url.origin.toLowerCase()
}

function isPublicReadPath(method, pathname) {
  if (method !== 'GET' && method !== 'HEAD') return false
  if (pathname === '/api/status' || pathname === '/api/library' || pathname === '/api/item' || pathname === '/api/radio/stations') {
    return true
  }
  if (pathname.startsWith('/audio/')) return true
  return false
}

function buildAuthPayload(owner) {
  const ok = Boolean(owner?.ok)
  return {
    mode: 'access',
    authenticated: ok,
    canEdit: ok,
    email: ok ? owner.email : null,
    loginUrl: '/auth/login',
    logoutUrl: '/auth/logout',
  }
}

async function serveStaticFallback(request, env, url, owner) {
  if (url.pathname.startsWith('/audio/')) {
    const res = await env.ASSETS.fetch(request)
    return withSecurity(res)
  }
  const snapRes = await env.ASSETS.fetch(new Request(new URL('/_static/catalog.json', url.origin), { method: 'GET' }))
  if (!snapRes.ok) {
    return jsonResponse({ error: 'Audio catalog snapshot unavailable' }, 503)
  }
  const snap = await snapRes.json()
  const auth = buildAuthPayload(owner)

  if (url.pathname === '/api/status') {
    return jsonResponse({ ...snap.status, auth })
  }
  if (url.pathname === '/api/radio/stations') {
    return jsonResponse({ stations: snap.stations })
  }
  if (url.pathname === '/api/item') {
    const id = url.searchParams.get('id') || ''
    const detail = snap.details && Object.hasOwn(snap.details, id) ? snap.details[id] : null
    if (!detail) return jsonResponse({ error: `Audio item not found: ${id}` }, 404)
    return jsonResponse(detail)
  }
  if (url.pathname === '/api/library') {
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
      gameCues: snap.gameCues,
      stations: snap.stations || [],
      drafts: [],
    })
  }
  return jsonResponse({ error: 'Not found' }, 404)
}

async function proxyToOrigin(request, env, url, owner, { fetchImpl = fetch, timeoutMs = ORIGIN_API_TIMEOUT_MS } = {}) {
  const originBase = String(env?.AUDIO_ORIGIN_URL || '').trim().replace(/\/+$/, '')
  const originSecret = String(env?.AUDIO_ORIGIN_SECRET || '').trim()
  if (!originBase || !originSecret) return null

  const targetUrl = `${originBase}${url.pathname}${url.search}`
  const headers = new Headers()
  for (const name of ['accept', 'content-type', 'range', 'if-none-match', 'if-modified-since']) {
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
    const init = {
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

export function createAudioWorker({ fetchImpl = fetch, nowSec = () => Math.floor(Date.now() / 1000) } = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url)
      const method = request.method.toUpperCase()
      const path = url.pathname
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
        let sessionCookie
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
              Location: '/',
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
          const upstream = await proxyToOrigin(request, env, url, mcpOwner, { fetchImpl, timeoutMs: ORIGIN_WRITE_TIMEOUT_MS })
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
        return withSecurity(await env.ASSETS.fetch(request))
      }

      const owner = await resolveBrowserOwner(request, env, { fetchImpl, nowSec: now })

      // ── Public Read-Only Listening Routes ─────────────────────────────────
      if (isPublicReadPath(method, path)) {
        try {
          const upstream = await proxyToOrigin(request, env, url, owner, { fetchImpl, timeoutMs: ORIGIN_API_TIMEOUT_MS })
          if (upstream && (upstream.ok || upstream.status === 206 || upstream.status === 304 || upstream.status === 404)) {
            const extra = path.startsWith('/audio/') ? {} : { 'Cache-Control': 'no-store' }
            return withSecurity(upstream, extra)
          }
        } catch {
          // Fall back to static edge assets below when the VPS origin is unavailable.
        }
        return serveStaticFallback(request, env, url, owner)
      }

      // ── Owner-Only Routes (mutations, drafts, staging audio, SSE events) ──
      if (!owner.ok) {
        return jsonResponse({ error: 'Owner login required to modify audio', loginUrl: '/auth/login' }, 401)
      }
      if (method !== 'GET' && method !== 'HEAD' && !isSameOriginMutation(request, url)) {
        return jsonResponse({ error: 'Cross-origin mutation rejected' }, 403)
      }

      const isSse = path === '/api/events'
      try {
        const upstream = await proxyToOrigin(request, env, url, owner, {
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
