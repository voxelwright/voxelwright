// Keeps the earlier builds' engine chunks and previous live release's tiles served after a deploy (#1732, #2264).
// A Workers deploy replaces the whole asset set, so a page still open on the build before asked for a lazy chunk
// (the GTAO module) or a release tile (`/releases/<hash>/tiles/...`) only that deploy had, got 404s, and either
// lost the feature or streamed holes into the world.
//
// Each world deploy writes `/build.json` (BUILD_SCHEMA): the live build's id, commit, main script and release pin,
// newest first every build whose `/assets/` files it still serves (each file with its SHA-256), and newest first
// every release whose `releases/<id>/` tree it still serves (referencing `releases/<id>/carry.json` by SHA-256 so
// `/build.json` stays compact). A build's id is its commit and a hash of its asset set (`buildId`), so a redeploy of
// one commit with other chunks is another build. The next assemble reads that list from the live origin
// (`--carry-from`) or from a folder holding an earlier output (`--carry`), keeps each earlier build and release until
// it has been replaced for CARRY_FOR_MS (from the first time it was replaced, kept in its `replaced`) within the
// Workers 20,000-file version cap, and places its files beside the new ones after checking their bytes. The page reads
// `main` and `commit` to tell a player whose build is no longer live (engine/page/build-skew.ts).
import { createHash, type BinaryLike } from 'node:crypto'
import { setMaxListeners } from 'node:events'
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** How long a build's chunks or release's tiles stay after another replaced it: a long session started just before a deploy. */
export const CARRY_FOR_MS = 24 * 3600_000
/** Overall deadline for `fetchCarry` (well under the 60-minute deploy job timeout); carry is best-effort and publishes whatever was verified before it expires. */
export const CARRY_TIMEOUT_MS = 10 * 60_000
/** At most this many carried `/assets/` files. A build is about 50; the Free plan allows 20,000 files a version (assemble.ts). */
export const CARRY_MAX_FILES = 4000
/** Cloudflare Workers Free plan static asset limit per version (assemble.ts). */
export const VERSION_MAX_FILES = 20000
/** Headroom reserved for generated files (`404.html`, `robots.txt`, `sw.js`, `_headers`, `build.json`, `carry.json`, audio bank). */
export const VERSION_FILE_RESERVE = 256
/**
 * At most this many carried release files (`releases/<id>/...` plus its `carry.json`). A real assembled SF release
 * holds ~6,412–6,533 files (~6,701–6,822 total with non-release assets), so carrying 1 previous release (~13,100–13,400
 * total files) leaves ~6,600 files of headroom under the 20,000-file limit, while 2 carried releases would exceed it (#2264).
 */
export const CARRY_MAX_RELEASE_FILES = 9000
const SAFE_PATH = /^assets\/[A-Za-z0-9._-]+$/
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/
const DIGEST = /^[0-9a-f]{64}$/
/** The `/build.json` layout this file reads and assemble.ts writes. */
export const BUILD_SCHEMA = 2
/** The `releases/<id>/carry.json` layout listing one release's served files and their SHA-256 digests. */
export const RELEASE_INDEX_SCHEMA = 1

/** A served file's path to the SHA-256 of its bytes. */
export type Digests = Record<string, string>
/** A build as `/build.json` lists it. `replaced`: when another first took its place, so the live one has none. */
export interface ListedBuild { id: string; commit: string; live: string; replaced?: string; files: Digests }
/** An earlier build that is kept. */
export interface CarriedBuild extends ListedBuild { replaced: string }
/** A release as `/build.json` lists it: its `releases/<id>/carry.json`, that file's SHA-256, and how many files it lists. */
export interface ListedRelease { id: string; live: string; replaced?: string; index: string; sha256: string; files: number }
/** An earlier release that is kept. */
export interface CarriedRelease extends ListedRelease { replaced: string }
/** A kept release whose files were read, with the carry index to write for it. */
export interface IndexedRelease extends CarriedRelease { indexText: string }
/** `/build.json` as assemble.ts writes it. */
export interface BuildJson { version: number; id: string; commit: string; main: string | null; release?: string; proto?: number; builds: ListedBuild[]; releases?: ListedRelease[] }
/**
 * The live `/build.json` as a later deploy reads it. Its version and that `builds` is a list are checked (`schemaOk`);
 * each entry is taken for what it should be, and its fields are checked where it is kept.
 */
