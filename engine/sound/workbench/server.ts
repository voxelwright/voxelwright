#!/usr/bin/env node
// Voxelwright Audio Workbench HTTP + MCP Server.
// Local loopback-only developer tool for browsing, auditioning, regenerating (fal.ai / Gemini Lyria 3),
// uploading, importing by link, and saving game sound effects, ambient/vehicle beds, place music,
// and FM car radio stations & playlists — with live SSE updates and Streamable HTTP MCP at `POST /mcp`.
//
// Usage:
//   npm run audio
//   node engine/sound/workbench/server.ts [--port 5750]

import { randomBytes } from 'node:crypto'
import { readBody as readHttpBody, safeEqual as timingSafeEqualStr, type HttpProblem } from '../../http-util.ts'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { foreign, named } from '../../guard.ts'
import { engineModules } from '../../kit/browser.mjs'
import {
  AudioLibraryService,
  DEFAULT_RUNTIME_PATH,
  MAX_UPLOAD_BYTES,
  sanitizeItemForPublic,
  sanitizeStationForPublic,
  sanitizeStatusForPublic,
  type AddTrackOptions,
  type AudioAuth,
  type AudioLibraryOptions,
  type LibraryEvent,
} from './library.ts'
import { createAudioMcpHandler, type AudioToolArguments } from './mcp.ts'
import type { RunningServer } from '../../studio/mcp.ts'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, 'public')
// The Voxelmorphism kit and the engine renderer it draws with, sent from the checkout the way
// engine/kit/tools/serve.mjs sends them: same origin, so they work on loopback and Tailscale Serve alike.
const engineDir = resolve(here, '../..')
const KIT_ROOTS = ['kit', 'blocks', 'probe']
// Of engine/page only the modules that renderer imports: the rest of the folder is the game.
let pageModules: ReturnType<typeof engineModules> | undefined
const isPageModule = (file: string) => (pageModules ??= engineModules()).has(file.split(sep).join('/'))

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm',
  '.ts': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
}

/** Sends a file of the kit or of the renderer it draws with; TypeScript goes out with its types stripped. */
function serveKitFile(res: ServerResponse, path: string) {
  let rel: string
  try {
    rel = decodeURIComponent(path).replace(/^\/+/, '')
  } catch {
    return sendText(res, 400, 'Bad path')
  }
  const file = normalize(join(engineDir, rel))
  const inside = file.slice(engineDir.length + 1)
  // nothing outside the kit's folders and the renderer's own modules, nothing whose name starts with a dot, nothing from node_modules
  if (!file.startsWith(engineDir + sep) || !(KIT_ROOTS.includes(inside.split(sep)[0]) || isPageModule(inside)) || /(^|[/\\])\./.test(inside) || /node_modules/.test(inside)) {
    return sendText(res, 403, 'Forbidden')
  }
  if (!existsSync(file) || !statSync(file).isFile()) return sendText(res, 404, 'Not found')
  const type = MIME[extname(file).toLowerCase()]
  if (!type) return sendText(res, 403, 'Forbidden')
  if (file.endsWith('.ts')) {
    try {
      return sendText(res, 200, stripTypeScriptTypes(readFileSync(file, 'utf8')), type)
    } catch (err) {
      // Reading and stripping a file throw nothing but Errors.
      return sendText(res, 500, `${rel}: ${(err as Error).message}`)
    }
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(readFileSync(file))
}

function isAllowedHost(host: string | undefined, extraHosts: string[] = []) {
  if (!host) return false
  const hostname = String(host).replace(/:\d+$/, '').toLowerCase()
  if (hostname === '[::1]' || named(host)) return true
  return extraHosts.includes(hostname)
}

function isAllowedOrigin(req: IncomingMessage, extraOrigins: string[] = []) {
  const origin = req.headers.origin
  if (!origin) return true
  if (!foreign(req)) return true
  try {
    const u = new URL(origin)
    if (u.hostname === '[::1]' || named(u.host)) return true
    return extraOrigins.includes(u.origin.toLowerCase())
  } catch {
    return false
  }
}

function safeEqual(a: string, b: string) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.length) return false
  return timingSafeEqualStr(a, b)
}

