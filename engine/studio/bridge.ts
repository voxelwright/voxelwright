#!/usr/bin/env node
// Voxelwright Studio Bridge (#98): local loopback owner-only daemon connecting:
//   1. The in-game native T3 Code IDE (`engine/page/studio/`) <-> T3 Code server(s) via native Effect RPC / HTTP / DPoP
//   2. Live user browser tabs AND headless Playwright+WebGPU Chrome instances <-> `voxelwright-game` MCP server
//   3. Worktree preview servers & live `core.wasm` / plugin hot-reload for 1-click "Verify Fix Here"
//   4. CORP-safe T3 media/asset proxy + voice transcription + binary attachment upload + regression test export
//
// Security (matches engine/helper.mjs & engine/workshop/route.mjs):
//   - Listens on 127.0.0.1 only
//   - Rejects foreign Host / Origin headers
//   - Requires per-launch secret (X-Studio-Secret header or WS ?secret= query param)
//   - Never bundled into public voxels.world deploys
import { randomBytes } from 'node:crypto'
import { readBody as readHttpBody, safeEqual } from '../http-util.mjs'
export { safeEqual }
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_CAPTURES_DIR, GameSessionHub } from './game-hub.ts'
import { BRIDGE_STATE_PATH, createMcpHandler } from './mcp.mjs'
import {
  buildGameMessageContext,
  DEFAULT_STUDIO_DIR,
  discoverLocalT3Server,
  T3ConnectionManager,
  type DispatchMessageInput,
  type HttpError,
  type LaunchThreadInput,
} from './t3-client.ts'
import type { GameBookmark } from '../page/studio/types.ts'
import { materialLibrary } from '../shader/material.ts'
import { shaderRequests } from './shader.ts'
import { acceptWebSocket, rejectUpgrade } from './ws-server.ts'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])
const MAX_BODY_BYTES = 24 << 20 // 24 MiB (WebM clips / screenshots)

/**
 * A route's JSON body. The routes pass its fields on as they came, so they are taken for this here: a field a route
 * needs and does not get fails where it is used. Each route reads its own few.
 */
interface RequestBody {
  // T3: pairing, RPC and HTTP passthroughs.
  accessToken: string
  httpBaseUrl: string
  pairingUrl?: string
  host?: string
  pairingCode?: string
  label?: string
  environmentId: string
  method: string
  payload?: object
  timeoutMs?: number
  path: string
  body?: unknown
  orchestration?: unknown
  // T3: threads and messages.
  projectId?: string
  threadId: string
  title?: string
  text?: string
  files?: unknown
  contextRecords?: unknown
  modelSelection?: LaunchThreadInput['modelSelection']
  runtimeMode?: LaunchThreadInput['runtimeMode']
  interactionMode?: LaunchThreadInput['interactionMode']
  workspaceStrategy?: LaunchThreadInput['workspaceStrategy']
  dispatchMode?: DispatchMessageInput['dispatchMode']
  deliveryIntent?: DispatchMessageInput['deliveryIntent']
  freshContext?: boolean
  // Shader comparison.
  source?: unknown
  budget?: unknown
  layer: string
  brief: string
  // Game sessions and worktrees.
  sessionId: string
  agentId?: string
  op: string
  action?: unknown
  viewerId?: string
  worktreePath: string
  slug?: unknown
  bookmark?: GameBookmark | null
  assert?: RegressionTestInput['assert']
}

/** A file a page attaches to a message. */
interface AttachedFile {
  name: string
  mimeType: string
  dataBase64: unknown
  type?: string
  label?: string
}

/** What the Studio UI sends over its socket (engine/page/studio/transport.ts). Each field is taken for this. */
interface UiMessage {
  type?: unknown
  id?: unknown
  subId?: unknown
  environmentId?: string
  method: string
  payload?: object
  timeoutMs?: number
}

/** The parts of a captured bookmark that a regression check is written from. A request sends them, so all are checked. */
export interface RegressionBookmark {
  at?: unknown
  look?: unknown
  hour?: unknown
  weather?: unknown
  reproUrl?: unknown
  realm?: unknown
}

export interface RegressionTestInput {
  slug: string
  title?: unknown
  bookmark?: RegressionBookmark | null
  assert?: { maxFrameMs?: unknown }
}

export interface StudioBridgeOptions {
  port?: number
  gameUrl?: string
  secret?: string
  studioDir?: string
  capturesDir?: string
  turnIdleMs?: number
  idleMs?: number
  writeRuntimeState?: boolean
  autoConnectT3?: boolean
  t3Bin?: string
  t3StateDir?: string
  say?: (message: string) => void
}

