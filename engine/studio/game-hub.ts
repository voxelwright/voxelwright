// Unified Game Session Hub for live user browser tabs AND headless Playwright+WebGPU Chrome sessions (#98).
// Both live tabs and headless sessions connect to the exact same WebSocket control channel (`/studio/ws/game`)
// and obey `SessionControl` leases, so AI agents use the exact same Game-Use tools in interactive and headless runs.
// Also manages worktree preview servers and `core.wasm` / plugin hot-reload for 1-click "Verify Fix Here".
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Browser, BrowserContext, CDPSession, LaunchOptions, Page } from 'playwright'
import { diffBufferCaptures, type BufferCapture, type BufferDelta, type Limits, type Signal } from './buffer-qa.ts'
import { GameControlInterruptedError, SessionControl } from './session-control.ts'
import type { AdvertisedGameTool } from '../page/studio/ext.ts'
import type { GameBookmark, StudioControlState } from '../page/studio/types.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE_ROOT = resolve(HERE, '..')
const REPO_ROOT = resolve(ENGINE_ROOT, '..')
export const DEFAULT_CAPTURES_DIR = join(homedir(), '.village', 'engine', 'studio', 'captures')
/** Default idle time (ms) before a headless session pauses rendering and gives its GPU turn back (#1867, VW_STUDIO_TURN_IDLE_MS). */
export const DEFAULT_TURN_IDLE_MS = 90_000
/** Default idle time (ms) before an unused headless session is closed outright (VW_STUDIO_IDLE_MS). */
export const DEFAULT_SESSION_IDLE_MS = 10 * 60_000
/** How long a resuming session waits for a GPU turn: less than the MCP proxy waits for its call (mcp.ts, 11 min). */
export const DEFAULT_RESUME_WAIT_MS = 9 * 60_000
/** The longest a new session waits for a GPU turn unless told otherwise (VW_STUDIO_SPAWN_TURN_WAIT_MS): half of the 180 s an agent's program gives a call, so that the page has the other half. */
export const DEFAULT_SPAWN_TURN_WAIT_MS = 90_000
/** How long past either wait the hub gives up itself, so that kit.mjs `turn()` normally speaks first and names the holders. */
const RESUME_GRACE_MS = 2000
/** How long a failed or cancelled spawn waits for a Chrome that is still starting, to close it. Playwright gives a launch 30 s. */
const LAUNCH_SETTLE_MS = 35_000
/** How long an unpaused page has to answer that it is drawing again. */
const UNPAUSE_DEADLINE_MS = 5000
const UNCONFIRMED_UNPAUSE = 'could not confirm that the page resumed drawing'

const parseIdleEnv = (raw: string | undefined, fallback: number) => {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

const fmtDurationMs = (ms: number) => {
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 120) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`
  return `${Math.round(s / 60)} min (${Math.round(s)} s)`
}

/** Awaits `promise` for up to `ms`, invoking `onTimeout` if it does not settle in time without throwing. */
export async function withTimeout(promise: unknown, ms: number, onTimeout?: () => void) {
  if (!promise) return
  let timer: NodeJS.Timeout | null = null
  let settled = false
  const work = Promise.resolve(promise).then(
    () => { settled = true },
    () => { settled = true },
  )
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (!settled) {
            try { onTimeout?.() } catch { /* ignore */ }
          }
          resolve()
        }, ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The time a caller asked for, in ms, kept within 1 s and 5 min; null for what is no positive number, which counts as not asked. */
export function askedTimeoutMs(value: unknown, maxMs = MAX_TOOL_TIMEOUT_MS): number | null {
  // A number may come as text, from the environment. `true` or a list would count as one too.
  const asked = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(asked) && asked > 0 ? Math.min(maxMs, Math.max(MIN_TOOL_TIMEOUT_MS, Math.trunc(asked))) : null
}
/** The same for a spawn's `timeoutMs` and `turnWaitMs`, which may be up to 10 min. */
export const askedSpawnTimeoutMs = (value: unknown) => askedTimeoutMs(value, MAX_SPAWN_TIMEOUT_MS)
export const MIN_TOOL_TIMEOUT_MS = 1_000
export const MAX_TOOL_TIMEOUT_MS = 300_000
export const MAX_SPAWN_TIMEOUT_MS = 600_000

/** `promise`, or `message` as an error after `ms` (null: no limit). `late` is given a value that still comes after that. */
function orTimeout<T>(promise: Promise<T>, ms: number | null, message: string, late?: (value: T) => void): Promise<T> {
  if (ms === null) return promise
  return new Promise<T>((resolveValue, reject) => {
    let over = false
    const timer = setTimeout(() => { over = true; reject(new Error(message)) }, ms)
    promise.then(
      (value) => { clearTimeout(timer); if (over) late?.(value); else resolveValue(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** `promise`, or the reason of `signal` as soon as that fires. `late` is given a value that still comes after that. */
function orAbort<T>(promise: Promise<T>, signal: AbortSignal, late?: (value: T) => unknown): Promise<T> {
  return new Promise<T>((resolveValue, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', stop)
        if (!signal.aborted) resolveValue(value)
        else return late?.(value)
      },
      (error) => { signal.removeEventListener('abort', stop); reject(error) },
    ).catch(() => {}) // `late` has nobody left to tell
  })
}

export interface SafeArea {
  top: number
  bottom: number
  left: number
  right: number
}

export interface DevicePreset {
  viewport: number[]
  dpr: number
  mobile: boolean
  touch: boolean
  safeArea: SafeArea
}

/**
 * Screen presets for `game_session_spawn({ device })`. The phone sizes and safe areas are the ones
 * test/sf-hud.mjs measures the HUD against (an iPhone's notch and home bar), applied with CDP
 * `Emulation.setSafeAreaInsetsOverride` so CSS `env(safe-area-inset-*)` reads them.
 */
export const DEVICE_PRESETS: Record<string, DevicePreset> = {
  desktop: { viewport: [1280, 720], dpr: 1, mobile: false, touch: false, safeArea: { top: 0, bottom: 0, left: 0, right: 0 } },
  'iphone-portrait': { viewport: [390, 844], dpr: 3, mobile: true, touch: true, safeArea: { top: 59, bottom: 34, left: 0, right: 0 } },
  'iphone-landscape': { viewport: [844, 390], dpr: 3, mobile: true, touch: true, safeArea: { top: 0, bottom: 21, left: 59, right: 59 } },
}

/**
 * Where a static SF page asks for the Studio runtime. A release build carries no Studio bytes and its page never
 * loads Studio (main.ts: `!LOCAL`), so the hub's own host of that build answers this prefix with the engine's
 * `page/studio/*.ts` (types stripped) and the kit modules they reach, and boots it into the page itself.
 */
export const STUDIO_MODULE_PREFIX = '/__vw-studio/'

/** An `extra` handler for player/serve.ts `plain()`: Studio's modules from `engineDir`, nothing else of it. */
export function studioModuleHandler(engineDir = ENGINE_ROOT) {
  return (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
    if (!path.startsWith(STUDIO_MODULE_PREFIX)) return false
    const rel = normalize(path.slice(STUDIO_MODULE_PREFIX.length))
    const allowed =
      (rel.startsWith(`page${sep}studio${sep}`) || rel.startsWith(`kit${sep}src${sep}`) || rel === join('page', 'workbench-knobs.ts'))
      && !rel.split(sep).includes('..')
      && /\.(ts|js|mjs)$/.test(rel)
    const file = join(engineDir, rel)
    if (!allowed || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('not a Studio module')
      return true
    }
    const source = readFileSync(file, 'utf8')
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(rel.endsWith('.ts') ? stripTypeScriptTypes(source) : source)
    return true
  }
}

/** The main checkout's root (for a fresh worktree's missing node_modules or SF build), or null outside git. */
async function mainCheckoutRoot() {
  try {
    const commonGitDir = (await execAsync('git', ['rev-parse', '--git-common-dir'], { cwd: REPO_ROOT })).trim()
    return commonGitDir ? dirname(resolve(REPO_ROOT, commonGitDir)) : null
  } catch { return null }
}

/** The SF release build a session serves: `distDir`, else `<engine>/dist-sf`, else `ENGINE_SF_DIST`, else the main checkout's. */
export async function resolveSfDist(distDir: string | null | undefined, engineDir = ENGINE_ROOT) {
  const candidates = distDir ? [resolve(distDir)] : [join(engineDir, 'dist-sf')]
  if (!distDir) {
    if (process.env.ENGINE_SF_DIST) candidates.push(resolve(process.env.ENGINE_SF_DIST))
    const main = await mainCheckoutRoot()
    if (main) candidates.push(join(main, 'engine', 'dist-sf'))
  }
  const found = candidates.find((dir) => existsSync(join(dir, 'sf', 'index.html')))
  if (!found) {
    throw new Error(`No SF build (sf/index.html) at ${candidates.join(' or ')}. Build one in engine/ with \`node sf/build.ts\` (for dist-sf) or \`node sf/build.ts --fast --out /tmp/sf-qa\` and pass distDir.`)
  }
  return found
}

/**
 * Whether a checkout has an SF build of its own. `scripts/worktree-link.ts` links `engine/dist-sf` to the main checkout's
 * build, and a path through that link exists as if it were here: the link itself is what says whose build it is (#3004).
 */
export function hasOwnLocalSfDist(engineDir: string) {
  const dist = join(engineDir, 'dist-sf')
  const entry = lstatSync(dist, { throwIfNoEntry: false })
  return Boolean(entry && !entry.isSymbolicLink() && existsSync(join(dist, 'sf', 'index.html')))
}

/** A path with its links followed, or as it is written where nothing is there. */
const canonicalPath = (path: string) => {
  try { return realpathSync(path) } catch { return resolve(path) }
}

/** Whether the checkout served (`worktreePath`, else this one) is another than `main`, by whatever path each is named. The stdio server names its own checkout, which may be the main one. */
export function isWorktreeOf(main: string | null, worktreePath?: string | null) {
  return main === null ? Boolean(worktreePath) : canonicalPath(worktreePath ?? REPO_ROOT) !== canonicalPath(main)
}

/** Whether an SF session lays its checkout's live code over the build: as `overlay` says, else in a worktree that would serve another checkout's build. */
export function shouldUseSfOverlay({ engineDir, distDir, overlay, inWorktree }: { engineDir: string; distDir?: string | null; overlay?: boolean; inWorktree: boolean }) {
  return overlay === true || (overlay !== false && !distDir && inWorktree && !hasOwnLocalSfDist(engineDir))
}

/** Which SF build a folder holds. `distWarning` says that `repoDir` changed what SF is built from after the build was made. */
export interface SfDistInfo {
  distRelease: string | null
  distBuiltAt: string | null
  distWarning: string | null
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Reads a build's release and date from its own files, and compares it with the last commit in `repoDir` to SF's inputs. Never throws. */
export async function inspectSfDist(distPath: string, repoDir?: string | null): Promise<SfDistInfo> {
  const pointer = join(distPath, 'sf', 'current.json')
  let distRelease: string | null = null
  try {
    const { release } = JSON.parse(readFileSync(pointer, 'utf8')) as { release?: unknown }
    if (typeof release === 'string') distRelease = release.trim().slice(0, 12) || null
  } catch { /* no pointer, or not JSON: the build has no name */ }
  let builtMs = NaN
  for (const file of [pointer, join(distPath, 'sf', 'index.html')]) {
    try { builtMs = statSync(file).mtimeMs; break } catch { /* the next one dates it */ }
  }
  if (!Number.isFinite(builtMs)) return { distRelease, distBuiltAt: null, distWarning: null }
  const distBuiltAt = isoDay(builtMs)
  let distWarning: string | null = null
  if (repoDir) {
    try {
      const inputs = ['engine/sf', 'engine/page', 'engine/core', 'engine/kit']
      const latestMs = Number(await execAsync('git', ['log', '-1', '--format=%ct', '--', ...inputs], { cwd: repoDir, timeout: 5_000 })) * 1000
      if (latestMs > 0 && latestMs > builtMs) { // git says nothing where no commit touched them
        distWarning = `Stale SF build: ${distPath} (release ${distRelease ?? 'unknown'}) was built ${distBuiltAt}, before the last commit to engine/sf, page, core or kit (${isoDay(latestMs)}). Its tiles, rules and far assets may be old or missing, and overlay does not replace them. Build a current one with \`node engine/sf/build.ts --fast --out /tmp/sf-qa\` and pass distDir: "/tmp/sf-qa".`
      }
    } catch { /* no git, or no history to compare with */ }
  }
  return { distRelease, distBuiltAt, distWarning }
}

// Every serve.ts this process started, killed as the process ends however it ends (a signal handler that exits,
// or the last await). Browsers Playwright launched are its own to kill on exit.
const ownedChildren = new Set<import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>>()
process.once('exit', () => { for (const child of ownedChildren) { try { child.kill('SIGTERM') } catch { /* gone */ } } })

const RECENT_DIAGNOSTICS = 30
const pushRecent = <T>(list: T[], entry: T) => { list.push(entry); if (list.length > RECENT_DIAGNOSTICS) list.shift() }

/**
 * Captures the page as a person sees it: the HTML HUD over the WebGPU frame. Headless Chrome can leave the swap chain
 * out of a screenshot, so (as test/kit.mjs `realmShot` does) an ordinary image of the canvas is laid over it in the
 * same stacking order for the shot. A page under `mirrorPage` already has such a copy, and its canvas reads back blank:
 * there the copy is brought up to date and nothing is laid over it. CSS-pixel scale keeps a 3x phone shot at its CSS size. `timeoutMs` is for all of it;
 * without one Playwright gives the screenshot its 30 s and the rest no limit.
 */
export async function compositeShot(page: Page, { scale = 'css', timeoutMs }: { scale?: 'css' | 'device'; timeoutMs?: number } = {}) {
  const deadline = timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? performance.now() + timeoutMs : null
  const expired = `Composite screenshot timed out after ${timeoutMs} ms`
  /** What is left of the time, or null for no limit. */
  const left = () => {
    if (deadline === null) return null
    const ms = Math.ceil(deadline - performance.now())
    if (ms <= 0) throw new Error(expired)
    return ms
  }
  // Asked first: once the page is laying the picture, nothing may throw before `orTimeout` has hold of it.
  const layingMs = left()
  const laying = page.evaluateHandle(async (flushMs) => {
    if (typeof globalThis.__vwMirrorFlush === 'function') {
      await globalThis.__vwMirrorFlush(flushMs).catch(() => false)
      const copy = document.querySelector<HTMLCanvasElement>('body > canvas[data-hw-overlay="mirror"]')
      if (copy && copy.width > 0 && copy.height > 0) return { mirrored: true } // (No element: there is nothing to take away.)
    }
    const canvas = document.querySelector<HTMLCanvasElement>('body > canvas:not([data-hw-overlay="mirror"])') ?? document.querySelector<HTMLCanvasElement>('body > canvas') ?? document.querySelector('canvas')
    if (!canvas) return null
    await new Promise((done) => requestAnimationFrame(done))
    const picture = new Image()
    picture.src = canvas.toDataURL('image/png')
    await picture.decode()
    const box = canvas.getBoundingClientRect()
    Object.assign(picture.style, { position: 'fixed', left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, pointerEvents: 'none' })
    canvas.after(picture)
    return picture
    // (Half of what is left at most, so that a page which draws no new frame still has time for its picture.)
  }, Math.min(5000, Math.ceil((layingMs ?? Infinity) / 2)))
  const clear = async (handle: Awaited<typeof laying>) => {
    await handle.evaluate((picture) => { if (picture && 'remove' in picture) picture.remove() }).catch(() => {})
    await handle.dispose().catch(() => {})
  }
  // A page that gets to it after the time is up still has its picture taken away.
  const frame = await orTimeout(laying, layingMs, expired, (handle) => void clear(handle))
  try {
    const timeout = left()
    const png = await page.screenshot({ scale, ...(timeout === null ? {} : { timeout }) })
    const viewport = page.viewportSize()
    const lookMs = left() // throws once the time is up, before the page is asked anything more
    const canvasLaid = await orTimeout(frame.evaluate((picture) => !!picture).catch(() => false), lookMs, expired)
    return { png, width: viewport?.width ?? null, height: viewport?.height ?? null, canvasLaid }
  } finally {
    // A page that has stopped answering must not hold the caller here: past the deadline the picture goes when it can.
    const clearing = clear(frame)
    await (deadline === null ? clearing : withTimeout(clearing, Math.max(1, Math.ceil(deadline - performance.now()))))
  }
}

export type ReleaseTurn = () => void
/** A GPU turn from engine/test/kit.mjs `turn()`. */
export type AcquireTurn = (options: { mine: boolean; waitMs?: number; signal?: AbortSignal }) => Promise<ReleaseTurn>

/** What a headless session is started with: Playwright and the parts of engine/test/kit.mjs. */
export interface HeadlessRuntime {
  chromium: { launch(options?: LaunchOptions): Promise<Browser> }
  CHROME: LaunchOptions
  acquireGpuTurn: AcquireTurn
  // A method, so that kit.mjs may name its options more narrowly.
  launchChrome?(options?: LaunchOptions): Promise<Browser>
  /** engine/test/lib/mirror.ts. Only a session spawned with `mirror: true` needs it. */
  mirrorPage?: (context: BrowserContext) => Promise<void>
}

let cachedHeadlessRuntime: HeadlessRuntime | null = null

/**
 * Lazy-loads Playwright and the GPU-turn arbiter from `engine/test/kit.mjs`.
 * Fresh git worktrees often lack their own `engine/node_modules`, so when the local
 * import fails with ERR_MODULE_NOT_FOUND we fall back to the main checkout's
 * `engine/node_modules` and `engine/test/kit.mjs` via `git rev-parse --git-common-dir`.
 */
async function loadHeadlessRuntime(): Promise<HeadlessRuntime> {
  if (cachedHeadlessRuntime) return cachedHeadlessRuntime
  // (It imports nothing, so this checkout's own loads even where node_modules is missing.)
  const { mirrorPage } = await import('../test/lib/mirror.ts')
  try {
    const [{ chromium }, kit] = await Promise.all([
      import('playwright'),
      import('../test/kit.mjs'),
    ])
    cachedHeadlessRuntime = {
      chromium,
      CHROME: kit.CHROME,
      acquireGpuTurn: kit.turn,
      launchChrome: kit.launchChrome ?? ((opts = kit.CHROME) => chromium.launch(opts)),
      mirrorPage,
    }
    return cachedHeadlessRuntime
  } catch (localErr) {
    if ((localErr as NodeJS.ErrnoException)?.code !== 'ERR_MODULE_NOT_FOUND') throw localErr
    let commonGitDir = ''
    try {
      commonGitDir = (await execAsync('git', ['rev-parse', '--git-common-dir'], { cwd: REPO_ROOT })).trim()
    } catch { /* not a git worktree */ }
    if (!commonGitDir) throw localErr
    const mainRepoRoot = dirname(resolve(REPO_ROOT, commonGitDir))
    const fallbackPw = join(mainRepoRoot, 'engine', 'node_modules', 'playwright', 'index.mjs')
    const fallbackKit = join(mainRepoRoot, 'engine', 'test', 'kit.mjs')
    if (!existsSync(fallbackPw) || !existsSync(fallbackKit)) throw localErr
    const [{ chromium }, kit] = await Promise.all([
      import(pathToFileURL(fallbackPw).href),
      import(pathToFileURL(fallbackKit).href),
    ])
    cachedHeadlessRuntime = {
      chromium,
      CHROME: kit.CHROME,
      acquireGpuTurn: kit.turn,
      launchChrome: kit.launchChrome ?? ((opts = kit.CHROME) => chromium.launch(opts)),
      mirrorPage,
    }
    return cachedHeadlessRuntime
  }
}

const execAsync = (cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}) =>
  new Promise<string>((res, rej) => {
    execFile(cmd, args, { timeout: 120_000, maxBuffer: 4 << 20, ...opts }, (err, stdout, stderr) => {
      if (err) rej(new Error(String(stderr || err.message).slice(0, 400)))
      else res(stdout)
    })
  })

/** The page server of a checkout: `serve.ts`, or `serve.ts` in one from before 2026-12-31 (#2877). */
const serverOf = (engineDir: string) => ['serve.ts', 'serve.mjs'].find((name) => existsSync(join(engineDir, name)))

/** A page server (`serve.ts`) this hub started. */
export interface EngineServer {
  url: string
  process: import('node:child_process').ChildProcess
  close(): Promise<void>
}

export type WorktreeServer = EngineServer & { worktreePath: string; engineDir: string; startedAt: number }

/** Finds a free ephemeral port for a worktree preview server by starting `serve.ts --port 0`. */
function startEngineServer({ engineDir = ENGINE_ROOT, port = 0, extraArgs = [] }: { engineDir?: string; port?: number; extraArgs?: string[] } = {}) {
  return new Promise<EngineServer>((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, [serverOf(engineDir) ?? 'serve.ts', '--port', String(port), ...extraArgs], {
      cwd: engineDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    ownedChildren.add(child)
    child.once('exit', () => ownedChildren.delete(child))
    let out = ''
    let done = false
    const timer = setTimeout(() => {
      if (!done) { done = true; child.kill('SIGTERM'); rejectStart(new Error(`serve.ts timed out: ${out.slice(0, 200)}`)) }
    }, 15_000)
    const onChunk = (chunk: { toString: (arg0: string) => string }) => {
      out += chunk.toString('utf8')
      const m = /(http:\/\/127\.0\.0\.1:\d+)/.exec(out)
      if (m && !done) {
        done = true
        clearTimeout(timer)
        resolveStart({
          url: m[1],
          process: child,
          close: () => new Promise<void>((r) => {
            if (child.exitCode !== null) return r()
            child.once('exit', () => r())
            child.kill('SIGTERM')
            setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } r() }, 3000).unref?.()
          }),
        })
      }
    }
    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.once('exit', (code) => {
      if (!done) { done = true; clearTimeout(timer); rejectStart(new Error(`serve.ts exited ${code}: ${out.slice(0, 300)}`)) }
    })
  })
}

