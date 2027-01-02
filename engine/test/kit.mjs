// What every check and tool here needs (#144): the page server and the installed Chrome with
// WebGPU. Run by itself a script starts its own; under `node test/all.mjs` they all share the
// one server and the one browser that it started (ENGINE_KIT says where).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'

let playwrightMod = null
/** Loads Playwright only when a browser is actually launched, so `--list` and pure-Node checks work without it. */
export async function loadPlaywright() {
  if (playwrightMod) return playwrightMod
  try {
    playwrightMod = await import('playwright')
    return playwrightMod
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('Playwright is not installed in engine/. Run: npm ci --prefix engine')
    }
    throw err
  }
}

export const here = new URL('..', import.meta.url).pathname
export const arg = (name, fallback) => {
  const flag = `--${name}`, eq = `${flag}=`
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]
    if (a.startsWith(eq)) return a.slice(eq.length)
    if (a === flag) {
      const next = process.argv[i + 1]
      return next === undefined || next.startsWith('--') ? fallback : next
    }
  }
  return fallback
}
export const has = (name) => process.argv.some((a, i) => i >= 2 && (a === `--${name}` || a.startsWith(`--${name}=`)))
/**
 * The SF build a check reads, and builds first unless `noBuild`: `--dist`, else `dist-sf`. In a linked worktree `dist-sf`
 * is a link to the main checkout's build, which sf/build.ts refuses to write through (#2872), so a check that builds gets
 * an empty folder of its own under `tmpBase`, removed by `cleanup()` or as the process exits. A signal without a handler
 * ends the process with no exit event: the caller handles those. A link named by `--dist` is left for sf/build.ts to refuse.
 */
export function sfDistTarget(tag = 'sf', { base = here, explicit = arg('dist', null), noBuild = has('no-build'), tmpBase = tmpdir() } = {}) {
  const kept = (dist) => ({ dist, temporary: false, cleanup: () => {} })
  if (explicit !== null) return kept(resolve(base, explicit))
  const defaultDist = resolve(base, 'dist-sf')
  if (noBuild || !lstatSync(defaultDist, { throwIfNoEntry: false })?.isSymbolicLink()) return kept(defaultDist)
  const safeTag = String(tag).toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'sf'
  const dist = mkdtempSync(join(tmpBase, `vw-${safeTag}-dist-`))
  console.log(`[${tag}] ${defaultDist} is a linked symlink; building isolated SF dist in ${dist}`)
  const cleanup = () => {
    process.off('exit', cleanup)
    try { rmSync(dist, { recursive: true, force: true }) } catch { /* never in place of the check's own result */ }
  }
  process.once('exit', cleanup)
  return { dist, temporary: true, cleanup }
}
/**
 * Parses and validates `--only a,b` / `--only=a,b` against `known` check names.
 * Returns null when `--only` was not passed, or the validated array of names.
 * Exits 2 with an actionable message on empty `--only` or unknown names.
 */
export function parseOnly(known, present = has('only'), raw = arg('only', null)) {
  if (!present) return null
  const names = typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []
  if (!names.length) {
    console.error('--only requires a comma-separated list of check names (e.g. --only types,whole). Run --list to see valid names.')
    process.exit(2)
  }
  const knownSet = new Set(known)
  const unknown = names.filter((n) => !knownSet.has(n))
  if (unknown.length) {
    console.error(`unknown check${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Run --list to see valid names.`)
    process.exit(2)
  }
  return names
}
/**
 * Kills a spawned process and any descendants it created (needed when a check times out so Chrome/servers do not linger).
 */
export function killProcessTree(child, sig = 'SIGTERM') {
  if (!child?.pid) return
  try { process.kill(-child.pid, sig) } catch { /* not a group leader or already gone */ }
  try { process.kill(child.pid, sig) } catch { /* already gone */ }
}

/**
 * Exact `cargo test --lib` names in `engine/core` that enforce wall-clock timing assertions (#431, #374).
 * Only a failure strictly within this set (and whose panic message is a timing assertion) may be rerun once
 * single-threaded when `cargo test --release` fails on a busy machine.
 */
export const CORE_TIMING_TESTS = new Set([
  'ballistics::tests::benchmark_100_bullets_plus_1_occluded_blast_under_0_5ms',
  'beams::tests::benchmark_16_simultaneous_multi_bounce_beams_under_300us',
  'bodies::carve::tests::carve_and_cca_split_32x32x32_completes_under_2ms',
  'bodies::living::handling_307_tests::box18_edited_sectors_phone_tier_no_kept_thrash',
  'bodies::sleeping::detector_scales_linearly_on_midair_clusters_and_hinged_door_piles',
  'bodies::tests::clocks::blast_release_slices_fresh_sectors_without_stall_and_finishes_within_200ms',
  'bodies::tests::resting::buried_spilt_rubble_inside_massive_concrete_block_stays_under_5ms',
  'bodies::tests::crashes::car_crash_step_time_stays_within_60fps_budget',
  'bodies::tests::resting::masonry_that_stops_askew_lies_as_a_heap',
  'bodies::tests::streaming::sf_like_bay_barrage_profile_and_worst_step',
  'bodies::tests::blasts::systemic_timesliced_support_job_no_stall',
  'broadphase::tests::broadphase_1000_bodies_query_pairs_under_1ms',
  'eqs::tests::find_cover_picks_behind_concrete_wall_and_is_fast',
  'eqs::tests::find_shelter_picks_under_rain_awning_and_rejects_open_sky',
  'eqs::tests::find_vantage_picks_elevated_balcony_with_clear_los_and_rejects_obstructed',
  'fire::tests::phone_ignite_at_cap_is_o1_and_undersea_preserves_embers',
  'joints::tests::high_stress_ten_link_chain_mass_ratio_and_perf',
  'melee::tests::perf_16_dueling_weapons_one_second',
  'nav::tests::dirty_invalidation_and_fast_rebake_after_blast',
  'nav::tests::high_altitude_skyscraper_blasts_do_not_bloat_nav_or_dirty_cold_tiles',
  'nav::tests::rvo2_200_agent_antipodal_crossing_and_narrow_doorway',
  'perception::tests::batch_vision_100_agents_fov_lod_wall_and_perf',
  'ragdoll::tests::performance_16_simultaneous_active_ragdolls_under_1_5ms',
  'sports::tests::perf_20_active_balls_1s_under_half_ms',
  'support::tests::support_job_slice_budget_and_speedup_benchmark',
  'tests::fine_rows_across_a_far_sector_are_quick',
  'water::tests::a_tank_with_a_hole_in_it_empties_over_the_yard',
  'water::tests::large_body_buoyancy_stays_under_budget',
])

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g
const TIMING_PANIC_RE = /(\b\d+(?:\.\d+)?\s*(?:ms|us|µs)\b|FPS budget)/i
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Parses `cargo test --release --quiet` output and returns the failed `--lib` test names ONLY when:
 *   1. Cargo aborted specifically on `--lib` (not a compile error, integration test, or doc-test);
 *   2. Exactly one `test result: FAILED.` summary exists and its failure count matches the `failures:` list;
 *   3. Every failed test is in `CORE_TIMING_TESTS`; and
 *   4. Every failed test's own final panic message is a wall-clock timing assertion (never a logic assertion).
 * Returns null in every other case so a real or mixed failure is never retried or hidden.
 */
