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
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { foreign, named } from '../../guard.mjs'
import {
  AudioLibraryService,
  DEFAULT_RUNTIME_PATH,
  MAX_UPLOAD_BYTES,
} from './library.mjs'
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

function isAllowedHost(host) {
  if (!host) return false
  const hostname = String(host).replace(/:\d+$/, '').toLowerCase()
  return hostname === '[::1]' || named(host)
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  if (!foreign(req)) return true
  try {
    const u = new URL(origin)
    return u.hostname === '[::1]' || named(u.host)
  } catch {
    return false
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  return timingSafeEqual(Buffer.from(a), Buffer.from(b))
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
function serveAudioFile(req, res, baseDir, relPath) {
  const cleanRel = normalize(decodeURIComponent(relPath)).replace(/^[/\\]+/, '')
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
          'Cache-Control': 'no-store',
        })
        createReadStream(abs, { start, end }).pipe(res)
        return
      }
    }
  }

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': String(st.size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  })
  createReadStream(abs).pipe(res)
}

export async function createAudioWorkbenchServer({
  port = 5750,
  outDir,
  catalogPath,
  stagingDir,
  runtimePath = DEFAULT_RUNTIME_PATH,
  writeRuntimeState = true,
  fetchImpl,
  secret = randomBytes(18).toString('base64url'),
} = {}) {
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
    onChange: broadcast,
  })

  let boundUrl = null
  const mcp = createAudioMcpHandler(library, { getServerUrl: () => boundUrl })

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        return sendText(res, 403, 'Loopback or tailnet Host required')
      }
      if (!isAllowedOrigin(req)) {
        return sendText(res, 403, 'Cross-origin requests rejected')
      }

      const url = new URL(req.url || '/', `http://${req.headers.host}`)
      const path = url.pathname
      const method = req.method || 'GET'

      // ── Static Web App ──────────────────────────────────────────────────
      if (method === 'GET' && path === '/favicon.ico') {
        res.writeHead(204)
        return res.end()
      }
      if (method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = readFileSync(join(publicDir, 'index.html'), 'utf8')
        return sendText(res, 200, html, MIME['.html'])
      }
      if (method === 'GET' && (path === '/app.js' || path === '/styles.css')) {
        const filePath = join(publicDir, path.slice(1))
        if (!existsSync(filePath)) return sendText(res, 404, 'Not found')
        return sendText(res, 200, readFileSync(filePath, 'utf8'), MIME[extname(filePath)])
      }

      if (method === 'GET' && /^\/(kit|blocks|probe)\//.test(path)) {
        return serveKitFile(res, path)
      }

      // ── Audio Files (saved pack + staged drafts) ────────────────────────
      if (method === 'GET' && path.startsWith('/audio/')) {
        return serveAudioFile(req, res, library.outDir, path.slice('/audio/'.length))
      }
      if (method === 'GET' && path.startsWith('/staging/')) {
        return serveAudioFile(req, res, library.stagingDir, path.slice('/staging/'.length))
      }

      // ── SSE Live Event Stream (for instant UI sync on MCP actions) ──────
      if (method === 'GET' && path === '/api/events') {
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
        const providedSecret = req.headers['x-workbench-secret']
        // Allow either matching per-launch secret (from stdio proxy / external client) or same-origin local browser call.
        if (providedSecret && !safeEqual(String(providedSecret), secret)) {
          return sendText(res, 401, 'Invalid workbench secret')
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
      if (method === 'GET' && path === '/api/status') {
        return sendJson(res, 200, library.getStatus({ serverUrl: boundUrl }))
      }

      if (method === 'GET' && path === '/api/library') {
        const items = library.listItems({
          kind: url.searchParams.get('kind') || 'all',
          category: url.searchParams.get('category') || '',
          provider: url.searchParams.get('provider') || '',
          query: url.searchParams.get('query') || '',
          stationId: url.searchParams.get('stationId') || '',
          hasDraft: url.searchParams.get('hasDraft') === 'true' ? true : null,
        })
        const stations = library.listRadioStations()
        const drafts = library.loadDrafts()
        return sendJson(res, 200, {
          status: library.getStatus({ serverUrl: boundUrl }),
          items,
          stations,
          drafts,
        })
      }

      if (method === 'GET' && path === '/api/item') {
        const id = url.searchParams.get('id') || ''
        const item = library.getItem(id, { includeWaveform: url.searchParams.get('waveform') !== '0' })
        if (!item) return sendJson(res, 404, { error: `Audio item not found: ${id}` })
        return sendJson(res, 200, item)
      }

      if (method === 'PUT' && path === '/api/item/config') {
        const body = await readJson(req)
        const { id, ...patch } = body
        const item = library.updateConfig(id, patch)
        return sendJson(res, 200, { updated: true, item })
      }

      if (method === 'POST' && path === '/api/item/regenerate') {
        const body = await readJson(req)
        const { id, ...opts } = body
        const result = await library.regenerate(id, opts)
        return sendJson(res, 200, result)
      }

      if (method === 'POST' && path === '/api/item/upload') {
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
        const body = await readJson(req)
        const { id, url: targetUrl, ...opts } = body
        const result = await library.importFromUrl(id, targetUrl, opts)
        return sendJson(res, 200, result)
      }

      // ── Draft Commit / Discard ──────────────────────────────────────────
      if (method === 'GET' && path === '/api/drafts') {
        return sendJson(res, 200, { drafts: library.loadDrafts() })
      }
      if (method === 'POST' && path === '/api/drafts/save-all') {
        return sendJson(res, 200, library.saveAllDrafts())
      }
      const saveDraftMatch = /^\/api\/drafts\/([^/]+)\/save$/.exec(path)
      if (method === 'POST' && saveDraftMatch) {
        return sendJson(res, 200, library.saveDraft(decodeURIComponent(saveDraftMatch[1])))
      }
      const delDraftMatch = /^\/api\/drafts\/([^/]+)$/.exec(path)
      if (method === 'DELETE' && delDraftMatch) {
        return sendJson(res, 200, library.discardDraft(decodeURIComponent(delDraftMatch[1])))
      }

      // ── Radio Stations & Playlists ──────────────────────────────────────
      if (method === 'GET' && path === '/api/radio/stations') {
        return sendJson(res, 200, { stations: library.listRadioStations() })
      }
      if (method === 'POST' && path === '/api/radio/stations') {
        const body = await readJson(req)
        const station = library.addRadioStation(body)
        return sendJson(res, 201, { station })
      }
      const stationMatch = /^\/api\/radio\/stations\/([^/]+)$/.exec(path)
      if (stationMatch) {
        const stationId = decodeURIComponent(stationMatch[1])
        if (method === 'PATCH') {
          const body = await readJson(req)
          return sendJson(res, 200, { station: library.updateRadioStation(stationId, body) })
        }
        if (method === 'DELETE') {
          const force = url.searchParams.get('force') === 'true'
          const deleteFiles = url.searchParams.get('deleteFiles') === 'true'
          return sendJson(res, 200, library.deleteRadioStation(stationId, { force, deleteFiles }))
        }
      }

      const addTrackMatch = /^\/api\/radio\/stations\/([^/]+)\/tracks$/.exec(path)
      if (method === 'POST' && addTrackMatch) {
        const stationId = decodeURIComponent(addTrackMatch[1])
        const ct = String(req.headers['content-type'] || '').toLowerCase()
        if (ct.includes('application/json')) {
          const body = await readJson(req, MAX_UPLOAD_BYTES)
          const { dataBase64, ...rest } = body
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
        const stationId = decodeURIComponent(removeTrackMatch[1])
        const trackId = decodeURIComponent(removeTrackMatch[2])
        const deleteFile = url.searchParams.get('deleteFile') === 'true'
        return sendJson(res, 200, library.removeRadioTrack(stationId, trackId, { deleteFile }))
      }

      const reorderMatch = /^\/api\/radio\/stations\/([^/]+)\/reorder$/.exec(path)
      if (method === 'PUT' && reorderMatch) {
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
    server.listen(port, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  boundUrl = `http://127.0.0.1:${addr.port}`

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

  return { server, url: boundUrl, port: addr.port, secret, library, mcp, close }
}

async function main() {
  const args = process.argv.slice(2)
  const flag = (name, fallback) => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback
  }
  const port = Number(flag('port', '5750'))
  const inst = await createAudioWorkbenchServer({
    port,
    ...(flag('out', null) ? { outDir: flag('out') } : {}),
    ...(flag('catalog', null) ? { catalogPath: flag('catalog') } : {}),
    ...(flag('staging', null) ? { stagingDir: flag('staging') } : {}),
  })
  const st = inst.library.getStatus({ serverUrl: inst.url })
  console.log(`Voxelwright Audio Workbench running at ${inst.url}`)
  console.log(`  Library: ${st.counts.sfx} SFX · ${st.counts.beds} beds · ${st.counts.music} music · ${st.counts.radioStations} FM stations (${st.counts.radioTracks} tracks)`)
  console.log(`  Keys:    fal.ai=${st.providers.falKeyPresent ? 'ready' : 'missing'} · Gemini Lyria=${st.providers.geminiKeyPresent ? 'ready' : 'missing'}`)
  console.log(`  MCP:     POST ${inst.url}/mcp  (and stdio: node engine/sound/workbench/mcp.mjs)`)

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
