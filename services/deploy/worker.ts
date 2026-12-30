// The voxelwright Worker's code (voxels.world, through world-worker.ts; #450). Everything else is a static asset;
// this runs only for the paths cloudflare.config.ts sends it first (the city's release, the engine's binary files and
// /weather) and for a request no file matches (not-found.ts), and answers each release or bay file with the quality-11 Brotli copy
// sf/build.mjs wrote beside it (`<file>.br`), byte for byte. Static assets alone cannot: an asset given
// `Content-Encoding: br` in _headers is compressed a second time, and `.bay`, `.far` and `.bin` files are sent
// uncompressed. `encodeBody: "manual"` sends the stored bytes as they are.
//
// /weather (#524) is San Francisco's weather now, for the realm's "SF now" sky: the latest report that saw the sky
// from the airport's station (KSFO; the downtown one reports no sky), from the National Weather Service's API
// (api.weather.gov: public domain, no key, a User-Agent naming the caller and how to reach it: .agents/skills/sf-sky).
// Kept ten minutes at the edge, so a data centre's visitors share one call, and a failure one minute, so a flood of
// visitors during an outage still makes one call a minute; trimmed to what the sky reads (engine/page/almanac.ts
// `weatherOf`). Only GET and HEAD reach it.
//
// The site's security headers (#81) live here once: assemble.ts writes them into dist-world/_headers for the static
// assets, with the page's inline scripts' hashes in the CSP, and every answer below carries them too.
import { hasUnsafePath, parseCookies, verifyAccessJwt, type AccessVerdict } from './access.ts'
import type { Fetch, RunContext, WorldEnv } from './bindings.ts'
import { ingestFeedback, isUrgentWebhookConfigured, queryAdminHotspots, updateHotspotStatus, type HotspotUpdate } from './feedback-store.ts'
import { takesBrotli } from './encoding.ts'
import { orNotFoundPage } from './not-found.ts'

const TYPES: Record<string, string> = { '.json': 'application/json', '.bin': 'application/octet-stream', '.hse': 'application/octet-stream', '.bay': 'application/octet-stream', '.far': 'application/octet-stream', '.pack': 'application/octet-stream', '.vlod': 'application/octet-stream', '.glb': 'model/gltf-binary', '.txt': 'text/plain; charset=utf-8' }
const extension = (path: string) => (path.includes('.') ? path.slice(path.lastIndexOf('.')) : '')

export const WEATHER = 'https://api.weather.gov/stations/KSFO/observations?limit=8'

/**
 * voxels.world's Content-Security-Policy. `hashes` are the `'sha256-…'` sources of the page's inline scripts,
 * which only assemble.ts knows; the Worker never answers with a page, so its own answers carry the policy without them.
 * WebAssembly needs 'wasm-unsafe-eval'; the car radio needs YouTube's player script, frame and thumbnails; a player's
 * own AI provider is reached from the page, and the lobbies over wss:.
 */
export function worldCsp(hashes: string[] = []) {
  return [
    `script-src 'self' 'wasm-unsafe-eval'${hashes.map((h) => ` ${h}`).join('')} https://www.youtube.com https://s.ytimg.com`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://i.ytimg.com",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com",
    "connect-src 'self' data: blob: https://api.anthropic.com https://api.openai.com https://generativelanguage.googleapis.com https://openrouter.ai https: wss:",
    "object-src 'none'",
    "base-uri 'self'",
    "manifest-src 'self'",
    "frame-ancestors 'self' https://zahynailo.dev",
  ].join('; ')
}

/** The headers every voxels.world answer carries, static or from this Worker. */
export function securityHeaders(hashes: string[] = []) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': worldCsp(hashes),
  }
}

/** The answer with the security headers set, in a new Response whose headers can change. `encodeBody` is Cloudflare's: `manual` sends the bytes as they are. */
function secured(answer: Response, init: { body?: ReadableStream | null; encodeBody?: 'manual' } = {}) {
  const headers = new Headers(answer.headers)
  for (const [name, value] of Object.entries(securityHeaders())) headers.set(name, value)
  return new Response(init.body === undefined ? answer.body : init.body, { status: answer.status, statusText: answer.statusText, headers, ...(init.encodeBody ? { encodeBody: init.encodeBody } : {}) })
}

/** The same address with `.br` after its path. Set on a copy: `new URL("//host/x.br", url)` would leave the origin. */
function brotliCopy(url: URL) {
  const brUrl = new URL(url)
  brUrl.pathname = `${url.pathname}.br`
  return brUrl
}

// The road's marks, landmarks and map change only when the realm is rebuilt: a day fresh, then a week in the background.
export const BAY_CACHE = 'public, max-age=86400, stale-while-revalidate=604800'
export const RELEASE_CACHE = 'public, max-age=31536000, immutable'