export function coreTimingFailures(rawOutput) {
  if (typeof rawOutput !== 'string' || !rawOutput) return null
  const out = rawOutput.replace(ANSI_RE, '').replace(/\r\n/g, '\n')
  if (!/error: test failed, to rerun pass [`']--lib[`']\s*$/.test(out)) return null
  const summaries = [...out.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; \d+ ignored; \d+ measured; \d+ filtered out;/gm)]
  if (summaries.length !== 1 || summaries[0][1] !== 'FAILED') return null
  const reportedFailed = Number(summaries[0][3])
  if (!Number.isInteger(reportedFailed) || reportedFailed < 1) return null

  const summaryIdx = summaries[0].index
  const beforeSummary = out.slice(0, summaryIdx)
  const failBlock = /\nfailures:\n((?:    [^\n]+\n)+)\n*$/.exec(beforeSummary)
  if (!failBlock) return null
  const names = failBlock[1].trimEnd().split('\n').map((l) => l.slice(4))
  if (names.length !== reportedFailed || new Set(names).size !== names.length) return null
  for (const name of names) {
    if (!/^[a-zA-Z0-9_:]+$/.test(name) || !CORE_TIMING_TESTS.has(name)) return null
  }

  // Locate the stdout detail section (between `failures:\n\n---- ` and the final summary `failures:\n`)
  // and verify each failed test's own last panic message is a wall-clock timing failure, not a logic failure.
  const detailEnd = failBlock.index
  const detailStart = beforeSummary.search(/(?:^|\n)failures:\n\n---- /)
  if (detailStart < 0 || detailStart >= detailEnd) return null
  const details = beforeSummary.slice(detailStart, detailEnd)
  for (const name of names) {
    const header = `---- ${name} stdout ----\n`
    const at = details.indexOf(header)
    if (at < 0) return null
    const rest = details.slice(at + header.length)
    const nextHeader = rest.search(/\n---- [^\n]+ stdout ----\n/)
    const section = nextHeader >= 0 ? rest.slice(0, nextHeader) : rest
    const panicRe = new RegExp(`^thread '${escapeRe(name)}'[^\\n]*panicked at [^\\n]+:\\n([\\s\\S]*?)(?=\\n(?:note:|stack backtrace:|$)|$)`, 'gm')
    const panics = [...section.matchAll(panicRe)]
    if (!panics.length) return null
    const lastPanicMsg = panics.at(-1)[1].trim()
    if (!TIMING_PANIC_RE.test(lastPanicMsg)) return null
  }
  return names
}

/**
 * Verifies that a single-threaded `--lib -- --test-threads=1 --exact <names>` rerun actually executed and passed
 * every expected test (zero failed, zero ignored, exact `passed` count).
 */
export function coreRerunPassed(rawOutput, expectedCount) {
  if (typeof rawOutput !== 'string' || !Number.isInteger(expectedCount) || expectedCount < 1) return false
  const out = rawOutput.replace(ANSI_RE, '').replace(/\r\n/g, '\n')
  const summaries = [...out.matchAll(/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; \d+ filtered out;/gm)]
  if (summaries.length !== 1) return false
  return summaries[0][1] === 'ok' && Number(summaries[0][2]) === expectedCount && Number(summaries[0][3]) === 0 && Number(summaries[0][4]) === 0
}

/**
 * On Linux hybrid CPUs (e.g., Intel P-cores + E-cores), returns the P-core CPU list from `/sys/devices/cpu_core/cpus`
 * when `taskset` is available, so single-threaded timing reruns are not scheduled onto slower efficiency cores.
 * Returns null on homogeneous CPUs or non-Linux hosts.
 */
export function performanceCpuList() {
  if (process.platform !== 'linux') return null
  if (!existsSync('/sys/devices/cpu_core/cpus') || !existsSync('/sys/devices/cpu_atom/cpus')) return null
  try {
    const cpus = readFileSync('/sys/devices/cpu_core/cpus', 'utf8').trim()
    if (!/^\d+(?:[-,]\d+)*$/.test(cpus)) return null
    const probe = spawnSync('taskset', ['--version'], { stdio: 'ignore' })
    return probe.status === 0 ? cpus : null
  } catch {
    return null
  }
}
// Ephemeral Playwright profiles live in `/tmp` and are deleted on browser close, so writing Chromium's GPU shader
// persistent cache to disk gives zero reuse while exposing Linux/SteamOS tmpfs `usrquota` (`EDQUOT` -> SQLite
// `SQLITE_IOERR_WRITE` -> `gpu_persistent_cache.cc` `ImmediateCrash` SIGTRAP killing the GPU process, #255).
// Do not pass `--disable-vulkan-surface`: on Linux headless Chromium with Ozone Vulkan (both Mesa ANV and Mesa RADV),
// hardware WebGPU runs offscreen without it (even with DISPLAY/WAYLAND_DISPLAY unset), whereas disabling the Vulkan
// surface breaks Dawn/Skia SharedImage readback for `ctx2d.drawImage(canvas)`, `createImageBitmap(canvas)`, and raw
// `page.screenshot()` (#319, #431).
const IGPU_ICD = '/usr/share/vulkan/icd.d/intel_icd.json'
const IGPU_NODE = '/dev/dri/renderD128'
/** Opt-in Linux Intel iGPU mode (`ENGINE_GPU=igpu` or `--igpu`): isolates WebGPU browser checks on the idle iGPU so discrete GPU ML lanes stay untouched. */
export const IGPU = process.platform === 'linux' && (process.env.ENGINE_GPU === 'igpu' || has('igpu')) && existsSync(IGPU_ICD) && existsSync(IGPU_NODE)
const linuxVulkan = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', ...(IGPU ? [`--render-node-override=${IGPU_NODE}`] : [])]
const chromeExe = process.env.CHROME_EXECUTABLE_PATH ? { executablePath: process.env.CHROME_EXECUTABLE_PATH }
  : process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL }
    : process.platform === 'linux' ? { channel: 'chromium' } : { channel: 'chrome' }
export const CHROME = {
  ...chromeExe,
  headless: !has('headed'),
  args: [...(process.platform === 'linux' ? linuxVulkan : ['--enable-unsafe-webgpu', '--use-angle=metal']), '--disable-gpu-shader-disk-cache'],
}

// The static realm runs on Metal on the Mac and on the Ally's AMD GPU through headless Vulkan.
export const REALM_CHROME = CHROME

/**
 * Maximum UTF-8 byte length for Chrome's `TMPDIR` before we substitute a short private folder.
 * Chromium places `com.google.Chrome.XXXXXX/SingletonSocket` (42 bytes) inside `TMPDIR`; POSIX
 * `sockaddr_un.sun_path` caps at 104 bytes on macOS and 108 on Linux, so leaving a 44-byte margin
 * avoids `Socket path too long` SIGABRT crashes when an agent harness sets a deep `TMPDIR` (#431).
 */
export const MAX_CHROME_TMPDIR_BYTES = 60

/**
 * Prepares a child-process `env` for launching Chrome when `TMPDIR` is too long for `SingletonSocket`.
 * Leaves `process.env.TMPDIR` untouched; prefers `~/.cache/vw-chrome-XXXXXX` when it fits within the
 * byte budget (keeping off `/tmp` tmpfs quotas on SteamOS/ROG Ally), falling back to `/tmp`.
 */
export function chromeLaunchEnv(baseEnv = process.env) {
  const igpuEnv = IGPU ? {
    VK_ICD_FILENAMES: IGPU_ICD,
    VK_DRIVER_FILES: IGPU_ICD,
    MESA_VK_DEVICE_SELECT: '8086:*',
    __EGL_VENDOR_LIBRARY_FILENAMES: '/usr/share/glvnd/egl_vendor.d/50_mesa.json',
  } : null
  const seededEnv = igpuEnv ? { ...baseEnv, ...igpuEnv } : baseEnv
  const currentTmp = seededEnv?.TMPDIR || tmpdir()
  if (process.platform === 'win32' || Buffer.byteLength(currentTmp, 'utf8') <= MAX_CHROME_TMPDIR_BYTES) {
    return { dir: null, env: seededEnv, cleanup: () => {} }
  }
  const suffixLen = '/vw-chrome-XXXXXX'.length
  const cacheDir = join(homedir(), '.cache')
  let dir = null
  if (Buffer.byteLength(cacheDir, 'utf8') + suffixLen <= MAX_CHROME_TMPDIR_BYTES) {
    try {
      mkdirSync(cacheDir, { recursive: true })
      dir = mkdtempSync(join(cacheDir, 'vw-chrome-'))
    } catch { /* fall back to /tmp */ }
  }
  if (!dir) dir = mkdtempSync('/tmp/vw-chrome-')
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    process.off('exit', cleanup)
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best-effort cleanup */ }
  }
  process.once('exit', cleanup)
  return { dir, env: { ...seededEnv, TMPDIR: dir }, cleanup }
}

/**
 * Has a blank page ask for the GPU before any page that matters does, and says at which try it was given (0: never).
 *
 * On Linux with NVIDIA's driver a fresh headless Chromium answers its first `navigator.gpu.requestAdapter()` with null
 * and every later one with the card: three browsers of three on knz-omarchy's RTX 4090 (December 18, 2026, about
 * 0.3 s), and on Colab's L4 the day before. The game asks once (`probe/gpu.ts` `openGpu`) and then says it could not
 * start WebGPU, so every page check failed on that card. The page is served from 127.0.0.1 because `navigator.gpu`
 * exists only in a secure context. Elsewhere the first try is given and this costs one empty page. A browser that
 * never gives an adapter is left to the check, whose own page says so; this never throws.
 */
export async function warmAdapter(browser, { tries = 20, pause = 100 } = {}) {
  let server = null, page = null
  try {
    server = createServer((_, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>warm</title>') })
    await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done) })
    page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    return await page.evaluate(async ({ tries, pause }) => {
      for (let i = 1; i <= tries; i++) {
        if (await navigator.gpu?.requestAdapter().catch(() => null)) return i
        await new Promise((r) => setTimeout(r, pause))
      }
      return 0
    }, { tries, pause })
  } catch { return 0 } finally {
    await page?.close().catch(() => {})
    server?.close()
  }
}

/**
 * Refuses to open a browser in a CPU slot of the heavy queue (heavy.ts sets VW_HEAVY_CLASS): that slot counts no GPU
 * memory and holds no GPU turn, so what draws there contends with the GPU jobs (#3004). What opens a browser here asks
 * this first, before a page server or a turn. `turn` and `quiet` do not: test/turns.mjs runs them in CPU slots.
 */