/** True when `page/core.wasm` is missing or older than any source/manifest under `engine/core/`. */
function isCoreWasmStale(engineDir: string) {
  const coreWasmPath = join(engineDir, 'page', 'core.wasm')
  if (!existsSync(coreWasmPath)) return true
  let wasmMtime = 0
  try { wasmMtime = statSync(coreWasmPath).mtimeMs } catch { return true }
  const coreDir = join(engineDir, 'core')
  const newestMtime = (target: string) => {
    if (!existsSync(target)) return 0
    const st = statSync(target)
    if (!st.isDirectory()) return st.mtimeMs
    let max = 0
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      if (entry.name === 'target' || entry.name === '.git') continue
      const m = newestMtime(join(target, entry.name))
      if (m > max) max = m
    }
    return max
  }
  const watch = [join(coreDir, 'Cargo.toml'), join(coreDir, 'Cargo.lock'), join(coreDir, '.cargo'), join(coreDir, 'src')]
  return watch.some((p) => newestMtime(p) > wasmMtime)
}

/** Computes compact QA metrics over a captured buffer frame (bounded ~300-byte stdio payload). */
function summarizeBufferCapture(capture: BufferCapture | null | undefined) {
  const width = Number(capture?.width) || 0
  const height = Number(capture?.height) || 0
  const samples = capture?.samples
  const pxCount = width > 0 && height > 0 ? width * height : 0
  const stride = Math.max(1, Math.floor(pxCount / 4096))
  let sampled = 0
  let sumLum = 0
  let nonZeroAlbedo = 0
  if (pxCount > 0 && samples && samples.length >= pxCount * 9) {
    for (let i = 0; i < pxCount; i += stride) {
      const o = i * 9
      const r = samples[o], g = samples[o + 1], b = samples[o + 2]
      const ar = samples[o + 3], ag = samples[o + 4], ab = samples[o + 5]
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        sumLum += 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      if (Number.isFinite(ar) && Number.isFinite(ag) && Number.isFinite(ab) && ar + ag + ab > 0.01) {
        nonZeroAlbedo++
      }
      sampled++
    }
  }
  let vis0Hits = 0
  const vis0 = capture?.vis0
  if (pxCount > 0 && vis0?.values) {
    if (vis0.kind === 'packed' && vis0.values.length >= pxCount * 4) {
      for (let i = 0; i < pxCount; i += stride) {
        const w = vis0.values[i * 4 + 3] >>> 0
        if (((w >>> 23) & 1) !== 0) vis0Hits++
      }
    } else if (vis0.kind === 'visSurfTag' && vis0.values.length >= pxCount) {
      for (let i = 0; i < pxCount; i += stride) {
        if ((vis0.values[i] >>> 0) !== 0) vis0Hits++
      }
    }
  }
  return {
    meanLum: sampled > 0 ? Math.round((sumLum / sampled) * 1e6) / 1e6 : 0,
    nonZeroAlbedo,
    vis0Hits,
    sampled,
  }
}