/** One of the station's reports, the part read here (GeoJSON from api.weather.gov). */
interface SkyReport {
  timestamp?: unknown
  cloudLayers?: { /** `CLR`, `BKN` and the like. */ amount: string; /** Metres above the ground. */ base?: { value?: number | null } | null }[] | null
  presentWeather?: { rawString?: string | null }[] | null
  /** Metres. */ visibility?: { value?: number | null } | null
}
type CloudLayer = NonNullable<SkyReport['cloudLayers']>[number]
/** A report that says when it was made and what was in the sky. */
type SeenSky = SkyReport & { timestamp: string; cloudLayers: CloudLayer[] }

async function weather(fetchImpl: Fetch = globalThis.fetch) {
  try {
    const answer = await fetchImpl(WEATHER, { headers: { 'User-Agent': 'voxels.world (https://voxels.world)', Accept: 'application/geo+json' }, cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 600, '400-599': 60 } } })
    if (!answer.ok) throw Error(`${answer.status}`)
    // The latest report that saw the sky: an hour's main report sometimes comes with its layers unread (none at all,
    // not even CLR), and the specials between say what it left out. Newest first.
    // The service's own words for it are taken as SkyReport says; one of another shape throws, and is answered 502.
    const seen = ((await answer.json() as { features?: ({ properties?: SkyReport | null } | null)[] } | null)?.features ?? []).map((f) => f?.properties).find((p) => typeof p?.timestamp === 'string' && p.cloudLayers?.length) as SeenSky | undefined
    if (!seen) throw Error('no report of the sky')
    const covered = seen.cloudLayers.filter((c): c is CloudLayer & { base: { value: number } } => ['BKN', 'OVC', 'VV'].includes(c.amount) && typeof c.base?.value === 'number')
    const observed = {
      time: seen.timestamp,
      present: (seen.presentWeather ?? []).map((w) => w.rawString).filter((w) => typeof w === 'string'),
      clouds: seen.cloudLayers.map((c) => c.amount).filter((c) => typeof c === 'string'),
      ceiling: covered.length ? Math.min(...covered.map((c) => c.base.value)) : null,
      visibility: typeof seen.visibility?.value === 'number' ? seen.visibility.value : null,
    }
    return Response.json({ observed }, { headers: { 'Cache-Control': 'public, max-age=300' } })
  } catch (e) {
    return Response.json({ error: `the weather service did not answer (${(e as Error).message})` }, { status: 502, headers: { 'Cache-Control': 'no-store' } })
  }
}

function jsonAnswer(data: object, status = 200, extraHeaders: Record<string, string> = {}) {
  return secured(
    new Response(JSON.stringify(data), {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...extraHeaders,
      },
    }),
  )
}

function isSameOriginFeedbackPost(request: Request, url: URL) {
  const fetchSite = (request.headers.get('Sec-Fetch-Site') || '').toLowerCase()
  if (fetchSite === 'cross-site') return false
  const origin = request.headers.get('Origin')
  if (!origin) return true
  return origin.toLowerCase() === url.origin.toLowerCase()
}