export function assertGpuSlot(what = 'browser launch') {
  if (process.env.VW_HEAVY_CLASS !== 'cpu') return
  throw new Error(`refusing ${what} inside a heavy.ts cpu slot (VW_HEAVY_CLASS=cpu): submit via "node engine/heavy.ts gpu" (or pass --no-draw to all.mjs)`)
}

/**
 * Whether these launch options keep Chrome off the GPU: no GPU at all, or WebGPU drawn by SwiftShader. Such a launch is
 * CPU work, which a CPU slot may do. Whole switches only: `--disable-gpu-vsync` and its like still draw on the card. What
 * follows `--` is no switch to Chrome, and SwiftShader beside another adapter is not surely SwiftShader.
 */
export const isSoftwareChrome = (options) => {
  if (!Array.isArray(options?.args)) return false
  const end = options.args.indexOf('--'), switches = end < 0 ? options.args : options.args.slice(0, end)
  const adapters = switches.filter((a) => String(a).startsWith('--use-webgpu-adapter='))
  return switches.includes('--disable-gpu') || (adapters.length > 0 && adapters.every((a) => a === '--use-webgpu-adapter=swiftshader'))
}
/** A caller's launch options as they are now: what is judged is what is launched, though the caller changes its own meanwhile. */
const launchOptions = (options) => {
  // Each option is read once, here: a getter may give something else the next time.
  const snapshot = { ...options }
  if (Array.isArray(snapshot.args)) snapshot.args = [...snapshot.args]
  if (snapshot.env && typeof snapshot.env === 'object') snapshot.env = { ...snapshot.env }
  return snapshot
}

/**
 * Launches Chromium with a short private `TMPDIR` when the caller's `TMPDIR` would overflow `SingletonSocket` (#431),
 * and on Linux has it give its adapter once before any page asks (`warmAdapter`).
 */
export async function launchChrome(options = CHROME) {
  const snapshot = launchOptions(options)
  if (!isSoftwareChrome(snapshot)) assertGpuSlot('Chrome launch')
  const { chromium } = await loadPlaywright()
  const { dir, env, cleanup } = chromeLaunchEnv(snapshot.env ?? process.env)
  try {
    const browser = await chromium.launch(dir || IGPU ? { ...snapshot, env } : snapshot)
    if (dir) browser.once('disconnected', cleanup)
    if (process.platform === 'linux') await warmAdapter(browser)
    return browser
  } catch (err) {
    cleanup()
    throw err
  }
}

/** Launches a Playwright Chromium server with a short private `TMPDIR` when needed (#431). */
export async function launchChromeServer(options = CHROME) {
  const snapshot = launchOptions(options)
  if (!isSoftwareChrome(snapshot)) assertGpuSlot('Chrome server launch')
  const { chromium } = await loadPlaywright()
  const { dir, env, cleanup } = chromeLaunchEnv(snapshot.env ?? process.env)
  try {
    const server = await chromium.launchServer(dir || IGPU ? { ...snapshot, env } : snapshot)
    if (dir) server.once('close', cleanup)
    return server
  } catch (err) {
    cleanup()
    throw err
  }
}

/** The browsers a check may draw with, by name. Take a turn first (`turn`, `quiet`). */
export const browsers = {
  chrome: () => launchChrome(CHROME),
  webkit: async () => {
    assertGpuSlot('WebKit launch')
    return (await loadPlaywright()).webkit.launch({ headless: CHROME.headless })
  },
}

// One GPU, and every thread's checks draw on it. Whatever opens a browser to draw takes a turn first: one of a few
// places, for this whole machine, held as a renewable lease until the process ends. Without it four lanes' checks at
// once took 90 s to bring a page up and failed for that alone (November 13). A place is a folder (made or not, at
// once) holding `pid` (the holder's process number alone, so processes started before a change here still read it)
// and `lease` (JSON with a unique token, start time, last heartbeat renewal, lease window and maximum turn length).
// A live holder renews its lease automatically on a heartbeat; one whose process is gone, that stops renewing past
// `ENGINE_TURN_LEASE` (120 s), or that holds past its declared `maxMs` (`ENGINE_TURN_MAX`, 3600 s default — generous
// for `street` at ~35 min; callers may declare longer or shorter via `maxMs`) loses the turn so waiters never wedge
// behind a hung check (#255). When a lease is lost, the old holder's own next lock call fails loudly rather than
// drawing concurrently. Whoever holds a turn says so to what it starts (ENGINE_TURN), and whoever holds every turn says
// which processes hold them (ENGINE_QUIET), so a check that runs other checks, or a wrapper that holds the GPU for a
// command, is not waited on by what it started (#450: a check under a private wrapper once waited 90 minutes on its own
// parent). A wait names who holds the turns and fails after twenty minutes (ENGINE_TURN_WAIT, in seconds), rather than hang.
const TURNS = IGPU ? Number(process.env.ENGINE_IGPU_TURNS ?? 2) : Number(process.env.ENGINE_TURNS ?? 4)
const PLACES = join(homedir(), '.village', 'engine', IGPU ? 'turns-igpu' : 'turns')
/** Staging folder for atomic reclaim (`renameSync` out of PLACES so two waiters never race on `rmSync`). */
const RECLAIMED = join(homedir(), '.village', 'engine', IGPU ? 'turns-igpu-reclaimed' : 'turns-reclaimed')
/** Who wants every turn and waits for them (`quiet`): a file each, named by its process, saying since when. */
const WANTING = join(homedir(), '.village', 'engine', IGPU ? 'turns-igpu-wanted' : 'turns-wanted')
const WAIT = Number(process.env.ENGINE_TURN_WAIT ?? 1200) * 1000
/** How long a lease stays valid without a heartbeat renewal (ENGINE_TURN_LEASE, seconds). */
const LEASE = Number(process.env.ENGINE_TURN_LEASE ?? 120) * 1000
/** Maximum length of one turn even while renewing (ENGINE_TURN_MAX, seconds; callers may declare a longer `maxMs`). */
const MAX_HOLD = Number(process.env.ENGINE_TURN_MAX ?? 3600) * 1000
/** Whether reclaiming a live stale holder also signals its child test browser (ENGINE_TURN_KILL_BROWSER=0 disables). */
const KILL_BROWSER = process.env.ENGINE_TURN_KILL_BROWSER !== '0'
/** How long one taking a single turn stands aside for one that wants every turn, at most. */
const YIELD = 10 * 60_000
/** How long `quiet` holds what it has before it stands aside for a while (ENGINE_TURN_WATCH, seconds: shorter in test/turns.mjs). */
const WATCH = Number(process.env.ENGINE_TURN_WATCH ?? 120) * 1000
/** How often a waiting `quiet` looks for a free turn. */
const QUIET_POLL_MS = 200
/**
 * How long `quiet` stands aside, in ms: a fifteenth of the watch, but never under three of its polls, so that another
 * waiter looks while the turns are free; up to twice that by `random` (0 to 1), so that two waiters do not stay in step.
 */