/** Reads and validates a JSON buffer capture written to disk by `bufferCapture()`. */
function loadBufferCaptureFile(filePath: string, label: string): BufferCapture {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError(`bufferDiff ${label} must be a non-empty file path`)
  }
  const abs = resolve(filePath)
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`bufferDiff ${label} not found: ${abs}`)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (err) {
    throw new Error(`bufferDiff ${label} contains invalid JSON (${abs}): ${err instanceof Error ? err.message : String(err)}`)
  }
  const capture = parsed && typeof parsed === 'object' && parsed.capture && typeof parsed.capture === 'object'
    ? parsed.capture
    : parsed
  if (!capture || typeof capture !== 'object' || !Array.isArray(capture.samples)) {
    throw new TypeError(`bufferDiff ${label} is not a valid buffer capture JSON file: ${abs}`)
  }
  return capture
}

/** Said with a recording of a headless session that has no mirror. It still starts: on another GPU the canvas films as it should. */
const UNMIRRORED_RECORDING = 'Headless session was spawned without mirror: true; canvas.captureStream() captures solid-black WebM frames on headless NVIDIA Vulkan. Respawn with game_session_spawn({ ..., mirror: true }) for video recording (leave mirror false for perf/timing runs).'
/** Said where a mirrored session had no mirror to record after all. */
const MIRROR_GAVE_NO_FRAME = 'The mirror canvas of this session produced no frame within 2 s, so the recording fell back to the raw WebGPU canvas, which records solid black on headless NVIDIA Vulkan. Call game_record_stop, make sure the page is unpaused and rendering, then call game_record_start again and check for source "mirror".'

export type SessionKind = 'live' | 'headless'

/** What is known of a session's page. A live tab says it when it registers; a spawned one is told it. */
export interface SessionMeta {
  url?: string
  title?: string
  realm?: string
  viewport?: number[] | null
  branch?: string
  worktreePath?: string | null
  servedFrom?: string
  servedCommit?: string | null
  overlay?: boolean
  device?: string
  dpr?: number
  safeArea?: SafeArea
  distDir?: string | null
  distRelease?: string | null
  distBuiltAt?: string | null
  distWarning?: string | null
  /** Whether the page was spawned with its WebGPU frames copied to a 2D canvas (`mirror: true`). */
  mirrored?: boolean
}

export interface PageError {
  at: string
  message: string
}

export interface ConsoleError {
  at: string
  text: string
  url: string | undefined
}

export interface HttpFailure {
  at: string
  status: number
  method: string
  url: string
  failure?: string
}

interface ErrorLists {
  consoleErrors: ConsoleError[]
  pageErrors: PageError[]
  httpErrors: HttpFailure[]
}

type ErrorCounts = Record<keyof ErrorLists, number>

/** What a headless page reported: how many of each, and the last of them. */
export type DiagnosticsReport = ErrorCounts & { recent: ErrorLists }

/** A site this process serves a static SF build from. */
interface OwnedSite {
  url: string
  commit?: string
  stop?: () => void
}

/** The note on the first answer of a session that was paused while idle. */
export interface SessionResumed {
  wasPaused: boolean
  pausedMs: number
  turnWaitMs: number
  message: string
}

/** The browser of a headless session, and the GPU turn it holds. */
export interface Headless {
  browser: Browser | null
  context: BrowserContext | null
  page: Page | null
  cdp: CDPSession | null
  acquireTurn: AcquireTurn
  releaseTurn: ReleaseTurn | null
  turnState: 'active' | 'pausing' | 'paused' | 'resuming' | 'closed'
  turnTransition: Promise<SessionResumed | void> | null
  pausedAt: number | null
  wasPausedBeforeIdle: boolean
  spawning: boolean
  ownedServer: EngineServer | null
  ownedSite: OwnedSite | null
  touch: boolean
  safeArea: SafeArea
  abortResume?: AbortController | null
}

/** A game tool's arguments, as the caller sent them. These are the ones the hub reads; the page checks its own. */
export interface GameParams {
  expression?: unknown
  awaitPromise?: unknown
  action?: unknown
  includeImage?: unknown
  save?: unknown
  canvasOnly?: unknown
  noPageErrors?: unknown
  noConsoleErrors?: unknown
  noHttpErrors?: unknown
  selector?: unknown
  px?: unknown
  toPx?: unknown
  at?: unknown
  to?: unknown
  durationMs?: unknown
  steps?: unknown
  [field: string]: unknown
}

/** What a game command is answered with. These are the fields the hub reads; the rest goes to the caller as it came. */
export interface CommandResult {
  available?: unknown
  capture?: BufferCapture
  failures?: unknown
  recoreMs?: number
  coreReverted?: unknown
  sessionResumed?: SessionResumed
  [field: string]: unknown
}

/** What a game page sends (engine/page/studio/agent-bridge.ts). */
interface PageMessage {
  type?: unknown
  url?: unknown
  title?: unknown
  realm?: unknown
  viewport?: unknown
  branch?: unknown
  tools?: unknown
  viewerId?: string
  event?: unknown
  detail?: unknown
  id?: unknown
  ok?: unknown
  result?: unknown
  error?: unknown
}

interface PendingCommand {
  resolve: (result: CommandResult) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export interface SessionRecord {
  sessionId: string
  kind: SessionKind
  ws: import('./ws-server.ts').StudioWebSocket | null
  control: SessionControl
  meta: SessionMeta
  extensionTools: AdvertisedGameTool[]
  pending: Map<string, PendingCommand>
  connectedAt: string
  lastSeenAt: number
  /** Set for headless sessions only, as are `inFlight`, `recording` and `diagnostics`. */
  lastUsedAt?: number
  inFlight?: number
  recording?: boolean
  headless: Headless | null
  diagnostics?: ErrorLists & { counts: ErrorCounts }
  readyResolvers: ((record: SessionRecord) => void)[]
}

interface DiffOptions {
  mode?: BufferDelta['mode']
  limits?: Partial<Record<Signal, Partial<Limits>>>
}

/** One comparison asked for as a whole: each capture inline or as the path of its file. */
export interface CaptureDiff extends DiffOptions {
  baseline?: BufferCapture
  candidate?: BufferCapture
  baselinePath?: string
  candidatePath?: string
}

type HeadlessRecord = SessionRecord & { headless: Headless; diagnostics: ErrorLists & { counts: ErrorCounts } }

export interface SessionSummary {
  sessionId: string
  kind: SessionKind
  connectedAt: string
  lastSeenAt: number
  url: string | null
  title: string | null
  realm: string | null
  viewport: number[] | null
  worktreePath: string | null
  servedFrom: string | null
  servedCommit: string | null
  overlay: boolean
  branch: string | null
  device: string | null
  distDir: string | null
  /** Which SF build `distDir` is, and whether it is older than the checkout's code; null where no build is served. */
  distRelease: string | null
  distBuiltAt: string | null
  distWarning: string | null
  turnPaused?: boolean
  /** Headless sessions only, as is `turnPaused`: spawned with `mirror: true`, so that it can be recorded. */
  mirrored?: boolean
  control: StudioControlState
  extensionTools: AdvertisedGameTool[]
}

/** A Studio extension's tool, with the sessions that offer it. */
export type ListedTool = AdvertisedGameTool & { sessionId: string; sessionIds: string[] }

export interface HubEvent {
  type: string
  [field: string]: unknown
}

export interface HubOptions {
  capturesDir?: string
  defaultGameUrl?: string
  bridgeUrl?: string | null
  secret?: string | null
  turnIdleMs?: number
  idleMs?: number
  resumeWaitMs?: number
  spawnTurnWaitMs?: number
  loadRuntime?: () => Promise<HeadlessRuntime>
  now?: () => number
}

/** What a session is spawned with. `at`, `look`, `viewport` and the rest of the view are checked where they are used. */
export interface SpawnOptions {
  agentId?: string
  url?: string
  worktreePath?: string
  path?: string
  realm?: string
  distDir?: string
  overlay?: boolean
  device?: string
  at?: unknown
  look?: unknown
  hour?: unknown
  weather?: unknown
  flags?: unknown
  viewport?: unknown
  waitSettled?: boolean
  /** Copy every WebGPU frame to a 2D canvas, which headless Chrome can record on NVIDIA Vulkan. It costs each frame a readback. */
  mirror?: boolean
  /** For the GPU turn and the page together, unless `turnWaitMs` is given: then for the page alone. See `spawnHeadless`. */
  timeoutMs?: number
  /** How long to wait for a free GPU turn. */
  turnWaitMs?: number
  /** Stops the spawn, whatever it is doing, and cleans up after it. It has no effect once the session is there. */
  signal?: AbortSignal
}

export class GameSessionHub {
  #sessions = new Map<string, SessionRecord>()
  #closedIdleReasons = new Map<string, { closedAt: number; idleMs: number; reason: string }>() // sessionId -> { closedAt, idleMs, reason }
  #worktreeServers = new Map<string, WorktreeServer>() // by worktree path
  #listeners = new Set<(event: HubEvent) => void>()
  #capturesDir: string
  #defaultGameUrl: string
  #bridgeUrl: string | null
  #secret: string | null
  #issueWasmToken: ((worktreePath: string) => string) | null = null
  #nextReqId = 1
  #turnIdleMs: number
  #idleMs: number
  #resumeWaitMs: number
  #spawnTurnWaitMs: number
  #idleTimer: NodeJS.Timeout | null = null
  #loadRuntime: () => Promise<HeadlessRuntime>
  #now: () => number

  /**
   * - `turnIdleMs`: a headless session with no tool call for this long pauses rendering and gives its GPU turn back
   *   (engine/test/kit.mjs), re-acquiring a turn automatically on the next call (`VW_STUDIO_TURN_IDLE_MS`, default
   *   90 s; 0 disables turn-idle release).
   * - `idleMs`: a headless session nobody has asked anything of for this long is closed outright, whatever is still
   *   running on it (`VW_STUDIO_IDLE_MS`, default 10 min; 0 disables hard-close). Dead browsers/pages are always reaped
   *   immediately.
   * - `resumeWaitMs`: how long a paused session's next call waits for a GPU turn before it fails.
   * - `spawnTurnWaitMs`: the longest a new session waits for one, unless its caller gives `turnWaitMs`
   *   (`VW_STUDIO_SPAWN_TURN_WAIT_MS`, default 90 s).
   */
  constructor({
    capturesDir = DEFAULT_CAPTURES_DIR,
    defaultGameUrl = 'http://127.0.0.1:5740',
    bridgeUrl = null,
    secret = null,
    turnIdleMs = parseIdleEnv(process.env.VW_STUDIO_TURN_IDLE_MS, DEFAULT_TURN_IDLE_MS),
    idleMs = parseIdleEnv(process.env.VW_STUDIO_IDLE_MS, DEFAULT_SESSION_IDLE_MS),
    resumeWaitMs = DEFAULT_RESUME_WAIT_MS,
    spawnTurnWaitMs = askedSpawnTimeoutMs(process.env.VW_STUDIO_SPAWN_TURN_WAIT_MS) ?? DEFAULT_SPAWN_TURN_WAIT_MS,
    loadRuntime = loadHeadlessRuntime,
    now = () => Date.now(),
  }: HubOptions = {}) {
    this.#capturesDir = capturesDir
    this.#defaultGameUrl = defaultGameUrl
    this.#bridgeUrl = bridgeUrl
    this.#secret = secret
    this.#turnIdleMs = turnIdleMs
    this.#idleMs = idleMs
    this.#resumeWaitMs = resumeWaitMs
    this.#spawnTurnWaitMs = spawnTurnWaitMs
    this.#loadRuntime = loadRuntime
    this.#now = now
  }