export interface LiveBuilds { version: number; builds: (ListedBuild | null)[]; releases?: (ListedRelease | null)[] }
/** `releases/<id>/carry.json`: a release's served files. */
export interface ReleaseIndex { version: number; release: string; files: Digests }
/** What a folder of an earlier output gives a new one: what to keep, where each file is, and what was not as listed. */
export interface CarryResult { builds: CarriedBuild[]; releases: IndexedRelease[]; files: Map<string, string>; dropped: string[]; why: string | null }
/** `keepMs`, `maxFiles`: how long a replaced build or release stays, and how many files all of them may have. */
export interface CarryLimits { now: number; keepMs?: number; maxFiles?: number }
/** What the new build is, and how much room it leaves: `versionHeadroom` is the files a version may still take. */
export interface CarryOptions { current: string; currentRelease?: string | null; now: number; versionHeadroom?: number | null; maxFiles?: number; maxReleaseFiles?: number }
/** `headers`: sent with each request (an Access service token). `fetcher`: a stand-in in tests. */
export interface FetchCarryOptions extends CarryOptions { timeoutMs?: number; headers?: Record<string, string>; fetcher?: typeof fetch }
/** What may be read off a thrown value here: none of it is certain to be there. */
export type Thrown = { cause?: { code?: unknown }; code?: unknown; name?: unknown } | null | undefined

export const sha256 = (bytes: NonSharedBuffer | BinaryLike) => createHash('sha256').update(bytes).digest('hex')

/** True when `id` is a safe single path segment for a release hash/pin under `releases/<id>/`. */
export const isSafeReleaseId = (id: unknown): id is string => typeof id === 'string' && SAFE_SEGMENT.test(id) && id !== '.' && id !== '..'

/** True when `relPath` is a safe relative file path under `releases/<id>/` (never `..`, `graph/`, or `carry.json`). */
export function isSafeReleasePath(relPath: string) {
  if (typeof relPath !== 'string' || !relPath || relPath === 'carry.json' || relPath.startsWith('graph/')) return false
  const parts = relPath.split('/')
  return parts.length > 0 && parts.every((part) => isSafeReleaseId(part))
}

/** Path of a release's carry index inside the assembled world folder. */
export const releaseCarryIndexPath = (release: string) => `releases/${release}/carry.json`

/** Deterministic JSON for `releases/<id>/carry.json`, listing every served release file with its SHA-256. */
export function releaseCarryIndex(release: string, files: Digests): string {
  const sorted = Object.fromEntries(Object.keys(files).sort().map((p) => [p, files[p]]))
  return JSON.stringify({ version: RELEASE_INDEX_SCHEMA, release, files: sorted }) + '\n'
}

/** A build's id: its commit (or `build`) and a short hash of its asset set, paths and digests. */
export function buildId(commit: string | null, files: Digests): string {
  const set = Object.keys(files).sort().map((p) => `${p} ${files[p]}`).join('\n')
  return `${commit || 'build'}-${sha256(set).slice(0, 12)}`
}

/**
 * The earlier builds to keep, newest first, each with the time it was first replaced. `previous` is the live
 * `/build.json`; its first build was live until now, and a later one, unless it says when it was replaced, until the
 * build before it went live. Each build's files are counted once however many builds list them.
 */
