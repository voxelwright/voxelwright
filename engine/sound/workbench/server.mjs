#!/usr/bin/env node
// Voxelwright Audio Workbench HTTP + MCP Server.
// Local loopback-only developer tool for browsing, auditioning, regenerating (fal.ai / Gemini Lyria 3),
// uploading, importing by link, and saving game sound effects, ambient/vehicle beds, place music,
// and FM car radio stations & playlists — with live SSE updates and Streamable HTTP MCP at `POST /mcp`.
//
// Usage:
//   npm run audio
//   node engine/sound/workbench/server.mjs [--port 5750]

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import { basename, dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { foreign, named } from '../../guard.mjs'
import {
  analyzeAudioFile,
  AudioLibraryService,
  DEFAULT_RUNTIME_PATH,
  MAX_UPLOAD_BYTES,
  sanitizeItemForPublic,
  sanitizeStationForPublic,
  sanitizeStatusForPublic,
} from './library.mjs'
import { bundledDir, localDir } from '../packs/overlay.mjs'
import { PackAssignments, packEntries } from './packs.mjs'
import { createAudioMcpHandler } from './mcp.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const publicDir = join(here, 'public')
// The Voxelmorphism kit and the engine renderer it draws with, sent from the checkout the way
// engine/kit/tools/serve.mjs sends them: same origin, so they work on loopback and Tailscale Serve alike.
const engineDir = resolve(here, '../..')
const KIT_ROOTS = ['kit', 'blocks', 'probe']

const MIME = {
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

/** Sends a file from engine/kit, engine/blocks or engine/probe; TypeScript goes out with its types stripped. */
function serveKitFile(res, path) {
  let rel
  try {
    rel = decodeURIComponent(path).replace(/^\/+/, '')
  } catch {
    return sendText(res, 400, 'Bad path')
  }
  const file = normalize(join(engineDir, rel))
  const inside = file.slice(engineDir.length + 1)
  // nothing outside the three folders, nothing whose name starts with a dot, nothing from node_modules
  if (!file.startsWith(engineDir + sep) || !KIT_ROOTS.includes(inside.split(sep)[0]) || /(^|[/\\])\./.test(inside) || /node_modules/.test(inside)) {
    return sendText(res, 403, 'Forbidden')
  }
  if (!existsSync(file) || !statSync(file).isFile()) return sendText(res, 404, 'Not found')
  const type = MIME[extname(file).toLowerCase()]
  if (!type) return sendText(res, 403, 'Forbidden')
  if (file.endsWith('.ts')) {
    try {
      return sendText(res, 200, stripTypeScriptTypes(readFileSync(file, 'utf8')), type)
    } catch (err) {
      return sendText(res, 500, `${rel}: ${err.message}`)
    }
  }
  res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' })
  res.end(readFileSync(file))
}

function isAllowedHost(host, extraHosts = []) {
  if (!host) return false
  const hostname = String(host).replace(/:\d+$/, '').toLowerCase()
  if (hostname === '[::1]' || named(host)) return true
  return extraHosts.includes(hostname)
}

function isAllowedOrigin(req, extraOrigins = []) {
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

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length === 0 || ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function isLoopbackOnlyHost(host) {
  if (!host) return false
  const h = String(host).replace(/:\d+$/, '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]'
}

async function readBody(req, limit = MAX_UPLOAD_BYTES) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('Payload too large'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJson(req, limit = 8 * 1024 * 1024) {
  const buf = await readBody(req, limit)
  if (!buf.length) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    throw Object.assign(new Error('Invalid JSON request body'), { status: 400 })
  }
}

function sendJson(res, code, data) {
  const body = JSON.stringify(data)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function sendText(res, code, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(code, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

/** Streams an audio file with HTTP Range support so browser audio scrubbing is instant. */
function serveAudioFile(req, res, baseDir, relPath, { cacheControl = 'no-store' } = {}) {
  let decoded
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

export async function createAudioWorkbenchServer({
  port = 5750,
  host = '127.0.0.1',
  outDir,
  catalogPath,
  overlayDir,
  packRoot,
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
} = {}) {
  const hosted = mode === 'hosted'
  const normalizedOwner = String(ownerEmail || '').trim().toLowerCase()
  if (hosted && !originSecret) {
    throw new Error('hosted mode requires originSecret (AUDIO_WORKBENCH_ORIGIN_SECRET)')
  }
  if (hosted && !normalizedOwner) {
    throw new Error('hosted mode requires ownerEmail (AUDIO_WORKBENCH_OWNER_EMAIL)')
  }
  const extraHosts = [...allowedHosts]
  const extraOrigins = []
  if (publicOrigin) {
    try {
      const u = new URL(publicOrigin)
      extraHosts.push(u.hostname.toLowerCase())
      extraOrigins.push(u.origin.toLowerCase())
    } catch {
      throw new Error(`Invalid publicOrigin: ${publicOrigin}`)
    }
  }

  const sseClients = new Set()
  const broadcast = (event) => {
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

  const assignments = new PackAssignments({
    outDir: library.outDir, packRoot,
    overlayDir: overlayDir || (library.outDir === bundledDir ? localDir : join(dirname(library.outDir), '.recorded-sound')),
  })

  let boundUrl = null
  const mcp = createAudioMcpHandler(library, { getServerUrl: () => boundUrl })

  const authInfoFor = (req) => {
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

  const buildStatusPayload = (auth) => {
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
          const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
          if (method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' })
            return res.end()
          }
          return sendText(res, 200, html, MIME['.html'])
        }
        if (readable && (path === '/app.js' || path === '/recordings.js' || path === '/styles.css')) {
          const filePath = join(publicDir, path.slice(1))
          if (!existsSync(filePath)) return sendText(res, 404, 'Not found')
          if (method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': MIME[extname(filePath)], 'Cache-Control': 'no-store' })
            return res.end()
          }
          return sendText(res, 200, readFileSync(filePath, 'utf8'), MIME[extname(filePath)])
        }

        if (readable && /^\/(kit|blocks|probe)\//.test(path)) {
          return serveKitFile(res, path)
        }
      }

      if (path.startsWith('/api/packs/')) {
        if (!requireOwner()) return
        if (readable && path === '/api/packs/catalog') return sendJson(res, 200, packEntries)
        if (readable && path === '/api/packs/suggestions') return sendJson(res, 200, assignments.suggestions(url.searchParams.get('id')))
        if (readable && path === '/api/packs/analysis') {
          const file = url.searchParams.get('file')
          const cue = assignments.cues().find(c => c.id === url.searchParams.get('id'))
          if (!cue?.files.includes(file)) return sendJson(res, 404, {error:'Unknown cue recording'})
          const abs = file.startsWith('recorded/') ? assignments.clip(file) : join(library.outDir, file)
          return sendJson(res, 200, analyzeAudioFile(abs) || {})
        }
        if (readable && path === '/api/packs/cues') return sendJson(res, 200, assignments.cues())
        if (readable && path === '/api/packs/waveform') {
          const { path: file } = assignments.source(url.searchParams.get('id'))
          return sendJson(res, 200, analyzeAudioFile(file))
        }
        if (readable && (path === '/api/packs/source' || path === '/api/packs/clip')) {
          const file = path.endsWith('/source') ? assignments.source(url.searchParams.get('id')).path : assignments.clip(url.searchParams.get('file'))
          return serveAudioFile(req, res, dirname(file), encodeURIComponent(basename(file)))
        }
        const edit = path.match(/^\/api\/packs\/(preview|assign|restore)$/)
        if (method === 'POST' && edit) {
          if (!req.headers['content-type']?.startsWith('application/json')) return sendJson(res, 415, { error: 'Expected JSON' })
          const result = await assignments.edit(await readJson(req, 8192), edit[1])
          if (edit[1] === 'preview') return sendText(res, 200, result, 'audio/mpeg')
          return sendJson(res, 200, result)
        }
        return sendJson(res, 404, { error: 'Unknown pack operation' })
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
          gameCues: assignments.cues(!auth.canEdit),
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
        const opts = {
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
      const code = Number.isInteger(err?.status) ? err.status : 400
      return sendJson(res, code, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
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
          const cur = JSON.parse(readFileSync(runtimePath, 'utf8'))
          if (cur?.pid === process.pid) rmSync(runtimePath, { force: true })
        }
      } catch {
        // Ignore cleanup errors.
      }
    }
    await new Promise((r) => server.close(() => r()))
  }

  return { server, url: boundUrl, port: addr.port, secret, library, assignments, mcp, close }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (name, fallback) => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback
  }
  const port = Number(flag('port', process.env.AUDIO_WORKBENCH_PORT || '5750'))
  const host = flag('host', process.env.AUDIO_WORKBENCH_HOST || '127.0.0.1')
  const mode = flag('mode', process.env.AUDIO_WORKBENCH_MODE || 'local')
  const inst = await createAudioWorkbenchServer({
    port,
    host,
    mode,
    writeRuntimeState: mode !== 'hosted',
    ...(flag('out', process.env.AUDIO_WORKBENCH_OUT || null) ? { outDir: flag('out', process.env.AUDIO_WORKBENCH_OUT || null) } : {}),
    ...(flag('catalog', process.env.AUDIO_WORKBENCH_CATALOG || null) ? { catalogPath: flag('catalog', process.env.AUDIO_WORKBENCH_CATALOG || null) } : {}),
    ...(flag('staging', process.env.AUDIO_WORKBENCH_STAGING || null) ? { stagingDir: flag('staging', process.env.AUDIO_WORKBENCH_STAGING || null) } : {}),
    ...(flag('owner-email', process.env.AUDIO_WORKBENCH_OWNER_EMAIL || null) ? { ownerEmail: flag('owner-email', process.env.AUDIO_WORKBENCH_OWNER_EMAIL || null) } : {}),
    ...(flag('public-origin', process.env.AUDIO_WORKBENCH_PUBLIC_ORIGIN || null) ? { publicOrigin: flag('public-origin', process.env.AUDIO_WORKBENCH_PUBLIC_ORIGIN || null) } : {}),
  })
  const st = inst.library.getStatus({ serverUrl: inst.url })
  const cues = inst.assignments.cues()
  const effects = cues.filter(c => c.id.startsWith('sfx/')).length
  const beds = cues.filter(c => c.id.startsWith('beds/')).length
  const recorded = cues.filter(c => c.from.length).length
  console.log(`Voxelwright Audio Workbench (${mode}) running at ${inst.url}`)
  console.log(`  In game: ${effects} effects · ${beds} beds · ${recorded}/${cues.length} from sound packs`)
  console.log(`  Music:   ${st.counts.music} place tracks · ${st.counts.radioStations} FM stations (${st.counts.radioTracks} radio tracks)`)
  console.log(`  Keys:    fal.ai=${st.providers.falKeyPresent ? 'ready' : 'missing'} · Gemini Lyria=${st.providers.geminiKeyPresent ? 'ready' : 'missing'}`)
  if (mode !== 'hosted') console.log(`  MCP:     POST ${inst.url}/mcp  (and stdio: node engine/sound/workbench/mcp.mjs)`)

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
