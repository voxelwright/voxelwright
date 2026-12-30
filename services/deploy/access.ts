// Shared Cloudflare Zero Trust Access JWT verification & request safety helpers.
// Used by both `audio-worker.ts` (`voxels.world/studio/audio`) and `worker.ts` (`voxels.world`).

import type { webcrypto } from 'node:crypto'
import type { AccessEnv, Fetch } from './bindings.ts'

/** Who a checked token names: the owner, by their own sign-in or by a service token let in for them. */
export interface AccessUser { ok: true; email: string; /** Seconds since 1970, as the token says. */ exp: number; kind: 'user' | 'service-token' }
/** Why a token was refused. */
export interface AccessRefusal {
  ok: false
  reason: 'access-not-configured' | 'missing-token' | 'malformed-jwt' | 'invalid-json' | 'unsupported-alg' | 'issuer-mismatch' | 'aud-mismatch'
    | 'expired' | 'not-yet-valid' | 'jwks-fetch-failed' | 'unknown-kid' | 'invalid-signature' | 'unauthorized-principal'
}
export type AccessVerdict = AccessUser | AccessRefusal
export interface AccessOptions { fetchImpl?: Fetch; nowSec?: number; /** Let in the service tokens that ACCESS_SERVICE_TOKEN_CN names. */ allowServiceToken?: boolean }

/** A token's two JSON parts, as anyone can write them: each field is asked what kind it is before it is used. */
interface JwtHeader { alg?: unknown; kid?: unknown }
interface JwtClaims { iss?: unknown; aud?: unknown; exp?: unknown; nbf?: unknown; email?: unknown; common_name?: unknown }
/** A team's public keys by their `kid`, as last fetched. */
interface Jwks { fetchedAt: number; lastForceRefreshAt: number; keys: Map<string, CryptoKey> }

const JWKS_TTL_MS = 10 * 60 * 1000
const JWKS_FORCE_COOLDOWN_MS = 60 * 1000

const te = new TextEncoder()
const td = new TextDecoder()

const jwksCache = new Map<string, Jwks>() // by team domain

/** Rejects dot-segments, encoded slashes/backslashes, double slashes, and null bytes before routing or proxying. */
export function hasUnsafePath(rawPathname: string): boolean {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/')) return true
  if (rawPathname.includes('//') || rawPathname.includes('\\') || /%(?:2f|5c|00|2e)/i.test(rawPathname)) return true
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return true
  }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.includes('//') || /%(?:2f|5c|00|2e)/i.test(decoded)) return true
  if (/(^|\/)\.\.?(\/|$)/.test(rawPathname) || /(^|\/)\.\.?(\/|$)/.test(decoded)) return true
  return false
}

export function b64urlToBytes(str: string) {
  const norm = str.replace(/-/g, '+').replace(/_/g, '/')
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4))
  const bin = atob(norm + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToB64url(bytes: Uint8Array) {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function timingSafeStringEqual(a: string | undefined, b: string) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ba = te.encode(a)
  const bb = te.encode(b)
  if (ba.length !== bb.length || ba.length === 0) return false
  let diff = 0
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i]
  return diff === 0
}

export function parseCookies(header: string | null) {
  const out: Record<string, string> = {}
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

function normalizeTeamDomain(raw: unknown) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
}

async function loadJwks(teamDomain: string, { fetchImpl = fetch, forceRefresh = false }: { fetchImpl?: Fetch; forceRefresh?: boolean } = {}): Promise<Map<string, CryptoKey>> {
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
  // The team's own list. A key in it that is not what this says fails importKey, and is skipped.
  const body = await res.json() as { keys?: (webcrypto.JsonWebKey & { kid?: string } | null)[] } | null
  const keys = new Map<string, CryptoKey>()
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
export async function verifyAccessJwt(token: string | null | undefined, env: AccessEnv | undefined, { fetchImpl = fetch, nowSec = Math.floor(Date.now() / 1000), allowServiceToken = false }: AccessOptions = {}): Promise<AccessVerdict> {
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

  let header: JwtHeader | null
  let payload: JwtClaims | null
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

  let keys: Map<string, CryptoKey>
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
