// A host of plain files (#419), for looking at what `npm run player` wrote and for measuring it (test/player.mjs):
//
//   node player/serve.ts [--port 5760] [--dir dist]
//
// It is here so that the player is tried as a static site would serve it, and not by the page server, whose
// headers (COOP, COEP, a CSP) a static site does not send.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createReadStream, readFileSync, statSync, type Stats } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { dirname, extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync } from 'node:zlib'

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json; charset=utf-8', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.bay': 'application/octet-stream', '.far': 'application/octet-stream', '.bin': 'application/octet-stream', '.hse': 'application/octet-stream', '.hms': 'application/octet-stream', '.pack': 'application/octet-stream', '.vlod': 'application/octet-stream', '.chr': 'application/octet-stream', '.mot': 'application/octet-stream', '.glb': 'model/gltf-binary', '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.gz': 'application/gzip' }
/**
 * One thing a host was asked for. `wire` and `encoding` are there where a file was sent (status 200). So is `bytes`, its
 * size unpacked, but for a file kept only as `<file>.br` and sent as that: it was never unpacked, so its size is not known.
 */
export interface Asked { path: string; status: number; at: number; accept: string; bytes?: number; wire?: number; encoding?: 'br' | 'identity' }
/** What is at a path, where that is a file (or a link to one). */
const fileAt = (path: string): Stats | null => { try { const s = statSync(path); return s.isFile() ? s : null } catch { return null } }
/** Whether a client takes Brotli, as the realm's host reads it (services/deploy/encoding.ts). Written again here, as a frozen snapshot has this file without `services/` (test/sf-overlay-modules.mjs). */
const takesBrotli = (header: string): boolean => header.split(',').some((part) => {
  const [name, ...params] = part.split(';').map((s) => s.trim().toLowerCase())
  const q = params.find((p) => p.startsWith('q='))
  return name === 'br' && (!q || Number(q.slice(2)) > 0)
})
/** What a request's target names: its path, and whether it climbs (a `..` in it, read before `URL` and `normalize` fold it away). Null where it cannot be read, as with a broken `%`. */
const pathOf = (target: string): { path: string; climbs: boolean } | null => {
  try {
    return { path: decodeURIComponent(new URL(target, 'http://x').pathname), climbs: decodeURIComponent(target.split(/[?#]/)[0]).split(/[/\\]/).includes('..') }
  } catch { return null }
}
/** How a host differs from a release's: see `plain`. */
export interface PlainOptions {
  plainly?: boolean
  /** The status to answer a path with in place of its file; 0 or nothing for the file. */
  fail?: ((path: string) => number | null | undefined) | null
  /** Whether it has answered, or will: then nothing else does. */
  extra?: ((req: IncomingMessage, res: ServerResponse) => unknown) | null
}
/** A host that is up. */
export interface PlainHost { url: string; asked: Asked[]; stop: () => void }

/**
 * A host of plain files, as a static site's is: each file with its usual type, an ETag, and leave to keep it ten
 * minutes (what GitHub Pages sends). No header of the page server's: no COOP, no COEP, no CSP. `asked` is every
 * path it was asked for, what it answered, when (ms since 1970), how many bytes the file holds and how many were
 * sent (`wire`), with what encoding, and what encodings the browser said it takes.
 *
 * As a host set up for a release (#450, sf/release.md) would also do, unless `plainly`: a file with a Brotli copy
 * beside it (`<file>.br`, sf/build.ts) is sent as that copy with `Content-Encoding: br` to a browser that takes it;
 * what is under a `releases/` folder may be kept a year and never asked again (it is named by its hash); and a
 * release's pointer (`current.json`) is asked again every time. `fail(path)`, for the checks, answers a status in
 * place of the file where it says one. `extra(req, res)`, for the checks, answers what it says it has (true).
 *
 * A file there only as `<file>.br` (an assembled release, services/deploy/assemble.ts) is served at its own path all the
 * same: as that copy to a browser that takes it, and unpacked to any other and `plainly`. The copy is sent as it is
 * stored, never unpacked to look at it, as the realm's host does: a broken one goes out as a 200 to a browser that takes
 * Brotli, and is a 500 only where this host has to unpack it. The `.br` path itself is not served.
 *
 * A path with a `..` in it, or that cannot be read, is a 404.
 */
export async function plain(dir: string, host = '127.0.0.1', port = 0, { plainly = false, fail = null, extra = null }: PlainOptions = {}): Promise<PlainHost> {
  const asked: Asked[] = [], root = resolve(dir), inside = root.endsWith(sep) ? root : root + sep
  const server = createServer((req, res) => {
    // A check's own pages and reports (test/sf-phone.mjs), answered before any file.
    if (extra?.(req, res)) return
    // (A request to a server always has an address.)
    const accept = String(req.headers['accept-encoding'] ?? ''), asks = req.url!, target = pathOf(asks), path = target?.path ?? asks
    const missing = () => { asked.push({ path, status: 404, at: Date.now(), accept }); res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found') }
    if (!target) return missing()
    const rel = normalize(path).replace(/^[/\\]+/, ''), file = join(dir, rel)
    const failed = fail?.(path)
    if (failed) { asked.push({ path, status: failed, at: Date.now(), accept }); res.writeHead(failed, { 'Content-Type': 'text/plain' }); return res.end('failed') }
    const served = !target.climbs && resolve(file).startsWith(inside) && extname(rel) in TYPES
    const raw = served ? fileAt(file) : null, packed = served ? fileAt(`${file}.br`) : null, s = raw ?? packed
    if (!s) return missing()
    const etag = `"${s.size.toString(16)}-${Math.round(s.mtimeMs).toString(16)}"`
    const immutable = !plainly && (rel.split(sep).includes('releases') || rel.startsWith(`assets${sep}`) || /^kit[\\/]voxelmorphism-[0-9a-f]+\.css$/.test(rel) || /(?:^|[\\/])loading-[^\\/]+\.webp$/.test(rel))
    const keep = plainly ? 'max-age=600' : immutable ? 'public, max-age=31536000, immutable' : rel.endsWith('current.json') ? 'no-cache' : 'max-age=600'
    const squeezed = !plainly && takesBrotli(accept) ? packed : null
    const headers = { 'Content-Type': TYPES[extname(rel)], ETag: squeezed ? etag.replace(/"$/, '-br"') : etag, 'Last-Modified': s.mtime.toUTCString(), 'Cache-Control': keep, ...(plainly ? {} : { Vary: 'Accept-Encoding' }) }
    if (req.headers['if-none-match'] === headers.ETag) { asked.push({ path, status: 304, at: Date.now(), accept }); res.writeHead(304, headers); return res.end() }
    // Kept only as its Brotli copy, and that is not what was asked for. (Only here is a broken copy found out.)
    let unpacked: Buffer | null = null
    if (!raw && !squeezed) {
      try { unpacked = brotliDecompressSync(readFileSync(`${file}.br`)) } catch (error) {
        console.error(`${path}: its .br copy does not unpack: ${error}`)
        asked.push({ path, status: 500, at: Date.now(), accept }); res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('its .br copy does not unpack')
      }
    }
    const bytes = raw?.size ?? unpacked?.length, wire = squeezed?.size ?? unpacked?.length ?? s.size
    asked.push({ path, status: 200, at: Date.now(), ...(bytes === undefined ? {} : { bytes }), wire, encoding: squeezed ? 'br' : 'identity', accept })
    res.writeHead(200, { ...headers, 'Content-Length': wire, ...(squeezed ? { 'Content-Encoding': 'br' } : {}) })
    if (unpacked) return res.end(unpacked)
    createReadStream(squeezed ? `${file}.br` : file).pipe(res)
  })
  await new Promise<void>((done, reject) => server.once('error', reject).listen(port, host, done))
  // (It listens on a port, not on a pipe: its address is an object.)
  return { url: `http://${host}:${(server.address() as AddressInfo).port}`, asked, stop: () => server.close() }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
  const site = await plain(resolve(dirname(dirname(fileURLToPath(import.meta.url))), arg('dir', 'dist')), '127.0.0.1', Number(arg('port', '5760')))
  console.log(`the player on ${site.url}/player/index.html, two in a page on ${site.url}/player/host.html`)
}