export const standAsideDurationMs = (watchMs, random = Math.random()) => Math.max(QUIET_POLL_MS * 3, watchMs / 15) * (1 + random)
const running = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
/** Waits `ms`, or less if `signal` fires first. */
const sleep = (ms, signal) => new Promise((r) => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); r() }
  const timer = setTimeout(done, ms)
  signal?.addEventListener('abort', done, { once: true })
})
const fmtDuration = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min (${s} s)`
}
const commandOf = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return '?'
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
  return (ps.stdout ?? '').trim().replace(/\s+/g, ' ').slice(0, 120) || 'gone'
}
/** Clears a place away. Two processes may clear the same abandoned place at once, or one may take it again while another clears it (ENOTEMPTY, ENOENT): then it is simply tried for again. */
const clear = (place) => { try { rmSync(place, { recursive: true, force: true }) } catch { /* someone else's doing: tried again */ } }
/** Who has a place: their process number, or NaN where nobody has said yet. */
const holderOf = (place) => { try { return Number(readFileSync(join(place, 'pid'), 'utf8')) } catch { return NaN } }
/** Lease metadata for a place, or null if legacy (pid-only) or not yet written. */
const readLease = (place) => { try { return JSON.parse(readFileSync(join(place, 'lease'), 'utf8')) } catch { return null } }
const writeLease = (place, lease) => {
  const tmp = join(place, `lease.${process.pid}.new`)
  writeFileSync(tmp, JSON.stringify(lease))
  renameSync(tmp, join(place, 'lease'))
}
const placeOf = (n) => join(PLACES, String(n))
/** When a process started (ms since 1970), asked of `ps` at most every half minute; NaN where it cannot say. */
const startedAt = new Map()
const started = (pid) => {
  const was = startedAt.get(pid)
  if (was && Date.now() - was.asked < 30_000) return was.at
  const said = (spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).stdout ?? '').trim()
  const at = said ? Date.parse(said) : NaN
  startedAt.set(pid, { at, asked: Date.now() })
  return at
}
/** Whether the process that said something at `since` (ms) is still there: alive, and not another that has its number since (started after it said so). */
const alive = (pid, since) => running(pid) && !(started(pid) > since + 1000)
/**
 * Signals any test-spawned headless browser process that is a descendant of a stale Node test holder, so a wedged
 * holder stops drawing on the GPU once its lease is taken back. Never touches unrelated user browsers.
 */
const killStaleBrowsers = (holderPid, holderWhat) => {
  if (!KILL_BROWSER || !Number.isInteger(holderPid) || holderPid <= 0 || holderPid === process.pid) return []
  if (!/\bnode\b/i.test(holderWhat)) return []
  const out = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout ?? ''
  const children = new Map(), cmds = new Map()
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1]), ppid = Number(m[2]), cmd = m[3]
    cmds.set(pid, cmd)
    let list = children.get(ppid)
    if (!list) { list = []; children.set(ppid, list) }
    list.push(pid)
  }
  const browserRe = /(Google Chrome|Chromium|chrome-headless-shell|WebKit|Playwright)/i
  const testFlagRe = /(--enable-unsafe-webgpu|--remote-debugging|--headless|playwright)/i
  const matched = new Set(), queue = [...(children.get(holderPid) ?? [])], visited = new Set([holderPid])
  while (queue.length) {
    const cur = queue.shift()
    if (visited.has(cur)) continue
    visited.add(cur)
    const cmd = cmds.get(cur) ?? ''
    if (browserRe.test(cmd) && testFlagRe.test(cmd)) {
      // Stop descending once we match the root browser process; signalling it shuts down its GPU/renderer helpers.
      matched.add(cur)
      continue
    }
    for (const next of children.get(cur) ?? []) queue.push(next)
  }
  const signalled = []
  for (const bpid of matched) {
    try { process.kill(bpid, 'SIGTERM'); signalled.push(bpid) } catch { /* already gone */ }
  }
  return signalled
}
/** Why a place's lease is no longer valid, or null if still held by a live holder within its lease and max hold. */
const expiryOf = (place, now = Date.now()) => {
  const pid = holderOf(place), lease = readLease(place)
  let said = NaN
  try { said = statSync(join(place, 'pid')).mtimeMs } catch { /* not said yet */ }
  const since = Number.isFinite(lease?.since) ? lease.since : said
  if (!Number.isInteger(pid) || pid <= 0) {
    try {
      const age = now - statSync(place).mtimeMs
      if (age > 10_000) return { pid: NaN, lease, since: statSync(place).mtimeMs, staleLive: false, reason: `abandoned before claiming (${fmtDuration(age)})` }
    } catch { /* gone already */ }
    return null
  }
  if (!alive(pid, since)) return { pid, lease, since, staleLive: false, reason: 'holder process exited' }
  if (lease && lease.pid === pid) {
    const leaseMs = Number(lease.leaseMs) > 0 ? lease.leaseMs : LEASE
    const maxMs = Number(lease.maxMs) > 0 ? lease.maxMs : MAX_HOLD
    const renewed = Number.isFinite(lease.renewed) ? lease.renewed : since
    const staleMs = now - renewed, heldMs = now - since
    if (staleMs > leaseMs) return { pid, lease, since, staleLive: true, reason: `heartbeat stopped (${fmtDuration(staleMs)} since last renewal, lease ${fmtDuration(leaseMs)})` }
    if (heldMs > maxMs) return { pid, lease, since, staleLive: true, reason: `exceeded maximum turn length (${fmtDuration(heldMs)} > ${fmtDuration(maxMs)})` }
    return null
  }
  // Legacy holder (pid file only, written by an older kit.mjs): still bounded by MAX_HOLD so it cannot wedge forever.
  if (Number.isFinite(since) && now - since > MAX_HOLD) {
    return { pid, lease: null, since, staleLive: true, reason: `exceeded maximum turn length (${fmtDuration(now - since)} > ${fmtDuration(MAX_HOLD)}, legacy holder)` }
  }
  return null
}
/**
 * Frees a taken place whose holder is gone, stopped renewing its heartbeat, or held past its maximum turn length.
 * Uses an atomic `renameSync` out of PLACES so only one waiter reclaims it and never deletes a fresh holder's place.
 */
const reclaim = (place) => {
  const now = Date.now(), exp = expiryOf(place, now)
  if (!exp) return false
  // Re-verify the same holder/token is still in place immediately before moving it out.
  if (Number.isInteger(exp.pid) && holderOf(place) !== exp.pid) return false
  if (exp.lease?.token && readLease(place)?.token !== exp.lease.token) return false
  mkdirSync(RECLAIMED, { recursive: true })
  const trash = join(RECLAIMED, `${basename(place)}-${process.pid}-${now}-${Math.random().toString(36).slice(2, 8)}`)
  try { renameSync(place, trash) } catch { return false }
  clear(trash)
  const what = exp.staleLive ? commandOf(exp.pid) : (exp.lease?.what || (Number.isInteger(exp.pid) ? 'gone' : '?'))
  const heldFor = Number.isFinite(exp.since) ? fmtDuration(now - exp.since) : 'unknown'
  const killed = exp.staleLive ? killStaleBrowsers(exp.pid, what) : []
  console.log(`  reclaimed GPU turn ${basename(place)} from pid ${Number.isInteger(exp.pid) ? exp.pid : '?'} (${what}), held ${heldFor}: ${exp.reason}${killed.length ? `; signalled browser pid ${killed.join(',')}` : ''}`)
  return true
}
/** Every place this process holds, and its wish for every turn, given back however it ends. */
const holding = new Set()
/** Active lease entries held by this process (`{ n, place, token, since, leaseMs, maxMs, mine, onLost, timer, lost }`). */
const activeLeases = new Set()
/** First lease-loss reason observed by this process's own held (or lent) turn: subsequent lock calls fail loudly. */
let leaseLost = null
const markLost = (entry, reason) => {
  if (entry.lost) return
  entry.lost = reason
  if (entry.timer) { clearInterval(entry.timer); entry.timer = null }
  activeLeases.delete(entry)
  if (entry.mine || !entry.onLost) {
    if (!leaseLost) leaseLost = reason
    if (own?.entry === entry) {
      own = null
      delete process.env.ENGINE_TURN
      delete process.env.ENGINE_TURN_LEASE_REF
    }
    if (process.env.ENGINE_QUIET_REF) {
      try {
        const refs = JSON.parse(process.env.ENGINE_QUIET_REF)
        if (Array.isArray(refs) && refs.some((r) => r.token === entry.token)) {
          delete process.env.ENGINE_QUIET
          delete process.env.ENGINE_QUIET_REF
        }
      } catch { /* ignore */ }
    }
  }
  entry.onLost?.(reason)
}
/**
 * Verifies that every active GPU turn lease held by this process (or lent to it by a parent) is still valid on disk.
 * Throws loudly if a lease was lost or expired so an old holder never draws concurrently with the new holder.
 */
export function assertTurn() {
  if (leaseLost) throw new Error(leaseLost)
  const now = Date.now()
  for (const entry of [...activeLeases]) {
    const disk = readLease(entry.place)
    if (!disk || disk.pid !== process.pid || disk.token !== entry.token) {
      const msg = `GPU turn ${entry.n} lease was lost (reclaimed by ${disk ? `pid ${disk.pid}` : 'another process'})`
      markLost(entry, msg)
      if (entry.mine || !entry.onLost) throw new Error(msg)
      continue
    }
    if (now - entry.since > entry.maxMs) {
      const msg = `GPU turn ${entry.n} lease expired: held ${fmtDuration(now - entry.since)}, past maximum ${fmtDuration(entry.maxMs)}`
      markLost(entry, msg)
      if (readLease(entry.place)?.token === entry.token) clear(entry.place)
      if (entry.mine || !entry.onLost) throw new Error(msg)
    }
  }
  if (process.env.ENGINE_TURN_LEASE_REF && !own) {
    let ref = null
    try { ref = JSON.parse(process.env.ENGINE_TURN_LEASE_REF) } catch { /* ignore malformed */ }
    if (ref && Number.isInteger(ref.n) && ref.token) {
      const place = placeOf(ref.n), disk = readLease(place)
      if (!disk || disk.pid !== ref.pid || disk.token !== ref.token) {
        const msg = `lent GPU turn ${ref.n} lease (from pid ${ref.pid}) was lost (reclaimed by ${disk ? `pid ${disk.pid}` : 'another process'})`
        leaseLost = msg
        delete process.env.ENGINE_TURN
        delete process.env.ENGINE_TURN_LEASE_REF
        throw new Error(msg)
      }
      const maxMs = Number(disk.maxMs) > 0 ? disk.maxMs : MAX_HOLD
      if (now - disk.since > maxMs) {
        const msg = `lent GPU turn ${ref.n} lease (from pid ${ref.pid}) expired: held ${fmtDuration(now - disk.since)}, past maximum ${fmtDuration(maxMs)}`
        leaseLost = msg
        delete process.env.ENGINE_TURN
        delete process.env.ENGINE_TURN_LEASE_REF
        throw new Error(msg)
      }
    }
  }
}
process.on('exit', () => { for (const back of holding) back() })
/** One try at a place nobody has (or whose lease expired / holder is gone): how to give it back, or null. */
const take = ({ mine = true, leaseMs, maxMs, onLost } = {}) => {
  mkdirSync(PLACES, { recursive: true })
  const effectiveLeaseMs = Math.max(250, leaseMs ?? LEASE)
  const effectiveMaxMs = Math.max(250, maxMs ?? MAX_HOLD)
  const what = [basename(process.argv[0] ?? 'node'), ...process.argv.slice(1)].join(' ').slice(0, 120)
  for (let n = 0; n < TURNS; n++) {
    const place = placeOf(n)
    try { mkdirSync(place) } catch { reclaim(place); continue }
    const since = Date.now()
    const token = `${process.pid}-${since}-${Math.random().toString(36).slice(2, 10)}`
    const lease = { pid: process.pid, token, since, renewed: since, leaseMs: effectiveLeaseMs, maxMs: effectiveMaxMs, what }
    // Write `lease` before `pid` so any reader that sees `pid` also sees the lease; if an abandoned-place sweep cleared
    // the folder in between, this throws and we simply try again.
    try { writeLease(place, lease); writeFileSync(join(place, 'pid'), String(process.pid)) } catch { continue }
    let held = true
    const entry = { n, place, token, since, leaseMs: effectiveLeaseMs, maxMs: effectiveMaxMs, mine, onLost, timer: null, lost: null }
    activeLeases.add(entry)
    const renewEvery = Math.max(100, Math.min(15_000, Math.floor(Math.min(effectiveLeaseMs, effectiveMaxMs) / 4)))
    entry.timer = setInterval(() => {
      if (!held) return
      const now = Date.now(), disk = readLease(place)
      if (!disk || disk.pid !== process.pid || disk.token !== token) {
        held = false
        holding.delete(back)
        markLost(entry, `GPU turn ${n} lease was lost (reclaimed by ${disk ? `pid ${disk.pid}` : 'another process'})`)
        return
      }
      if (now - since > effectiveMaxMs) {
        // Stop renewing and mark this process's lease lost; leave the expired folder on disk so the next waiter's
        // `reclaim()` logs who held it, for how long, and why (or `process.on('exit')` clears it if nobody waited).
        markLost(entry, `GPU turn ${n} lease expired: held ${fmtDuration(now - since)}, past maximum ${fmtDuration(effectiveMaxMs)}`)
        return
      }
      try { writeLease(place, { ...disk, renewed: now }) } catch { /* reclaimed concurrently */ }
    }, renewEvery)
    entry.timer.unref()
    // Given back only while this exact lease token still owns the place (never delete a new holder's place).
    const back = () => {
      if (!held) return
      held = false
      if (entry.timer) { clearInterval(entry.timer); entry.timer = null }
      holding.delete(back)
      activeLeases.delete(entry)
      const disk = readLease(place)
      if (disk ? (disk.pid === process.pid && disk.token === token) : holderOf(place) === process.pid) clear(place)
    }
    back.entry = entry
    back.env = { ENGINE_TURN: '1', ENGINE_TURN_LEASE_REF: JSON.stringify({ n, pid: process.pid, token }) }
    holding.add(back)
    return back
  }
  return null
}
/** Who holds the turns now: each place's process, what it runs, since when, and lease timings (for holders of any version). */
export function holders() {
  return Array.from({ length: TURNS }, (_, n) => {
    const place = placeOf(n), pid = holderOf(place), lease = readLease(place)
    let since = null, what = '?'
    if (Number.isFinite(lease?.since)) since = new Date(lease.since)
    else try { since = statSync(join(place, 'pid')).mtime } catch { /* not said yet, or free */ }
    if (Number.isInteger(pid) && pid > 0) what = commandOf(pid)
    const renewed = Number.isFinite(lease?.renewed) ? new Date(lease.renewed) : null
    return { place: String(n), pid, what, since, ...(lease ? { renewed, leaseMs: lease.leaseMs, maxMs: lease.maxMs } : {}) }
  }).filter((h) => h.since || Number.isInteger(h.pid))
}
// A runner can lend one turn and hold others for unrelated jobs. Exempt only
// the matching live slot, checking again at each end of a timing run.
export function turnPeers() {
  let ref = null
  if (!own && !leaseLost && process.env.ENGINE_TURN && process.env.ENGINE_TURN_LEASE_REF) {
    try { ref = JSON.parse(process.env.ENGINE_TURN_LEASE_REF) } catch { /* no verified lender */ }
  }
  return holders().filter((h) => {
    if (h.pid === process.pid) return false
    if (ref?.n !== Number(h.place) || ref.pid !== h.pid || !ref.token) return true
    const place = placeOf(ref.n)
    if (expiryOf(place)) return true
    const lease = readLease(place)
    return lease?.pid !== h.pid || lease.token !== ref.token || holderOf(place) !== h.pid
  })
}
const told = () => holders().map((h) => `pid ${h.pid} (${h.what}) since ${h.since ? h.since.toTimeString().slice(0, 8) : '?'}`).join('; ') || 'nobody'
/** Says, while a wait goes on, who it waits on: after two seconds, and every five minutes. Throws once `limit` is past, or returns false where the caller would rather have nothing (`soft`). */
const waiter = (what, limit, soft) => {
  const began = Date.now()
  let said = 0
  return () => {
    const now = Date.now(), waited = now - began
    if (waited > limit) {
      if (soft) return false
      throw new Error(`waited ${waited < 120_000 ? `${Math.round(waited / 1000)} s` : `${Math.round(waited / 60_000)} min`} for ${what} on the GPU, and gave up: held by ${told()}`)
    }
    if (waited > 2000 && now - said > 5 * 60_000) { said = now; console.log(`  waiting for ${what} on the GPU${said - began > 60_000 ? ` (${Math.round(waited / 60_000)} min so far)` : ''}: held by ${told()}`) }
    return true
  }
}
/** Who holds each place now (its process's number, NaN for none), place by place. */
const held = () => Array.from({ length: TURNS }, (_, n) => holderOf(placeOf(n)))
/**
 * The live wishes for every turn but this process's own, oldest first: [since, pid]. One whose process is gone, or
 * that is older than any wait goes on (a process stopped by a signal says nothing as it goes), is cleared away.
 */
const wishes = () => {
  let names = []
  try { names = readdirSync(WANTING).filter((n) => /^\d+$/.test(n)) } catch { return [] }
  const live = []
  for (const n of names) {
    const pid = Number(n), file = join(WANTING, n)
    let since = NaN
    try { since = Number(readFileSync(file, 'utf8')) } catch { continue }
    if (pid === process.pid) continue
    if (!(since > 0) || Date.now() - since > WAIT + 60_000 || !alive(pid, since)) rmSync(file, { force: true })
    else live.push([since, pid])
  }
  return live.sort((a, b) => a[0] - b[0] || a[1] - b[1])
}
/** Says this process waits for every turn, until the returned function is called. */
const wish = () => {
  mkdirSync(WANTING, { recursive: true })
  const file = join(WANTING, String(process.pid)), since = Date.now()
  // (Written whole and then named, so that nobody reads it half written.)
  writeFileSync(`${file}.new`, String(since))
  renameSync(`${file}.new`, file)
  let on = true
  const done = () => { if (on) { on = false; holding.delete(done); rmSync(file, { force: true }) } }
  holding.add(done)
  return { since, done }
}
/**
 * Whether every turn is this process's already: taken by its own `quiet`, or by processes that started it and still
 * hold every one of them with unexpired leases (ENGINE_QUIET: the holders `quiet` had, by number). Only `quiet` says
 * so: a run of checks that holds two turns for two checks (test/all.mjs) does not make either of them alone.
 */
export const hasEveryTurn = () => {
  if (leaseLost) return false
  const by = (process.env.ENGINE_QUIET ?? '').split(',').map(Number).filter((pid) => Number.isInteger(pid) && pid > 0)
  if (!by.length) return false
  let refs = null
  if (process.env.ENGINE_QUIET_REF) { try { refs = JSON.parse(process.env.ENGINE_QUIET_REF) } catch { /* ignore */ } }
  const now = Date.now()
  for (let n = 0; n < TURNS; n++) {
    const place = placeOf(n), pid = holderOf(place)
    if (!by.includes(pid) || !running(pid) || expiryOf(place, now)) return false
    if (Array.isArray(refs) && refs[n]?.token && readLease(place)?.token !== refs[n].token) return false
  }
  return true
}
/** The turn this process took for itself (`turn()`): `back` gives it back, or is null while `quiet` has given it back to wait (owed, and taken again before `quiet` returns). */
let own = null
/**
 * Waits for a turn on the GPU and takes it as a renewable lease. Returns how to give it back (done anyway when the
 * process ends). `mine: false` takes it for a process about to be started, which is then told it has one (via
 * `back.env`). `maxMs` declares a longer or shorter maximum turn length than `ENGINE_TURN_MAX` (3600 s default);
 * `leaseMs` overrides `ENGINE_TURN_LEASE` (120 s default). While another process waits for every turn (`quiet`), it
 * stands aside for up to ten minutes of that wait, so that a timing is not starved by checks that hand turns on to
 * each other. `waitMs` gives up sooner than `ENGINE_TURN_WAIT`; `signal` (an AbortSignal) ends the wait at once with its
 * reason, taking nothing.
 */
export async function turn({ mine = true, maxMs, leaseMs, onLost, waitMs, signal } = {}) {
  signal?.throwIfAborted()
  assertTurn()
  if (process.env.ENGINE_TURN || hasEveryTurn()) return () => {}
  const wait = waiter('a turn', Math.min(WAIT, waitMs ?? WAIT), false)
  for (let asked = false; ; asked = true) {
    signal?.throwIfAborted()
    // A caller with its own limit takes nothing after it, not even a turn that came free since the last look.
    if (asked && waitMs !== undefined) wait()
    assertTurn()
    const back = wishes().some(([since]) => Date.now() - since < YIELD) ? null : take({ mine, maxMs, leaseMs, onLost })
    if (back) {
      if (!mine) return back
      own = { back, entry: back.entry, maxMs, leaseMs }
      process.env.ENGINE_TURN = '1'
      process.env.ENGINE_TURN_LEASE_REF = back.env.ENGINE_TURN_LEASE_REF
      return () => { own?.back?.(); own = null; delete process.env.ENGINE_TURN; delete process.env.ENGINE_TURN_LEASE_REF }
    }
    wait()
    await sleep(500, signal)
  }
}
/**
 * Every turn on the GPU at once (#367), for a timing that no other thread's check may draw beside. It says it waits
 * (so that `turn` stands aside), takes each turn as it comes free and keeps it. A turn the process that started this
 * one holds for it (ENGINE_TURN) counts as one of them. Where two each hold a turn of their own and want every turn,
 * the one that asked later gives its own back to the other and waits (`idle(true)` first, so that its page stops
 * drawing; `idle(false)` once it has its turn again); and one that has held what it has for two minutes gives it all
 * back and stands aside for a while (another may be at the same, from a kit before this one, which says nothing of
 * it). Returns how to give back what it took, keeping the process's own turn. Waits twenty minutes and throws; with
 * `within` (ms) it gives up after that and returns null, never having given its own turn back. Either way it keeps
 * nothing it took, and has its own turn again.
 */
export async function quiet({ within, idle = async () => {}, maxMs, leaseMs } = {}) {
  assertTurn()
  if (hasEveryTurn()) return () => {}
  const lent = !!process.env.ENGINE_TURN && !own, need = TURNS - (lent ? 1 : 0)
  const wait = waiter('every turn', within ?? WAIT, within !== undefined)
  /** What this has taken beyond the process's own turn; how many places it has with that. */
  const mine = [], count = () => mine.length + (own?.back ? 1 : 0)
  const release = () => { for (const back of mine.splice(0)) back() }
  const me = wish()
  let idled = false, asideUntil = 0, standAt = Date.now() + WATCH
  /** The process's own turn, if it gave it back, taken again: first, or at any cost on the way out. */
  const refill = async (more) => {
    own.back = more
    own.entry = more.entry
    process.env.ENGINE_TURN = '1'
    process.env.ENGINE_TURN_LEASE_REF = more.env.ENGINE_TURN_LEASE_REF
    if (idled) { idled = false; await idle(false) }
  }
  try {
    for (;;) {
      assertTurn()
      if (count() >= need) {
        const said = held().join(',')
        const refs = JSON.stringify(Array.from({ length: TURNS }, (_, n) => { const d = readLease(placeOf(n)); return d ? { n, pid: d.pid, token: d.token } : null }))
        process.env.ENGINE_TURN = '1'
        process.env.ENGINE_QUIET = said
        process.env.ENGINE_QUIET_REF = refs
        const taken = mine.splice(0)
        return () => {
          if (process.env.ENGINE_QUIET === said) { delete process.env.ENGINE_QUIET; delete process.env.ENGINE_QUIET_REF }
          for (const back of taken) back()
          if (!own && !lent) { delete process.env.ENGINE_TURN; delete process.env.ENGINE_TURN_LEASE_REF }
        }
      }
      // One that asked first is let through: what this holds is given back to it, and nothing taken. Not by one on a
      // turn lent to it (ENGINE_TURN), which cannot give that back, nor by one that gives up (`within`) with a turn of
      // its own, which it keeps: those go on taking, and the other's standing aside lets them through.
      const first = (within === undefined || !own) && (!!own || !lent) && wishes().some(([since, pid]) => since < me.since || (since === me.since && pid < process.pid))
      if (first) release()
      // One that holds nothing has nothing to give back: it goes on looking, and its watch begins with what it takes.
      if (!count()) standAt = Date.now() + WATCH
      if (within === undefined && Date.now() > standAt) {
        release()
        if (own?.back) { idled = true; await idle(true); own.back(); own.back = null; own.entry = null }
        // Counted from when the turns are free: `idle` may take longer than the whole time aside.
        asideUntil = Date.now() + standAsideDurationMs(WATCH); standAt = asideUntil + WATCH
      }
      if (first && within === undefined && own?.back) { idled = true; await idle(true); own.back(); own.back = null; own.entry = null }
      const more = first || Date.now() < asideUntil ? null : take({ mine: true, maxMs: maxMs ?? own?.maxMs, leaseMs: leaseMs ?? own?.leaseMs })
      if (more && own && !own.back) await refill(more)
      else if (more) mine.push(more)
      else { if (!wait()) { release(); return null } await sleep(QUIET_POLL_MS) }
    }
  } catch (e) {
    release()
    if (!leaseLost) {
      while (own && !own.back) { const back = take({ mine: true, maxMs: maxMs ?? own?.maxMs, leaseMs: leaseMs ?? own?.leaseMs }); if (back) await refill(back); else await sleep(500) }
    }
    throw e
  } finally { me.done() }
}
/**
 * A timed bound (#450): how soon a first visit shows the place, a frame time, what a part costs the GPU. Other lanes
 * draw on this GPU too, so a bound missed beside them is measured once more with every turn on it held (`quiet`),
 * and fails only if it is missed again, or if the GPU cannot be had alone in twenty minutes; the line says what each
 * try gave. Only for what a busy GPU slows: not ratios, not looks, not bytes. `check(ok, line)` is the script's own;
 * `measure()` gives a result, `passes(result)` says whether it is within the bound and `say(result)` the line.
 * `first`: a result already measured, in place of measuring it here; `firstAlone`: that it was measured with every
 * turn held already (then a miss fails at once). `again()` is called as the second try begins (a script's own clock,
 * say); `idle(on)` stops and starts the script's drawing while it waits without a turn (`quiet`). Returns the result
 * the check went by.
 */
export async function timed({ check, measure, passes, say, first, firstAlone = false, again = () => {}, idle }) {
  const once = first ?? await measure()
  if (passes(once)) { check(true, say(once)); return once }
  if (firstAlone) { check(false, `${say(once)}, measured with every turn on the GPU held`); return once }
  console.log(`  slow ${say(once)}: measured again with every turn on the GPU held`)
  again()
  let give
  try { give = await quiet({ idle }) } catch (e) { check(false, `${say(once)}, and it could not be measured alone: ${e.message}`); return once }
  try {
    const alone = await measure()
    check(passes(alone), `${say(alone)}, measured alone (beside other checks: ${say(once)})`)
    return alone
  } finally { give() }
}
/** `chrome`'s and `start`'s options: the launch options among them, read once and as they are now, and what is `turn`'s. */
const splitLaunch = (opts) => {
  if (!opts || typeof opts !== 'object') return { launch: null, turnOpts: opts }
  const { launch, ...turnOpts } = opts
  return { launch: launch == null ? null : launchOptions(launch), turnOpts }
}
/**
 * A browser to draw with: the one a run of all the checks shares, or one of its own. Either way after a turn.
 * `launch` (Playwright's options) asks for a browser of its own, launched so; one that stays off the GPU
 * (`isSoftwareChrome`) takes no turn and may start in a CPU slot. The other options are `turn`'s.
 */
export async function chrome(opts) {
  const { launch, turnOpts } = splitLaunch(opts)
  if (!launch || !isSoftwareChrome(launch)) {
    assertGpuSlot('Chrome launch')
    await turn(turnOpts)
  }
  if (launch) return launchChrome(launch)
  const shared = process.env.ENGINE_KIT ? JSON.parse(process.env.ENGINE_KIT) : null
  if (!shared) return launchChrome(CHROME)
  // A shared browser was started as a server, which no page of ours has asked yet: the first check to connect does.
  const browser = await (await loadPlaywright()).chromium.connect(shared.ws)
  if (process.platform === 'linux') await warmAdapter(browser)
  return browser
}

/** Starts the page server on a port of its own; reports it is sent are thrown away unless a file is named. */
export async function serve(reports = '/dev/null', more = []) {
  const server = spawn('node', ['serve.ts', '--port', '0', '--reports', reports, ...more], { cwd: here, stdio: ['ignore', 'pipe', 'inherit'] })
  // A script that fails after this (refused a browser, say) would leave the server running, holding the script's output open.
  const onExit = () => server.kill()
  process.once('exit', onExit)
  server.once('exit', () => process.off('exit', onExit))
  const port = await new Promise((resolve, reject) => {
    server.stdout.on('data', (chunk) => { const m = /engine page on http:\/\/127\.0\.0\.1:(\d+)/.exec(String(chunk)); if (m) resolve(Number(m[1])) })
    server.on('exit', (code) => reject(new Error(`the server ended (${code})`)))
  })
  return { url: `http://127.0.0.1:${port}`, stop: () => { process.off('exit', onExit); return server.kill() } }
}

