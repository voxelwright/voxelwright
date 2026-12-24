import assert from 'node:assert/strict'
import { describe, it, beforeEach } from 'node:test'
import { readFileSync } from 'node:fs'
import { rewriteAudioIndex } from './audio-index.mjs'
import {
  audioSecurityHeaders,
  clearJwksCache,
  createAudioWorker,
  hasUnsafePath,
  signSessionToken,
  verifyAccessJwt,
  verifySessionToken,
} from './audio-worker.mjs'

const studio = 'https://voxels.world'
const audio = `${studio}/studio/audio`

const te = new TextEncoder()
const b64url = (bytes) =>
  Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

async function makeRsaFixture() {
  const kp = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )
  const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey)
  pubJwk.kid = 'kid-test-1'
  pubJwk.use = 'sig'
  pubJwk.alg = 'RS256'

  const signJwt = async (payload, header = { alg: 'RS256', kid: 'kid-test-1', typ: 'JWT' }) => {
    const h = b64url(te.encode(JSON.stringify(header)))
    const p = b64url(te.encode(JSON.stringify(payload)))
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, te.encode(`${h}.${p}`)))
    return `${h}.${p}.${b64url(sig)}`
  }

  return { pubJwk, signJwt }
}

const BASE_ENV = {
  ACCESS_TEAM_DOMAIN: 'https://blue-surf-144a.cloudflareaccess.com',
  ACCESS_AUD: 'aud-audio-workbench-test',
  OWNER_EMAIL: 'owner@example.com',
  SESSION_SECRET: 's'.repeat(48),
  AUDIO_ORIGIN_URL: 'https://origin.example/vw-audio',
  AUDIO_ORIGIN_SECRET: 'origin-secret-very-long-random-value',
  AUDIO_MCP_TOKEN: 'mcp-token-secret-value-123456',
  ACCESS_SERVICE_TOKEN_CN: 'svc-token-audio-mcp',
}

