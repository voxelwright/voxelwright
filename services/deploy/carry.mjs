// Keeps the earlier builds' engine chunks served after a deploy (#1732). A Workers deploy replaces the whole asset set,
// so a page still open on the build before asked for a lazy chunk (the GTAO module) only that build had, got
// the 404 page, and WebKit said "Importing a module script failed": the feature stayed off for the session.
//
// Each world deploy writes `/build.json`: the live build's commit and, newest first, every build whose `/assets/`
// files it still serves, each file with its SHA-256. The next assemble reads that list from the live origin
// (`--carry-from`) or from a folder holding an earlier output (`--carry`), keeps each earlier build until it has been
// replaced for CARRY_FOR_MS, and places its files beside the new ones after checking their bytes. The page reads
// `commit` to tell a player whose build is no longer live (engine/page/build-skew.ts).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** How long a build's chunks stay after another replaced it: a long session started just before a deploy. */
export const CARRY_FOR_MS = 24 * 3600_000
/** At most this many carried files. A build is about 50; the Free plan allows 20,000 files a version (assemble.mjs). */
export const CARRY_MAX_FILES = 4000
const SAFE_PATH = /^assets\/[A-Za-z0-9._-]+$/

/**
 * The earlier builds to keep, newest first. `previous` is the live `/build.json`; its first build was live until now,
 * each later one until the build before it in the list went live.
 * @param {unknown} previous
 * @param {{ current: string, now: number, keepMs?: number, maxFiles?: number }} o
 * @returns {{ commit: string, live: string, files: Record<string, string> }[]}
 */
export function planCarry(previous, { current, now, keepMs = CARRY_FOR_MS, maxFiles = CARRY_MAX_FILES }) {
  const builds = previous && typeof previous === 'object' && Array.isArray(previous.builds) ? previous.builds : []
  const kept = []
  let files = 0, replacedAt = now
  for (const b of builds) {
    if (!b || typeof b.commit !== 'string' || typeof b.live !== 'string' || !b.files || typeof b.files !== 'object') break
    const live = Date.parse(b.live)
    if (!Number.isFinite(live)) break
    if (now - replacedAt > keepMs) break
    const own = Object.entries(b.files).filter(([path, sha]) => SAFE_PATH.test(path) && /^[0-9a-f]{64}$/.test(sha))
    if (b.commit !== current) {
      if (files + own.length > maxFiles) break
      files += own.length
      kept.push({ commit: b.commit, live: b.live, files: Object.fromEntries(own) })
    }
    replacedAt = live
  }
  return kept
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * Reads the earlier builds from a folder (an earlier assemble's output, or one `fetchCarry` filled) and returns the
 * builds to keep and the files to place: a file is placed only when its bytes match the SHA-256 its build listed.
 * @returns {{ builds: { commit: string, live: string, files: Record<string, string> }[], files: Map<string, string>, dropped: string[] }}
 */
export function readCarry(dir, { current, now }) {
  const at = join(dir, 'build.json')
  const previous = existsSync(at) ? JSON.parse(readFileSync(at, 'utf8')) : null
  const files = new Map(), dropped = [], builds = []
  for (const b of planCarry(previous, { current, now })) {
    const ok = {}
    for (const [path, want] of Object.entries(b.files)) {
      const from = join(dir, path)
      if (files.get(path) === from) { ok[path] = want; continue }
      if (existsSync(from) && sha256(readFileSync(from)) === want) { files.set(path, from); ok[path] = want } else dropped.push(path)
    }
    builds.push({ ...b, files: ok })
  }
  return { builds, files, dropped }
}

/**
 * Fills `dir` with the live origin's `/build.json` and the files of the builds worth keeping. Returns why nothing was
 * carried, or null. A missing list (404) is the first deploy with this step; any other answer (an Access login's
 * redirect, an error) carries nothing and says so, without failing the deploy: a broken live site is exactly when a
 * deploy must still go out.
 */
export async function fetchCarry(origin, dir, { current, now, headers = {}, fetcher = fetch } = {}) {
  const get = (path) => fetcher(new URL(path, origin), { headers, redirect: 'manual' })
  let res
  try { res = await get('/build.json') } catch (error) { return `could not reach ${origin}/build.json: ${error.message}` }
  if (res.status === 404) return `${origin}/build.json is not there yet (the first deploy that writes it)`
  if (res.status !== 200) return `${origin}/build.json answered ${res.status}${res.status >= 300 && res.status < 400 ? ' (a redirect: is the Access service token set?)' : ''}`
  let previous
  try { previous = JSON.parse(await res.text()) } catch { return `${origin}/build.json is not JSON` }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'build.json'), JSON.stringify(previous))
  const want = new Map()
  for (const b of planCarry(previous, { current, now })) for (const [path, sha] of Object.entries(b.files)) want.set(path, sha)
  const queue = [...want]
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [path, sha] = next
      try {
        const r = await get(`/${path}`)
        if (r.status !== 200) continue
        const bytes = Buffer.from(await r.arrayBuffer())
        if (sha256(bytes) !== sha) continue // readCarry drops it and says so
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), bytes)
      } catch { /* readCarry drops it and says so */ }
    }
  }
  await Promise.all(Array.from({ length: 16 }, worker))
  return null
}