/**
 * A server and a browser, a list of failures and how to finish. `check` prints and keeps what failed;
 * `finish(name)` closes what this script started and ends the process, failed if anything did (or with a code and
 * a word of its own, if nothing failed). Its options are `chrome`'s, `launch` among them.
 */
export async function start(opts) {
  const { launch, turnOpts } = splitLaunch(opts)
  if (!launch || !isSoftwareChrome(launch)) assertGpuSlot('browser test')
  // ENGINE_SHARED: the check is run in a shared world (world.ts), on a server of its own that keeps one in a file
  // of its own, and every page it opens is in that world. The checks that break things are run this way too
  // (test/shared.mjs): what holds for the worker in the page must hold for the world behind the server.
  const world = process.env.ENGINE_SHARED ? join(tmpdir(), `engine-world-${process.pid}-${Date.now()}.log`) : null
  const shared = process.env.ENGINE_KIT && !world ? JSON.parse(process.env.ENGINE_KIT) : null
  const server = shared ? null : await serve('/dev/null', world ? ['--world', world] : [])
  let browser
  try { browser = await chrome(launch ? { ...turnOpts, launch } : turnOpts) } catch (err) { server?.stop(); throw err }
  const failures = []
  const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
  /** A page that says what goes wrong on it: its errors fail the check, its warnings are printed. */
  const page = async ({ size = [1280, 720], dpr = 2, phone = false } = {}) => {
    const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, deviceScaleFactor: dpr, ...(phone ? { hasTouch: true, isMobile: true, screen: { width: size[0], height: size[1] } } : {}) })
    const p = await context.newPage()
    p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`  page ${m.type()}: ${m.text().slice(0, 600)}`) })
    // (An effect whose hidden first draw fails stalls the game when it is first seen: #2590 broke the rubble's unseen.)
    p.on('console', (m) => { if (/hidden warmup effect .* failed/.test(m.text())) failures.push(m.text().slice(0, 300)) })
    p.on('pageerror', (e) => failures.push(`page error: ${e.message}`))
    return p
  }
  /** The city page, not flying, once its engine is up. */
  const city = async (query = '', options) => {
    const p = await page(options)
    const broke = new Promise((_, reject) => {
      p.once('pageerror', (e) => reject(new Error(`the page failed as it started: ${e.message}`)))
      // A file of the page that the server could not give (one that does not parse, say).
      p.on('response', (r) => { if (r.status() >= 500) reject(new Error(`the page failed as it started: ${r.status()} for ${r.url()}`)) })
    })
    broke.catch(() => {})   // it may fail before anything waits on it
    // Keep desktop feature tests on `desktop` even on integrated-GPU hosts (`?tier=auto` or `?tier=igpu` opts in, #811).
    const tierPin = !options?.phone && !/(?:^|&)tier=/.test(query) ? 'tier=desktop&' : ''
    await options?.beforeGoto?.(p)
    await p.goto(`${url}/city?fly=0&${world ? 'shared=1&' : ''}${tierPin}${query}`)
    // Beside other checks on one GPU the engine can take a while to come up. A page that fails as it starts (a shader
    // that does not compile) will never have one: `broke` says so at once, not after the wait.
    await Promise.race([p.waitForFunction(() => globalThis.engine, null, { timeout: 90_000 }), broke])
    return p
  }
  const url = shared ? shared.url : server.url
  const finish = async (name, code = 0, word = 'ok') => {
    if (shared) await browser.close().catch(() => {})   // a connection (closing it leaves the shared browser running), or a browser of its own (`launch`)
    else { await browser.close(); server.stop() }
    if (failures.length) { console.error(`FAILED\n  ${failures.join('\n  ')}`); process.exit(1) }
    console.log(`${name}: ${word}`)
    process.exit(code)
  }
  return { url, browser, page, city, check, failures, finish }
}

