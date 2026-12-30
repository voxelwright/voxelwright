// @ts-nocheck
// Shared HTTP server utilities for Voxelwright's Node dev/tool servers (#1500, #1494):
// canonical MIME table, safe root-contained path guard, constant-time secret comparison,
// bounded request body/JSON readers, cached TypeScript type stripping, and async file streaming.
import { timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { extname, relative, resolve } from 'node:path'

/** Canonical MIME table shared across engine HTTP servers. */
export const MIME_TYPES = {
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.html': 'text/html; charset=utf-8',
  '.ts': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.wgsl': 'text/plain; charset=utf-8',
  '.vxshader': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.hms': 'application/octet-stream',
  '.chr': 'application/octet-stream',
  '.mot': 'application/octet-stream',
  '.vlod': 'application/octet-stream',
  '.pack': 'application/octet-stream',
  '.glb': 'model/gltf-binary',
  '.json': 'application/json',
  '.map': 'application/json',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
}

/**
 * Look up the MIME type for a file path by extension.
 * @param {string} filePath
 * @param {string | undefined} [fallback]
 * @returns {string | undefined}
 */
export function mimeOf(filePath: string, fallback: string | undefined = undefined): string | undefined {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? fallback
}

/**
 * True when `targetPath` resolves strictly inside `rootDir` (or equals `rootDir` if `allowEqual` is true).
 * Rejects path traversal (`..`), drive-letter escapes, and prefix-overlap bypasses.
 * @param {string} rootDir
 * @param {string} targetPath
 * @param {boolean} [allowEqual=false]
 */
export function isInsideDir(rootDir: string, targetPath: string, allowEqual: boolean = false) {
  if (typeof targetPath !== 'string' || targetPath.includes('\0')) return false
  const r = relative(resolve(rootDir), resolve(targetPath))
  if (r === '') return allowEqual
  return !r.startsWith('..') && !r.startsWith('/') && !r.startsWith('\\') && !r.includes(':')
}

/**
 * Resolve `relPath` beneath `rootDir`, returning the absolute path or `null` if it escapes `rootDir`.
 * @param {string} rootDir
 * @param {string} relPath
 * @param {boolean} [allowEqual=false]
 * @returns {string | null}
 */
export function safePathUnder(rootDir: string, relPath: string, allowEqual: boolean = false): string | null {
  if (typeof relPath !== 'string' || relPath.includes('\0')) return null
  const candidate = resolve(rootDir, relPath)
  return isInsideDir(rootDir, candidate, allowEqual) ? candidate : null
}

/**
 * Constant-time equality comparison for strings or byte buffers (auth secrets, tokens).
 * @param {string | Uint8Array | null | undefined} a
 * @param {string | Uint8Array | null | undefined} b
 */
export function safeEqual(a: string | Uint8Array | null | undefined, b: string | Uint8Array | null | undefined) {
  if (a == null || b == null) return false
  const ba = typeof a === 'string' ? Buffer.from(a) : Buffer.from(a)
  const bb = typeof b === 'string' ? Buffer.from(b) : Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/**
 * Read a bounded HTTP request body into a Buffer.
 * Rejects with an Error carrying `status: 413` if the body exceeds `limit` bytes.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Buffer>}
 */
export async function readBody(req: import('node:http').IncomingMessage, limit: number = 2 << 20): Promise<Buffer> {
  const parts = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      throw Object.assign(new Error('Request body too large'), { status: 413 })
    }
    parts.push(chunk)
  }
  return Buffer.concat(parts)
}

/**
 * Read a bounded UTF-8 JSON body from an HTTP request.
 * Throws `{ status: 413 }` on overflow and `{ status: 400 }` on invalid JSON (or non-object when `requireObject` is true).
 * @param {import('node:http').IncomingMessage} req
 * @param {{ limit?: number, requireObject?: boolean, emptyAsObject?: boolean }} [opts]
 */
export async function readJson(req: import('node:http').IncomingMessage, { limit = 2 << 20, requireObject = false, emptyAsObject = false }: { limit?: number; requireObject?: boolean; emptyAsObject?: boolean } = {}) {
  const buf = await readBody(req, limit)
  if (!buf.length && emptyAsObject) return {}
  let body
  try {
    body = JSON.parse(buf.toString('utf8'))
  } catch {
    throw Object.assign(new Error('not JSON'), { status: 400 })
  }
  if (requireObject && (!body || typeof body !== 'object' || Array.isArray(body))) {
    throw Object.assign(new Error('expected JSON object'), { status: 400 })
  }
  return body
}

/**
 * Create a bounded LRU cache of `stripTypeScriptTypes` output keyed by absolute path and invalidated by `(mtimeMs, size)`.
 * @param {number} [maxEntries=1024]
 */
export function createTsStripCache(maxEntries: number = 1024) {
  const cache = new Map()
  return {
    /** @param {string} fullPath */
    async read(fullPath: string) {
      const st = await stat(fullPath)
      const hit = cache.get(fullPath)
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        cache.delete(fullPath)
        cache.set(fullPath, hit)
        return hit.code
      }
      const source = await readFile(fullPath, 'utf8')
      const code = stripTypeScriptTypes(source)
      if (cache.size >= maxEntries) {
        cache.delete(cache.keys().next().value)
      }
      cache.set(fullPath, { mtimeMs: st.mtimeMs, size: st.size, code })
      return code
    },
    clear() { cache.clear() },
    get size() { return cache.size },
  }
}

const defaultTsStripCache = createTsStripCache(1024)

/**
 * Read and strip TypeScript types from `fullPath` using the shared bounded `(mtimeMs, size)` cache.
 * @param {string} fullPath
 */
export function readStrippedTs(fullPath: string) {
  return defaultTsStripCache.read(fullPath)
}

/**
 * Stream a file asynchronously to `res` with an explicit `Content-Length`, tearing down the read stream
 * cleanly if the client disconnects early.
 * @param {import('node:http').ServerResponse} res
 * @param {string} fullPath
 * @param {string} contentType
 * @param {{ headers?: Record<string, string>, empty204?: boolean, send?: (res: any, code: number, body: any, type?: string) => void, onMissing?: (err: any) => void }} [opts]
 */
export async function streamFile(res: import('node:http').ServerResponse, fullPath: string, contentType: string, { headers = {}, empty204 = false, send, onMissing } = {}) {
  const reply = send ?? ((r, code, body, type = 'text/plain; charset=utf-8') => {
    r.writeHead(code, { ...headers, 'Content-Type': type })
    r.end(body)
  })
  if (res.destroyed || res.writableEnded) return
  let st: import('node:fs').Stats
  try { st = await stat(fullPath) } catch (err) {
    if (res.destroyed || res.writableEnded) return
    return onMissing ? onMissing(err) : reply(res, 404, 'not here')
  }
  if (res.destroyed || res.writableEnded) return
  if (empty204 && st.size === 0) return reply(res, 204, '')
  res.writeHead(200, { ...headers, 'Content-Type': contentType, 'Content-Length': String(st.size) })
  await new Promise<void>((resolveDone) => {
    const stream = createReadStream(fullPath)
    const finish = () => resolveDone()
    stream.on('error', (err) => {
      if (!res.headersSent) {
        if (onMissing) onMissing(err)
        else reply(res, 404, 'not here')
      } else {
        res.destroy(err)
      }
      finish()
    })
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy()
      finish()
    })
    res.on('finish', finish)
    stream.pipe(res)
  })
}