function isLoopbackOnlyHost(host: string | undefined) {
  if (!host) return false
  const h = String(host).replace(/:\d+$/, '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]'
}

function readBody(req: IncomingMessage, limit = MAX_UPLOAD_BYTES) {
  return readHttpBody(req, limit)
}

/** A request's body. It is taken for the fields the routes read, which are the tools' own. */
async function readJson(req: IncomingMessage, limit = 8 * 1024 * 1024): Promise<AudioToolArguments> {
  const buf = await readBody(req, limit)
  if (!buf.length) return {} as AudioToolArguments
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw Object.assign(new Error('Invalid JSON request body'), { status: 400 })
  }
}

function sendJson(res: ServerResponse, code: number, data: unknown) {
  const body = JSON.stringify(data)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function sendText(res: ServerResponse, code: number, text: string, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

/** Streams an audio file with HTTP Range support so browser audio scrubbing is instant. */
function serveAudioFile(req: IncomingMessage, res: ServerResponse, baseDir: string, relPath: string, { cacheControl = 'no-store' }: { cacheControl?: string } = {}) {
  let decoded: string
  try {
    decoded = decodeURIComponent(relPath)
  } catch {
    return sendText(res, 400, 'Bad path')
  }
  const cleanRel = normalize(decoded).replace(/^[/\\]+/, '')
  if (cleanRel.startsWith('..') || cleanRel.includes(`..${sep}`)) {
    return sendText(res, 403, 'Forbidden')
  }
  const abs = resolve(baseDir, cleanRel)
  if (!abs.startsWith(resolve(baseDir) + sep) && abs !== resolve(baseDir)) {
    return sendText(res, 403, 'Forbidden')
  }
  if (!existsSync(abs)) return sendText(res, 404, 'Audio file not found')

  const st = statSync(abs)
  if (!st.isFile()) return sendText(res, 404, 'Audio file not found')

  const mime = MIME[extname(abs).toLowerCase()] || 'application/octet-stream'
  const headOnly = req.method === 'HEAD'
  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m) {
      const start = m[1] ? Number.parseInt(m[1], 10) : 0
      const end = m[2] ? Math.min(st.size - 1, Number.parseInt(m[2], 10)) : st.size - 1
      if (start <= end && start < st.size) {
        res.writeHead(206, {
          'Content-Type': mime,
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(end - start + 1),
          'Cache-Control': cacheControl,
        })
        if (headOnly) { res.end(); return }
        createReadStream(abs, { start, end }).pipe(res)
        return
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': String(st.size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
  })
  if (headOnly) { res.end(); return }
  createReadStream(abs).pipe(res)
}

/** How to run the workbench. Null is as good as left out where a flag may be missing. */
export interface AudioWorkbenchOptions extends Pick<AudioLibraryOptions, 'fetchImpl'> {
  port?: number
  host?: string
  outDir?: string | null
  catalogPath?: string | null
  stagingDir?: string | null
  /** Where a running workbench says its address, for the stdio server. */
  runtimePath?: string
  writeRuntimeState?: boolean
  secret?: string
  /** `hosted` stands behind a proxy that signs people in; only the owner may change a sound. */
  mode?: 'local' | 'hosted'
  /** What the proxy proves itself with, when hosted. */
  originSecret?: string
  ownerEmail?: string | null
  publicOrigin?: string | null
  allowedHosts?: string[]
  /** The folder with the web app. */
  pages?: string
}

export async function createAudioWorkbenchServer({
  port = 5750,
  host = '127.0.0.1',
  outDir,
  catalogPath,
  stagingDir,
  runtimePath = DEFAULT_RUNTIME_PATH,
  writeRuntimeState = true,
  fetchImpl,
  secret = randomBytes(18).toString('base64url'),
  mode = 'local', // 'local' | 'hosted'
  originSecret = process.env.AUDIO_WORKBENCH_ORIGIN_SECRET || '',
  ownerEmail = process.env.AUDIO_WORKBENCH_OWNER_EMAIL || '',
  publicOrigin = process.env.AUDIO_WORKBENCH_PUBLIC_ORIGIN || '',
  allowedHosts = [],
  pages = publicDir,
}: AudioWorkbenchOptions = {}) {
  const hosted = mode === 'hosted'
  const normalizedOwner = String(ownerEmail || '').trim().toLowerCase()
  if (hosted && !originSecret) {
    throw new Error('hosted mode requires originSecret (AUDIO_WORKBENCH_ORIGIN_SECRET)')
  }
  if (hosted && !normalizedOwner) {
    throw new Error('hosted mode requires ownerEmail (AUDIO_WORKBENCH_OWNER_EMAIL)')
  }
  const extraHosts = [...allowedHosts]
  const extraOrigins: string[] = []
  if (publicOrigin) {
    try {
      const u = new URL(publicOrigin)
      extraHosts.push(u.hostname.toLowerCase())
      extraOrigins.push(u.origin.toLowerCase())
    } catch {
      throw new Error(`Invalid publicOrigin: ${publicOrigin}`)
    }
  }

  const sseClients = new Set<ServerResponse>()
  const broadcast = (event: LibraryEvent) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const res of sseClients) {
      try {
        res.write(payload)
      } catch {
        sseClients.delete(res)
      }
    }
  }

  const library = new AudioLibraryService({
    ...(outDir ? { outDir } : {}),
    ...(catalogPath ? { catalogPath } : {}),
    ...(stagingDir ? { stagingDir } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    blockPrivateUrls: hosted,
    onChange: broadcast,
  })

  let boundUrl: string | null = null
  const mcp = createAudioMcpHandler(library, { getServerUrl: () => boundUrl })

  const authInfoFor = (req: IncomingMessage): AudioAuth => {
    if (!hosted) {
      return {
        mode: 'local',
        authenticated: true,
        canEdit: true,
        email: null,
        loginUrl: null,
        logoutUrl: null,
      }
    }
    const suppliedUser = String(req.headers['x-vw-auth-user'] || '').trim().toLowerCase()
    const userOk = Boolean(normalizedOwner) && suppliedUser === normalizedOwner
    return {
      mode: 'access',
      authenticated: userOk,
      canEdit: userOk,
      email: userOk ? suppliedUser : null,
      loginUrl: '/auth/login',
      logoutUrl: '/auth/logout',
    }
  }

  const buildStatusPayload = (auth: AudioAuth) => {
    const raw = library.getStatus({ serverUrl: hosted ? null : boundUrl })
    if (!auth.canEdit) return sanitizeStatusForPublic(raw, auth)
    if (hosted) {
      const { paths: _omitPaths, serverUrl: _omitUrl, ...safe } = raw
      return { ...safe, auth }
    }
    return { ...raw, auth }
  }

  const server = createServer(async (req, res) => {
    try {
      const method = req.method || 'GET'
      const readable = method === 'GET' || method === 'HEAD'
      const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
      const path = reqUrl.pathname

      // Local-only health probe for systemd/monitoring (no secrets or library details leaked).
      const directLoopback = isLoopbackOnlyHost(req.headers.host) && !req.headers['x-forwarded-for']
      if (readable && path === '/health' && (!hosted || directLoopback)) {
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        return sendJson(res, 200, { ok: true, mode })
      }

      if (hosted) {
        const suppliedOriginSecret = String(req.headers['x-vw-origin-secret'] || '')
        if (!safeEqual(suppliedOriginSecret, originSecret)) {
          return sendJson(res, 403, { error: 'Origin secret required' })
        }
      } else {
        if (!isAllowedHost(req.headers.host, extraHosts)) {
          return sendText(res, 403, 'Loopback or tailnet Host required')
        }
        if (!isAllowedOrigin(req, extraOrigins)) {
          return sendText(res, 403, 'Cross-origin requests rejected')
        }
      }

      const url = reqUrl
      const auth = authInfoFor(req)
      const requireOwner = () => {
        if (auth.canEdit) return true
        sendJson(res, 401, { error: 'Owner login required to modify audio', loginUrl: auth.loginUrl || '/auth/login' })
        return false
      }

      // ── Static Web App (local dev only; Cloudflare Static Assets serves hosted UI) ──
      if (!hosted) {
        if (readable && path === '/favicon.ico') {
          res.writeHead(204)
          return res.end()
        }
        if (readable && (path === '/' || path === '/index.html')) {
          const html = readFileSync(join(pages, 'index.html'), 'utf8')
          if (method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
            return res.end()
          }
          return sendText(res, 200, html, MIME['.html'])
        }
        if (readable && (path === '/app.js' || path === '/styles.css')) {
          const filePath = join(pages, path.slice(1))
          // The page's script renamed to TypeScript (#2877) keeps its address, and is sent with its types stripped.
          const typed = !existsSync(filePath) && filePath.replace(/js$/, 'ts')
          if (typed && filePath.endsWith('.js') && existsSync(typed)) return sendText(res, 200, stripTypeScriptTypes(readFileSync(typed, 'utf8')), MIME['.js'])
          if (!existsSync(filePath)) return sendText(res, 404, 'Not found')
          if (method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': MIME[extname(filePath)], 'Cache-Control': 'no-store' })
            return res.end()
          }
          return sendText(res, 200, readFileSync(filePath, 'utf8'), MIME[extname(filePath)])
        }

        if (readable && /^\/(kit|blocks|probe|page)\//.test(path)) {
          return serveKitFile(res, path)
        }
      }

      // ── Audio Files (saved pack + staged drafts) ────────────────────────
      if (readable && path.startsWith('/audio/')) {
        return serveAudioFile(req, res, library.outDir, path.slice('/audio/'.length), {
          cacheControl: hosted ? 'public, max-age=60, stale-while-revalidate=300' : 'no-store',
        })
      }
      if (readable && path.startsWith('/staging/')) {
        if (!requireOwner()) return
        return serveAudioFile(req, res, library.stagingDir, path.slice('/staging/'.length))
      }

      // ── SSE Live Event Stream (for instant UI sync on MCP actions) ──────
      if (method === 'GET' && path === '/api/events') {
        if (!requireOwner()) return
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        })
        res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`)
        sseClients.add(res)
        req.on('close', () => sseClients.delete(res))
        return
      }

      // ── Streamable HTTP MCP Endpoint (`POST /mcp`) ──────────────────────
      if (method === 'POST' && path === '/mcp') {
        if (hosted) {
          if (!requireOwner()) return
        } else {
          const providedSecret = req.headers['x-workbench-secret']
          // Allow either matching per-launch secret (from stdio proxy / external client) or same-origin local browser call.
          if (providedSecret && !safeEqual(String(providedSecret), secret)) {
            return sendText(res, 401, 'Invalid workbench secret')
          }
        }
        const msg = await readJson(req, MAX_UPLOAD_BYTES)
        const reply = await mcp.handleJsonRpc(msg)
        if (reply === null) {
          res.writeHead(204)
          return res.end()
        }
        return sendJson(res, 200, reply)
      }

      // ── REST API for Web App ────────────────────────────────────────────
      if (readable && path === '/api/auth/me') {
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        return sendJson(res, 200, auth)
      }

      if (readable && path === '/api/status') {
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        return sendJson(res, 200, buildStatusPayload(auth))
      }

      if (readable && path === '/api/library') {
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        const rawItems = library.listItems({
          kind: url.searchParams.get('kind') || 'all',
          category: url.searchParams.get('category') || '',
          provider: url.searchParams.get('provider') || '',
          query: url.searchParams.get('query') || '',
          stationId: url.searchParams.get('stationId') || '',
          hasDraft: auth.canEdit && url.searchParams.get('hasDraft') === 'true' ? true : null,
        })
        const rawStations = library.listRadioStations()
        const items = auth.canEdit ? rawItems : rawItems.map((it) => sanitizeItemForPublic(it))
        const stations = auth.canEdit ? rawStations : rawStations.map((st) => sanitizeStationForPublic(st))
        const drafts = auth.canEdit ? library.loadDrafts() : []
        return sendJson(res, 200, {
          status: buildStatusPayload(auth),
          items,
          stations,
          drafts,
        })
      }

      if (readable && path === '/api/item') {
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        const id = url.searchParams.get('id') || ''
        const item = library.getItem(id, { includeWaveform: url.searchParams.get('waveform') !== '0' })
        if (!item) return sendJson(res, 404, { error: `Audio item not found: ${id}` })
        if (!auth.canEdit) return sendJson(res, 200, sanitizeItemForPublic(item))
        if (hosted) {
          return sendJson(res, 200, {
            ...item,
            fileDetails: item.fileDetails.map(({ absPath: _omit, ...rest }) => rest),
            drafts: item.drafts.map((d) => ({
              ...d,
              fileDetails: d.fileDetails.map(({ absPath: _omit, ...rest }) => rest),
            })),
          })
        }
        return sendJson(res, 200, item)
      }

      if (method === 'PUT' && path === '/api/item/config') {
        if (!requireOwner()) return
        const body = await readJson(req)
        const { id, ...patch } = body
        const item = library.updateConfig(id, patch)
        return sendJson(res, 200, { updated: true, item })
      }

      if (method === 'POST' && path === '/api/item/regenerate') {
        if (!requireOwner()) return
        const body = await readJson(req)
        const { id, ...opts } = body
        const result = await library.regenerate(id, opts)
        return sendJson(res, 200, result)
      }

      if (method === 'POST' && path === '/api/item/upload') {
        if (!requireOwner()) return
        // Supports either raw binary upload with query params (`?id=...&filename=...`) or JSON with `dataBase64`.
        const ct = String(req.headers['content-type'] || '').toLowerCase()
        if (ct.includes('application/json')) {
          const body = await readJson(req, MAX_UPLOAD_BYTES)
          const { id, dataBase64, filename, ...opts } = body
          const bytes = Buffer.from(String(dataBase64 || '').replace(/^data:[^;]+;base64,/, ''), 'base64')
          const result = library.importBuffer(id, { bytes, filename: filename || 'upload.mp3', ...opts })
          return sendJson(res, 200, result)
        }
        const bytes = await readBody(req, MAX_UPLOAD_BYTES)
        const id = url.searchParams.get('id') || ''
        const filename = url.searchParams.get('filename') || 'upload.mp3'
        const opts = {
          save: url.searchParams.get('save') === 'true',
          normalize: url.searchParams.get('normalize') !== 'false',
          loop: url.searchParams.has('loop') ? url.searchParams.get('loop') === 'true' : undefined,
          lufs: url.searchParams.has('lufs') ? Number(url.searchParams.get('lufs')) : undefined,
          crossfadeSec: url.searchParams.has('crossfadeSec') ? Number(url.searchParams.get('crossfadeSec')) : undefined,
          trimSec: url.searchParams.has('trimSec') ? Number(url.searchParams.get('trimSec')) : undefined,
          variationIndex: url.searchParams.has('variationIndex') && url.searchParams.get('variationIndex') !== ''
            ? Number(url.searchParams.get('variationIndex'))
            : undefined,
        }
        const result = library.importBuffer(id, { bytes, filename, ...opts })
        return sendJson(res, 200, result)
      }

      if (method === 'POST' && path === '/api/item/import-url') {
        if (!requireOwner()) return
        const body = await readJson(req)
        const { id, url: targetUrl, ...opts } = body
        const result = await library.importFromUrl(id, targetUrl, opts)
        return sendJson(res, 200, result)
      }

      // ── Draft Commit / Discard ──────────────────────────────────────────
      if (readable && path === '/api/drafts') {
        if (!requireOwner()) return
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        return sendJson(res, 200, { drafts: library.loadDrafts() })
      }
      if (method === 'POST' && path === '/api/drafts/save-all') {
        if (!requireOwner()) return
        return sendJson(res, 200, library.saveAllDrafts())
      }
      const saveDraftMatch = /^\/api\/drafts\/([^/]+)\/save$/.exec(path)
      if (method === 'POST' && saveDraftMatch) {
        if (!requireOwner()) return
        return sendJson(res, 200, library.saveDraft(decodeURIComponent(saveDraftMatch[1])))
      }
      const delDraftMatch = /^\/api\/drafts\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && delDraftMatch) {
        if (!requireOwner()) return
        return sendJson(res, 200, library.discardDraft(decodeURIComponent(delDraftMatch[1])))
      }

      // ── Radio Stations & Playlists ──────────────────────────────────────
      if (readable && path === '/api/radio/stations') {
        if (method === 'HEAD') { res.writeHead(200); return res.end() }
        const rawStations = library.listRadioStations()
        const stations = auth.canEdit ? rawStations : rawStations.map((st) => sanitizeStationForPublic(st))
        return sendJson(res, 200, { stations })
      }
      if (method === 'POST' && path === '/api/radio/stations') {
        if (!requireOwner()) return
        const body = await readJson(req)
        const station = library.addRadioStation(body)
        return sendJson(res, 201, { station })
      }
      const stationMatch = /^\/api\/radio\/stations\/([^/]+)$/.exec(path)
      if (stationMatch) {
        const stationId = decodeURIComponent(stationMatch[1])
        if (method === 'PATCH') {
          if (!requireOwner()) return
          const body = await readJson(req)
          return sendJson(res, 200, { station: library.updateRadioStation(stationId, body) })
        }
        if (method === 'DELETE') {
          if (!requireOwner()) return
          const force = url.searchParams.get('force') === 'true'
          const deleteFiles = url.searchParams.get('deleteFiles') === 'true'
          return sendJson(res, 200, library.deleteRadioStation(stationId, { force, deleteFiles }))
        }
      }

      const addTrackMatch = /^\/api\/radio\/stations\/([^/]+)\/tracks$/.exec(path)
      if (method === 'POST' && addTrackMatch) {
        if (!requireOwner()) return
        const stationId = decodeURIComponent(addTrackMatch[1])
        const ct = String(req.headers['content-type'] || '').toLowerCase()
        if (ct.includes('application/json')) {
          const body = await readJson(req, MAX_UPLOAD_BYTES)
          const { dataBase64, filePath: _omitFilePath, ...rest } = body
          const opts = { ...rest }
          if (dataBase64) {
            opts.bytes = Buffer.from(String(dataBase64).replace(/^data:[^;]+;base64,/, ''), 'base64')
          }
          const result = await library.addRadioTrack(stationId, opts)
          return sendJson(res, 201, result)
        }
        const bytes = await readBody(req, MAX_UPLOAD_BYTES)
        const opts: AddTrackOptions = {
          sourceType: 'upload',
          bytes,
          filename: url.searchParams.get('filename') || 'track.mp3',
          title: url.searchParams.get('title') || undefined,
          artist: url.searchParams.get('artist') || undefined,
          bpm: url.searchParams.has('bpm') ? Number(url.searchParams.get('bpm')) : undefined,
          lufs: url.searchParams.has('lufs') ? Number(url.searchParams.get('lufs')) : undefined,
          loop: url.searchParams.get('loop') === 'true',
          crossfadeSec: url.searchParams.has('crossfadeSec') ? Number(url.searchParams.get('crossfadeSec')) : undefined,
          normalize: url.searchParams.get('normalize') !== 'false',
          save: url.searchParams.get('save') !== 'false',
        }
        const result = await library.addRadioTrack(stationId, opts)
        return sendJson(res, 201, result)
      }

      const removeTrackMatch = /^\/api\/radio\/stations\/([^/]+)\/tracks\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && removeTrackMatch) {
        if (!requireOwner()) return
        const stationId = decodeURIComponent(removeTrackMatch[1])
        const trackId = decodeURIComponent(removeTrackMatch[2])
        const deleteFile = url.searchParams.get('deleteFile') === 'true'
        return sendJson(res, 200, library.removeRadioTrack(stationId, trackId, { deleteFile }))
      }

      const reorderMatch = /^\/api\/radio\/stations\/([^/]+)\/reorder$/.exec(path)
      if (method === 'PUT' && reorderMatch) {
        if (!requireOwner()) return
        const stationId = decodeURIComponent(reorderMatch[1])
        const body = await readJson(req)
        return sendJson(res, 200, { station: library.reorderRadioTracks(stationId, body.trackIds) })
      }

      return sendJson(res, 404, { error: `Route not found: ${method} ${path}` })
    } catch (err) {
      const code = Number.isInteger((err as HttpProblem | null)?.status) ? (err as HttpProblem).status! : 400
      return sendJson(res, code, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  // A server that listens on TCP has an address with a port.
  const addr = server.address() as AddressInfo
  boundUrl = `http://${host}:${addr.port}`

  if (writeRuntimeState) {
    mkdirSync(dirname(runtimePath), { recursive: true })
    writeFileSync(
      runtimePath,
      JSON.stringify({ pid: process.pid, url: boundUrl, secret, startedAt: new Date().toISOString() }, null, 2) + '\n',
      { mode: 0o600 },
    )
  }

  const close = async () => {
    for (const res of sseClients) {
      try { res.end() } catch { /* ignore */ }
    }
    sseClients.clear()
    if (writeRuntimeState) {
      try {
        if (existsSync(runtimePath)) {
          const cur: Partial<RunningServer> | null = JSON.parse(readFileSync(runtimePath, 'utf8'))
          if (cur?.pid === process.pid) rmSync(runtimePath, { force: true })
        }
      } catch {
        // Ignore cleanup errors.
      }
    }
    await new Promise<void>((r) => server.close(() => r()))
  }

  return { server, url: boundUrl, port: addr.port, secret, library, mcp, close }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = <Fallback extends string | null>(name: string, fallback: Fallback): string | Fallback => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback
  }
  const port = Number(flag('port', process.env.AUDIO_WORKBENCH_PORT || '5750'))
  const host = flag('host', process.env.AUDIO_WORKBENCH_HOST || '127.0.0.1')
  const mode = flag('mode', process.env.AUDIO_WORKBENCH_MODE || 'local')
  const inst = await createAudioWorkbenchServer({
    port,
    host,
    // Any other word runs as `local` does.
    mode: mode as AudioWorkbenchOptions['mode'],
    writeRuntimeState: mode !== 'hosted',
    ...(flag('out', process.env.AUDIO_WORKBENCH_OUT || null) ? { outDir: flag('out', process.env.AUDIO_WORKBENCH_OUT || null) } : {}),
    ...(flag('catalog', process.env.AUDIO_WORKBENCH_CATALOG || null) ? { catalogPath: flag('catalog', process.env.AUDIO_WORKBENCH_CATALOG || null) } : {}),
    ...(flag('staging', process.env.AUDIO_WORKBENCH_STAGING || null) ? { stagingDir: flag('staging', process.env.AUDIO_WORKBENCH_STAGING || null) } : {}),
    ...(flag('owner-email', process.env.AUDIO_WORKBENCH_OWNER_EMAIL || null) ? { ownerEmail: flag('owner-email', process.env.AUDIO_WORKBENCH_OWNER_EMAIL || null) } : {}),
    ...(flag('public-origin', process.env.AUDIO_WORKBENCH_PUBLIC_ORIGIN || null) ? { publicOrigin: flag('public-origin', process.env.AUDIO_WORKBENCH_PUBLIC_ORIGIN || null) } : {}),
  })
  const st = inst.library.getStatus({ serverUrl: inst.url })
  console.log(`Voxelwright Audio Workbench (${mode}) running at ${inst.url}`)
  console.log(`  Library: ${st.counts.sfx} SFX · ${st.counts.beds} beds · ${st.counts.music} music · ${st.counts.radioStations} FM stations (${st.counts.radioTracks} tracks)`)
  console.log(`  Keys:    fal.ai=${st.providers.falKeyPresent ? 'ready' : 'missing'} · Gemini Lyria=${st.providers.geminiKeyPresent ? 'ready' : 'missing'}`)
  if (mode !== 'hosted') console.log(`  MCP:     POST ${inst.url}/mcp  (and stdio: node engine/sound/workbench/mcp.ts)`)

  const shutdown = () => {
    void inst.close().then(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`audio-workbench: ${err.message}`)
    process.exit(1)
  })
}