/** Waits until the town round the eye is made, nothing waits to be made again, nothing is falling and (if asked) the sun's maps are drawn. */
export const still = (page, { sun = false, limit = 120_000 } = {}) => page.waitForFunction((sun) => {
  const e = globalThis.engine, s = e.world.stats
  return s.wanted === 0 && s.stale === 0 && s.ready > 0 && !e.settling && e.dropping === 0 && (!sun || (e.march.sun.undrawn === 0 && e.march.sun.spoiled === 0))
}, sun, { timeout: limit })

/**
 * Films what the page's canvas shows, as it shows it, for `seconds` while `act` runs: a WebM and every
 * gap between the page's own frames. The film is real time; nothing is slowed or stepped.
 */
export async function film(page, seconds, act = async () => {}) {
  await page.evaluate(() => {
    // Under `mirrorPage` the world's own canvas films black: its copy is what shows (as in play-gate.mjs).
    const canvas = document.querySelector('body > canvas[data-hw-overlay="mirror"]') ?? document.querySelector('canvas')
    const stream = canvas.captureStream(60)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 12_000_000 })
    const parts = [], gaps = []
    recorder.ondataavailable = (e) => parts.push(e.data)
    let last = performance.now(), on = true
    const tick = (now) => { gaps.push(now - last); last = now; if (on) requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
    recorder.start()
    globalThis.filming = { stop: () => new Promise((done) => {
      on = false
      recorder.onstop = async () => {
        const bytes = new Uint8Array(await new Blob(parts).arrayBuffer())
        let text = ''
        for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        done({ webm: btoa(text), gaps: gaps.slice(1) })
      }
      recorder.stop()
    }) }
  })
  const t0 = Date.now()
  await act()
  await page.waitForTimeout(Math.max(0, seconds * 1000 - (Date.now() - t0)))
  const { webm, gaps } = await page.evaluate(() => globalThis.filming.stop())
  // Where the long gaps were, seconds in: a hitch is worth knowing the moment of.
  let at = 0
  const long = []
  for (const g of gaps) { at += g; if (g > 25) long.push(`${g.toFixed(0)} ms at ${(at / 1000).toFixed(1)} s`) }
  gaps.sort((a, b) => a - b)
  return { webm: Buffer.from(webm, 'base64'), frames: gaps.length, p50: gaps[gaps.length >> 1], p95: gaps[Math.floor(gaps.length * 0.95)], worst: gaps.at(-1), long, seconds: at / 1000 }
}