export function createWorldWorker({ fetchImpl = null, nowSec = () => Math.floor(Date.now() / 1000) }: { fetchImpl?: Fetch | null; nowSec?: () => number } = {}) {
  const fetcher: Fetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args)
  async function handleRequest(request: Request, env: WorldEnv, ctx: RunContext | undefined, url: URL): Promise<Response> {
    const method = request.method.toUpperCase()
    const readable = method === 'GET' || method === 'HEAD'

      if (url.pathname.startsWith('/api/')) {
        if (hasUnsafePath(url.pathname)) {
          return jsonAnswer({ error: 'Invalid request path' }, 400)
        }
        if (url.pathname === '/api/feedback/capabilities') {
          if (!readable) {
            return jsonAnswer({ error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD', 'X-Robots-Tag': 'noindex' })
          }
          const token = request.headers.get('Cf-Access-Jwt-Assertion') || parseCookies(request.headers.get('Cookie')).CF_Authorization || ''
          const verified: AccessVerdict | { ok: false } = token
            ? await verifyAccessJwt(token, env, { fetchImpl: fetcher, nowSec: nowSec(), allowServiceToken: false })
            : { ok: false }
          const owner = Boolean(verified.ok && verified.kind === 'user')
          const urgentWebhook = Boolean(owner && isUrgentWebhookConfigured(env))
          return jsonAnswer({ ok: true, owner, urgentWebhook }, 200, { 'X-Robots-Tag': 'noindex' })
        }
        if (url.pathname === '/api/feedback') {
          if (method !== 'POST') {
            return jsonAnswer({ error: 'Method not allowed' }, 405, { Allow: 'POST' })
          }
          if (!isSameOriginFeedbackPost(request, url)) {
            return jsonAnswer({ error: 'Cross-origin feedback submission rejected' }, 403)
          }
          const token = request.headers.get('Cf-Access-Jwt-Assertion') || parseCookies(request.headers.get('Cookie')).CF_Authorization || ''
          const verifyOwner = token
            ? async () => {
              const verified = await verifyAccessJwt(token, env, { fetchImpl: fetcher, nowSec: nowSec(), allowServiceToken: false })
              return Boolean(verified.ok && verified.kind === 'user')
            }
            : null
          const target = url.hostname === 'dev.voxels.world' ? 'dev' : 'prod'
          const result = await ingestFeedback(request, env, { ctx, fetchImpl: fetcher, verifyOwner, target })
          return jsonAnswer(result.body, result.status, result.headers)
        }
        if (url.pathname === '/api/admin/hotspots') {
          if (!readable && method !== 'PATCH') {
            return jsonAnswer({ error: 'Method not allowed' }, 405, { Allow: 'GET, HEAD, PATCH' })
          }
          const token = request.headers.get('Cf-Access-Jwt-Assertion') || parseCookies(request.headers.get('Cookie')).CF_Authorization || ''
          const verified = await verifyAccessJwt(token, env, { fetchImpl: fetcher, nowSec: nowSec(), allowServiceToken: true })
          if (!verified.ok) {
            const status = verified.reason === 'unauthorized-principal' ? 403 : 401
            return jsonAnswer({ error: 'Cloudflare Access authentication required', reason: verified.reason }, status, { 'X-Robots-Tag': 'noindex' })
          }
          if (method === 'PATCH') {
            if (!isSameOriginFeedbackPost(request, url)) {
              return jsonAnswer({ error: 'Cross-origin hotspot update rejected' }, 403, { 'X-Robots-Tag': 'noindex' })
            }
            let body: HotspotUpdate | null // or any other JSON value: updateHotspotStatus refuses what is not an object, and checks each field
            try {
              body = await request.json() as HotspotUpdate | null
            } catch {
              return jsonAnswer({ error: 'Body must be JSON' }, 400, { 'X-Robots-Tag': 'noindex' })
            }
            const result = await updateHotspotStatus(body, env)
            return jsonAnswer(result.body, result.status, { 'X-Robots-Tag': 'noindex' })
          }
          const result = await queryAdminHotspots(url, env)
          return jsonAnswer(result.body, result.status, { 'X-Robots-Tag': 'noindex' })
        }
        return jsonAnswer({ error: 'Not found' }, 404)
      }

      if (url.pathname === '/weather') {
        if (!readable) return secured(new Response('Only GET and HEAD', { status: 405, headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } }))
        return secured(await weather(fetcher))
      }
      const bay = url.pathname.startsWith('/bay/'), release = url.pathname.startsWith('/releases/')
      const wantsBrotli = takesBrotli(request.headers.get('Accept-Encoding'))
      if (readable && wantsBrotli && !url.pathname.endsWith('.br')) {
        const squeezed = await env.ASSETS.fetch(new Request(brotliCopy(url), { headers: request.headers }))
        if (squeezed.status === 200 || squeezed.status === 304) {
          const answer = secured(squeezed, { body: method === 'HEAD' || squeezed.status === 304 ? null : squeezed.body, encodeBody: 'manual' })
          answer.headers.set('Content-Type', TYPES[extension(url.pathname)] ?? 'application/octet-stream')
          answer.headers.set('Content-Encoding', 'br')
          answer.headers.set('Vary', 'Accept-Encoding')
          // A release is named by its hash and never changes; the bay's files change only with a rebuild.
          if (release) answer.headers.set('Cache-Control', RELEASE_CACHE)
          if (bay) answer.headers.set('Cache-Control', BAY_CACHE)
          return answer
        }
      }
      const plain = await env.ASSETS.fetch(request)
      if (plain.status === 404 && readable && !url.pathname.endsWith('.br')) {
        const hasBr = await env.ASSETS.fetch(new Request(brotliCopy(url), { method: 'HEAD' }))
        if (hasBr.status === 200) {
          return secured(new Response('Brotli encoding required (send Accept-Encoding: br)', {
            status: 406,
            headers: { 'Content-Type': 'text/plain; charset=utf-8', Vary: 'Accept-Encoding' },
          }))
        }
      }
      const answer = secured(await orNotFoundPage(plain, request, env))
      if (release && plain.status === 200) {
        answer.headers.set('Cache-Control', RELEASE_CACHE)
        answer.headers.set('Vary', 'Accept-Encoding')
      }
      if (bay && (plain.status === 200 || plain.status === 304)) {
        answer.headers.set('Cache-Control', BAY_CACHE)
        answer.headers.set('Vary', 'Accept-Encoding')
      }
      return answer
  }
  return {
    async fetch(request: Request, env: WorldEnv, ctx?: RunContext): Promise<Response> {
      const url = new URL(request.url)
      const response = await handleRequest(request, env, ctx, url)
      if (url.hostname === 'dev.voxels.world' && !response.headers.has('X-Robots-Tag')) {
        // Every response from handleRequest already passes through secured() with mutable Headers; mutate in place to preserve encodeBody: 'manual'.
        response.headers.set('X-Robots-Tag', 'noindex, nofollow')
      }
      return response
    },
  }
}

export default createWorldWorker()