const canonicalPath = (p: string) => {
  try { return realpathSync.native(p) } catch { return resolve(p) }
}

function isLocalOrigin(origin: string | undefined) {
  if (!origin) return true
  try {
    const u = new URL(origin)
    return LOOPBACK_HOSTS.has(u.hostname) || u.hostname.endsWith('.ts.net')
  } catch {
    return false
  }
}

function isLocalHost(host: string | undefined) {
  if (!host) return false
  const hostname = host.replace(/:\d+$/, '').toLowerCase()
  return LOOPBACK_HOSTS.has(hostname)
}

const readBody = (req: import('node:http').IncomingMessage, limit = MAX_BODY_BYTES) => readHttpBody(req, limit)

async function readJson(req: import('node:http').IncomingMessage, limit = MAX_BODY_BYTES): Promise<RequestBody> {
  const buf = await readBody(req, limit)
  if (!buf.length) return {} as RequestBody
  try { return JSON.parse(buf.toString('utf8')) } catch { throw Object.assign(new Error('Invalid JSON body'), { status: 400 }) }
}

/**
 * Generates a ready-to-run `engine/test/<slug>.mjs` regression check from a captured bug bookmark & assertion. The
 * script is an ordinary engine check (test/kit.mjs): its own page server and WebGPU Chrome after a GPU turn, the
 * bookmarked view, the world settled (`still`), then zero WebGPU faults, critical anomalies, page errors and
 * console errors, a frame-time bound (`timed`, measured again alone on a busy GPU), and a composite picture of the
 * view (`realmShot`) kept as evidence. It must fail before the fix and pass on the fix branch:
 *   cd engine && node test/<slug>.mjs [--shots <dir>]
 */
export function buildRegressionTestSource({ slug, title, bookmark, assert: assertSpec = {} }: RegressionTestInput) {
  const nums = (v: unknown, n: number, fallback: number[]) => (Array.isArray(v) && v.length === n && v.every((x) => Number.isFinite(Number(x))) ? v.map((x) => Number(Number(x).toFixed(2))) : fallback)
  const at = nums(bookmark?.at, 3, [0, 40, 0])
  const look = nums(bookmark?.look, 2, [0, -10])
  const hour = Number.isFinite(Number(bookmark?.hour)) && bookmark?.hour !== null ? Number(bookmark!.hour) : null
  const weather = typeof bookmark?.weather === 'string' && /^[a-z]+$/.test(bookmark.weather) ? bookmark.weather : null
  const maxFrameMs = Number.isFinite(Number(assertSpec.maxFrameMs)) ? Number(assertSpec.maxFrameMs) : 33
  // Derive route pathname and safe realm/bay params from the bookmark's own reproUrl / realm (#391).
  let pathname = '/city'
  const extraParams: string[] = []
  let sawRealm = false
  if (typeof bookmark?.reproUrl === 'string' && bookmark.reproUrl) {
    try {
      const u = new URL(bookmark.reproUrl)
      if (/^\/[a-zA-Z0-9_./-]*$/.test(u.pathname) && !u.pathname.includes('..')) pathname = u.pathname
      for (const key of ['realm', 'bay']) {
        const val = u.searchParams.get(key)
        if (val && /^[a-zA-Z0-9_-]{1,64}$/.test(val)) {
          extraParams.push(`${key}=${val}`)
          if (key === 'realm') sawRealm = true
        }
      }
    } catch { /* ignore malformed reproUrl */ }
  }
  if (!sawRealm && typeof bookmark?.realm === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(bookmark.realm)) {
    extraParams.push(`realm=${bookmark.realm}`)
  }
  // Numbers and safe lowercase/slug words only, so the address is written plainly (commas and all) and nothing else gets in.
  const query = [`fly=0`, `at=${at.join(',')}`, `look=${look.join(',')}`, ...(hour !== null ? [`hour=${hour}`] : []), ...(weather ? [`weather=${weather}`] : []), ...extraParams].join('&')
  const name = String(title || slug).replace(/[\r\n]+/g, ' ').slice(0, 120)
  return `// Auto-generated regression check from Voxelwright Studio (#98): ${name}
// It must fail before the fix and pass on the fix branch:
//   cd engine && node test/${slug}.mjs [--shots <dir>]
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { arg, realmShot, start, still, timed } from './kit.mjs'

const SLUG = ${JSON.stringify(slug)}
const ROUTE = ${JSON.stringify(`${pathname}?${query}`)}
const MAX_FRAME_MS = ${maxFrameMs}
const shots = arg('shots', join(homedir(), '.village', 'engine', 'studio', 'regressions'))

const { url, page: open, check, finish } = await start()
const page = await open()
const consoleErrors = []
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 300)) })
await page.goto(url + ROUTE)
await page.waitForFunction(() => globalThis.engine?.recorder, null, { timeout: 90_000 })
await still(page)

const health = await page.evaluate(() => {
  const e = globalThis.engine, summary = e.recorder?.summary?.() ?? null
  return { faults: e.gpu?.faults ?? [], critical: summary?.criticalCount ?? 0, pose: [e.pose.x, e.pose.y, e.pose.z].map((n) => Math.round(n * 10) / 10) }
})
check(health.faults.length === 0, \`zero WebGPU faults at \${health.pose.join(', ')}\${health.faults.length ? \`: \${health.faults.slice(-3).join(' | ')}\` : ''}\`)
check(health.critical === 0, \`zero critical recorder anomalies (got \${health.critical})\`)

// The median frame over a second and a half of the page's own frames (engine.frameMs).
const measure = () => page.evaluate(() => new Promise((done) => {
  const seen = [], until = performance.now() + 1500
  const tick = () => {
    seen.push(globalThis.engine.frameMs)
    if (performance.now() < until) requestAnimationFrame(tick)
    else { seen.sort((a, b) => a - b); done(seen[seen.length >> 1] ?? 0) }
  }
  requestAnimationFrame(tick)
}))
await timed({ check, measure, passes: (ms) => ms <= MAX_FRAME_MS, say: (ms) => \`median frame \${ms.toFixed(1)} ms within \${MAX_FRAME_MS} ms\` })

mkdirSync(shots, { recursive: true })
const shot = join(shots, \`\${SLUG}.png\`)
try {
  await realmShot(page, shot)
  check(true, \`evidence: \${shot}\`)
} catch (e) {
  check(false, \`the view could not be captured whole: \${e.message}\`)
}
check(consoleErrors.length === 0, \`zero console errors\${consoleErrors.length ? \`: \${consoleErrors.slice(-3).join(' | ')}\` : ''}\`)
await finish(SLUG)
`
}