function makeStaticAssets() {
  const snapshot = {
    version: 1,
    status: {
      counts: { total: 2, sfx: 1, beds: 0, music: 1, radioTracks: 0, radioStations: 1, drafts: 0 },
      providers: { falKeyPresent: false, geminiKeyPresent: false },
      tools: { ffmpeg: false, ffprobe: false, ytDlp: false },
    },
    items: [
      { id: 'sfx/hit_brick', cue: 'hit_brick', kind: 'sfx', title: 'Hit Brick', category: 'impact', provider: 'fal', prompt: 'Crisp brick hit', files: ['sfx/hit_brick.mp3'], exists: true, duration: 0.5 },
      { id: 'music/town', cue: 'town', kind: 'music', title: 'Town', category: 'place', provider: 'gemini', prompt: 'Warm town loop', files: ['music/town.mp3'], exists: true, duration: 30 },
    ],
    stations: [{ id: 'baydrive', name: 'Bay Drive FM', freq: '98.5', tracks: [] }],
    drafts: [],
    details: {
      'sfx/hit_brick': { id: 'sfx/hit_brick', title: 'Hit Brick', fileDetails: [{ url: '/audio/sfx/hit_brick.mp3' }], drafts: [] },
    },
  }
  return {
    async fetch(req) {
      const u = new URL(req.url)
      if (u.pathname === '/studio/audio/_static/catalog.json') {
        return new Response(JSON.stringify(snapshot), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (u.pathname === '/studio/audio/audio/sfx/hit_brick.mp3') {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } })
      }
      if (u.pathname === '/studio/audio/') {
        return new Response('<!doctype html><title>Audio Workbench</title>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      return new Response('Not found', { status: 404 })
    },
  }
}

describe('audio-worker Cloudflare Access JWT & session auth', () => {
  beforeEach(() => clearJwksCache())

  it('verifies valid RS256 Access JWT and rejects forged/expired/wrong-aud/wrong-email/alg-none tokens', async () => {
    const { pubJwk, signJwt } = await makeRsaFixture()
    const now = 1_800_000_000
    const mockFetch = async (url) => {
      if (String(url).endsWith('/cdn-cgi/access/certs')) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }

    const basePayload = {
      iss: BASE_ENV.ACCESS_TEAM_DOMAIN,
      aud: [BASE_ENV.ACCESS_AUD],
      email: 'Owner@example.com',
      iat: now - 10,
      nbf: now - 10,
      exp: now + 3600,
    }

    const validJwt = await signJwt(basePayload)
    const ok = await verifyAccessJwt(validJwt, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })
    assert.equal(ok.ok, true)
    assert.equal(ok.email, 'owner@example.com')

    // Fails closed if any config variable is missing
    assert.equal((await verifyAccessJwt(validJwt, { ...BASE_ENV, ACCESS_AUD: '' }, { fetchImpl: mockFetch, nowSec: now })).ok, false)
    assert.equal((await verifyAccessJwt(validJwt, { ...BASE_ENV, OWNER_EMAIL: '' }, { fetchImpl: mockFetch, nowSec: now })).ok, false)
    assert.equal((await verifyAccessJwt(validJwt, { ...BASE_ENV, ACCESS_TEAM_DOMAIN: '' }, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // Wrong email
    const otherUser = await signJwt({ ...basePayload, email: 'attacker@evil.example' })
    assert.equal((await verifyAccessJwt(otherUser, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // Wrong aud
    const wrongAud = await signJwt({ ...basePayload, aud: ['other-aud'] })
    assert.equal((await verifyAccessJwt(wrongAud, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // Wrong iss
    const wrongIss = await signJwt({ ...basePayload, iss: 'https://evil.cloudflareaccess.com' })
    assert.equal((await verifyAccessJwt(wrongIss, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // Expired
    const expired = await signJwt({ ...basePayload, exp: now - 1 })
    assert.equal((await verifyAccessJwt(expired, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // alg: none attack
    const algNone = `${b64url(te.encode(JSON.stringify({ alg: 'none', kid: 'kid-test-1' })))}.${b64url(te.encode(JSON.stringify(basePayload)))}.`
    assert.equal((await verifyAccessJwt(algNone, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // Tampered payload
    const [h, , s] = validJwt.split('.')
    const tampered = `${h}.${b64url(te.encode(JSON.stringify({ ...basePayload, exp: now + 999999 })))}.${s}`
    assert.equal((await verifyAccessJwt(tampered, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })).ok, false)

    // Service token allowed only when allowServiceToken: true and CN matches
    const svcJwt = await signJwt({ iss: BASE_ENV.ACCESS_TEAM_DOMAIN, aud: [BASE_ENV.ACCESS_AUD], common_name: 'svc-token-audio-mcp', exp: now + 3600 })
    assert.equal((await verifyAccessJwt(svcJwt, BASE_ENV, { fetchImpl: mockFetch, nowSec: now, allowServiceToken: false })).ok, false)
    assert.equal((await verifyAccessJwt(svcJwt, BASE_ENV, { fetchImpl: mockFetch, nowSec: now, allowServiceToken: true })).ok, true)
  })

  it('signs and verifies __Host- session tokens and rejects tampering/expiry', async () => {
    const now = 1_800_000_000
    const tok = await signSessionToken({ email: BASE_ENV.OWNER_EMAIL, exp: now + 600 }, BASE_ENV.SESSION_SECRET)
    const ok = await verifySessionToken(tok, BASE_ENV, { nowSec: now })
    assert.equal(ok.ok, true)
    assert.equal(ok.email, BASE_ENV.OWNER_EMAIL)

    assert.equal((await verifySessionToken(tok, BASE_ENV, { nowSec: now + 601 })).ok, false)
    assert.equal((await verifySessionToken(`${tok}x`, BASE_ENV, { nowSec: now })).ok, false)
    assert.equal((await verifySessionToken(tok, { ...BASE_ENV, SESSION_SECRET: 'other'.repeat(10) }, { nowSec: now })).ok, false)
  })
})

describe('audio-worker public listening, auth gates, CSRF, header stripping, and static fallback', () => {
  beforeEach(() => clearJwksCache())

  it('allows public reads, rejects all unauthenticated mutations with 401, blocks header spoofing and CSRF, and authorizes owner', async () => {
    const { pubJwk, signJwt } = await makeRsaFixture()
    const now = 1_800_000_000
    const originCalls = []
    let originDown = false

    const mockFetch = async (url, init = {}) => {
      if (String(url).endsWith('/cdn-cgi/access/certs')) {
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 })
      }
      if (originDown) throw new Error('ECONNREFUSED')
      const hdrs = new Headers(init.headers)
      originCalls.push({
        url: String(url),
        method: init.method || 'GET',
        originSecret: hdrs.get('x-vw-origin-secret'),
        authUser: hdrs.get('x-vw-auth-user'),
        contentLength: hdrs.get('content-length'),
        range: hdrs.get('range'),
      })
      if (hdrs.has('Range')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 206,
          headers: { 'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes 0-3/8' },
        })
      }
      return new Response(JSON.stringify({ proxied: true, authUser: hdrs.get('x-vw-auth-user') }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const worker = createAudioWorker({ fetchImpl: mockFetch, nowSec: () => now })
    const env = { ...BASE_ENV, ASSETS: makeStaticAssets() }

    // 1. Unauthenticated public read proxies to origin with origin secret and NO auth user (even if client tries to spoof X-VW-Auth-User!).
    const pubLib = await worker.fetch(
      new Request(`${audio}/api/library?query=hit%20brick&kind=sfx`, {
        headers: { 'X-VW-Auth-User': 'owner@example.com', 'X-VW-Origin-Secret': 'spoofed' },
      }),
      env,
    )
    assert.equal(pubLib.status, 200)
    assert.equal(originCalls.at(-1).url, `${BASE_ENV.AUDIO_ORIGIN_URL}/api/library?query=hit%20brick&kind=sfx`)
    assert.equal(originCalls.at(-1).originSecret, BASE_ENV.AUDIO_ORIGIN_SECRET)
    assert.equal(originCalls.at(-1).authUser, null)
    assert.equal(pubLib.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.equal(pubLib.headers.get('X-VW-Audio-Origin'), 'live')

    // 2. Every mutating / private route returns 401 when unauthenticated, WITHOUT ever calling origin!
    const beforeCount = originCalls.length
    const lockedRequests = [
      ['PUT', '/api/item/config'],
      ['POST', '/api/item/regenerate'],
      ['POST', '/api/item/upload'],
      ['POST', '/api/item/import-url'],
      ['GET', '/api/drafts'],
      ['POST', '/api/drafts/save-all'],
      ['POST', '/api/drafts/d1/save'],
      ['DELETE', '/api/drafts/d1'],
      ['POST', '/api/radio/stations'],
      ['PATCH', '/api/radio/stations/baydrive'],
      ['DELETE', '/api/radio/stations/custom'],
      ['POST', '/api/radio/stations/baydrive/tracks'],
      ['DELETE', '/api/radio/stations/baydrive/tracks/t1'],
      ['PUT', '/api/radio/stations/baydrive/reorder'],
      ['GET', '/staging/gen_1/out_0.mp3'],
      ['GET', '/api/events'],
      ['POST', '/mcp'],
    ]
    for (const [method, path] of lockedRequests) {
      const r = await worker.fetch(
        new Request(`${audio}${path}`, {
          method,
          headers: { Origin: studio, 'X-VW-Auth-User': BASE_ENV.OWNER_EMAIL },
        }),
        env,
      )
      assert.equal(r.status, 401, `${method} ${path} must return 401 when unauthenticated`)
    }
    assert.equal(originCalls.length, beforeCount, 'unauthenticated owner routes must never reach the VPS origin')

    // 3. /auth/login fails closed without Access JWT, and mints __Host- cookie with valid Access JWT.
    const badLogin = await worker.fetch(new Request(`${audio}/auth/login`), env)
    assert.equal(badLogin.status, 401)

    const validJwt = await signJwt({
      iss: BASE_ENV.ACCESS_TEAM_DOMAIN,
      aud: [BASE_ENV.ACCESS_AUD],
      email: BASE_ENV.OWNER_EMAIL,
      exp: now + 3600,
    })
    const goodLogin = await worker.fetch(
      new Request(`${audio}/auth/login`, {
        headers: { 'Cf-Access-Jwt-Assertion': validJwt },
      }),
      env,
    )
    assert.equal(goodLogin.status, 302)
    assert.equal(goodLogin.headers.get('Location'), '/studio/audio/')
    const setCookie = goodLogin.headers.get('Set-Cookie') || ''
    assert.match(setCookie, /^__Host-vw_audio_session=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=3600$/)
    const sessionCookiePair = setCookie.split(';')[0]

    // 4. /api/auth/me reflects authenticated owner session.
    const me = await worker.fetch(
      new Request(`${audio}/api/auth/me`, { headers: { Cookie: sessionCookiePair } }),
      env,
    )
    assert.equal(me.status, 200)
    const meData = await me.json()
    assert.equal(meData.authenticated, true)
    assert.equal(meData.email, BASE_ENV.OWNER_EMAIL)
    assert.equal(meData.loginUrl, '/studio/audio/auth/login')
    assert.equal(meData.logoutUrl, '/studio/audio/auth/logout')

    // 5. CSRF protection rejects cookie-authenticated writes with missing or foreign Origin.
    const noOrigin = await worker.fetch(
      new Request(`${audio}/api/item/regenerate`, {
        method: 'POST',
        headers: { Cookie: sessionCookiePair },
      }),
      env,
    )
    assert.equal(noOrigin.status, 403)

    const evilOrigin = await worker.fetch(
      new Request(`${audio}/api/item/regenerate`, {
        method: 'POST',
        headers: { Cookie: sessionCookiePair, Origin: 'https://evil.example' },
      }),
      env,
    )
    assert.equal(evilOrigin.status, 403)

    for (const headers of [
      { Origin: 'https://audio.voxelwright.world' },
      { Origin: 'https://dev.voxels.world' },
      { Origin: 'https://voxels.world.evil.example' },
      { Origin: studio, 'Sec-Fetch-Site': 'same-site' },
    ]) {
      const denied = await worker.fetch(new Request(`${audio}/api/item/regenerate`, {
        method: 'POST',
        headers: { Cookie: sessionCookiePair, ...headers },
      }), env)
      assert.equal(denied.status, 403)
    }

    // 6. Same-origin authenticated write reaches origin with verified X-VW-Auth-User!
    const okWrite = await worker.fetch(
      new Request(`${audio}/api/item/regenerate`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookiePair,
          Origin: studio,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ id: 'sfx/hit_brick' }),
      }),
      env,
    )
    assert.equal(okWrite.status, 200)
    assert.equal(originCalls.at(-1).authUser, BASE_ENV.OWNER_EMAIL)

    const uploadBody = new Uint8Array(256)
    const okUpload = await worker.fetch(
      new Request(`${audio}/api/radio/stations/baydrive/tracks?filename=song.mp3`, {
        method: 'POST',
        headers: {
          Cookie: sessionCookiePair,
          Origin: studio,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(uploadBody.byteLength),
        },
        body: uploadBody,
      }),
      env,
    )
    assert.equal(okUpload.status, 200)
    assert.equal(originCalls.at(-1).contentLength, String(uploadBody.byteLength))

    // 7. MCP rejects browser session cookie (no cookie CSRF on /mcp), accepts Bearer token!
    const mcpCookie = await worker.fetch(
      new Request(`${audio}/mcp`, {
        method: 'POST',
        headers: { Cookie: sessionCookiePair, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      env,
    )
    assert.equal(mcpCookie.status, 401)

    const mcpBearer = await worker.fetch(
      new Request(`${audio}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${BASE_ENV.AUDIO_MCP_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      env,
    )
    assert.equal(mcpBearer.status, 200)
    assert.equal(originCalls.at(-1).authUser, BASE_ENV.OWNER_EMAIL)

    assert.equal(originCalls.at(-1).url, `${BASE_ENV.AUDIO_ORIGIN_URL}/mcp`)
    for (const [path, upstream] of [
      ['/staging/gen_1/out_0.mp3', '/staging/gen_1/out_0.mp3'],
      ['/audio/sfx/hit_brick.mp3', '/audio/sfx/hit_brick.mp3'],
      ['/api/events', '/api/events'],
    ]) {
      const res = await worker.fetch(new Request(audio + path, { headers: { Cookie: sessionCookiePair } }), env)
      assert.equal(res.status, 200)
      assert.equal(originCalls.at(-1).url, BASE_ENV.AUDIO_ORIGIN_URL + upstream)
      assert.equal(originCalls.at(-1).authUser, BASE_ENV.OWNER_EMAIL)
    }

    const ranged = await worker.fetch(new Request(`${audio}/audio/sfx/hit_brick.mp3`, { headers: { Range: 'bytes=0-3' } }), env)
    assert.equal(originCalls.at(-1).range, 'bytes=0-3')
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers.get('Content-Range'), 'bytes 0-3/8')

    // 8. Logout clears cookie and redirects to /cdn-cgi/access/logout.
    const logout = await worker.fetch(new Request(`${audio}/auth/logout`), env)
    assert.equal(logout.status, 302)
    assert.equal(logout.headers.get('Location'), '/cdn-cgi/access/logout')
    assert.match(logout.headers.get('Set-Cookie') || '', /Max-Age=0/)

    // 9. Path traversal / encoded dot-segments / cross-site logout / prototype pollution / JWKS cooldown.
    for (const rawBad of [
      '/audio/%2e%2e/%2e%2e/vw-yt/health',
      '/audio/%2e%2e/kit/src/index.js',
      '/api/%2e%2e/mcp',
      '/audio/..%2fsecret',
      '/api//library',
      '/audio/a%00b.mp3',
      '/audio/%252e%252e/vw-yt/health',
    ]) {
      assert.equal(hasUnsafePath(rawBad), true, `hasUnsafePath must reject ${rawBad}`)
    }
    assert.equal(hasUnsafePath('/audio/sfx/hit_brick.mp3'), false)

    const beforeTraversal = originCalls.length
    for (const badPath of [
      '/audio/..%2fsecret',
      '/api//library',
      '/audio/a%00b.mp3',
      '/audio/%252e%252e/vw-yt/health',
    ]) {
      const r = await worker.fetch(
        new Request(`${audio}${badPath}`, { headers: { Cookie: sessionCookiePair } }),
        env,
      )
      assert.equal(r.status, 400, `${badPath} must be rejected with 400 before routing/proxying`)
    }
    assert.equal(originCalls.length, beforeTraversal, 'traversal paths must never reach origin')

    const crossSiteLogout = await worker.fetch(
      new Request(`${audio}/auth/logout`, { headers: { 'Sec-Fetch-Site': 'cross-site' } }),
      env,
    )
    assert.equal(crossSiteLogout.status, 403)

    // 10. When VPS origin is unreachable, public listening seamlessly falls back to bundled static assets!
    originDown = true
    const fbLib = await worker.fetch(new Request(`${audio}/api/library`), env)
    assert.equal(fbLib.status, 200)
    const fbData = await fbLib.json()
    assert.equal(fbData.items.length, 2)
    assert.equal(fbData.status.auth.authenticated, false)

    // Prototype property lookup on static fallback /api/item must return 404 (not 200).
    const protoItem = await worker.fetch(new Request(`${audio}/api/item?id=toString`), env)
    assert.equal(protoItem.status, 404)

    const fbAudio = await worker.fetch(new Request(`${audio}/audio/sfx/hit_brick.mp3`), env)
    assert.equal(fbAudio.status, 200)
    assert.equal((await fbAudio.arrayBuffer()).byteLength, 4)

    assert.equal(fbAudio.headers.get('Content-Security-Policy'), audioSecurityHeaders()['Content-Security-Policy'])
    assert.equal(fbData.status.auth.loginUrl, '/studio/audio/auth/login')

    // Security headers helper sanity check.
    const sec = audioSecurityHeaders(["'sha256-abc'"])
    assert.match(sec['Content-Security-Policy'], /default-src 'self'/)
    assert.match(sec['Content-Security-Policy'], /form-action 'self'/)
    assert.match(sec['Content-Security-Policy'], /frame-ancestors 'none'/)
    assert.match(sec['Content-Security-Policy'], /'sha256-abc'/)
  })

  it('throttles JWKS force-refresh on repeated unknown kid values', async () => {
    const { pubJwk, signJwt } = await makeRsaFixture()
    const now = 1_800_000_000
    let jwksFetches = 0
    const mockFetch = async (url) => {
      if (String(url).endsWith('/cdn-cgi/access/certs')) {
        jwksFetches++
        return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }
    const payload = { iss: BASE_ENV.ACCESS_TEAM_DOMAIN, aud: [BASE_ENV.ACCESS_AUD], email: BASE_ENV.OWNER_EMAIL, exp: now + 3600 }
    for (let i = 0; i < 5; i++) {
      const tok = await signJwt(payload, { alg: 'RS256', kid: `unknown-kid-${i}`, typ: 'JWT' })
      const res = await verifyAccessJwt(tok, BASE_ENV, { fetchImpl: mockFetch, nowSec: now })
      assert.equal(res.ok, false)
    }
    assert.ok(jwksFetches <= 2, `expected <= 2 JWKS fetches with cooldown, got ${jwksFetches}`)
  })

  it('omits login/logout URLs when Access secrets are not configured on the Worker', async () => {
    const worker = createAudioWorker({ fetchImpl: async () => new Response('down', { status: 503 }) })
    const unconfiguredEnv = { ASSETS: makeStaticAssets() }

    const me = await worker.fetch(new Request(`${audio}/api/auth/me`), unconfiguredEnv)
    assert.equal(me.status, 200)
    const meData = await me.json()
    assert.equal(meData.authenticated, false)
    assert.equal(meData.canEdit, false)
    assert.equal(meData.loginUrl, null)
    assert.equal(meData.logoutUrl, null)

    const lib = await worker.fetch(new Request(`${audio}/api/library`), unconfiguredEnv)
    assert.equal(lib.status, 200)
    const libData = await lib.json()
    assert.equal(libData.status.auth.loginUrl, null)
    assert.equal(libData.status.auth.logoutUrl, null)

    const login = await worker.fetch(new Request(`${audio}/auth/login`), unconfiguredEnv)
    assert.equal(login.status, 401)
    assert.equal((await login.json()).reason, 'access-not-configured')
  })
})

it('the hosted Audio Studio page points every local asset link at a file the assembler writes', () => {
  const source = readFileSync(new URL('../../engine/sound/workbench/public/index.html', import.meta.url), 'utf8')
  const html = rewriteAudioIndex(source, { kitCss: 'voxelmorphism-1.css', styles: 'styles-2.css', app: 'app-3.js' })
  const links = [...html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)="(\.?\/[^"]*)"/g)].map((m) => m[1])
  assert.deepEqual(links.sort(), ['./assets/app-3.js', './assets/styles-2.css', './kit/voxelmorphism-1.css'])
  assert.throws(() => rewriteAudioIndex('<script src="/app.js"></script>', { kitCss: 'a', styles: 'b', app: 'c' }), /has no/)
})