  /** Capture the renderer's QA buffers, persisting the full JSON to disk and returning a bounded summary. */
  async bufferCapture(sessionId?: string) {
    const res = await this.invoke({ sessionId, op: 'bufferCapture', access: 'observe' })
    if (!res || !res.available || !res.capture) return res
    await mkdir(this.#capturesDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const capturePath = join(this.#capturesDir, `buffers-${stamp}-${randomUUID().slice(0, 6)}.json`)
    await writeFile(capturePath, JSON.stringify(res.capture), 'utf8')
    return {
      available: true,
      capturePath,
      width: res.capture.width,
      height: res.capture.height,
      hasPrevious: Boolean(res.capture.previous),
      summary: summarizeBufferCapture(res.capture),
      ...(res.sessionResumed ? { sessionResumed: res.sessionResumed } : {}),
    }
  }

  /** Compare optional QA captures (inline objects or JSON file paths) without opening a game session. */
  diffBufferCaptures(baselineOrOpts: string | BufferCapture | CaptureDiff, candidate?: string | BufferCapture, options?: DiffOptions) {
    if (
      candidate === undefined &&
      options === undefined &&
      baselineOrOpts &&
      typeof baselineOrOpts === 'object' &&
      ('baseline' in baselineOrOpts || 'baselinePath' in baselineOrOpts || 'candidate' in baselineOrOpts || 'candidatePath' in baselineOrOpts)
    ) {
      const { baseline, candidate: cand, baselinePath, candidatePath, mode, limits } = baselineOrOpts
      const baseCap = baseline ?? (baselinePath !== undefined ? loadBufferCaptureFile(baselinePath, 'baselinePath') : null)
      const candCap = cand ?? (candidatePath !== undefined ? loadBufferCaptureFile(candidatePath, 'candidatePath') : null)
      if (!baseCap || !candCap) {
        throw new TypeError('bufferDiff requires baseline and candidate captures (inline or via baselinePath/candidatePath).')
      }
      return diffBufferCaptures(baseCap, candCap, { mode, limits })
    }
    const baseCap = typeof baselineOrOpts === 'string' ? loadBufferCaptureFile(baselineOrOpts, 'baselinePath') : baselineOrOpts as BufferCapture // the whole request went the way above
    const candCap = typeof candidate === 'string' ? loadBufferCaptureFile(candidate, 'candidatePath') : candidate
    if (!baseCap || !candCap) {
      throw new TypeError('bufferDiff requires baseline and candidate captures (inline or via baselinePath/candidatePath).')
    }
    return diffBufferCaptures(baseCap, candCap, options)
  }

  #isHeadlessDead(record: SessionRecord) {
    if (!record || record.kind !== 'headless' || !record.headless) return false
    const { browser, page } = record.headless
    if (browser && typeof browser.isConnected === 'function' && !browser.isConnected()) return true
    if (page && typeof page.isClosed === 'function' && page.isClosed()) return true
    return false
  }

  #hasHeadlessSession() {
    for (const s of this.#sessions.values()) if (s.kind === 'headless') return true
    return false
  }

  #stopIdleIfEmpty() {
    if (this.#idleTimer && !this.#hasHeadlessSession()) {
      clearInterval(this.#idleTimer)
      this.#idleTimer = null
    }
  }

  #recordClosedIdle(sessionId: string, idleMs: number, reason: string) {
    this.#closedIdleReasons.set(sessionId, { closedAt: this.#now(), idleMs, reason })
    while (this.#closedIdleReasons.size > 64) {
      const oldest = this.#closedIdleReasons.keys().next().value
      this.#closedIdleReasons.delete(oldest!)
    }
  }

