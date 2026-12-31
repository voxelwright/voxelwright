// Node dev-server shader hot-swap watcher, debouncer, import cache-buster, and SSE hub (#2883, Wave B1).
// Mounted ONLY by local dev server (`engine/serve.ts`) on loopback — never shipped to production dist.
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  classifyShaderFile,
  formatShaderSseEvent,
  type ShaderClassification,
  type ShaderHotswapEvent,
  type ShaderPassFamily,
  type ShaderSourceKind,
} from '../page/shader-hotswap-classify.ts'

export {
  classifyShaderFile,
  formatShaderSseEvent,
  type ShaderClassification,
  type ShaderHotswapEvent,
  type ShaderPassFamily,
  type ShaderSourceKind,
}

const VALID_HOTSWAP_TOKEN = /^[a-z0-9._-]{1,40}$/i
const RELATIVE_TS_SPEC = /^\.{1,2}\/[^?$#]+?\.ts$/

/** Returns true when a `?hotswap=<token>` query string value is safe to propagate. */
export function isValidHotswapToken(token: string | null | undefined): token is string {
  return typeof token === 'string' && VALID_HOTSWAP_TOKEN.test(token)
}

function isIdentChar(ch: string): boolean {
  const c = ch.charCodeAt(0)
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
}

function skipWsAndComments(source: string, start: number): number {
  let i = start
  const n = source.length
  while (i < n) {
    const ch = source[i]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i++
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      continue
    }
    break
  }
  return i
}