export function planCarry(previous: unknown, { current, now, keepMs = CARRY_FOR_MS, maxFiles = CARRY_MAX_FILES }: CarryLimits & { current: string }): CarriedBuild[] {
  if (!schemaOk(previous)) return []
  const kept: CarriedBuild[] = [], paths = new Set<string>()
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

/**
 * The earlier releases to keep, newest first, each with the time it was first replaced (#2264). A release is kept
 * whole or dropped whole against `maxFiles` so open tabs never see a half-carried release; releases matching
 * `currentRelease` are skipped because the new build already ships them, letting code-only deploys keep carrying the
 * previous distinct release for the full `keepMs` window.
 */
export function planReleaseCarry(previous: unknown, { currentRelease = null, now, keepMs = CARRY_FOR_MS, maxFiles = CARRY_MAX_RELEASE_FILES }: CarryLimits & { currentRelease?: string | null }): CarriedRelease[] {
  if (!schemaOk(previous) || !Array.isArray(previous.releases)) return []
  const kept: CarriedRelease[] = [], seen = new Set<string>()
  let nextLive = now, usedFiles = 0
  for (const r of previous.releases) {
    if (!r || !isSafeReleaseId(r.id) || typeof r.live !== 'string' || r.index !== releaseCarryIndexPath(r.id) || !DIGEST.test(r.sha256) || !Number.isInteger(r.files) || r.files < 0) break
    const live = Date.parse(r.live)
    if (!Number.isFinite(live)) break
    const firstReplaced = typeof r.replaced === 'string' && Number.isFinite(Date.parse(r.replaced)) ? Date.parse(r.replaced) : nextLive
    nextLive = live
    if (r.id === currentRelease || seen.has(r.id)) continue
    if (now - firstReplaced > keepMs) break
    if (usedFiles + r.files + 1 > maxFiles) break
    usedFiles += r.files + 1
    seen.add(r.id)
    kept.push({ id: r.id, live: r.live, replaced: new Date(firstReplaced).toISOString(), index: r.index, sha256: r.sha256, files: r.files })
  }
  return kept
}

const schemaOk = (list: unknown): list is LiveBuilds => !!list && typeof list === 'object' && (list as Partial<LiveBuilds>).version === BUILD_SCHEMA && Array.isArray((list as Partial<LiveBuilds>).builds)

function parseReleaseIndex(raw: string, expectedRelease: string): [string, string][] | null {
  // Every field is checked below, and each digest by DIGEST.
  let parsed: Partial<ReleaseIndex> | null
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== RELEASE_INDEX_SCHEMA || parsed.release !== expectedRelease || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return null
  }
  const entries = Object.entries(parsed.files).filter(([relPath, sha]) => isSafeReleasePath(relPath) && DIGEST.test(sha))
  // Reject conflicting path prefixes (e.g. both `tiles` and `tiles/1.bay.br` in the same index).
  const dirs = new Set<string>()
  for (const [relPath] of entries) {
    let slash = relPath.indexOf('/')
    while (slash !== -1) {
      dirs.add(relPath.slice(0, slash))
      slash = relPath.indexOf('/', slash + 1)
    }
  }
  for (const [relPath] of entries) {
    if (dirs.has(relPath)) return null
  }
  return entries
}

/** Reads `from` only when it is a regular file (never directories, symlinks, or unreadable entries). */
function readRegularFile(from: string): Buffer | null {
  try {
    if (!lstatSync(from).isFile()) return null
    return readFileSync(from)
  } catch {
    return null
  }
}

/**
 * Reads the earlier builds and releases from a folder (an earlier assemble's output, or one `fetchCarry` filled) and
 * returns the builds and releases to keep and the files to place. A build or release keeps a path in its list only
 * when the bytes there match the digest that build or release gave it, so the next /build.json and carry.json say
 * what is served.
 */