  async #closeIdleSession(record: SessionRecord, reason: string, idleMs: number) {
    this.#recordClosedIdle(record.sessionId, idleMs, reason)
    await this.closeSession(record.sessionId, { agentId: '*' }).catch(() => {})
    this.#emit({ type: 'session.idleClosed', sessionId: record.sessionId, idleMs, reason })
  }

  /** Unpauses the page. True only if it answered, in time, that it is drawing again (`engine.resting === false`). */
  async #unpauseHeadlessPage(record: SessionRecord) {
    const page = record.headless?.page
    if (!page || typeof page.evaluate !== 'function') return false
    let timer: NodeJS.Timeout | null = null
    try {
      const resumed = await Promise.race([
        page.evaluate(async () => {
          const e = globalThis.engine
          if (!e) return false
          if (typeof e.pause === 'function') e.pause(false)
          else e.resting = false
          if (typeof requestAnimationFrame !== 'function') return e.resting === false
          if (typeof e.frames !== 'number') {
            await new Promise<void>((r) => { const t = setTimeout(r, 100); requestAnimationFrame(() => { clearTimeout(t); r() }) })
            return e.resting === false
          }
          const before = e.frames
          await new Promise<void>((r) => {
            let done = false
            const finish = () => { if (!done) { done = true; clearTimeout(t); r() } }
            const t = setTimeout(finish, 500)
            const tick = () => {
              if (done) return
              if (e.frames > before) finish()
              else requestAnimationFrame(tick)
            }
            requestAnimationFrame(tick)
          })
          return e.resting === false
        }),
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), UNPAUSE_DEADLINE_MS) }),
      ])
      return resumed === true
    } catch {
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /**
   * Pauses an idle headless game page so it stops submitting GPU work, drains in-flight GPU work, and releases its
   * GPU turn. Falls back to closing the session if the page cannot be paused safely.
   */
  async #pauseHeadlessForIdle(record: SessionRecord) {
    const h = record.headless
    if (!h || h.turnState !== 'active' || record.inFlight! > 0 || record.recording || h.spawning) return
    h.turnState = 'pausing'
    const p = (async () => {
      const page = h.page
      if (!page || typeof page.evaluate !== 'function') {
        await this.#closeIdleSession(record, 'could not pause page safely (page.evaluate unavailable)', this.#turnIdleMs)
        return
      }
      let pauseResult
      try {
        let timer: NodeJS.Timeout | null = null
        pauseResult = await Promise.race([
          page.evaluate(async () => {
            const e = globalThis.engine
            if (!e) return { ok: false, reason: 'globalThis.engine is not present on the page' }
            const wasPaused = Boolean(e.resting)
            if (!wasPaused) {
              if (typeof e.pause === 'function') e.pause(true)
              else e.resting = true
            }
            const done = e.gpu?.device?.queue?.onSubmittedWorkDone?.()
            if (done) {
              // The turn goes back only once the submitted work has drained: a failure or a wait too long is no drain.
              let timer: NodeJS.Timeout | null = null
              const undrained = await Promise.race([
                Promise.resolve(done).then(() => null, (err) => `submitted GPU work failed to drain: ${err?.message ?? err}`),
                new Promise((r) => { timer = setTimeout(() => r('submitted GPU work did not drain within 4 s'), 4000) }),
              ])
              clearTimeout(timer!)
              if (undrained) return { ok: false, wasPaused, reason: undrained }
            }
            await new Promise<void>((r) => {
              if (typeof requestAnimationFrame !== 'function') { r(); return }
              const t = setTimeout(r, 100)
              requestAnimationFrame(() => { clearTimeout(t); r() })
            })
            const pausedNow = Boolean(e.resting)
            return { ok: pausedNow, wasPaused, reason: pausedNow ? null : 'engine.resting remained false after pause' }
          }),
          new Promise<{ ok: boolean; wasPaused?: boolean; reason: string }>((resolve) => {
            timer = setTimeout(() => resolve({ ok: false, reason: 'timed out pausing idle page' }), 8000)
          }),
        ]).finally(() => { if (timer) clearTimeout(timer) })
      } catch (err) {
        pauseResult = { ok: false, reason: err instanceof Error ? err.message : String(err) }
      }

      if (h.turnState === 'closed' || this.#sessions.get(record.sessionId) !== record) return
      if (!pauseResult?.ok) {
        await this.#closeIdleSession(record, `could not pause page safely (${pauseResult?.reason || 'unknown error'})`, this.#turnIdleMs)
        return
      }
      if (record.inFlight! > 0) {
        if (!pauseResult.wasPaused) {
          const resumed = await this.#unpauseHeadlessPage(record)
          // closeSession may have run during the await, which the compiler's narrowing of `turnState` does not see.
          if ((h.turnState as Headless['turnState']) === 'closed' || this.#sessions.get(record.sessionId) !== record) return
          if (!resumed) {
            await this.#closeIdleSession(record, UNCONFIRMED_UNPAUSE, this.#turnIdleMs)
            return
          }
        }
        h.turnState = 'active'
        return
      }
      const release = h.releaseTurn
      h.releaseTurn = null
      release?.()
      h.turnState = 'paused'
      h.pausedAt = this.#now()
      h.wasPausedBeforeIdle = Boolean(pauseResult.wasPaused)
      this.#emit({ type: 'session.turnPaused', sessionId: record.sessionId, idleMs: this.#turnIdleMs })
    })().finally(() => {
      if (h.turnTransition === p) h.turnTransition = null
    })
    h.turnTransition = p
    return p
  }

  /**
   * Ensures a headless session currently holds a GPU turn and is resumed before a tool call uses the page.
   * Returns `{ wasPaused: true, pausedMs, turnWaitMs, message }` when it had to wait and resume, or `null` if already active.
   */
  async #ensureHeadlessTurn(record: SessionRecord): Promise<SessionResumed | null> {
    const h = record.headless
    if (!h) return null
    for (;;) {
      if (h.turnState === 'pausing' || h.turnState === 'resuming') {
        const transition = h.turnTransition
        if (!transition) {
          const reason = `left ${h.turnState} with nothing to finish it`
          await this.#closeIdleSession(record, reason, this.#turnIdleMs)
          throw new Error(`Game session "${record.sessionId}" was ${reason}, and is closed. Call game_session_spawn to start a new session.`)
        }
        const res = await transition
        // The transition changed it during the await, which the compiler's narrowing does not see.
        if ((h.turnState as Headless['turnState']) === 'active') return res ?? null
        continue
      }
      if (h.turnState === 'closed' || this.#sessions.get(record.sessionId) !== record) {
        const closed = this.#closedIdleReasons.get(record.sessionId)
        if (closed) {
          throw new Error(`Game session "${record.sessionId}" was closed while idle (${closed.reason}) to free its GPU turn. Call game_session_spawn to start a new session.`)
        }
        throw new Error(`Headless game session "${record.sessionId}" is closed. Call game_session_spawn to start a new session.`)
      }
      if (h.turnState === 'active') return null

      // turnState === 'paused': re-acquire a GPU turn in line like any other process, then unpause the page.
      h.turnState = 'resuming'
      const pausedAt = h.pausedAt ?? this.#now()
      const wasPausedBeforeIdle = Boolean(h.wasPausedBeforeIdle)
      const abort = new AbortController()
      h.abortResume = abort
      const p = (async () => {
        const waitStart = this.#now()
        const gone = () => h.turnState === 'closed' || this.#sessions.get(record.sessionId) !== record
        let rawRelease: ReleaseTurn
        try {
          rawRelease = await this.#waitForGpuTurn(h.acquireTurn, this.#resumeWaitMs, abort)
        } catch (err) {
          if (gone()) throw new Error(`Headless game session "${record.sessionId}" closed while waiting for a GPU turn.`)
          h.turnState = 'paused'
          throw new Error(`Headless game session "${record.sessionId}" got no GPU turn back, so the command did not run and the session stays paused: ${err instanceof Error ? err.message : err}. Call again later, or game_session_close.`)
        } finally {
          h.abortResume = null
        }
        let released = false
        const safeRelease = () => {
          if (released) return
          released = true
          rawRelease()
        }
        if (gone()) {
          safeRelease()
          throw new Error(`Headless game session "${record.sessionId}" closed while waiting for a GPU turn.`)
        }
        // From here closeSession gives the turn back, once the browser is gone: a page that may be drawing keeps it.
        h.releaseTurn = safeRelease
        if (this.#isHeadlessDead(record)) {
          await this.closeSession(record.sessionId, { agentId: '*' }).catch(() => {})
          this.#emit({ type: 'session.deadClosed', sessionId: record.sessionId })
          throw new Error(`Headless game session "${record.sessionId}" died (browser or page closed) while waiting for a GPU turn. Call game_session_spawn to start a new session.`)
        }
        const turnWaitMs = Math.max(0, Math.round(this.#now() - waitStart))
        const pausedMs = Math.max(0, Math.round(this.#now() - pausedAt))
        if (!wasPausedBeforeIdle) {
          const resumed = await this.#unpauseHeadlessPage(record)
          if (gone()) throw new Error(`Headless game session "${record.sessionId}" closed while resuming. Call game_session_spawn to start a new session.`)
          if (!resumed) {
            await this.#closeIdleSession(record, UNCONFIRMED_UNPAUSE, this.#turnIdleMs)
            throw new Error(`Game session "${record.sessionId}" was closed: ${UNCONFIRMED_UNPAUSE}. Call game_session_spawn to start a new session.`)
          }
        }
        h.turnState = 'active'
        h.pausedAt = null
        h.wasPausedBeforeIdle = false
        record.lastUsedAt = this.#now()
        const info = {
          wasPaused: true,
          pausedMs,
          turnWaitMs,
          message: `Session was paused while idle for ${fmtDurationMs(pausedMs)} and waited ${fmtDurationMs(turnWaitMs)} for a GPU turn before resuming.`,
        }
        this.#emit({ type: 'session.turnResumed', sessionId: record.sessionId, pausedMs, turnWaitMs })
        return info
      })().finally(() => {
        if (h.turnTransition === p) h.turnTransition = null
      })
      h.turnTransition = p
      return p
    }
  }

  /**
   * Waits in line for a turn for at most `waitMs`, or until `abort` fires (closeSession, a cancelled spawn). kit.mjs `turn()` takes
   * both and leaves the line itself; the deadline and a late grant's release are kept here too, for an older kit
   * loaded from the main checkout (loadHeadlessRuntime), which knows neither.
   */
  async #waitForGpuTurn(acquireTurn: AcquireTurn, waitMs: number, abort: AbortController) {
    const { signal } = abort
    signal.throwIfAborted()
    const timer = setTimeout(() => abort.abort(new Error(`waited ${fmtDurationMs(waitMs)} for a GPU turn and gave up`)), waitMs + RESUME_GRACE_MS)
    const grant = (async () => acquireTurn({ mine: false, waitMs, signal }))()
    try {
      return await orAbort(grant, signal, (release) => release?.())
    } finally {
      clearTimeout(timer)
    }
  }

  /** Runs one idle/liveness sweep across headless sessions; returns once any triggered pause/close transitions settle. */
  async checkIdle() {
    const now = this.#now()
    const tasks: Promise<void>[] = []
    for (const s of [...this.#sessions.values()]) {
      if (s.kind !== 'headless') continue
      if (this.#isHeadlessDead(s)) {
        tasks.push(
          this.closeSession(s.sessionId, { agentId: '*' })
            .then(() => this.#emit({ type: 'session.deadClosed', sessionId: s.sessionId }))
            .catch(() => {}),
        )
        continue
      }
      // The hard close applies whatever is in flight: a call that never returns must not hold a turn for ever.
      if (this.#idleMs > 0 && s.lastUsedAt && now - s.lastUsedAt >= this.#idleMs) {
        s.lastUsedAt = 0
        tasks.push(this.#closeIdleSession(s, `idle for ${fmtDurationMs(this.#idleMs)}`, this.#idleMs))
        continue
      }
      // Only the pause waits while the session is in use: a call, its launch, its resume or a recording.
      if (s.inFlight! > 0 || s.recording || s.headless?.spawning || s.headless?.turnState === 'resuming') continue
      if (this.#turnIdleMs > 0 && s.headless?.turnState === 'active' && s.lastUsedAt && now - s.lastUsedAt >= this.#turnIdleMs) {
        tasks.push(this.#pauseHeadlessForIdle(s).catch(() => {}))
      }
    }
    if (tasks.length) await Promise.allSettled(tasks)
    this.#stopIdleIfEmpty()
  }

  #watchIdle() {
    if (this.#idleTimer) return
    const activeTimeouts = [this.#turnIdleMs, this.#idleMs].filter((ms) => ms > 0)
    const minTimeout = activeTimeouts.length ? Math.min(...activeTimeouts) : 30_000
    const periodMs = Math.min(10_000, Math.max(100, Math.floor(minTimeout / 4)))
    this.#idleTimer = setInterval(() => { void this.checkIdle() }, periodMs)
    this.#idleTimer.unref?.()
  }

  setBridgeInfo({ bridgeUrl, secret, issueWasmToken }: { bridgeUrl: string; secret: string; issueWasmToken?: (worktreePath: string) => string }) {
    this.#bridgeUrl = bridgeUrl
    this.#secret = secret
    if (typeof issueWasmToken === 'function') this.#issueWasmToken = issueWasmToken
  }

  onEvent(fn: (event: HubEvent) => void) {
    this.#listeners.add(fn)
    return () => this.#listeners.delete(fn)
  }

  #emit(event: HubEvent) {
    for (const fn of this.#listeners) {
      try { fn(event) } catch { /* isolate */ }
    }
  }

  /** Lists all connected live tabs and headless sessions. */
  listSessions() {
    return [...this.#sessions.values()].map((s) => this.#summarize(s))
  }

  getSession(sessionId?: string | null) {
    if (sessionId) return this.#sessions.get(sessionId) ?? null
    // Prefer an agent-owned headless session if requested implicitly? Otherwise latest live tab, else latest session.
    const all = [...this.#sessions.values()]
    return all.findLast((s) => s.kind === 'live') ?? all[all.length - 1] ?? null
  }

  #summarize(s: SessionRecord): SessionSummary {
    return {
      sessionId: s.sessionId,
      kind: s.kind,
      connectedAt: s.connectedAt,
      lastSeenAt: s.lastSeenAt,
      url: s.meta.url ?? null,
      title: s.meta.title ?? null,
      realm: s.meta.realm ?? null,
      viewport: s.meta.viewport ?? null,
      worktreePath: s.meta.worktreePath ?? null,
      servedFrom: s.meta.servedFrom ?? null,
      servedCommit: s.meta.servedCommit ?? null,
      overlay: Boolean(s.meta.overlay),
      branch: s.meta.branch ?? null,
      device: s.meta.device ?? null,
      distDir: s.meta.distDir ?? null,
      distRelease: s.meta.distRelease ?? null,
      distBuiltAt: s.meta.distBuiltAt ?? null,
      distWarning: s.meta.distWarning ?? null,
      ...(s.kind === 'headless' ? { turnPaused: s.headless?.turnState === 'paused', mirrored: Boolean(s.meta.mirrored) } : {}),
      control: s.control.status(),
      extensionTools: s.extensionTools,
    }
  }

  /** Aggregates all dynamic StudioExtension tools advertised by connected game sessions. */
  listExtensionTools() {
    const byName = new Map<string, ListedTool>()
    for (const s of this.#sessions.values()) {
      for (const t of s.extensionTools) {
        const prev = byName.get(t.name)
        if (!prev) {
          byName.set(t.name, { ...t, sessionId: s.sessionId, sessionIds: [s.sessionId] })
        } else {
          // Prefer the latest connected session as default while keeping every session that provides the tool (#391).
          prev.sessionId = s.sessionId
          prev.sessionIds.push(s.sessionId)
        }
      }
    }
    return [...byName.values()]
  }

  /** Finds a dynamic StudioExtension tool definition, preferring `sessionId` when specified (#391). */
  findExtensionTool(name: string, sessionId?: string | null) {
    if (sessionId) {
      const rec = this.#sessions.get(sessionId)
      const hit = rec?.extensionTools?.find((t) => t.name === name)
      if (hit) return { ...hit, sessionId: rec!.sessionId }
    }
    const all = this.listExtensionTools()
    return all.find((t) => t.name === name) ?? null
  }

  /** Registers an incoming WebSocket from a live browser tab or a spawned headless Chrome page. */
  attachSocket(ws: import('./ws-server.ts').StudioWebSocket, { sessionId: requestedId, kind = 'live', agentId = null }: { sessionId?: string; kind?: SessionKind; agentId?: string | null } = {}) {
    const existing = requestedId ? this.#sessions.get(requestedId) : null
    const sessionId = existing ? existing.sessionId : (requestedId || `game_${randomUUID().slice(0, 8)}`)
    let record = existing
    const control = existing?.control ?? new SessionControl({
      agentId,
      humanControlled: kind === 'live' && !agentId,
      onChange: (st) => {
        // Send over the current live socket (`record.ws`), never a stale closed-over socket (#391).
        record?.ws?.sendJson({ type: 'control.state', control: st })
        this.#emit({ type: 'session.control', sessionId, control: st })
      },
    })

    if (!record) {
      record = {
        sessionId,
        kind,
        ws: null,
        control,
        meta: {},
        extensionTools: [],
        pending: new Map(),
        connectedAt: new Date().toISOString(),
        lastSeenAt: Date.now(),
        headless: null,
        readyResolvers: [],
      }
    }
    record.ws = ws
    record.lastSeenAt = Date.now()
    this.#sessions.set(sessionId, record)

    ws.sendJson({ type: 'hello', sessionId, control: control.status() })

    ws.on('message', (raw) => {
      record.lastSeenAt = Date.now()
      let msg: PageMessage | null
      try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')) } catch { return }
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'register') {
        record.meta = {
          ...record.meta,
          url: typeof msg.url === 'string' ? msg.url : record.meta.url,
          title: typeof msg.title === 'string' ? msg.title : record.meta.title,
          realm: record.kind === 'headless' && record.meta.realm ? record.meta.realm : typeof msg.realm === 'string' ? msg.realm : record.meta.realm,
          viewport: Array.isArray(msg.viewport) ? msg.viewport : record.meta.viewport,
          branch: typeof msg.branch === 'string' ? msg.branch : record.meta.branch,
        }
        if (Array.isArray(msg.tools)) {
          record.extensionTools = msg.tools
          this.#emit({ type: 'tools.changed', sessionId, tools: record.extensionTools })
        }
        for (const fn of record.readyResolvers.splice(0)) fn(record)
        this.#emit({ type: 'session.updated', session: this.#summarize(record) })
        return
      }

      if (msg.type === 'tools.update' && Array.isArray(msg.tools)) {
        record.extensionTools = msg.tools
        this.#emit({ type: 'tools.changed', sessionId, tools: record.extensionTools })
        return
      }

      if (msg.type === 'control.take') {
        control.takeHuman(msg.viewerId ?? 'human')
        return
      }

      if (msg.type === 'control.release') {
        void control.releaseHuman(msg.viewerId ?? 'human').catch(() => {})
        return
      }

      if (msg.type === 'human.activity') {
        if (record.kind === 'live') control.takeHuman('human')
        return
      }

      if (msg.type === 'event') {
        this.#emit({ type: 'game.event', sessionId, event: msg.event, detail: msg.detail })
        return
      }

      if (msg.type === 'response' && msg.id !== undefined) {
        const req = record.pending.get(String(msg.id))
        if (!req) return
        record.pending.delete(String(msg.id))
        clearTimeout(req.timer)
        // The page's answer is taken for an object here.
        if (msg.ok) req.resolve(msg.result as CommandResult)
        else req.reject(new Error(String(msg.error ?? 'Game command failed')))
      }
    })

    ws.on('close', () => {
      // A newer socket has already replaced this one during reconnect: do not reject pending calls or drop the session (#391).
      if (record.ws !== ws) return
      record.ws = null
      for (const [id, req] of record.pending) {
        clearTimeout(req.timer)
        req.reject(new Error('Game tab disconnected'))
        record.pending.delete(id)
      }
      if (!record.headless) {
        void record.control.close()
        this.#sessions.delete(sessionId)
        this.#emit({ type: 'session.removed', sessionId })
      }
    })

    this.#emit({ type: 'session.added', session: this.#summarize(record) })
    return record
  }

  /** Sends one low-level RPC to a connected game session socket. */
  #sendCommand(record: SessionRecord, op: string, params: GameParams = {}, timeoutMs = 20_000): Promise<CommandResult> {
    if (!record.ws || !record.ws.open) {
      return Promise.reject(new Error(`Game session ${record.sessionId} is not connected.`))
    }
    const id = String(this.#nextReqId++)
    return new Promise<CommandResult>((resolveCmd, rejectCmd) => {
      const timer = setTimeout(() => {
        if (record.pending.delete(id)) rejectCmd(new Error(`Game command "${op}" timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      record.pending.set(id, { resolve: resolveCmd, reject: rejectCmd, timer })
      record.ws!.sendJson({ type: 'command', id, op, params })
    })
  }

  /**
   * Invokes a Game-Use operation on a live or headless session, enforcing `SessionControl`:
   * - `access: 'observe'` runs non-blocking even while the human drives.
   * - `access: 'act'` enforces exclusive ownership / no human in control, bumping cleanly on takeover.
   */
  async invoke({ sessionId, op, params = {}, access = 'observe', agentId = 'mcp', timeoutMs = 25_000 }: {
    sessionId?: string
    op: string
    params?: GameParams
    access?: 'observe' | 'act'
    agentId?: string
    timeoutMs?: number
  }): Promise<CommandResult> {
    const record = this.getSession(sessionId)
    if (!record) {
      const closed = sessionId ? this.#closedIdleReasons.get(sessionId) : null
      if (closed) {
        throw new Error(
          `Game session "${sessionId}" was closed while idle (${closed.reason}) to free its GPU turn. Call game_session_spawn to start a new session.`,
        )
      }
      throw new Error(
        sessionId
          ? `Game session "${sessionId}" was not found. Call game_session_list or game_session_spawn.`
          : 'No game session is connected. Open the game with ?studio=1 or call game_session_spawn.',
      )
    }
    if (this.#isHeadlessDead(record)) {
      await this.closeSession(record.sessionId, { agentId: '*' }).catch(() => {})
      throw new Error(`Headless game session "${record.sessionId}" is dead (browser or page closed); released its GPU turn.`)
    }
    if (access === 'act' && !record.control.agentMayAct(agentId)) {
      throw new GameControlInterruptedError('This game session belongs to another agent.', 'agentMismatch')
    }
    const isHeadless = record.kind === 'headless'
    let resumed = null
    if (isHeadless) {
      record.inFlight = (record.inFlight ?? 0) + 1
      record.lastUsedAt = this.#now()
    }
    try {
      if (isHeadless) {
        resumed = await this.#ensureHeadlessTurn(record)
      }
      const exec = async (): Promise<CommandResult> => {
        if (op === 'eval' && record.headless?.page) {
          const expr = String(params.expression ?? '')
          const awaitPromise = params.awaitPromise !== false
          const wrapped = awaitPromise
            ? `(async () => { const engine = globalThis.engine; return await (${expr}); })()`
            : `(() => { const engine = globalThis.engine; return (${expr}); })()`
          // Playwright sets no limit on evaluate. One the caller asked for is kept here; the page itself is not interrupted.
          const limitMs = askedTimeoutMs(params.timeoutMs)
          const val = await orTimeout(record.headless.page.evaluate(wrapped), limitMs, `Game command "eval" timed out after ${limitMs} ms`)
          const serialized = JSON.stringify(val ?? null)
          if (serialized && serialized.length > 64_000) return { value: serialized.slice(0, 64_000), truncated: true }
          return { value: val ?? null }
        }
        const page = record.headless?.page
        // Taps and drags on a headless page are the browser's own (trusted) input: touch where the page has it.
        if (op === 'act' && page && (params.action === 'tap' || params.action === 'touchDrag')) {
          return this.#headlessTouch(record, params)
        }
        if (op === 'snapshot' && page && (params.includeImage || params.save) && !params.canvasOnly) {
          // One limit for the page's answer and the picture together.
          const deadline = performance.now() + timeoutMs
          const expired = (cause?: unknown) => new Error(`Game command "snapshot" timed out after ${timeoutMs} ms`, { cause })
          const result = await this.#sendCommand(record, op, { ...params, includeImage: false, save: false }, timeoutMs)
          const remainingMs = Math.ceil(deadline - performance.now())
          if (remainingMs <= 0) throw expired()
          const shot = await compositeShot(page, { timeoutMs: remainingMs }).catch((error) => {
            // A timer may end up to 1 ms early by this clock, and its error is still that the time is up.
            throw performance.now() >= deadline - 1 ? expired(error) : error
          })
          return {
            ...result,
            diagnostics: this.diagnosticsOf(record),
            imageKind: 'composite',
            imageSize: [shot.width, shot.height],
            imageBase64: `data:image/png;base64,${shot.png.toString('base64')}`,
            imageMimeType: 'image/png',
          }
        }
        let result
        // A stop that never left for the page (no socket) stopped nothing: the page still records.
        const sent = Boolean(record.ws?.open)
        try {
          result = await this.#sendCommand(record, op, params, timeoutMs)
        } finally {
          if (op === 'recordStop' && sent) record.recording = false
        }
        // A page that records must go on drawing until `recordStop`, however long the agent takes to ask.
        if (op === 'recordStart') {
          record.recording = true
          if (record.kind === 'headless') {
            if (record.meta.mirrored && result?.source === 'canvas') return { ...result, warning: MIRROR_GAVE_NO_FRAME }
            if (!record.meta.mirrored && result?.source !== 'mirror') return { ...result, warning: UNMIRRORED_RECORDING }
          }
        }
        if (op === 'assert' && !record.diagnostics && result && typeof result === 'object') {
          const unsupported: string[] = []
          if (params.noPageErrors) unsupported.push('noPageErrors')
          if (params.noConsoleErrors) unsupported.push('noConsoleErrors')
          if (params.noHttpErrors) unsupported.push('noHttpErrors')
          if (unsupported.length) {
            const failures = [
              ...(Array.isArray(result.failures) ? result.failures : []),
              `Cannot verify headless-only assertion(s) on a live browser tab: ${unsupported.join(', ')} (spawn a headless session with game_session_spawn to check them)`,
            ]
            return { ...result, passed: false, failures, unsupported }
          }
        }
        if (record.diagnostics && (op === 'status' || op === 'snapshot' || op === 'assert') && result && typeof result === 'object') {
          const diagnostics = this.diagnosticsOf(record)!
          if (op === 'assert') {
            const extra: string[] = []
            if (params.noPageErrors && diagnostics.pageErrors > 0) extra.push(`Expected 0 uncaught page errors, found ${diagnostics.pageErrors}: ${diagnostics.recent.pageErrors.map((e) => e.message).join(' | ').slice(0, 400)}`)
            if (params.noConsoleErrors && diagnostics.consoleErrors > 0) extra.push(`Expected 0 console errors, found ${diagnostics.consoleErrors}: ${diagnostics.recent.consoleErrors.map((e) => e.text).join(' | ').slice(0, 400)}`)
            if (params.noHttpErrors && diagnostics.httpErrors > 0) extra.push(`Expected 0 failed requests, found ${diagnostics.httpErrors}: ${diagnostics.recent.httpErrors.map((e) => `${e.status} ${e.url}`).join(' | ').slice(0, 400)}`)
            const failures = [...(Array.isArray(result.failures) ? result.failures : []), ...extra]
            return { ...result, passed: failures.length === 0, failures, diagnostics }
          }
          return { ...result, diagnostics }
        }
        return result
      }
      let out
      if (access === 'observe') {
        out = await record.control.observe(exec)
      } else {
        // Notify the live page so it can show the subtle "Agent driving · Esc to take control" pill.
        if (record.ws?.open) {
          record.ws.sendJson({ type: 'agent.activity', agentId, op })
        }
        out = await record.control.agent(agentId, exec, performance.now() + timeoutMs)
      }
      if (!resumed) return out
      if (out && typeof out === 'object' && !Array.isArray(out)) return { ...out, sessionResumed: resumed }
      return { value: out, sessionResumed: resumed }
    } finally {
      if (isHeadless) {
        record.inFlight = Math.max(0, (record.inFlight ?? 1) - 1)
        record.lastUsedAt = this.#now()
      }
    }
  }

  /** Where a tap or drag lands, in CSS px: `selector`'s centre, `at`/`to` as [u, v] fractions, or `px`/`toPx`. */
  async #touchPoint(page: Page, params: GameParams, which: string) {
    const size = page.viewportSize() ?? { width: 1280, height: 720 }
    const px = which === 'to' ? params.toPx : params.px
    const uv = which === 'to' ? params.to : params.at
    if (which === 'from' && typeof params.selector === 'string') {
      const box = await page.locator(params.selector).first().boundingBox({ timeout: 2000 }).catch(() => null)
      if (!box) throw new Error(`HUD element not found or not visible: ${params.selector}`)
      return [box.x + box.width / 2, box.y + box.height / 2]
    }
    if (Array.isArray(px) && px.length === 2) return [Number(px[0]), Number(px[1])]
    if (Array.isArray(uv) && uv.length === 2) return [Math.max(0, Math.min(1, Number(uv[0]))) * size.width, Math.max(0, Math.min(1, Number(uv[1]))) * size.height]
    if (which === 'from') return [size.width / 2, size.height / 2]
    throw new Error('touchDrag needs an end point: to=[u, v] (0..1) or toPx=[x, y]')
  }

  /** `tap` / `touchDrag` on a headless page: CDP touch events on a touch device, the mouse on a desktop. */
  async #headlessTouch(record: SessionRecord, params: GameParams) {
    // Only called for a session whose page is open.
    const { page, cdp, touch } = record.headless as Headless & { page: Page; cdp: CDPSession }
    const action = params.action
    const from = await this.#touchPoint(page, params, 'from')
    const round = (p: number[]) => p.map((n: number) => Math.round(n * 10) / 10)
    if (action === 'tap') {
      if (touch) await page.touchscreen.tap(from[0], from[1])
      else await page.mouse.click(from[0], from[1])
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
      return { ok: true, action, input: touch ? 'touch' : 'mouse', at: round(from) }
    }
    const to = await this.#touchPoint(page, params, 'to')
    const durationMs = Math.max(16, Math.min(10_000, Number(params.durationMs ?? 300)))
    const steps = Math.max(2, Math.min(120, Math.round(Number(params.steps ?? durationMs / 16))))
    const sleepMs = durationMs / steps
    const lerp = (t: number) => [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]
    if (touch) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: from[0], y: from[1], id: 1 }] })
      for (let i = 1; i <= steps; i++) {
        const [x, y] = lerp(i / steps)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y, id: 1 }] })
        await new Promise((r) => setTimeout(r, sleepMs))
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else {
      await page.mouse.move(from[0], from[1])
      await page.mouse.down()
      for (let i = 1; i <= steps; i++) {
        const [x, y] = lerp(i / steps)
        await page.mouse.move(x, y)
        await new Promise((r) => setTimeout(r, sleepMs))
      }
      await page.mouse.up()
    }
    return { ok: true, action, input: touch ? 'touch' : 'mouse', from: round(from), to: round(to), durationMs, steps }
  }

  /** Saves a base64 PNG/WebP/WebM capture to disk and returns its absolute path. */
  async saveCapture(prefix: string, base64Data: unknown, ext = '.png') {
    await mkdir(this.#capturesDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const file = join(this.#capturesDir, `${prefix}-${stamp}-${randomUUID().slice(0, 6)}${ext}`)
    const clean = String(base64Data).replace(/^data:[^;]+;base64,/, '')
    await writeFile(file, Buffer.from(clean, 'base64'))
    return file
  }

  /**
   * Spawns a headless Playwright+WebGPU Chrome game session owned exclusively by `agentId`,
   * acquiring a GPU turn via engine/test/kit.mjs so concurrent runs never starve Metal/WebGPU.
   *
   * - `realm: 'city'` (default) opens the page server's `/city`; `realm: 'sf'` serves an SF release build
   *   (`distDir`, else engine/dist-sf, else the main checkout's) at `/sf/index.html` and boots Studio into it.
   *   `realm: 'sf'` with `url` opens that address as it is (an SF page served by `serve.ts --release`, which
   *   loads Studio itself). Any other realm is passed to the page as `?realm=<id>` (#264).
   * - `url` keeps its own path and query unless `path` is given; `path` may carry a query too.
   * - `device` sizes the page as a desktop or an iPhone held upright or on its side (DEVICE_PRESETS).
   * - `mirror` (off) copies every WebGPU frame to a 2D canvas (engine/test/lib/mirror.ts), without which a recording is
   *   black on headless NVIDIA Vulkan. The readback costs every frame, so it stays off where speed is measured.
   * - `timeoutMs` (45 s; 180 s for a served SF build) is for the wait for a GPU turn and the page's start together. The
   *   wait takes at most `spawnTurnWaitMs` of it, and the page always gets at least half, so a wait that took nearly all
   *   of a short `timeoutMs` still ends in a page: below 180 s the two may take up to one and a half times `timeoutMs`. With
   *   `turnWaitMs` given the two are apart: that long for the turn, then the whole of `timeoutMs` for the page.
   *   Checking the arguments and building a worktree's stale core come before either.
   * - `signal` stops it at any point. Nothing is served or started before there is a turn, and whatever was started is
   *   closed before the turn goes back.
   */
  async spawnHeadless({
    agentId = 'mcp',
    url,
    worktreePath,
    path,
    realm,
    distDir,
    overlay,
    device = 'desktop',
    at,
    look,
    hour,
    weather,
    flags,
    viewport,
    waitSettled = true,
    mirror = false,
    timeoutMs,
    turnWaitMs,
    signal,
  }: SpawnOptions = {}) {
    signal?.throwIfAborted()
    if (!this.#bridgeUrl || !this.#secret) {
      throw new Error('Studio Bridge URL/secret not initialized before spawnHeadless.')
    }
    const preset = DEVICE_PRESETS[device]
    if (!preset) throw new Error(`Unknown device "${device}". Use one of: ${Object.keys(DEVICE_PRESETS).join(', ')}.`)
    const size = Array.isArray(viewport) && viewport.length === 2 ? viewport.map(Number) : preset.viewport
    const staticSf = realm === 'sf' && !url
    const budgetMs = askedSpawnTimeoutMs(timeoutMs) ?? (staticSf ? 180_000 : 45_000)
    const askedTurnWaitMs = askedSpawnTimeoutMs(turnWaitMs)
    const turnWaitBudgetMs = askedTurnWaitMs ?? Math.min(this.#spawnTurnWaitMs, budgetMs)
    const sessionId = `headless_${randomUUID().slice(0, 8)}`
    let releaseTurn = () => {}
    let turnReleased = false
    const safeReleaseTurn = () => {
      if (turnReleased) return
      turnReleased = true
      releaseTurn()
    }
    let ownedServer: EngineServer | null = null
    let ownedSite: OwnedSite | null = null
    let launching: Promise<Browser> | null = null
    let bootTimer: NodeJS.Timeout | undefined
    // Fires for whatever ends the spawn early: the caller's `signal`, or its own limits for the turn and the page.
    const abort = new AbortController()
    const stopped = abort.signal
    const cancel = () => abort.abort(signal!.reason)
    signal?.addEventListener('abort', cancel, { once: true })

    try {
      const { chromium, CHROME, acquireGpuTurn, launchChrome, mirrorPage } = await orAbort(this.#loadRuntime(), stopped)
      if (mirror && !mirrorPage) throw new Error('mirror: true was asked for, but this headless runtime has no mirrorPage (engine/test/lib/mirror.ts). Spawn without mirror, or load a runtime that has it.')
      const engineDir = worktreePath ? join(resolve(worktreePath), 'engine') : ENGINE_ROOT
      let baseUrl = url
      let dist: string | null = null
      let distInfo: SfDistInfo | null = null
      let servedFrom = ''
      let servedCommit: string | null | undefined = null
      let usedOverlay = false
      if (staticSf) {
        dist = await resolveSfDist(distDir, engineDir)
        distInfo = await inspectSfDist(dist, dirname(engineDir))
        const main = await mainCheckoutRoot()
        const inWorktree = isWorktreeOf(main, worktreePath)
        usedOverlay = shouldUseSfOverlay({ engineDir, distDir, overlay, inWorktree })
      } else if (!baseUrl && worktreePath) {
        // Minutes of compiling, which must not hold a GPU turn. Cancelled, it still finishes, for the next one to use.
        await orAbort(this.#buildWorktreeCore(engineDir), stopped)
      }

      const waitStart = this.#now()
      try {
        releaseTurn = await this.#waitForGpuTurn(acquireGpuTurn, turnWaitBudgetMs, abort)
      } catch (err) {
        if (signal?.aborted) throw err
        throw new Error(`No headless session was started: ${err instanceof Error ? err.message : err}. Check \`node engine/heavy.ts status\`, or retry / pass a larger turnWaitMs once a GPU turn is free.`, { cause: err })
      }
      stopped.throwIfAborted()
      const turnFreeAt = this.#now()
      const bootMs = askedTurnWaitMs !== null ? budgetMs : Math.ceil(Math.min(budgetMs, Math.max(budgetMs / 2, budgetMs - (turnFreeAt - waitStart))))
      const bootLeftMs = () => Math.max(MIN_TOOL_TIMEOUT_MS, Math.ceil(turnFreeAt + bootMs - this.#now()))
      bootTimer = setTimeout(() => abort.abort(new Error(`Headless game did not connect to Studio Bridge within ${bootMs} ms`)), bootMs)

      if (dist) {
        const stopSite = (site: OwnedSite) => site.stop?.()
        if (usedOverlay) {
          const { overlay: startSfOverlay } = await orAbort(import(pathToFileURL(join(ENGINE_ROOT, 'test', 'sf-overlay.mjs')).href), stopped)
          ownedSite = await orAbort<OwnedSite>(startSfOverlay(dist, engineDir, { extraHandler: studioModuleHandler(engineDir) }), stopped, stopSite)
          baseUrl = ownedSite!.url
          servedCommit = ownedSite!.commit
          servedFrom = `${engineDir} (overlay over ${dist})`
        } else {
          const { plain } = await orAbort(import(pathToFileURL(join(ENGINE_ROOT, 'player', 'serve.ts')).href), stopped)
          ownedSite = await orAbort<OwnedSite>(plain(dist, '127.0.0.1', 0, { extra: studioModuleHandler(engineDir) }), stopped, stopSite)
          baseUrl = ownedSite!.url
          servedFrom = dist
        }
      } else if (baseUrl) {
        servedFrom = baseUrl
      } else {
        if (worktreePath) {
          const absWt = resolve(worktreePath)
          // The hub keeps it for the next session in that worktree, so a spawn that is stopped leaves it to closeAll.
          const wt = await orAbort(this.ensureWorktreeServer(absWt, { extraArgs: realm === 'workbench' ? ['--workbench'] : [] }), stopped)
          baseUrl = wt.url
          servedFrom = absWt
        } else {
          // Reuse defaultGameUrl if reachable; otherwise spin up a private serve.ts from this checkout.
          let reachable = false
          try {
            const probe = await fetch(this.#defaultGameUrl, { signal: AbortSignal.any([AbortSignal.timeout(1500), stopped]) })
            reachable = probe.ok || probe.status === 404
          } catch { /* not running */ }
          stopped.throwIfAborted()
          if (reachable) {
            baseUrl = this.#defaultGameUrl
            servedFrom = `defaultGameUrl:${this.#defaultGameUrl}`
          } else {
            ownedServer = await orAbort(startEngineServer({ engineDir: ENGINE_ROOT, port: 0, extraArgs: realm === 'workbench' ? ['--workbench'] : [] }), stopped, (server) => server.close())
            baseUrl = ownedServer.url
            servedFrom = REPO_ROOT
          }
        }
      }

      // An explicit url keeps its own path and query; `path` (which may carry a query) replaces them.
      const target = new URL(path ?? (url ? '' : staticSf ? '/sf/index.html' : '/city'), baseUrl)
      target.hash = ''
      if (!staticSf) target.searchParams.set('studio', '1')
      target.searchParams.set('headless', '1')
      if (!target.searchParams.has('fly')) target.searchParams.set('fly', '0')
      if (realm === 'workbench') {
        target.searchParams.set('stage', 'workbench')
        if (!target.searchParams.has('people')) target.searchParams.set('people', '0')
        if (!target.searchParams.has('fire')) target.searchParams.set('fire', '0')
        if (!target.searchParams.has('hour') && hour === undefined) target.searchParams.set('hour', '12.5')
      } else if (realm && realm !== 'sf' && realm !== 'city') {
        target.searchParams.set('realm', realm)
      }
      if (Array.isArray(at) && at.length === 3) target.searchParams.set('at', at.join(','))
      if (Array.isArray(look) && look.length === 2) target.searchParams.set('look', look.join(','))
      if (hour !== undefined) target.searchParams.set('hour', String(hour))
      if (weather) target.searchParams.set('weather', String(weather))
      if (flags !== undefined) target.searchParams.set('flags', String(flags))
      const bridgeHash = new URLSearchParams({ studio: this.#bridgeUrl, secret: this.#secret, session: sessionId })
      // A page that loads Studio itself reads the bridge from the hash; a static SF page is handed it at boot.
      if (!staticSf) target.hash = bridgeHash.toString()

      const control = new SessionControl({ agentId, humanControlled: false })
      const diagnostics: HeadlessRecord['diagnostics'] = { consoleErrors: [], pageErrors: [], httpErrors: [], counts: { consoleErrors: 0, pageErrors: 0, httpErrors: 0 } }
      const record: HeadlessRecord = {
        sessionId,
        kind: 'headless',
        ws: null,
        control,
        meta: {
          url: target.origin + target.pathname + target.search,
          worktreePath: worktreePath ? resolve(worktreePath) : null,
          servedFrom,
          servedCommit,
          overlay: usedOverlay,
          viewport: size,
          realm: staticSf || realm === 'sf' ? 'sf' : realm === 'workbench' ? 'workbench' : realm ?? 'city',
          device,
          dpr: preset.dpr,
          safeArea: preset.safeArea,
          distDir: dist,
          ...distInfo,
          mirrored: Boolean(mirror),
        },
        extensionTools: [],
        pending: new Map(),
        connectedAt: new Date().toISOString(),
        lastSeenAt: this.#now(),
        inFlight: 0,
        headless: {
          browser: null,
          context: null,
          page: null,
          cdp: null,
          acquireTurn: acquireGpuTurn,
          releaseTurn: safeReleaseTurn,
          turnState: 'active',
          turnTransition: null,
          pausedAt: null,
          wasPausedBeforeIdle: false,
          spawning: true,
          ownedServer,
          ownedSite,
          touch: preset.touch,
          safeArea: preset.safeArea,
        },
        diagnostics,
        readyResolvers: [],
      }
      this.#sessions.set(sessionId, record)
      record.lastUsedAt = this.#now()
      this.#watchIdle()

      let failRegistered: (reason: string) => void = () => {}
      const registered = new Promise<SessionRecord>((res, rej) => {
        failRegistered = (reason) => rej(new Error(`Headless game ended before connecting to Studio Bridge (${reason})`))
        record.readyResolvers.push(() => res(record))
      })
      registered.catch(() => {})

      let deadHandled = false
      const onHeadlessDead = (reason: string) => {
        if (deadHandled) return
        deadHandled = true
        failRegistered(reason)
        if (this.#sessions.get(sessionId) === record) {
          void this.closeSession(sessionId, { agentId: '*' })
            .then(() => this.#emit({ type: 'session.deadClosed', sessionId, reason }))
            .catch(() => {})
        }
      }

      stopped.throwIfAborted()
      launching = launchChrome ? launchChrome(CHROME) : chromium.launch(CHROME)
      const browser = await orAbort(launching, stopped)
      // Closed while Chrome was starting (a hard close, a caller's close): its turn is already given back, so no page opens.
      if (this.#sessions.get(sessionId) !== record) {
        throw new Error(`Headless game session "${sessionId}" was closed while Chrome was starting. Call game_session_spawn to start a new session.`)
      }
      record.headless.browser = browser
      browser.once?.('disconnected', () => onHeadlessDead('browser disconnected'))
      const context = await orAbort(browser.newContext({
        viewport: { width: size[0], height: size[1] },
        deviceScaleFactor: preset.dpr,
        ...(preset.mobile || preset.touch ? { isMobile: preset.mobile, hasTouch: preset.touch, screen: { width: size[0], height: size[1] } } : {}),
      }), stopped)
      record.headless.context = context
      // An init script: it has to be there before the page's first document.
      if (mirror && mirrorPage) await orAbort(mirrorPage(context), stopped)
      const page = await orAbort(context.newPage(), stopped)
      record.headless.page = page
      page.once?.('crash', () => onHeadlessDead('page crashed'))
      page.once?.('close', () => onHeadlessDead('page closed'))
      // One CDP session for the page: the safe-area override is the session's (a second one leaves env() at 0,
      // test/sf-hud.mjs), and touch input goes through it too.
      const cdp = await orAbort(context.newCDPSession(page), stopped)
      record.headless.cdp = cdp
      const { top, bottom, left, right } = preset.safeArea
      if (top || bottom || left || right) await orAbort(cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: preset.safeArea }), stopped)

      const stamp = () => new Date().toISOString()
      page.on('pageerror', (e) => { diagnostics.counts.pageErrors++; pushRecent(diagnostics.pageErrors, { at: stamp(), message: String(e?.message ?? e).slice(0, 600) }) })
      page.on('console', (m) => {
        if (m.type() !== 'error') return
        diagnostics.counts.consoleErrors++
        pushRecent(diagnostics.consoleErrors, { at: stamp(), text: m.text().slice(0, 600), url: m.location()?.url || undefined })
      })
      page.on('response', (r) => {
        if (r.status() < 400) return
        diagnostics.counts.httpErrors++
        pushRecent(diagnostics.httpErrors, { at: stamp(), status: r.status(), method: r.request().method(), url: r.url().split('#')[0].slice(0, 400) })
      })
      page.on('requestfailed', (r) => {
        const failure = r.failure()?.errorText ?? 'failed'
        if (/ERR_ABORTED/.test(failure)) return // a media element or a navigation dropping its own request
        diagnostics.counts.httpErrors++
        pushRecent(diagnostics.httpErrors, { at: stamp(), status: 0, method: r.method(), url: r.url().split('#')[0].slice(0, 400), failure })
      })

      await orAbort(page.goto(target.toString(), { waitUntil: 'domcontentloaded', timeout: bootLeftMs() }), stopped)
      if (staticSf) {
        await orAbort(page.waitForFunction(() => Boolean(globalThis.engine?.recorder), null, { timeout: bootLeftMs() }), stopped)
        await orAbort(page.evaluate(async ({ hash, prefix }) => {
          history.replaceState(null, '', `${location.pathname}${location.search}#${hash}`)
          const studio = await import(`${prefix}page/studio/index.ts`)
          await studio.bootStudio({ engine: globalThis.engine, canvas: document.querySelector('body > canvas:not([data-hw-overlay="mirror"])') ?? document.querySelector('body > canvas') ?? document.querySelector('canvas') })
        }, { hash: bridgeHash.toString(), prefix: STUDIO_MODULE_PREFIX }), stopped)
      }
      await orAbort(registered, stopped)
      clearTimeout(bootTimer)

      let settled: boolean | null = null
      let settleError: string | null = null
      if (waitSettled) {
        try {
          await orAbort(this.invoke({
            sessionId,
            op: 'waitFor',
            params: { settled: true, timeoutMs: Math.min(20_000, bootLeftMs()) },
            access: 'observe',
            agentId,
            timeoutMs: Math.min(25_000, bootLeftMs()),
          }), stopped)
          settled = true
        } catch (err) {
          stopped.throwIfAborted()
          settled = false
          settleError = err instanceof Error ? err.message : String(err)
        }
      }

      // Stopped since the last step answered: past here nobody may be left to take the session.
      stopped.throwIfAborted()
      record.headless.spawning = false
      record.lastUsedAt = this.#now()

      return {
        ...this.#summarize(record),
        settled,
        settleError,
        pageErrors: diagnostics.pageErrors.map((e) => e.message),
        diagnostics: this.diagnosticsOf(record),
      }
    } catch (err) {
      const record = this.#sessions.get(sessionId)
      if (record?.headless) record.headless.turnState = 'closed'
      this.#sessions.delete(sessionId)
      const cleanUp = async () => {
        try {
          if (record) await withTimeout(record.control.close(), 2000)
          // Ends the commands still waiting for the page, and their timers, which would keep the process up.
          try { record?.ws?.close(1000, 'session closed') } catch { /* ignore */ }
          await withTimeout(record?.headless?.cdp?.detach(), 2000)
          // A Chrome that is still starting is waited for: it may draw, so the turn goes back only once it is closed.
          const browser = await launching?.catch(() => null)
          // Playwright's Browser has no `process()`, so this throws, is caught, and nothing is killed.
          if (browser) await withTimeout(browser.close(), 5000, () => { try { (browser as Browser & { process(): import('node:child_process').ChildProcess | null }).process()?.kill('SIGKILL') } catch {} })
          if (ownedServer) await withTimeout(ownedServer.close(), 3000)
        } finally {
          try { ownedSite?.stop?.() } catch { /* ignore */ }
          safeReleaseTurn()
          this.#stopIdleIfEmpty()
        }
      }
      // A launch that outlasts this is still cleaned up after, but no longer holds the caller.
      await withTimeout(cleanUp(), LAUNCH_SETTLE_MS)
      throw err
    } finally {
      clearTimeout(bootTimer)
      signal?.removeEventListener('abort', cancel)
    }
  }

  /** Recent console errors, uncaught page errors and failed (>= 400 or unreachable) requests of a headless session. */
  diagnosticsOf(recordOrId: SessionRecord | string | undefined, recent = 5): DiagnosticsReport | null {
    const record = typeof recordOrId === 'string' ? this.#sessions.get(recordOrId) : recordOrId
    const d = record?.diagnostics
    if (!d) return null
    return {
      ...d.counts,
      recent: {
        consoleErrors: d.consoleErrors.slice(-recent),
        pageErrors: d.pageErrors.slice(-recent),
        httpErrors: d.httpErrors.slice(-recent),
      },
    }
  }

  /** Closes an agent-owned headless session and releases its browser, server, and GPU turn. */
  async closeSession(sessionId: string, { agentId }: { agentId?: string } = {}): Promise<{ closed: boolean; reason?: string; sessionId?: string; diagnostics?: DiagnosticsReport | null }> {
    const record = this.#sessions.get(sessionId)
    if (!record) return { closed: false, reason: 'not_found' }
    if (record.kind !== 'headless') {
      return { closed: false, reason: 'cannot_close_live_user_tab' }
    }
    if (agentId && record.control.agentId && record.control.agentId !== agentId && agentId !== '*') {
      throw new GameControlInterruptedError('Cannot close a headless session owned by another agent.', 'agentMismatch')
    }
    if (record.headless) record.headless.turnState = 'closed'
    record.headless?.abortResume?.abort(new Error('session closed'))
    this.#sessions.delete(sessionId)
    try {
      await withTimeout(record.control.close(), 2000)
      try { record.ws?.close(1000, 'session closed') } catch { /* ignore */ }
      await withTimeout(record.headless?.cdp?.detach(), 2000)
      if (record.headless?.browser) {
        await withTimeout(record.headless.browser.close(), 5000, () => {
          // As in spawnHeadless: Playwright has no `process()`, and this kills nothing.
          try { (record.headless!.browser as Browser & { process(): import('node:child_process').ChildProcess | null }).process()?.kill('SIGKILL') } catch { /* ignore */ }
        })
      }
      if (record.headless?.ownedServer) await withTimeout(record.headless.ownedServer.close(), 3000)
    } finally {
      try { record.headless?.ownedSite?.stop?.() } catch { /* ignore */ }
      const release = record.headless?.releaseTurn
      if (record.headless) record.headless.releaseTurn = null
      release?.()
      this.#stopIdleIfEmpty()
    }
    this.#emit({ type: 'session.removed', sessionId })
    return { closed: true, sessionId, diagnostics: this.diagnosticsOf(record) }
  }

  /** Lists git worktrees in the repository so the in-game IDE can switch/verify any thread's branch. */
  async listWorktrees(repoRoot = REPO_ROOT) {
    const out = await execAsync('git', ['worktree', 'list', '--porcelain'], { cwd: repoRoot })
    const items: { path?: string; head?: string; branch?: string; detached?: boolean }[] = []
    let cur: { path?: string; head?: string; branch?: string; detached?: boolean } = {}
    for (const line of out.split('\n')) {
      if (!line.trim()) {
        if (cur.path) items.push(cur)
        cur = {}
        continue
      }
      if (line.startsWith('worktree ')) cur.path = line.slice(9).trim()
      else if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim()
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '').trim()
      else if (line === 'detached') cur.detached = true
    }
    if (cur.path) items.push(cur)
    return items.map((w) => ({
      ...w,
      previewUrl: this.#worktreeServers.get(w.path!)?.url ?? null,
    }))
  }

  /** Builds the core of a worktree where it is missing or older than its sources, or when told to. True if it did. */
  async #buildWorktreeCore(engineDir: string, rebuild = false) {
    if (!serverOf(engineDir)) {
      throw new Error(`Worktree does not contain engine/serve.ts: ${dirname(engineDir)}`)
    }
    if (!rebuild && !isCoreWasmStale(engineDir)) return false
    await execAsync('node', ['core/build.ts'], { cwd: engineDir })
    return true
  }

  /** Ensures a worktree has a running `serve.ts` preview server on an ephemeral loopback port. */
  async ensureWorktreeServer(worktreePath: string, { rebuildCore = false, extraArgs = [] }: { extraArgs?: string[]; rebuildCore?: boolean } = {}) {
    const abs = resolve(worktreePath)
    const engineDir = join(abs, 'engine')
    const coreBuilt = await this.#buildWorktreeCore(engineDir, rebuildCore)
    const existing = this.#worktreeServers.get(abs)
    if (existing && existing.process.exitCode === null) return { ...existing, coreBuilt }
    const srv = await startEngineServer({ engineDir, port: 0, extraArgs })
    const entry = { ...srv, worktreePath: abs, engineDir, startedAt: Date.now() }
    this.#worktreeServers.set(abs, entry)
    return { ...entry, coreBuilt }
  }

  /**
   * 1-Click "Verify Fix Here" orchestration:
   * Inspects what changed in `worktreePath` vs `origin/main` and picks the fastest live verification path:
   * - `core/` only (excluding mover/bodies physics) -> rebuilds `core.wasm`, hot-swaps via `engine.recore(url)`
   *   with `act` access, waits for workers to settle or revert, and reports `coreReverted`!
   * - `plugins/` only on `REPO_ROOT` -> calls `POST /plugins/look` on the game server!
   * - `bodies*` / `page/` / shaders / other worktree plugins -> rebuilds `core.wasm` when any `engine/core/` file
   *   changed and starts/reuses a worktree preview server!
   */
  async verifyWorktree({ worktreePath, sessionId, bookmark = null, forceServer = false }: { worktreePath: string; sessionId?: string; bookmark?: GameBookmark | null; forceServer?: boolean }) {
    const abs = resolve(worktreePath)
    const engineDir = join(abs, 'engine')
    if (!existsSync(engineDir)) throw new Error(`Invalid worktree path: ${abs}`)

    const committed = await execAsync('git', ['diff', '--name-only', 'origin/main...HEAD'], { cwd: abs })
      .catch(() => execAsync('git', ['diff', '--name-only', 'main...HEAD'], { cwd: abs }))
      .catch(() => '')
    const dirty = await execAsync('git', ['diff', '--name-only', 'HEAD'], { cwd: abs }).catch(() => '')
    const untracked = await execAsync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: abs }).catch(() => '')
    const changed = [...new Set(`${committed}\n${dirty}\n${untracked}`.split('\n').map((s) => s.trim()).filter(Boolean))]

    const touchesCore = changed.some((f) => f.startsWith('engine/core/'))
    const touchesBodies = changed.some((f) => /^engine\/core\/src\/(bodies|solver|joints|support|ragdoll|fire|water|beams)/.test(f))
    const coreOnly = !forceServer && !touchesBodies && changed.length > 0 && changed.every((f) => f.startsWith('engine/core/'))
    const pluginsOnly = !forceServer && changed.length > 0 && changed.every((f) => f.startsWith('engine/plugins/'))

    if (coreOnly) {
      await execAsync('node', ['core/build.ts'], { cwd: engineDir })
      const tok = this.#issueWasmToken ? this.#issueWasmToken(abs) : null
      const wasmUrl = `${this.#bridgeUrl}/studio/api/worktree/core.wasm?worktree=${encodeURIComponent(abs)}${tok ? `&token=${encodeURIComponent(tok)}` : ''}&t=${Date.now()}`
      let recoreMs: number | null = null
      let coreReverted = false
      let sessionResumed: SessionResumed | null = null
      if (sessionId && this.#sessions.has(sessionId)) {
        const res = await this.invoke({ sessionId, op: 'debug', params: { recoreUrl: wasmUrl }, access: 'act' })
        recoreMs = res?.recoreMs ?? null
        sessionResumed = res?.sessionResumed ?? null
        // Wait for sector workers to exercise the hot-swapped core (or revert) before reading `coreReverted` (#391).
        const waited = await this.invoke({
          sessionId,
          op: 'waitFor',
          params: { settled: true, stopOnCoreReverted: true, timeoutMs: 15_000 },
          access: 'observe',
        }).catch(() => null)
        const after = await this.invoke({ sessionId, op: 'debug', params: {}, access: 'observe' }).catch(() => null)
        coreReverted = Boolean(res?.coreReverted || waited?.coreReverted || after?.coreReverted)
      }
      return {
        mode: 'recore',
        worktreePath: abs,
        servedFrom: abs,
        wasmUrl,
        recoreMs,
        moverRecored: false,
        coreReverted,
        changedFiles: changed,
        bookmark,
        ...(sessionResumed ? { sessionResumed } : {}),
      }
    }

    // Only reload plugins on defaultGameUrl when verifying this exact checkout; any other worktree must run its own server (#391, #377).
    if (pluginsOnly && abs === REPO_ROOT) {
      let reloaded = false
      try {
        const r = await fetch(`${this.#defaultGameUrl}/plugins/look`, { method: 'POST', signal: AbortSignal.timeout(5000) })
        reloaded = r.ok
      } catch { /* fallback to server */ }
      if (reloaded) {
        return { mode: 'plugins', worktreePath: abs, servedFrom: this.#defaultGameUrl, reloaded: true, changedFiles: changed, bookmark }
      }
    }

    const srv = await this.ensureWorktreeServer(abs, { rebuildCore: touchesCore })
    const preview = new URL('/city', srv.url)
    preview.searchParams.set('studio', '1')
    preview.searchParams.set('fly', '0')
    if (bookmark?.at) preview.searchParams.set('at', bookmark.at.join(','))
    if (bookmark?.look) preview.searchParams.set('look', bookmark.look.join(','))
    if (bookmark?.hour !== undefined && bookmark?.hour !== null) preview.searchParams.set('hour', String(bookmark.hour))
    if (bookmark?.weather) preview.searchParams.set('weather', String(bookmark.weather))
    if (this.#bridgeUrl && this.#secret) {
      preview.hash = new URLSearchParams({ studio: this.#bridgeUrl, secret: this.#secret }).toString()
    }
    return {
      mode: 'server',
      ...(touchesBodies ? { reason: 'bodies_requires_server' } : {}),
      coreBuilt: srv.coreBuilt,
      worktreePath: abs,
      servedFrom: abs,
      url: srv.url,
      openUrl: preview.toString(),
      changedFiles: changed,
      bookmark,
    }
  }

  async closeAll() {
    if (this.#idleTimer) { clearInterval(this.#idleTimer); this.#idleTimer = null }
    for (const id of [...this.#sessions.keys()]) {
      const s = this.#sessions.get(id)
      if (s?.kind === 'headless') await this.closeSession(id, { agentId: '*' })
      else {
        try { s?.ws?.close(1001, 'bridge closing') } catch { /* ignore */ }
        await s?.control?.close()
        this.#sessions.delete(id)
      }
    }
    for (const [k, srv] of this.#worktreeServers) {
      await srv.close().catch(() => {})
      this.#worktreeServers.delete(k)
    }
  }
}
