// Keeps the earlier builds' engine chunks served after a deploy (#1732). A Workers deploy replaces the whole asset set,
// so a page still open on the build before asked for a lazy chunk (the GTAO module) only that build had, got
// the 404 page, and WebKit said "Importing a module script failed": the feature stayed off for the session.
//
// Each world deploy writes `/build.json` (BUILD_SCHEMA): the live build's id, commit and main script and, newest first,
// every build whose `/assets/` files it still serves, each file with its SHA-256. A build's id is its commit and a hash
// of its asset set (`buildId`), so a redeploy of one commit with other chunks is another build. The next assemble reads that list from the live origin
// (`--carry-from`) or from a folder holding an earlier output (`--carry`), keeps each earlier build until it has been
// replaced for CARRY_FOR_MS (from the first time it was replaced, kept in its `replaced`), and places its files beside the new ones after checking their bytes. The page reads
// `main` and `commit` to tell a player whose build is no longer live (engine/page/build-skew.ts).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** How long a build's chunks stay after another replaced it: a long session started just before a deploy. */
export const CARRY_FOR_MS = 24 * 3600_000
/** At most this many carried files. A build is about 50; the Free plan allows 20,000 files a version (assemble.mjs). */
export const CARRY_MAX_FILES = 4000
const SAFE_PATH = /^assets\/[A-Za-z0-9._-]+$/
const DIGEST = /^[0-9a-f]{64}$/
/** The `/build.json` layout this file reads and assemble.mjs writes. */
export const BUILD_SCHEMA = 2

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** A build's id: its commit (or `build`) and a short hash of its asset set, paths and digests. */
export function buildId(commit, files) {
  const set = Object.keys(files).sort().map((p) => `${p} ${files[p]}`).join('\n')
  return `${commit || 'build'}-${sha256(set).slice(0, 12)}`
}

/**
 * The earlier builds to keep, newest first, each with the time it was first replaced. `previous` is the live
 * `/build.json`; its first build was live until now, and a later one, unless it says when it was replaced, until the
 * build before it went live. Each build's files are counted once however many builds list them.
 * @param {unknown} previous
 * @param {{ current: string, now: number, keepMs?: number, maxFiles?: number }} o
 * @returns {{ id: string, commit: string, live: string, replaced: string, files: Record<string, string> }[]}
 */
export function planCarry(previous, { current, now, keepMs = CARRY_FOR_MS, maxFiles = CARRY_MAX_FILES }) {
  if (!schemaOk(previous)) return []
  const kept = [], paths = new Set()
  let nextLive = now
  for (const b of previous.builds) {
    if (!b || typeof b.id !== 'string' || typeof b.live !== 'string' || !b.files || typeof b.files !== 'object') break
    const live = Date.parse(b.live)
    if (!Number.isFinite(live)) break
    const firstReplaced = typeof b.replaced === 'string' && Number.isFinite(Date.parse(b.replaced)) ? Date.parse(b.replaced) : nextLive
    nextLive = live
    if (b.id === current) continue // a redeploy of the live build: it is the new build, not an earlier one
    if (now - firstReplaced > keepMs) break
    const own = Object.entries(b.files).filter(([path, sha]) => SAFE_PATH.test(path) && DIGEST.test(sha))
    const fresh = own.filter(([path]) => !paths.has(path)).length
    if (paths.size + fresh > maxFiles) break
    for (const [path] of own) paths.add(path)
    kept.push({ id: b.id, commit: typeof b.commit === 'string' ? b.commit : '', live: b.live, replaced: new Date(firstReplaced).toISOString(), files: Object.fromEntries(own) })
  }
  return kept
}

const schemaOk = (list) => !!list && typeof list === 'object' && list.version === BUILD_SCHEMA && Array.isArray(list.builds)

/**
 * Reads the earlier builds from a folder (an earlier assemble's output, or one `fetchCarry` filled) and returns the
 * builds to keep and the files to place. A build keeps a path in its list only when the bytes there match the digest
 * that build gave it, so the next /build.json says what is served.
 * @returns {{ builds: ReturnType<typeof planCarry>, files: Map<string, string>, dropped: string[], why: string | null }}
 */
export function readCarry(dir, { current, now }) {
  const at = join(dir, 'build.json')
  const files = new Map(), dropped = [], builds = []
  if (!existsSync(at)) return { builds, files, dropped, why: null }
  let previous
  try { previous = JSON.parse(readFileSync(at, 'utf8')) } catch { return { builds, files, dropped, why: `${at} is not JSON` } }
  if (!schemaOk(previous)) return { builds, files, dropped, why: `${at} is not in build schema ${BUILD_SCHEMA}` }
  const digests = new Map()
  const digestOf = (from) => {
    if (!digests.has(from)) digests.set(from, existsSync(from) ? sha256(readFileSync(from)) : null)
    return digests.get(from)
  }
  for (const b of planCarry(previous, { current, now })) {
    const ok = {}
    for (const [path, want] of Object.entries(b.files)) {
      const from = join(dir, path)
      if (digestOf(from) === want) { files.set(path, from); ok[path] = want } else dropped.push(`${path} (${b.id})`)
    }
    builds.push({ ...b, files: ok })
  }
  return { builds, files, dropped, why: null }
}

/** Why a request failed, without its message: a message can hold the headers sent (an Access secret). */
const failure = (error) => String(error?.cause?.code ?? error?.code ?? error?.name ?? 'error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)

/**
 * Fills `dir` with the live origin's `/build.json` and the files of the builds worth keeping. Returns why nothing was
 * carried, or null. A missing list (404) is the first deploy with this step; any other answer (an Access login's
 * redirect, an error, a list in another schema) carries nothing and says so, without failing the deploy: a broken
 * live site is exactly when a deploy must still go out. What it says never holds a header value.
 */
export async function fetchCarry(origin, dir, { current, now, headers = {}, fetcher = fetch } = {}) {
  for (const [name, value] of Object.entries(headers)) {
    if (/[\r\n]/.test(String(value))) return `the ${name} header holds a line break, so it is not sent (check the secret)`
  }
  const get = (path) => fetcher(new URL(path, origin), { headers, redirect: 'manual' })
  let res
  try { res = await get('/build.json') } catch (error) { return `could not reach ${origin}/build.json (${failure(error)})` }
  if (res.status === 404) return `${origin}/build.json is not there yet (the first deploy that writes it)`
  if (res.status !== 200) return `${origin}/build.json answered ${res.status}${res.status >= 300 && res.status < 400 ? ' (a redirect: is the Access service token set?)' : ''}`
  let previous
  try { previous = JSON.parse(await res.text()) } catch { return `${origin}/build.json is not JSON` }
  if (!schemaOk(previous)) return `${origin}/build.json is not in build schema ${BUILD_SCHEMA} (it says version ${JSON.stringify(previous?.version ?? null)})`
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'build.json'), JSON.stringify(previous))
  // Every digest any kept build gives a path: the bytes are kept when they match one, and readCarry lists them only
  // under the builds whose digest they match.
  const want = new Map()
  for (const b of planCarry(previous, { current, now })) {
    for (const [path, sha] of Object.entries(b.files)) { if (!want.has(path)) want.set(path, new Set()); want.get(path).add(sha) }
  }
  const queue = [...want]
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [path, shas] = next
      try {
        const r = await get(`/${path}`)
        if (r.status !== 200) continue
        const bytes = Buffer.from(await r.arrayBuffer())
        if (!shas.has(sha256(bytes))) continue // readCarry drops it and says so
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), bytes)
      } catch { /* readCarry drops it and says so */ }
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker))
  return null
}