/** The pages already told that their world is copied out black: once each is enough. */
const warnedBlackWorld = new WeakSet()

/**
 * Captures a PNG screenshot, compositing any presented WebGPU canvas beneath HTML HUD so headless Vulkan frames are non-blank.
 * A world that is copied out all black (no `mirrorPage` on an NVIDIA card) is an error with `requireCanvas`, else a warning
 * once a page: a page not yet started or without its device is rightly black.
 */
export async function shotBuffer(page, { clip, requireCanvas = false, within = requireCanvas ? 60_000 : 5_000 } = {}) {
  // Headless Vulkan can omit the swap chain from a browser screenshot. Chrome paints
  // an ordinary image/2D copy from the same canvas in the right stacking order, including on mobile.
  // Live WebGPU canvases (`body > canvas`) are blitted right after their render turn;
  // 2D overlays (`.mm-ov`, `.wm-ov`) and retained on-demand kit WebGPU canvases (`.vx-canvas`) are composited directly by Chrome.
  // Declare a harness hold around the capture so synchronous canvas.toDataURL and headless page.screenshot pauses
  // are never counted as player-facing frame_stall anomalies (#255).
  const holdId = await page.evaluate(() => globalThis.engine?.recorder?.beginHold?.('shotBuffer') ?? null).catch(() => null)
  // (Once a page has been told, reading its pixels back again would say nothing new.)
  const probeBlack = requireCanvas || !warnedBlackWorld.has(page)
  let frame = null
  try {
    frame = await page.evaluateHandle(async ([requireCanvas, within, probeBlack]) => {
      const world = document.querySelector('body > canvas') ?? document.querySelector('canvas')
      if (!world || !world.width || !world.height) return null
      // Wait for an actually rendered frame (not a skipped rest rAF) and run in its microtask right after queue.submit().
      // When mirrorPage() is active (headless NVIDIA Vulkan), wait until a freshly submitted frame has completed
      // its GPU->2D readback into the mirror canvas so screenshots never capture stale pre-toggle frames.
      if (typeof globalThis.__vwMirrorFlush === 'function') {
        // Five seconds is not a frame on a machine with other work on its card, and what then stands in the copy is an
        // older picture: a check that reads the canvas waits for the frame it asked for (#2498).
        const came = await globalThis.__vwMirrorFlush(within)
        // (An engine at rest draws no frame, but the flush answers true at once when what it drew last is laid down: false
        // there means that its last frame was dropped or never painted, and an older picture stands in the copy, #3004.)
        if (requireCanvas && !came) throw new Error(`shotBuffer: the page drew no new frame in ${within / 1000} s, and the last one is not the picture asked for`)
        await new Promise((done) => requestAnimationFrame(done))
      } else {
        await new Promise((done) => {
          const e = globalThis.engine
          if (typeof e?.watch === 'function' && !e.resting) {
            let off = () => {}
            const timer = setTimeout(() => { off(); done() }, 5000)
            off = e.watch(() => { off(); clearTimeout(timer); queueMicrotask(done) })
          } else {
            requestAnimationFrame(done)
          }
        })
      }
      const pictures = []
      const clones = []
      let worldBlack = false
      for (const canvas of document.querySelectorAll('canvas')) {
        if (!canvas.width || !canvas.height) continue
        // 2D overlays (.mm-ov, .wm-ov) and retained on-demand Voxelmorphism kit WebGPU canvases (.vx-canvas) are
        // composited directly by Chrome (reading a retained WebGPU swap chain outside its draw turn returns blank
        // pixels); never probe via getContext('2d') on source canvases because that permanently locks an
        // uninitialized WebGPU canvas (such as .mm-gpu before map.bin loads) into a 2D context (#304).
        // These retained surfaces can be between submissions. Copying their
        // current texture then hides the last presented image behind a blank.
        if (canvas.matches('.mm-ov, .wm-ov, .mm-gpu, .vx-canvas, [data-hw-overlay]')) continue
        // `mirrorPage` (lib/mirror.ts) already lays an ordinary copy over this one.
        if (canvas.nextElementSibling?.dataset?.hwOverlay === 'mirror') continue
        const box = canvas.getBoundingClientRect()
        if (box.width < 2 || box.height < 2 || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) continue
        const style = getComputedStyle(canvas)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        // Prefer a direct 2D canvas blit (GPU->2D copy in ~0 ms) over synchronous PNG toDataURL + Image decode (~1.3 s).
        let copy = null
        let c2 = null
        try {
          c2 = document.createElement('canvas')
          c2.width = canvas.width
          c2.height = canvas.height
          const ctx = c2.getContext('2d')
          if (ctx) { ctx.drawImage(canvas, 0, 0); copy = c2 }
          else { c2.width = 0; c2.height = 0 }
        } catch {
          if (c2) { c2.width = 0; c2.height = 0 }
          copy = null
        }
        if (copy) {
          if (canvas === world && probeBlack && (requireCanvas || typeof OffscreenCanvas === 'function')) {
            const probe = new OffscreenCanvas(64, 36).getContext('2d')
            if (probe) {
              probe.drawImage(copy, 0, 0, 64, 36)
              worldBlack = !probe.getImageData(0, 0, 64, 36).data.some((v, i) => i % 4 !== 3 && v > 0)
            }
            if (worldBlack && requireCanvas) throw Error('the world came out black: headless Chrome cannot read a WebGPU canvas on this GPU. Call mirrorPage (engine/test/lib/mirror.ts) before the first goto')
          }
          clones.push({ canvas, box, style, node: copy })
          continue
        }
        let dataUrl
        try { dataUrl = canvas.toDataURL('image/png') } catch { if (canvas === world) throw Error('world canvas could not be read'); continue }
        clones.push({ canvas, box, style, dataUrl })
      }
      for (const item of clones) {
        const { canvas, box, style } = item
        let picture = item.node
        if (!picture) {
          picture = new Image()
          try { picture.src = item.dataUrl; await picture.decode() } catch { if (canvas === world) throw Error('world canvas could not be read'); continue }
        }
        // The world fills the viewport; a HUD canvas sits in its own (possibly transformed) box, so its copy takes the
        // canvas's place among its siblings rather than the viewport's. Override global `canvas { inset: 0 }` too.
        const place = canvas === world
          ? { position: 'fixed', left: `${box.left}px`, top: `${box.top}px`, right: 'auto', bottom: 'auto', width: `${box.width}px`, height: `${box.height}px` }
          : { position: 'absolute', left: `${canvas.offsetLeft}px`, top: `${canvas.offsetTop}px`, right: 'auto', bottom: 'auto', width: `${canvas.offsetWidth}px`, height: `${canvas.offsetHeight}px` }
        Object.assign(picture.style, place, {
          pointerEvents: 'none', margin: '0', opacity: style.opacity, borderRadius: style.borderRadius,
          zIndex: style.zIndex === 'auto' ? '' : style.zIndex,
        })
        const prevVis = canvas.style.visibility
        canvas.style.visibility = 'hidden'
        canvas.after(picture)
        pictures.push({ picture, canvas, prevVis })
      }
      return { pictures, worldBlack }
    }, [requireCanvas, within, probeBlack])
    if (!requireCanvas && probeBlack && await frame.evaluate((f) => Boolean(f?.worldBlack)).catch(() => false)) {
      warnedBlackWorld.add(page)
      console.warn('shotBuffer: the world came out black in this picture. If it was drawing, headless Chrome cannot read a WebGPU canvas on this GPU: call mirrorPage (engine/test/lib/mirror.ts) before the first goto. Pass { requireCanvas: true } to make this an error. (Said once a page.)')
    }
    const png = await page.screenshot(clip ? { clip } : undefined)
    if (requireCanvas) {
      await page.evaluate(async (bytes) => {
        const image = new Image()
        image.src = 'data:image/png;base64,' + bytes
        await image.decode()
        const probe = new OffscreenCanvas(64, 36).getContext('2d')
        probe.drawImage(image, 0, 0, 64, 36)
        image.src = ''
        const pixels = probe.getImageData(0, 0, 64, 36).data
        for (let i = 3; i < pixels.length; i += 4) {
          if (pixels[i] < 255) throw Error('realm screenshot is missing its opaque world canvas')
        }
      }, png.toString('base64'))
    }
    return png
  } finally {
    if (frame) {
      await frame.evaluate((f) => {
        for (const item of f?.pictures ?? []) {
          if (item.picture) {
            if (item.picture instanceof HTMLImageElement) item.picture.src = ''
            else if (item.picture instanceof HTMLCanvasElement) { item.picture.width = 0; item.picture.height = 0 }
            item.picture.remove()
          }
          if (item.canvas) item.canvas.style.visibility = item.prevVis ?? ''
        }
      }).catch(() => {})
      await frame.dispose().catch(() => {})
    }
    if (holdId !== null) {
      await page.evaluate((id) => globalThis.engine?.recorder?.endHold?.(id), holdId).catch(() => {})
    }
  }
}