export function readCarry(dir: string, { current, currentRelease = null, now, maxFiles = CARRY_MAX_FILES, maxReleaseFiles = CARRY_MAX_RELEASE_FILES, versionHeadroom = null }: CarryOptions): CarryResult {
  const at = join(dir, 'build.json')
  const files = new Map<string, string>(), dropped: string[] = [], builds: CarriedBuild[] = [], releases: IndexedRelease[] = []
  const rawBuild = readRegularFile(at)
  if (!rawBuild) return { builds, releases, files, dropped, why: existsSync(at) ? `${at} is not a regular file` : null }
  let previous: unknown
  try { previous = JSON.parse(rawBuild.toString('utf8')) } catch { return { builds, releases, files, dropped, why: `${at} is not JSON` } }
  if (!schemaOk(previous)) return { builds, releases, files, dropped, why: `${at} is not in build schema ${BUILD_SCHEMA}` }
  const digests = new Map<string, string | null>()
  const digestOf = (from: string) => {
    if (!digests.has(from)) {
      const bytes = readRegularFile(from)
      digests.set(from, bytes ? sha256(bytes) : null)
    }
    return digests.get(from)
  }
  const assetBudget = versionHeadroom === null ? maxFiles : Math.min(maxFiles, Math.max(0, versionHeadroom))
  for (const b of planCarry(previous, { current, now, maxFiles: assetBudget })) {
    const ok: Digests = {}
    for (const [path, want] of Object.entries(b.files)) {
      const from = join(dir, path)
      if (digestOf(from) === want) { files.set(path, from); ok[path] = want } else dropped.push(`${path} (${b.id})`)
    }
    builds.push({ ...b, files: ok })
  }
  const releaseBudget = versionHeadroom === null ? maxReleaseFiles : Math.min(maxReleaseFiles, Math.max(0, versionHeadroom - files.size))
  let usedReleaseFiles = 0
  for (const r of planReleaseCarry(previous, { currentRelease, now, maxFiles: releaseBudget })) {
    const indexAt = join(dir, r.index)
    const indexBytes = readRegularFile(indexAt)
    if (!indexBytes || sha256(indexBytes) !== r.sha256) { dropped.push(`${r.index} (${r.id})`); continue }
    const entries = parseReleaseIndex(indexBytes.toString('utf8'), r.id)
    if (!entries) { dropped.push(`${r.index} (${r.id})`); continue }
    // Enforce the budget against the actual index entries too, in case build.json under-reported `r.files`.
    if (usedReleaseFiles + entries.length + 1 > releaseBudget) break
    const ok: Digests = {}
    for (const [relPath, want] of entries) {
      const fullPath = `releases/${r.id}/${relPath}`
      const from = join(dir, fullPath)
      if (digestOf(from) === want) { files.set(fullPath, from); ok[relPath] = want } else dropped.push(`${fullPath} (${r.id})`)
    }
    const okCount = Object.keys(ok).length
    if (okCount > 0) {
      const indexText = releaseCarryIndex(r.id, ok)
      usedReleaseFiles += okCount + 1
      releases.push({ ...r, files: okCount, sha256: sha256(indexText), indexText })
    }
  }
  return { builds, releases, files, dropped, why: null }
}

/** Why a request failed, without its message: a message can hold the headers sent (an Access secret). */
const failure = (error: Thrown) => String(error?.cause?.code ?? error?.code ?? error?.name ?? 'error').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)

/**
 * Fills `dir` with the live origin's `/build.json` and the files of the builds and releases worth keeping. Returns why
 * nothing (or only a partial set) was carried, or null. A missing list (404) is the first deploy with this step; any
 * other answer (an Access login's redirect, an error, a list in another schema, or hitting `timeoutMs`) warns without
 * failing the deploy: a broken or slow live site is exactly when a deploy must still go out. What it says never holds
 * a header value.
 */