export async function createStudioBridge({
  port = 5764,
  gameUrl = 'http://127.0.0.1:5740',
  secret = randomBytes(18).toString('base64url'),
  studioDir = DEFAULT_STUDIO_DIR,
  capturesDir = DEFAULT_CAPTURES_DIR,
  turnIdleMs,
  idleMs,
  writeRuntimeState = true,
  autoConnectT3 = true,
  t3Bin,
  t3StateDir,
  say = () => {},
}: StudioBridgeOptions = {}) {
  const t3 = new T3ConnectionManager({ storePath: join(studioDir, 'environments.json') })
  const hub = new GameSessionHub({
    capturesDir,
    defaultGameUrl: gameUrl,
    ...(turnIdleMs !== undefined ? { turnIdleMs } : {}),
    ...(idleMs !== undefined ? { idleMs } : {}),
  })
  const shaders = shaderRequests()
  // mcp.mjs is still JavaScript, and its `= {}` default leaves `shaders` out of the type read from it.
  const mcp = createMcpHandler(hub, { shaders } as object)
  const uiSockets = new Set<import('./ws-server.ts').StudioWebSocket>() // StudioWebSocket instances from in-game Studio UI (/studio/ws/t3)
  const uiSubs = new Map<import('./ws-server.ts').StudioWebSocket, Map<unknown, () => void>>() // each socket's subscriptions

  const broadcastToUi = (msg: object) => {
    const frame = JSON.stringify(msg)
    for (const ws of uiSockets) {
      if (ws.open) ws.send(frame)
    }
  }

  t3.onEvent((ev) => broadcastToUi({ channel: 't3', ...ev }))
  hub.onEvent((ev) => broadcastToUi({ channel: 'game', ...ev }))

  const corsHeaders = (req: import('node:http').IncomingMessage): Record<string, string> => {
    const origin = req.headers.origin
    return {
      ...(origin && isLocalOrigin(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Studio-Secret, Authorization',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Cache-Control': 'no-store',
    }
  }

  const sendJson = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse<import('node:http').IncomingMessage> & { req: import('node:http').IncomingMessage; }, status: number, data: unknown) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) })
    res.end(JSON.stringify(data))
  }

  // Bridge-lifetime worktree-scoped tokens for `GET /studio/api/worktree/core.wasm` so `engine.recore(url)`
  // (page, sector makers, shadow worker, and any worker re-hired later in the session) can fetch the built wasm
  // without putting X-Studio-Secret in URLs and without 401 expiry causing silent core reverts (#391).
  const WASM_TOKENS_MAX = 32
  const wasmTokens = new Map<string, string>() // token -> worktree (resolved path)
  const issueWasmToken = (worktreePath: string) => {
    const abs = canonicalPath(worktreePath)
    for (const [tok, wt] of wasmTokens) {
      if (wt === abs) {
        // Refresh LRU order and reuse stable token for this worktree while bridge stays up.
        wasmTokens.delete(tok)
        wasmTokens.set(tok, abs)
        return tok
      }
    }
    const token = randomBytes(18).toString('base64url')
    wasmTokens.set(token, abs)
    while (wasmTokens.size > WASM_TOKENS_MAX) {
      const oldest = wasmTokens.keys().next().value
      if (oldest !== undefined) wasmTokens.delete(oldest)
      else break
    }
    return token
  }
  const hasValidWasmToken = (url: URL) => {
    const tok = url.searchParams.get('token')
    const wt = url.searchParams.get('worktree')
    if (!tok || !wt) return false
    const allowed = wasmTokens.get(tok)
    if (!allowed) return false
    return allowed === canonicalPath(wt)
  }

  const authorized = (req: import('node:http').IncomingMessage, url: URL) => {
    const presented = req.headers['x-studio-secret'] ?? url.searchParams.get('secret') ?? ''
    if (safeEqual(String(presented), secret)) return true
    if (req.method === 'GET' && url.pathname === '/studio/api/worktree/core.wasm' && hasValidWasmToken(url)) return true
    return false
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      if (!isLocalHost(req.headers.host)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        return res.end('loopback host only')
      }
      if (!isLocalOrigin(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        return res.end('foreign origin refused')
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders(req))
        return res.end()
      }
      if (url.pathname === '/studio/health' && req.method === 'GET') {
        return sendJson(req, res, 200, { ok: true, bridge: 'voxelwright-studio', version: 1 })
      }
      if (!authorized(req, url)) {
        return sendJson(req, res, 401, { error: 'Missing or invalid X-Studio-Secret' })
      }

      // ── MCP Streamable HTTP endpoint (voxelwright-game) ──
      if (url.pathname === '/mcp' && req.method === 'POST') {
        const body = await readJson(req)
        const reply = await mcp.handleJsonRpc(body)
        if (reply === null) {
          res.writeHead(204, corsHeaders(req))
          return res.end()
        }
        return sendJson(req, res, 200, reply)
      }

      // ── Studio Status ──
      if (url.pathname === '/studio/status' && req.method === 'GET') {
        const localT3 = await discoverLocalT3Server(t3StateDir).catch(() => null)
        return sendJson(req, res, 200, {
          ok: true,
          bridgeUrl: `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`,
          gameUrl,
          environments: t3.list(),
          activeEnvironmentId: t3.activeEnvironmentId,
          localT3: localT3 ? { origin: localT3.origin, label: localT3.descriptor?.label ?? 'Local T3 Code', environmentId: localT3.descriptor?.environmentId ?? null, serverVersion: localT3.serverVersion } : null,
          sessions: hub.listSessions(),
          extensionTools: hub.listExtensionTools(),
        })
      }

      // ── T3 Code Environments & Pairing ──
      if (url.pathname === '/studio/api/t3/environments' && req.method === 'GET') {
        return sendJson(req, res, 200, { environments: t3.list(), activeEnvironmentId: t3.activeEnvironmentId })
      }
      if (url.pathname === '/studio/api/t3/discover' && req.method === 'GET') {
        const local = await discoverLocalT3Server(t3StateDir)
        return sendJson(req, res, 200, { local })
      }
      if (url.pathname === '/studio/api/t3/auto-connect' && req.method === 'POST') {
        const summary = await t3.autoConnectLocal({ stateDir: t3StateDir, t3Bin })
        return sendJson(req, res, 200, { environment: summary, environments: t3.list() })
      }
      if (url.pathname === '/studio/api/t3/pair' && req.method === 'POST') {
        const body = await readJson(req)
        const summary = body.accessToken && body.httpBaseUrl
          ? await t3.connectDirect(body)
          : await t3.pair(body)
        return sendJson(req, res, 200, { environment: summary, environments: t3.list() })
      }
      if (url.pathname === '/studio/api/t3/active' && req.method === 'POST') {
        const body = await readJson(req)
        t3.setActive(body.environmentId)
        return sendJson(req, res, 200, { activeEnvironmentId: t3.activeEnvironmentId, environments: t3.list() })
      }
      if (url.pathname === '/studio/api/t3/environment' && req.method === 'DELETE') {
        const envId = url.searchParams.get('environmentId')
        const removed = await t3.remove(envId)
        return sendJson(req, res, 200, { removed, environments: t3.list() })
      }

      // ── Generic T3 RPC / HTTP passthroughs (covers 100% of T3 Code iOS endpoints) ──
      if (url.pathname === '/studio/api/t3/rpc' && req.method === 'POST') {
        const body = await readJson(req)
        const client = t3.get(body.environmentId)
        if (!client) return sendJson(req, res, 404, { error: 'No T3 environment connected' })
        const result = await client.call(body.method, body.payload ?? {}, { timeoutMs: body.timeoutMs ?? 30_000 })
        return sendJson(req, res, 200, { ok: true, result })
      }
      if (url.pathname === '/studio/api/t3/http' && req.method === 'POST') {
        const body = await readJson(req)
        const client = t3.get(body.environmentId)
        if (!client) return sendJson(req, res, 404, { error: 'No T3 environment connected' })
        const result = await client.httpJson(body.method ?? 'GET', body.path, {
          body: body.body,
          orchestration: body.orchestration === true || String(body.path ?? '').startsWith('/api/orchestration'),
        })
        return sendJson(req, res, 200, { ok: true, result })
      }

      // ── High-level T3 Thread Launch & Bug Dispatch (with attachment upload + UnknownContextRecord) ──
      if (url.pathname === '/studio/api/t3/launch-thread' && req.method === 'POST') {
        const body = await readJson(req)
        const client = t3.get(body.environmentId)
        if (!client) return sendJson(req, res, 404, { error: 'No T3 environment connected' })
        const uploaded = []
        const contextRecords = [...(Array.isArray(body.contextRecords) ? body.contextRecords : [])]
        for (const file of (Array.isArray(body.files) ? body.files : []) as AttachedFile[]) {
          const rawBytes = Buffer.from(String(file.dataBase64).replace(/^data:[^;]+;base64,/, ''), 'base64')
          const att = await client.uploadAttachment({
            name: file.name,
            mimeType: file.mimeType,
            bytes: rawBytes,
            type: file.type,
          })
          uploaded.push({
            id: att.attachmentId,
            type: att.type,
            name: att.name,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
          })
          contextRecords.push({
            kind: att.type === 'image' ? 'image' : 'file',
            label: file.label || att.name,
            attachmentId: att.attachmentId,
            name: att.name,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
          })
        }
        const resLaunch = await client.launchThread({
          projectId: body.projectId,
          title: body.title,
          text: body.text,
          contextRecords,
          attachments: uploaded,
          modelSelection: body.modelSelection,
          runtimeMode: body.runtimeMode ?? 'auto',
          interactionMode: body.interactionMode ?? 'default',
          workspaceStrategy: body.workspaceStrategy,
        })
        return sendJson(req, res, 200, { ok: true, result: resLaunch, attachments: uploaded })
      }

      const compare = url.pathname === '/studio/api/shader/compare'
      if ((compare || url.pathname === '/studio/api/t3/send-message') && req.method === 'POST') {
        const body = await readJson(req)
        const client = t3.get(body.environmentId)
        if (!client) return sendJson(req, res, 404, { error: 'No T3 environment connected' })
        let turn
        if (compare) {
          // An empty id gives '' here, which `?.` does not stop at: it then throws on `agentCanActNow`, not the text below.
          const session = (body.sessionId && hub.getSession(body.sessionId)) as ReturnType<typeof hub.getSession> | undefined
          if (!session?.control.agentCanActNow('mcp')) throw Error('Choose Let Agent Drive in Tools before requesting variations.')
          if (typeof body.source !== 'string' || Buffer.byteLength(body.source) > 8192) throw Error('Shader exceeds size limit')
          // `create` never reads the storage: only `has`, `reopen` and `save` do.
          const document = materialLibrary(null!).create('panel', { source: body.source, instances: { body: {} }, protectedTargets: [], resources: {} })
          const blur = body.budget === 'blur'
          turn = shaders.request({ control: session.control, document, revision: document.revision,
            compare: !blur && body.budget !== 'paint', asset: blur ? 'two-pass blur' : 'body paint',
            target: blur ? { kind: 'param', name: 'radius' } : { kind: 'expression', layer: body.layer, name: 'albedo' },
            brief: body.brief })
          res.once('close', turn.cancel)
        }
        const uploaded = []
        const contextRecords = [...(Array.isArray(body.contextRecords) ? body.contextRecords : [])]
        for (const file of (Array.isArray(body.files) ? body.files : []) as AttachedFile[]) {
          const rawBytes = Buffer.from(String(file.dataBase64).replace(/^data:[^;]+;base64,/, ''), 'base64')
          const att = await client.uploadAttachment({ name: file.name, mimeType: file.mimeType, bytes: rawBytes, type: file.type })
          uploaded.push({ id: att.attachmentId, type: att.type, name: att.name, mimeType: att.mimeType, sizeBytes: att.sizeBytes })
          contextRecords.push({ kind: att.type === 'image' ? 'image' : 'file', label: file.label || att.name, attachmentId: att.attachmentId, name: att.name, mimeType: att.mimeType, sizeBytes: att.sizeBytes })
        }
        if (res.destroyed) return
        // Upload may outlive the lease, deadline or selection.
        try { turn?.check() } catch { return sendJson(req, res, 409, { error: 'Comparison expired. Please try again.' }) }
        const result = await client.dispatchMessage({
          threadId: body.threadId,
          text: turn?.prompt ?? body.text,
          contextRecords,
          attachments: uploaded,
          modelSelection: body.modelSelection,
          dispatchMode: body.dispatchMode,
          deliveryIntent: body.deliveryIntent,
          freshContext: body.freshContext,
        })
        if (turn) {
          const proposal = await turn.result
          if (res.destroyed) return
          if (proposal.status === 'proposed' && !proposal.variations) {
            return sendJson(req, res, 200, { answer: proposal.attempts.at(-1)!.answer })
          }
          if (!proposal.variations) throw Error(proposal.attempts.at(-1)?.diagnostics[0]?.message ?? proposal.status)
          return sendJson(req, res, 200, proposal.variations)
        }
        return sendJson(req, res, 200, { ok: true, result, attachments: uploaded })
      }

      // ── Binary attachment upload ──
      if (url.pathname === '/studio/api/t3/upload' && req.method === 'POST') {
        const envId = url.searchParams.get('environmentId')
        const name = url.searchParams.get('name') || 'capture.png'
        const mimeType = req.headers['content-type'] || url.searchParams.get('mimeType') || 'application/octet-stream'
        const client = t3.get(envId)
        if (!client) return sendJson(req, res, 404, { error: 'No T3 environment connected' })
        const bytes = await readBody(req)
        const att = await client.uploadAttachment({ name, mimeType, bytes })
        return sendJson(req, res, 200, { ok: true, attachment: att })
      }

      // ── CORP-safe T3 signed asset proxy (solves COEP: require-corp in game page!) ──
      if (url.pathname === '/studio/api/t3/asset' && req.method === 'GET') {
        const envId = url.searchParams.get('environmentId')
        const assetPath = url.searchParams.get('path')
        const client = t3.get(envId)
        if (!client || !assetPath) return sendJson(req, res, 400, { error: 'environmentId and path required' })
        // Only allow relative T3 asset paths or URLs on the paired environment's exact origin
        const target = assetPath.startsWith('/') ? `${client.httpBaseUrl}${assetPath}` : assetPath
        if (new URL(target).origin !== new URL(client.httpBaseUrl).origin) {
          return sendJson(req, res, 403, { error: 'Asset URL origin mismatch' })
        }
        const upstream = await client.httpRaw('GET', target)
        const buf = Buffer.from(await upstream.arrayBuffer())
        res.writeHead(upstream.status, {
          'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Cache-Control': 'private, max-age=300',
          ...corsHeaders(req),
        })
        return res.end(buf)
      }

      // ── Voice transcription proxy (/api/voice/transcribe) ──
      if (url.pathname === '/studio/api/t3/voice/transcribe' && req.method === 'POST') {
        const envId = url.searchParams.get('environmentId')
        const cloudProvider = url.searchParams.get('provider') || undefined
        const model = url.searchParams.get('model') || undefined
        const client = t3.get(envId)
        if (!client) return sendJson(req, res, 404, { error: 'No T3 environment connected' })
        const bytes = await readBody(req)
        const result = await client.transcribeVoice(bytes, {
          contentType: req.headers['content-type'] || 'audio/webm',
          cloudProvider,
          model,
        })
        return sendJson(req, res, 200, { ok: true, result })
      }

      // ── Game Hub REST API (for scripts, CI, and UI actions) ──
      if (url.pathname === '/studio/api/game/sessions' && req.method === 'GET') {
        return sendJson(req, res, 200, { sessions: hub.listSessions(), extensionTools: hub.listExtensionTools() })
      }
      if (url.pathname === '/studio/api/game/spawn' && req.method === 'POST') {
        const body = await readJson(req)
        const session = await hub.spawnHeadless(body)
        return sendJson(req, res, 200, { ok: true, session })
      }
      if (url.pathname === '/studio/api/game/close' && req.method === 'POST') {
        const body = await readJson(req)
        const result = await hub.closeSession(body.sessionId, { agentId: body.agentId ?? '*' })
        return sendJson(req, res, 200, { ok: true, result })
      }
      if (url.pathname === '/studio/api/game/invoke' && req.method === 'POST') {
        const body = await readJson(req)
        const result = await hub.invoke(body)
        return sendJson(req, res, 200, { ok: true, result })
      }
      if (url.pathname === '/studio/api/game/control' && req.method === 'POST') {
        const body = await readJson(req)
        const s = hub.getSession(body.sessionId)
        if (!s) return sendJson(req, res, 404, { error: 'Session not found' })
        const control = body.action === 'release'
          ? await s.control.releaseHuman(body.viewerId ?? '*')
          : s.control.takeHuman(body.viewerId ?? 'human')
        return sendJson(req, res, 200, { ok: true, control })
      }
      if (url.pathname === '/studio/api/game/regression-test' && req.method === 'POST') {
        const body = await readJson(req)
        const slug = String(body.slug || 'bug-regression').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'bug-regression'
        const source = buildRegressionTestSource({ slug, title: body.title, bookmark: body.bookmark, assert: body.assert })
        return sendJson(req, res, 200, { ok: true, filename: `engine/test/${slug}.mjs`, source })
      }

      // ── Worktree Verification & Live core.wasm Hot-Swap ──
      if (url.pathname === '/studio/api/worktree/list' && req.method === 'GET') {
        return sendJson(req, res, 200, { worktrees: await hub.listWorktrees() })
      }
      if (url.pathname === '/studio/api/worktree/verify' && req.method === 'POST') {
        const body = await readJson(req)
        const result = await hub.verifyWorktree(body)
        return sendJson(req, res, 200, { ok: true, result })
      }
      if (url.pathname === '/studio/api/worktree/core.wasm' && req.method === 'GET') {
        const wt = url.searchParams.get('worktree')
        if (!wt) return sendJson(req, res, 400, { error: 'worktree query parameter required' })
        const known = await hub.listWorktrees()
        const abs = canonicalPath(wt)
        if (!known.some((w) => canonicalPath(w.path!) === abs)) {
          return sendJson(req, res, 403, { error: 'Not a registered git worktree of this repo' })
        }
        const wasmPath = join(abs, 'engine', 'page', 'core.wasm')
        if (!existsSync(wasmPath)) return sendJson(req, res, 404, { error: 'core.wasm not built in worktree' })
        const bytes = await readFile(wasmPath)
        res.writeHead(200, { 'Content-Type': 'application/wasm', ...corsHeaders(req) })
        return res.end(bytes)
      }

      // ── Context helper preview ──
      if (url.pathname === '/studio/api/context/preview' && req.method === 'POST') {
        const body = await readJson(req)
        return sendJson(req, res, 200, buildGameMessageContext(body))
      }

      sendJson(req, res, 404, { error: `Not found: ${url.pathname}` })
    } catch (err) {
      const status = typeof (err as HttpError)?.status === 'number' ? (err as HttpError).status! : 500
      if (!res.headersSent) sendJson(req, res, status, { error: (err as HttpError)?.message ?? String(err) })
    }
  })

  // ── WebSocket Upgrades: `/studio/ws/t3` (Studio UI) and `/studio/ws/game` (Game Control Runtime) ──
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    if (!isLocalHost(req.headers.host) || !isLocalOrigin(req.headers.origin) || !authorized(req, url)) {
      return rejectUpgrade(socket, 403, 'Forbidden')
    }
    if (url.pathname === '/studio/ws/game') {
      const ws = acceptWebSocket(req, socket, head)
      if (!ws) return
      hub.attachSocket(ws, {
        sessionId: url.searchParams.get('session') || undefined,
        kind: url.searchParams.get('headless') === '1' ? 'headless' : 'live',
      })
      return
    }
    if (url.pathname === '/studio/ws/t3') {
      const ws = acceptWebSocket(req, socket, head)
      if (!ws) return
      uiSockets.add(ws)
      const subs = new Map<unknown, () => void>()
      uiSubs.set(ws, subs)
      ws.sendJson({
        type: 'init',
        environments: t3.list(),
        activeEnvironmentId: t3.activeEnvironmentId,
        sessions: hub.listSessions(),
      })

      ws.on('message', async (raw) => {
        let msg: UiMessage | null
        try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) } catch { return }
        if (!msg || typeof msg !== 'object') return

        if (msg.type === 'rpc' && msg.id !== undefined) {
          const client = t3.get(msg.environmentId)
          if (!client) {
            ws.sendJson({ type: 'rpc.result', id: msg.id, ok: false, error: 'No T3 environment connected' })
            return
          }
          try {
            const result = await client.call(msg.method, msg.payload ?? {}, { timeoutMs: msg.timeoutMs ?? 30_000 })
            ws.sendJson({ type: 'rpc.result', id: msg.id, ok: true, result })
          } catch (err) {
            ws.sendJson({ type: 'rpc.result', id: msg.id, ok: false, error: (err as Error)?.message ?? String(err) })
          }
          return
        }

        if (msg.type === 'subscribe' && msg.subId) {
          const client = t3.get(msg.environmentId)
          if (!client) {
            ws.sendJson({ type: 'sub.event', subId: msg.subId, event: { _streamError: 'No T3 environment connected' } })
            return
          }
          subs.get(msg.subId)?.()
          const unsub = client.subscribe(msg.method, msg.payload ?? {}, (event) => {
            ws.sendJson({ type: 'sub.event', subId: msg.subId, environmentId: client.environmentId, event })
          })
          subs.set(msg.subId, unsub)
          return
        }

        if (msg.type === 'unsubscribe' && msg.subId) {
          subs.get(msg.subId)?.()
          subs.delete(msg.subId)
        }
      })

      ws.on('close', () => {
        for (const unsub of subs.values()) unsub()
        subs.clear()
        uiSubs.delete(ws)
        uiSockets.delete(ws)
      })
      return
    }
    rejectUpgrade(socket, 404, 'Not Found')
  })

  await new Promise<void>((res, rej) => {
    server.once('error', rej)
    server.listen(port, '127.0.0.1', res)
  })

  // A server that listens on TCP has an address with a port.
  const actualPort = (server.address() as import('node:net').AddressInfo).port
  const url = `http://127.0.0.1:${actualPort}`
  hub.setBridgeInfo({ bridgeUrl: url, secret, issueWasmToken })

  await t3.load()
  if (autoConnectT3 && t3.list().length === 0) {
    void t3.autoConnectLocal({ stateDir: t3StateDir, t3Bin })
      .then((env) => say(`auto-connected to local T3 Code (${env.label})`))
      .catch(() => {})
  }

  if (writeRuntimeState) {
    await mkdir(dirname(BRIDGE_STATE_PATH), { recursive: true })
    await writeFile(
      BRIDGE_STATE_PATH,
      JSON.stringify({ version: 1, pid: process.pid, port: actualPort, url, secret, startedAt: new Date().toISOString() }, null, 2),
      { mode: 0o600 },
    )
  }

  const link = `${gameUrl.replace(/\/$/, '')}/city?studio=1&fly=0#studio=${encodeURIComponent(url)}&secret=${encodeURIComponent(secret)}`

  const close = async () => {
    shaders.close()
    wasmTokens.clear()
    for (const ws of [...uiSockets]) ws.close(1001, 'shutdown')
    uiSockets.clear()
    await hub.closeAll()
    t3.dispose()
    if (writeRuntimeState) {
      await rm(BRIDGE_STATE_PATH, { force: true }).catch(() => {})
    }
    await new Promise((res) => { server.closeAllConnections?.(); server.close(res) })
  }

  return { url, port: actualPort, secret, link, t3, hub, mcp, shaders, server, issueWasmToken, close }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const flag = (name: string, fallback: string | undefined) => { const i = args.indexOf(`--${name}`); return i < 0 ? fallback : args[i + 1] }
  const bridge = await createStudioBridge({
    port: Number(flag('port', '5764')),
    gameUrl: flag('game', 'http://127.0.0.1:5740'),
    secret: flag('secret', undefined),
    autoConnectT3: !args.includes('--no-auto-t3'),
    say: (m) => console.log(`[studio] ${m}`),
  })
  console.log(`Voxelwright Studio Bridge listening on ${bridge.url} (loopback only)`)
  console.log(`MCP Streamable HTTP endpoint: ${bridge.url}/mcp`)
  console.log(`\nOpen the game with native T3 Studio + Game-Use enabled:\n\n  ${bridge.link}\n`)
  const shutdown = () => void bridge.close().finally(() => process.exit(0))
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('SIGHUP', shutdown)
}