function readQuotedStringEnd(source: string, quoteIdx: number): number {
  const quote = source[quoteIdx]
  let i = quoteIdx + 1
  const n = source.length
  while (i < n) {
    const ch = source[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i
    if (ch === '\n' || ch === '\r') return -1
    i++
  }
  return -1
}

/**
 * Rewrites relative `.ts` import/export specifiers in stripped TypeScript source so browser dynamic
 * `import('/page/march-shade.ts?hotswap=<token>')` recursively evaluates freshly edited submodules.
 * Uses a comment-, string-, and template-literal-aware scanner so text inside comments or strings is never touched.
 */
export function bustRelativeImports(source: string, token: string): string {
  if (!isValidHotswapToken(token)) return source
  const n = source.length
  let out = ''
  let lastEmit = 0
  let i = 0
  let prevNonWsChar = ''
  const templateBraceDepths: number[] = []
  let braceDepth = 0

  const tryRewriteSpecifierAt = (quoteIdx: number): number | null => {
    const q = source[quoteIdx]
    if (q !== "'" && q !== '"') return null
    const endIdx = readQuotedStringEnd(source, quoteIdx)
    if (endIdx < 0) return null
    const spec = source.slice(quoteIdx + 1, endIdx)
    if (RELATIVE_TS_SPEC.test(spec)) {
      out += source.slice(lastEmit, endIdx) + `?hotswap=${token}` + q
      lastEmit = endIdx + 1
    }
    return endIdx + 1
  }

  while (i < n) {
    const ch = source[i]
    // Line comment
    if (ch === '/' && source[i + 1] === '/') {
      i += 2
      while (i < n && source[i] !== '\n') i++
      continue
    }
    // Block comment
    if (ch === '/' && source[i + 1] === '*') {
      i += 2
      while (i + 1 < n && !(source[i] === '*' && source[i + 1] === '/')) i++
      i = Math.min(n, i + 2)
      continue
    }
    // String literal (not in import/from position)
    if (ch === "'" || ch === '"') {
      const end = readQuotedStringEnd(source, i)
      prevNonWsChar = ch
      i = end >= 0 ? end + 1 : i + 1
      continue
    }
    // Template literal (skip literal body, resume scanning inside `${...}` expressions)
    if (ch === '`') {
      i++
      while (i < n) {
        if (source[i] === '\\') { i += 2; continue }
        if (source[i] === '`') { i++; break }
        if (source[i] === '$' && source[i + 1] === '{') {
          templateBraceDepths.push(braceDepth)
          braceDepth++
          i += 2
          prevNonWsChar = '{'
          break
        }
        i++
      }
      continue
    }
    if (ch === '{') {
      braceDepth++
      prevNonWsChar = '{'
      i++
      continue
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      if (templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
        templateBraceDepths.pop()
        i++
        // Continue scanning template literal tail
        while (i < n) {
          if (source[i] === '\\') { i += 2; continue }
          if (source[i] === '`') { i++; prevNonWsChar = '`'; break }
          if (source[i] === '$' && source[i + 1] === '{') {
            templateBraceDepths.push(braceDepth)
            braceDepth++
            i += 2
            prevNonWsChar = '{'
            break
          }
          i++
        }
        continue
      }
      prevNonWsChar = '}'
      i++
      continue
    }
    // Identifiers / keywords (`from`, `import`)
    if (isIdentChar(ch)) {
      const start = i
      while (i < n && isIdentChar(source[i])) i++
      const word = source.slice(start, i)
      const isMemberAccess = prevNonWsChar === '.'
      prevNonWsChar = source[i - 1]
      if (!isMemberAccess && word === 'from') {
        const nextIdx = skipWsAndComments(source, i)
        const after = tryRewriteSpecifierAt(nextIdx)
        if (after !== null) {
          i = after
          prevNonWsChar = source[after - 1]
        }
      } else if (!isMemberAccess && word === 'import') {
        const nextIdx = skipWsAndComments(source, i)
        if (source[nextIdx] === '(') {
          const argIdx = skipWsAndComments(source, nextIdx + 1)
          const after = tryRewriteSpecifierAt(argIdx)
          if (after !== null) {
            i = after
            prevNonWsChar = source[after - 1]
          }
        } else {
          const after = tryRewriteSpecifierAt(nextIdx)
          if (after !== null) {
            i = after
            prevNonWsChar = source[after - 1]
          }
        }
      }
      continue
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') prevNonWsChar = ch
    i++
  }
  return lastEmit === 0 ? source : out + source.slice(lastEmit)
}

export interface ShaderHotswapHubOptions {
  readonly rootDir: string
  readonly debounceMs?: number
  readonly heartbeatMs?: number
  readonly onEvent?: (event: ShaderHotswapEvent) => void
}

export interface ShaderHotswapHub {
  readonly version: number
  readonly clientCount: number
  readonly watching: boolean
  start(): void
  recordFileChange(relPath: string, mtimeMs?: number): ShaderClassification | null
  flush(): ShaderHotswapEvent | null
  handleEvents(req: IncomingMessage, res: ServerResponse): void
  handleStatus(res: ServerResponse): void
  close(): void
}

/**
 * Creates a dev-only shader file watcher + debounced SSE broadcaster (`/ __dev/shader-events`).
 * Watches lazily on `start()` or the first SSE subscriber so unused dev runs allocate zero `fs.watch` handles.
 */
export function createShaderHotswapHub(opts: ShaderHotswapHubOptions): ShaderHotswapHub {
  const debounceMs = Math.max(0, Math.trunc(opts.debounceMs ?? 120))
  const heartbeatMs = Math.max(1000, Math.trunc(opts.heartbeatMs ?? 20_000))
  const clients = new Set<ServerResponse>()
  const watchers: FSWatcher[] = []
  let version = 0
  let watching = false
  let closed = false
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null

  const pendingFiles = new Set<string>()
  const pendingFamilies = new Set<ShaderPassFamily>()
  const pendingEntries = new Set<string>()
  const pendingKinds = new Set<ShaderSourceKind>()
  let latestMtime = 0

  const broadcast = (event: ShaderHotswapEvent) => {
    const frame = formatShaderSseEvent(event)
    for (const res of [...clients]) {
      try {
        res.write(frame)
      } catch {
        clients.delete(res)
      }
    }
    opts.onEvent?.(event)
  }

  const flush = (): ShaderHotswapEvent | null => {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    if (pendingFiles.size === 0) return null
    version++
    const ts = Date.now()
    const stamp = latestMtime > 0 ? Math.trunc(latestMtime) : ts
    const event: ShaderHotswapEvent = {
      type: 'shader-swap',
      version,
      token: `${version}-${stamp}`,
      ts,
      files: [...pendingFiles].sort(),
      families: [...pendingFamilies].sort(),
      entryModules: [...pendingEntries].sort(),
      kinds: [...pendingKinds].sort(),
    }
    pendingFiles.clear()
    pendingFamilies.clear()
    pendingEntries.clear()
    pendingKinds.clear()
    latestMtime = 0
    broadcast(event)
    return event
  }

  const recordFileChange = (relPath: string, mtimeMs?: number): ShaderClassification | null => {
    if (closed) return null
    const info = classifyShaderFile(relPath)
    if (!info) return null
    pendingFiles.add(info.relPath)
    for (const f of info.families) pendingFamilies.add(f)
    for (const m of info.entryModules) pendingEntries.add(m)
    pendingKinds.add(info.kind)
    if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs) && mtimeMs > latestMtime) {
      latestMtime = mtimeMs
    }
    if (debounceTimer) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => { flush() }, debounceMs)
    debounceTimer.unref?.()
    return info
  }

  const watchSubdir = (sub: 'page' | 'shader') => {
    const dir = join(opts.rootDir, sub)
    if (!existsSync(dir)) return
    try {
      const w = watch(dir, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const rel = `${sub}/${String(filename).replaceAll('\\', '/')}`
        let mtime = Date.now()
        try {
          mtime = statSync(join(opts.rootDir, rel)).mtimeMs
        } catch {
          // File may have been transiently renamed by an editor atomic save; keep wall clock.
        }
        recordFileChange(rel, mtime)
      })
      w.on('error', () => {
        // Non-fatal dev watcher error (e.g. watched subdir removed); keep server running.
      })
      watchers.push(w)
    } catch {
      // Platform may lack recursive watch; fail gracefully without breaking dev server.
    }
  }

  const start = () => {
    if (watching || closed) return
    watching = true
    watchSubdir('page')
    watchSubdir('shader')
    heartbeatTimer = setInterval(() => {
      for (const res of [...clients]) {
        try {
          res.write(': ping\n\n')
        } catch {
          clients.delete(res)
        }
      }
    }, heartbeatMs)
    heartbeatTimer.unref?.()
  }

  const handleEvents = (req: IncomingMessage, res: ServerResponse) => {
    if (closed) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('shader hotswap closed')
      return
    }
    start()
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
    })
    res.write(`event: ready\ndata: ${JSON.stringify({ version, active: true })}\n\n`)
    clients.add(res)
    req.on('close', () => { clients.delete(res) })
  }

  const handleStatus = (res: ServerResponse) => {
    const body = JSON.stringify({ active: !closed, watching, version, clients: clients.size })
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  const close = () => {
    if (closed) return
    closed = true
    watching = false
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null }
    for (const w of watchers) {
      try { w.close() } catch { /* already closed */ }
    }
    watchers.length = 0
    for (const res of [...clients]) {
      try { res.end() } catch { /* already ended */ }
    }
    clients.clear()
  }

  return {
    get version() { return version },
    get clientCount() { return clients.size },
    get watching() { return watching },
    start,
    recordFileChange,
    flush,
    handleEvents,
    handleStatus,
    close,
  }
}