export async function fetchCarry(origin: string, dir: string, { current, currentRelease = null, now, maxFiles = CARRY_MAX_FILES, maxReleaseFiles = CARRY_MAX_RELEASE_FILES, versionHeadroom = null, timeoutMs = CARRY_TIMEOUT_MS, headers = {}, fetcher = fetch }: FetchCarryOptions = {} as FetchCarryOptions /* the default is the code's; every caller says `current` and `now` */): Promise<string | null> {
  for (const [name, value] of Object.entries(headers)) {
    if (/[\r\n]/.test(String(value))) return `the ${name} header holds a line break, so it is not sent (check the secret)`
  }
  const controller = new AbortController()
  setMaxListeners(0, controller.signal)
  let timedOut = false
  const abortError = () => Object.assign(new Error('carry deadline exceeded'), { name: 'AbortError', code: 'ABORT_ERR' })
  const onDeadline = () => {
    timedOut = true
    controller.abort(abortError())
  }
  let deadlineTimer: NodeJS.Timeout | null = null
  if (Number.isFinite(timeoutMs)) {
    if (timeoutMs <= 0) onDeadline()
    else deadlineTimer = setTimeout(onDeadline, timeoutMs)
  }
  const raceAbort = <T>(promise: Promise<T>) => {
    if (controller.signal.aborted) {
      Promise.resolve(promise).catch(() => {})
      return Promise.reject(abortError())
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(abortError())
      controller.signal.addEventListener('abort', onAbort, { once: true })
      Promise.resolve(promise).then(
        (value) => { controller.signal.removeEventListener('abort', onAbort); resolve(value) },
        (error) => { controller.signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }
  const sleep = (ms: number) => new Promise<void>((resolve) => {
    if (controller.signal.aborted) { resolve(); return }
    const id = setTimeout(() => { controller.signal.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(id); resolve() }
    controller.signal.addEventListener('abort', onAbort, { once: true })
  })
  const get = (path: string) => raceAbort(fetcher(new URL(path, origin), { headers, redirect: 'manual', signal: controller.signal }))
  const getWithRetry = async (path: string): Promise<Response | null> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (timedOut || controller.signal.aborted) return null
      try {
        const r = await get(path)
        if (r.status === 200 || (r.status < 500 && r.status !== 429)) return r
      } catch (err) {
        if (timedOut || controller.signal.aborted) return null
        if (attempt === 1) throw err
      }
      if (attempt === 0) await sleep(50)
    }
    return null
  }
  try {
    let res: Response
    try { res = await get('/build.json') } catch (error) {
      if (timedOut) return `timed out after ${timeoutMs} ms reaching ${origin}/build.json`
      return `could not reach ${origin}/build.json (${failure(error as Thrown)})`
    }
    if (res.status === 404) return `${origin}/build.json is not there yet (the first deploy that writes it)`
    if (res.status !== 200) return `${origin}/build.json answered ${res.status}${res.status >= 300 && res.status < 400 ? ' (a redirect: is the Access service token set?)' : ''}`
    let previous: unknown
    try { previous = JSON.parse(await raceAbort(res.text())) } catch {
      if (timedOut) return `timed out after ${timeoutMs} ms reading ${origin}/build.json`
      return `${origin}/build.json is not JSON`
    }
    if (!schemaOk(previous)) return `${origin}/build.json is not in build schema ${BUILD_SCHEMA} (it says version ${JSON.stringify((previous as Partial<LiveBuilds> | null)?.version ?? null)})`
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'build.json'), JSON.stringify(previous))
    // Every digest any kept build or release gives a path: the bytes are kept when they match one, and readCarry lists
    // them only under the builds or releases whose digest they match.
    const want = new Map<string, Set<string>>()
    const addWant = (path: string, sha: string) => { if (!want.has(path)) want.set(path, new Set()); want.get(path)!.add(sha) }
    const assetBudget = versionHeadroom === null ? maxFiles : Math.min(maxFiles, Math.max(0, versionHeadroom))
    for (const b of planCarry(previous, { current, now, maxFiles: assetBudget })) {
      for (const [path, sha] of Object.entries(b.files)) addWant(path, sha)
    }
    const releaseBudget = versionHeadroom === null ? maxReleaseFiles : Math.min(maxReleaseFiles, Math.max(0, versionHeadroom - want.size))
    let usedReleaseFiles = 0
    for (const r of planReleaseCarry(previous, { currentRelease, now, maxFiles: releaseBudget })) {
      if (timedOut || controller.signal.aborted) break
      try {
        const idxRes = await getWithRetry(`/${r.index}`)
        if (!idxRes || idxRes.status !== 200 || timedOut || controller.signal.aborted) continue
        const idxBytes = Buffer.from(await raceAbort(idxRes.arrayBuffer()))
        if (sha256(idxBytes) !== r.sha256) continue
        const entries = parseReleaseIndex(idxBytes.toString('utf8'), r.id)
        if (!entries || usedReleaseFiles + entries.length + 1 > releaseBudget) continue
        mkdirSync(dirname(join(dir, r.index)), { recursive: true })
        writeFileSync(join(dir, r.index), idxBytes)
        usedReleaseFiles += entries.length + 1
        for (const [relPath, sha] of entries) addWant(`releases/${r.id}/${relPath}`, sha)
      } catch { /* readCarry drops it and says so */ }
    }
    const queue = [...want]
    const worker = async () => {
      while (!timedOut && !controller.signal.aborted) {
        const next = queue.shift()
        if (!next) break
        const [path, shas] = next
        try {
          const r = await getWithRetry(`/${path}`)
          if (!r || r.status !== 200 || timedOut || controller.signal.aborted) continue
          const bytes = Buffer.from(await raceAbort(r.arrayBuffer()))
          if (!shas.has(sha256(bytes))) continue // readCarry drops it and says so
          mkdirSync(dirname(join(dir, path)), { recursive: true })
          writeFileSync(join(dir, path), bytes)
        } catch { /* readCarry drops it and says so */ }
      }
    }
    if (!timedOut && queue.length) {
      await Promise.all(Array.from({ length: Math.min(32, queue.length) }, worker))
    }
    return timedOut ? `carry timed out after ${timeoutMs} ms; publishing only files verified before the deadline` : null
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer)
  }
}