/** Include the presented WebGPU frame beneath the live HUD in a realm screenshot. */
export async function realmShot(page, path) {
  writeFileSync(path, await shotBuffer(page, { requireCanvas: true }))
}

/** The picture as it is on the screen, made small: how bright on the whole (0 to 1), what share of it is bright, and its mean red, green and blue. */
export async function seen(page) {
  const holdId = await page.evaluate(() => globalThis.engine?.recorder?.beginHold?.('seen') ?? null).catch(() => null)
  try {
    const png = (await shotBuffer(page)).toString('base64')
    return await page.evaluate(async (png) => {
      const picture = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob())
      const paper = new OffscreenCanvas(160, 90).getContext('2d')
      paper.drawImage(picture, 0, 0, 160, 90)
      const d = paper.getImageData(0, 0, 160, 90).data, n = d.length / 4
      let sum = 0, bright = 0
      const rgb = [0, 0, 0]
      for (let i = 0; i < d.length; i += 4) {
        const l = (d[i] + d[i + 1] + d[i + 2]) / 765
        sum += l
        if (l > 0.45) bright++
        for (let c = 0; c < 3; c++) rgb[c] += d[i + c] / 255 / n
      }
      return { mean: sum / n, bright: bright / n, rgb }
    }, png)
  } finally {
    if (holdId !== null) {
      await page.evaluate((id) => globalThis.engine?.recorder?.endHold?.(id), holdId).catch(() => {})
    }
  }
}
