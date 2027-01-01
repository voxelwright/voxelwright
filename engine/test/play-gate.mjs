// San Francisco played as the owner plays it, and judged as he would judge it (#940). The real page in Chrome with
// WebGPU, in the window and with the saved settings a player has, entered as a player enters it (no `webdriver` flag,
// so the page probes the GPU and picks its tier as it does for him), then a night police chase at speed. Every frame's
// gap is kept with the GPU's time, the governor's state and the thread's laps, and test/play-verdict.mjs says whether
// that was smooth: the same verdict that fails the sessions he reported by hand on 2026-12-08.
//
//   node test/play-gate.mjs [--profile desktop-ultrawide|desktop|phone|phone-landscape|owner] [--prefs auto|min|med|high|ultra [--limit fps]]
//                           [--url https://voxels.world/ | --dist <folder> [--built | --code <engine folder>]]
//                           [--seconds 30] [--stand | --destruction] [--seed 1] [--wait 600] [--json file] [--headed] [--trace [folder]]
//                           [--ablate [part,part,...]] [--census] [--query "a=1&b=2"] [--chrome-trace file]
//                           [--chrome-arg=--switch=value ...] [--off part,nodraw:pass,... [--off-toggle ms]]
//                           [--shots folder [--shot-every 2]] [--crowd N]
//                           [--route clay|columbus [--hour 18] [--rain 0]] [--record film.webm] [--frames-out file]
//
//   --help     every flag in a line each. A flag this gate does not have, or one without its value, exits 2 at once (#2883).
//   --profile  the window: `desktop-ultrawide` is the owner's (3384 x 1289 at 1), `desktop` 1920 x 1080, `phone` an
//              iPhone's (440 x 755 at 3, touch), `phone-landscape` one held sideways (826 x 378 at 3); on every profile a
//              pipeline compiled in play after the loader fails the run (#1736)
//              `owner` is that window headed on a private 164.9 Hz display (test/lib/screen165.ts; Linux with sway and
//              gcc), in the installed Google Chrome. One of up to three blank pages must see the exact window size
//              and a median gap within 3% of 6.06 ms or the run is void. The verdict says whether play held a steady
//              82 or 165 (play-verdict.mjs `judgeScreen`). After the window the player turns and jumps 20 times to time a key press to
//              the screen (test/lib/key-to-screen.ts). Without the display it exits 2: a 60 Hz clock judges nothing.
//   --prefs    the saved Graphics setting: `auto` is a first visit (the page detects its tier), a tier's name is that
//              tier chosen in Settings, as the owner's desktop has `ultra`
//   --limit    with a tier's name: that tier and a frame-rate limit, as Custom keeps them. `--profile owner --prefs ultra
//              --limit 90` is Ultra held to every second refresh of a 165 Hz display, which is 82 (#2590)
//   --url      a deployed site (what players have now); otherwise this checkout's page (or `--code`'s) over a built
//              folder (`--dist`, ENGINE_SF_DIST or dist-sf), or with `--built` that folder as it was built
//   --stand    no chase: the page stands where it lands for `--seconds` (what the place itself costs)
//   --demolition tower|shops|drive   Fire up to 50 rockets. With drive, also pass --route clay or columbus.
//   --destruction  standing run with one ground blast after handoff. Keeps post-trigger gaps and compile counts in --json.
//   --burst    with --ablate: each reading is `engine.burst`'s (frames drawn back to back, no refresh waited for), so
//              it is not snapped to the refresh and can read under one; `--no-scales` leaves the render scales out.
//              A part may also be a probe of one pass by its label (test/play-census.mjs, which is then loaded):
//              `frag:far` (its drawing cut to a pixel), `nodraw:far` (its draws left out, its targets still loaded and
//              stored), `clear:far` (what it loads cleared instead) and `nostore:far`.
//   --ablate   after the verdict, in the scene the chase ended in: each part of the frame left out in turn
//              (`engine.off`, or the names given) and each render scale pinned in turn, with the time between frames
//              read for each. Where the GPU is what holds the frame, that time is the frame's whole cost on the GPU
//              (the page's own GPU clock times only some passes, and on Apple GPUs reads low), so the difference is
//              what the part costs. A minute or two more; it changes no verdict.
//   --crowd    with --stand: N skinned people walking in place in rows from 4 m ahead of the eye, drawn before the
//              window opens, so a standing run is judged with a crowd on screen (#1066: 30 or more)
//   --shots    the picture every `--shot-every` seconds of the window (2 by default), kept in the folder as
//              `at-<seconds>s.png`: what the chase looked like, for the look before a score (a struck car, a sign, a
//              person's plate). Reading the picture back holds the page, so such a run is void: it judges nothing.
//   --route    not the chase: a named street driven from rest as a player drives it (test/play-route.mjs, #2504). In by F
//              from the pavement, the game's own chase camera, held keys, the street's own traffic, nothing staged; judged
//              from the pull-away to the end of the line, `--seconds` at most (45 by default). `--hour` and `--rain` pin
//              the sky. A car that does not get there makes the run void.
//   --record   the window filmed into this file (the world without its dials). Each frame is read back and encoded, which
//              costs frames, so the run is void: its numbers beside a run without it are what this filming costs.
//   --census   what a frame asks of the GPU, counted over the judged frames (test/play-census.mjs): passes, draw calls,
//              vertices, bind-group sets and separate buffer writes, by pass and by buffer. These are commands the
//              browser's GPU process works through one at a time whatever the picture's size.
//   --frames-out  the window frame by frame, unrounded: gaps, ticks, laps, queue depth, GPU ms and the clock anchors. Every
//              run gathers these anyway and they are written after the window closes, so it costs no frame and voids nothing.
//              `timelines` is the recorder's spans of the window's last frames, read once it has closed.
//   --trace    why, not only whether: Chrome's samples of the page's thread laid over the run's frames
//              (test/play-trace.mjs), so the late frames have the functions that held them by name and line, and
//              `play.cpuprofile` is kept in the folder (DevTools opens it). The profiler costs frame time: a traced
//              run says where the time goes, and a claim that play is smooth cites a run without it.
//
// Nothing here is relative to the machine: a GPU too slow for the tier the page chose is the page's fault (its tier,
// its governor), and the verdict names which. What does void a run is another check drawing on the same GPU: then it
// exits 2 and says who, and proves nothing either way. Exit 3: the page crashed or could not be played, nothing judged.
import { FRAME_COST_PASSES } from '../page/gpu-frame-cost.ts'
import { demolitionShots, judgeDemolition, prepareDemolition, startDemolition } from './demolition-sites.mjs'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { arg, assertGpuSlot, CHROME, has, here, launchChrome, quiet, shotBuffer, turn, turnPeers } from './kit.mjs'
import { buildPlayGateUrl, evenShares, judgeHuskLoad, judgePlay, judgeScreen, onRefreshShare, provesNothing, sayHuskLoad, sayScreen, sayVerdict, voided } from './play-verdict.mjs'
import { driveRoute, routeQuery, ROUTES, routeUnproven, setupRoute } from './play-route.mjs'
import { mirrorPage } from './lib/mirror.ts'
import { measureRefresh, SCREEN, screen165Missing, startScreen165 } from './lib/screen165.ts'
import { keyProbeScript, measureKeys, sayKeys } from './lib/key-to-screen.ts'
import { attribute, markScript, sayTrace, startTrace } from './play-trace.mjs'
import { bootFailure, censusScript, frameLapTotals, sayCensus, summarizeCensus, worldStorage } from './play-census.mjs'
import { inspectCore, inspectDistCore, RELEASE_BUILD, staleLinkedDist } from '../perf/dist-guard.mjs'

export const PROFILES = {
  'desktop-ultrawide': { viewport: { width: 3384, height: 1289 }, deviceScaleFactor: 1 },
  desktop: { viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 },
  phone: { viewport: { width: 440, height: 755 }, screen: { width: 440, height: 956 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
  // The owner's iPhone held sideways in Safari (#1736 reports): 826 x 378 CSS px at 3.
  // The owner's screen as it is: the window is the display's own (3384 x 1289), at 164.9 Hz (#2272).
  owner: { viewport: null },
  'phone-landscape': { viewport: { width: 826, height: 378 }, screen: { width: 956, height: 440 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
}
const TIERS = ['min', 'med', 'high', 'ultra']
const NUMBER = 'number'
/**
 * Every flag this gate reads, itself or through kit.mjs (`headed`, `igpu`): the one list `--help` prints and
 * `validatePlayGateArgs` accepts. `value`: it must be given one. `optional`: it may be. `eq`: only `--flag=value` is
 * read. None of these: a switch. tooling-guards.test.mjs holds the list to the `arg` and `has` calls in this file.
 */
export const PLAY_GATE_FLAGS = Object.freeze({
  profile: { value: Object.keys(PROFILES).join('|'), help: 'the window (desktop-ultrawide)' },
  prefs: { value: ['auto', ...TIERS].join('|'), help: 'the saved Graphics setting (auto)' },
  limit: { value: 'fps', type: NUMBER, help: 'a frame-rate limit from 30 up, with a tier in --prefs' },
  url: { value: 'site', help: 'a deployed site, instead of this checkout over a built folder' },
  dist: { value: 'folder', help: 'the built SF folder (ENGINE_SF_DIST, or dist-sf)' },
  built: { help: 'serve --dist as it was built, without this checkout over it' },
  code: { value: 'engine folder', help: 'the checkout whose page is laid over --dist' },
  seconds: { value: 'n', type: NUMBER, help: 'the judged window (30; 45 on a route)' },
  seed: { value: 'n', type: NUMBER, help: 'the seed (1)' },
  wait: { value: 'seconds', type: NUMBER, help: 'how long to wait for the GPU to be free (600)' },
  json: { value: 'file', help: 'write the result here' },
  'frames-out': { value: 'file', help: 'write per-frame gaps, ticks, CPU laps, queue depth, GPU ms, clock anchors and closing timelines (no trace overhead)' },
  route: { value: Object.keys(ROUTES).join('|'), help: 'drive a named street instead of the chase' },
  hour: { value: '0-24', type: NUMBER, help: 'the time of day' },
  rain: { value: '0-1', type: NUMBER, help: 'the rain on a route (0)' },
  stand: { help: 'no chase: stand where the page lands' },
  crowd: { value: 'n', type: NUMBER, help: 'with --stand: people walking in place ahead' },
  demolition: { value: 'tower|shops|drive', help: '50 rockets; drive also takes --route' },
  destruction: { help: 'standing, with one ground blast' },
  query: { value: 'a=1&b=2', empty: true, help: 'more page switches, such as scale=1' },
  headed: { help: 'show the browser' },
  igpu: { help: 'run on the Intel iGPU (Linux)' },
  trace: { optional: 'folder', help: "sample the page's thread" },
  'chrome-trace': { value: 'file', help: "every Chrome process's own trace" },
  'chrome-arg': { eq: '--switch=value', help: 'a switch for Chrome itself; repeatable' },
  census: { help: 'count what a frame asks of the GPU' },
  ablate: { optional: 'part,part', help: 'after the verdict, leave each part of the frame out in turn' },
  burst: { help: 'with --ablate: frames drawn back to back' },
  'no-scales': { help: 'with --ablate: leave the render scales out' },
  off: { value: 'part,nodraw:pass', help: 'hold these parts out for the whole run' },
  'off-toggle': { value: 'ms', type: NUMBER, help: 'with --off: out and in, in turns this long' },
  shots: { value: 'folder', help: 'keep pictures of the window here (not a rocket count); a void run' },
  'shot-every': { value: 'seconds', type: NUMBER, help: 'with --shots: how often (2)' },
  record: { value: 'film.webm', help: 'film the window; a void run' },
})
const flagForm = (name) => {
  const { value, optional, eq } = PLAY_GATE_FLAGS[name]
  return `--${name}${value ? ` <${value}>` : optional ? ` [${optional}]` : eq ? `=${eq}` : ''}`
}
export const PLAY_GATE_USAGE = `San Francisco played as a player plays it, and judged for smoothness.

usage: node engine/test/play-gate.mjs [flags]

${Object.entries(PLAY_GATE_FLAGS).map(([name, { help }]) => `  ${flagForm(name)}\n        ${help}`).join('\n')}
  --help, -h
        print this and exit

A value may also be given as --flag=value.
exit: 0 smooth, 1 not smooth or refused, 2 void or bad flags, 3 crashed or could not be played
`
/** What a caller who gave a flag that is not one here most likely wanted (#2883). */
const MEANT = new Map(Object.entries({
  out: 'use --json <file>',
  'laps-out': 'use --frames-out <file>',
  tier: `use --prefs ${PLAY_GATE_FLAGS.prefs.value}`,
  size: `use --profile ${PLAY_GATE_FLAGS.profile.value}`,
  scale: 'use --query scale=<n>',
}))

/**
 * The command line, checked before anything is started or written (#2883): kit.mjs `arg` and `has` pass over a flag they
 * are not asked for and a value that is missing, so a run could measure something else than it was asked to.
 * Gives `{ help }`; throws one Error that names everything wrong.
 */
export function validatePlayGateArgs(argv) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true }
  const problems = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('-')) { problems.push(`unexpected argument "${token}"`); continue }
    const at = token.indexOf('='), given = at < 0 ? undefined : token.slice(at + 1), next = argv[i + 1]
    const flag = at < 0 ? token : token.slice(0, at), name = flag.slice(2)
    const known = flag.startsWith('--') && Object.hasOwn(PLAY_GATE_FLAGS, name) ? PLAY_GATE_FLAGS[name] : null
    if (!known) {
      const meant = MEANT.get(name)
      problems.push(`unknown flag ${flag}${meant ? ` (${meant})` : ''}`)
      // (Its value goes with it: not a second mistake.)
      if (given === undefined && next !== undefined && !next.startsWith('-')) i++
    } else if (known.eq) {
      if (!given) problems.push(`${flag} is read only as ${flagForm(name)}`)
      if (given === undefined && next !== undefined && !Object.hasOwn(PLAY_GATE_FLAGS, next.slice(2))) i++
    } else if (known.value) {
      const isNumber = (text) => text.trim() !== '' && Number.isFinite(Number(text))
      const taken = given ?? (next !== undefined && (!next.startsWith('-') || (known.type === NUMBER && isNumber(next))) ? argv[++i] : undefined)
      if (taken === undefined || (taken === '' && !known.empty)) problems.push(`${flag} requires a value (${known.value})`)
      else if (known.type === NUMBER && !isNumber(taken)) problems.push(`${flag} takes a number, not "${taken}"`)
      else if (name === 'shots' && isNumber(taken)) problems.push(`--shots takes a folder for pictures, not a count (for a folder named ${taken}, --shots ./${taken})`)
    } else if (known.optional) {
      if (given === undefined && next !== undefined && !next.startsWith('-')) i++
    } else if (given !== undefined) problems.push(`${flag} takes no value, not "${given}"`)
  }
  if (problems.length) throw new Error(`${problems.map((problem) => `play-gate: ${problem}.`).join('\n')} Run with --help for valid flags.`)
  return { help: false }
}

/** The laps of the page's thread kept for every frame (`engine.laps`), in this order. */
export const LAPS = Object.freeze(['steer', 'fallOn', 'street', 'update', 'spoil', 'step', 'tend', 'draw', 'present'])

/**
 * The window frame by frame, as the page handed it over and unrounded (`--frames-out`). Two series: `gaps` with `gapAt`,
 * and `ticks` with `frameGpu`, `queued` (-1: not known) and `laps`, which is flat with `names.length` values a tick. They
 * can differ in length, so join them by time (both on the page's clock) and not by index. `timelines` is a copy of what the
 * recorder's timelines still held when the window closed, null when the page had none to give.
 */
export function buildFrameSeries(got, names = LAPS) {
  const list = (value) => Array.isArray(value) ? value : []
  return {
    names: [...names],
    openedPageMs: got?.openedPageMs ?? null,
    openedWallMs: got?.openedWallMs ?? null,
    windowMs: got?.windowMs ?? null,
    gaps: list(got?.gaps),
    gapAt: list(got?.gapAt),
    ticks: list(got?.ticks),
    frameGpu: list(got?.frameGpu),
    queued: list(got?.queued),
    laps: list(got?.laps),
    timelines: copyTimelines(got?.timelines),
  }
}

/** The finite numbers an object holds under its own names, in a new object; `{}` for anything that is no such map. */
function copySpans(map) {
  const out = {}
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out
  for (const [name, ms] of Object.entries(map)) {
    if (name !== '__proto__' && name !== 'constructor' && name !== 'prototype' && Number.isFinite(ms)) out[name] = ms
  }
  return out
}

function copyTimelines(from) {
  if (!from || typeof from !== 'object' || !Number.isFinite(from.fromMs) || !Number.isFinite(from.toMs)) return null
  const { fromMs, toMs, laps, steerParts, drawParts, overlayParts } = from
  return { fromMs, toMs, laps: copySpans(laps), steerParts: copySpans(steerParts), drawParts: copySpans(drawParts), overlayParts: copySpans(overlayParts) }
}

/** Writes `buildFrameSeries` to a file, its folders made, and gives the resolved path; without a path, nothing and null. */
export function writeFrameSeries(filePath, got, names = LAPS) {
  if (!filePath) return null
  const resolved = resolve(filePath)
  mkdirSync(dirname(resolved), { recursive: true })
  writeFileSync(resolved, JSON.stringify(buildFrameSeries(got, names)) + '\n')
  return resolved
}

/** `--shots`: the page's picture every `--shot-every` seconds from now until `stop()`, one at a time, named by when it was asked for. */
function shoot(page, shotsDir, everySec) {
  if (!shotsDir) return { stop() {} }
  mkdirSync(shotsDir, { recursive: true })
  const began = Date.now(), everyMs = Math.max(0.25, everySec) * 1000
  let busy = false, taken = 0, missed = null
  const timer = setInterval(async () => {
    if (busy) return
    busy = true
    const at = ((Date.now() - began) / 1000).toFixed(1).padStart(4, '0')
    // (`shotBuffer`, not the browser's own screenshot: headless Chrome on Vulkan leaves the world out of that one, and the
    // folder filled with white pictures of the dials, #2504.)
    try { writeFileSync(join(shotsDir, `at-${at}s.png`), await shotBuffer(page, { requireCanvas: true })); taken++ } catch (error) { missed ??= String(error?.message ?? error).slice(0, 200) }
    busy = false
  }, everyMs)
  return { stop() { clearInterval(timer); console.log(`kept ${taken} pictures of the window in ${shotsDir}${missed ? ` (one was not taken: ${missed})` : ''}`) } }
}
/** `--record`: films the world's canvas (its mirror, test/lib/mirror.ts) from now; `stop()` gives the WebM's bytes. */
async function startFilm(page) {
  await page.evaluate(() => {
    const world = document.querySelector('body > canvas[data-hw-overlay="mirror"]')
    if (!world) throw new Error('the world has no mirror to film')
    const parts = [], rec = new MediaRecorder(world.captureStream(60), { mimeType: 'video/webm;codecs=vp9', videoBitsPerSecond: 12_000_000 })
    rec.ondataavailable = (e) => parts.push(e.data)
    rec.start()
    globalThis.__playFilm = () => new Promise((done) => {
      rec.onstop = () => { const r = new FileReader(); r.onload = () => done(String(r.result).split(',')[1]); r.readAsDataURL(new Blob(parts)) }
      rec.stop()
    })
  })
  return { async stop() { return Buffer.from(await page.evaluate(() => globalThis.__playFilm()), 'base64') } }
}
/**
 * How even the frames were (#941): the gaps counted in whole refreshes; the share within half a refresh of the usual
 * gap of the second around each (`evenShareByItsSecond`, which the verdict's `even` rule judges: test/play-verdict.mjs
 * `evenShares`), the same after the window's first three seconds, and, said beside them, the share against the one
 * usual gap of the whole run; the share of three refreshes or more; the frame the governor ended with the picture
 * fitted to where its floor cannot hold the mode's (`governor.paceMs`), and what it asked of the pacer in the window:
 * how often the lock changed (taken, let go, or let go and taken again by a visit to the floor) and how many visits it made.
 */
function paceOf(got, targetFps) {
  const r1 = (n) => Math.round(n * 10) / 10
  const refreshMs = got.resolution?.refreshHz > 0 ? 1000 / got.resolution.refreshHz : 1000 / 60
  const all = evenShares(got.gaps, refreshMs), later = evenShares(got.gaps, refreshMs, 3000)
  const gapsInRefreshes = {}
  for (const g of got.gaps) { const k = Math.max(1, Math.round(g / refreshMs)); gapsInRefreshes[k] = (gapsInRefreshes[k] ?? 0) + 1 }
  const since = (now, then) => (typeof now === 'number' && typeof then === 'number' ? now - then : null)
  return {
    targetFps, fittedFps: got.governor?.paceMs > 0 ? r1(1000 / got.governor.paceMs) : 0, refreshMs: r1(refreshMs), usualGapMs: r1(all.usualGapMs), frames: got.gaps.length,
    evenShareByItsSecond: all.evenShareByItsSecond, evenShareByItsSecondAfter3s: later.evenShareByItsSecond, evenShare: all.evenShare,
    heldFps: got.governor?.heldFps ?? 0, lockChanges: since(got.governor?.lockChanges, got.lockAtOpen?.changes), visits: since(got.governor?.visits, got.lockAtOpen?.visits),
    threeRefreshesOrMoreShare: got.gaps.length ? got.gaps.filter((g) => g > refreshMs * 2.5).length / got.gaps.length : null,
    gapsInRefreshes,
  }
}

/**
 * Samples process-tree memory high-water marks outside the page (Linux `/proc`, 1 Hz, zero page impact) so handheld
 * and desktop runs separate fixture (`node`) from Chromium (`renderer`, `gpu`, `browser`) and DRM VRAM/GTT (#1660).
 * Beside them, at 4 Hz, the machine's own memory pressure (swap, major faults, the kernel's memory-stall time), so a
 * stall on a handheld short of memory is told from one the game made. None of it changes a verdict.
 */
function startMemorySampler(rootPid = process.pid) {
  if (process.platform !== 'linux') return { between: () => null, stop: () => null }
  const r1 = (n) => Math.round(n * 10) / 10
  const peak = {
    samples: 0,
    totalRssMB: 0, totalWithSwapMB: 0,
    fixtureNodeRssMB: 0, rendererRssMB: 0, rendererWithSwapMB: 0,
    gpuRssMB: 0, gpuWithSwapMB: 0, browserRssMB: 0, otherChromeRssMB: 0,
    vramMB: null, gttMB: null, minAvailMB: null, minSwapFreeMB: null,
  }
  const last = { totalRssMB: null, vramMB: null }
  const drmPaths = []
  try {
    for (const card of readdirSync('/sys/class/drm')) {
      if (!/^card\d+$/.test(card)) continue
      const vram = `/sys/class/drm/${card}/device/mem_info_vram_used`
      const gtt = `/sys/class/drm/${card}/device/mem_info_gtt_used`
      if (existsSync(vram)) { drmPaths.push({ vram, gtt: existsSync(gtt) ? gtt : null }); break }
    }
  } catch { /* no drm sysfs */ }
  // The machine as the run found it, before Chrome was launched: what others already hold is not the game's.
  const meminfo = () => {
    try {
      const mi = readFileSync('/proc/meminfo', 'utf8')
      const mb = (key) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(mi)?.[1] ?? NaN) / 1024
      return { totalMB: r1(mb('MemTotal')), availMB: r1(mb('MemAvailable')), swapUsedMB: r1(mb('SwapTotal') - mb('SwapFree')), swapFreeMB: r1(mb('SwapFree')), shmemMB: r1(mb('Shmem')) }
    } catch { return null }
  }
  peak.atStart = meminfo()
  /** `[wall ms, pages swapped in, pages swapped out, major faults, memory-stall µs (PSI `full`)]`, totals since boot. */
  const pressure = []
  const press = () => {
    try {
      const vm = readFileSync('/proc/vmstat', 'utf8')
      const n = (key) => Number(new RegExp(`^${key} (\\d+)`, 'm').exec(vm)?.[1] ?? 0)
      let full = 0
      try { full = Number(/^full .*total=(\d+)/m.exec(readFileSync('/proc/pressure/memory', 'utf8'))?.[1] ?? 0) } catch { /* no PSI */ }
      pressure.push([Date.now(), n('pswpin'), n('pswpout'), n('pgmajfault'), full])
    } catch { /* ignore */ }
  }
  /** What the machine swapped and stalled between two wall times (ms), from the samples that bracket them. */
  const between = (from, to) => {
    if (pressure.length < 2) return null
    let a = pressure[0], b = pressure[pressure.length - 1]
    for (const row of pressure) if (row[0] <= from) a = row
    for (let i = pressure.length - 1; i >= 0; i--) if (pressure[i][0] >= to) b = pressure[i]
    const pageMB = 4096 / 1048576
    return { swapInMB: r1((b[1] - a[1]) * pageMB), swapOutMB: r1((b[2] - a[2]) * pageMB), majorFaults: b[3] - a[3], memoryStallMs: Math.round((b[4] - a[4]) / 1000), spanMs: b[0] - a[0] }
  }
  const sample = () => {
    const children = new Map(), meta = new Map()
    let entries
    try { entries = readdirSync('/proc') } catch { return }
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue
      const pid = Number(e)
      try {
        const st = readFileSync(`/proc/${pid}/status`, 'utf8')
        const ppid = Number(/^PPid:\s+(\d+)/m.exec(st)?.[1] ?? 0)
        const rss = Number(/^VmRSS:\s+(\d+)/m.exec(st)?.[1] ?? 0) / 1024
        const swap = Number(/^VmSwap:\s+(\d+)/m.exec(st)?.[1] ?? 0) / 1024
        let list = children.get(ppid)
        if (!list) { list = []; children.set(ppid, list) }
        list.push(pid)
        meta.set(pid, { rss, swap })
      } catch { /* exited */ }
    }
    const seen = new Set(), q = [rootPid]
    while (q.length) {
      const cur = q.pop()
      if (seen.has(cur)) continue
      seen.add(cur)
      for (const nxt of children.get(cur) ?? []) q.push(nxt)
    }
    let nodeRss = 0, rendRss = 0, rendSwap = 0, gpuRss = 0, gpuSwap = 0, brRss = 0, otherRss = 0, totRss = 0, totSwap = 0
    for (const pid of seen) {
      const m = meta.get(pid)
      if (!m) continue
      let cmd = ''
      try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ') } catch { continue }
      totRss += m.rss; totSwap += m.swap
      if (cmd.includes('--type=gpu-process')) { gpuRss += m.rss; gpuSwap += m.swap }
      else if (cmd.includes('--type=renderer')) { rendRss += m.rss; rendSwap += m.swap }
      else if (/chrom/i.test(cmd)) {
        if (!cmd.includes('--type=')) brRss += m.rss
        else otherRss += m.rss
      } else { nodeRss += m.rss }
    }
    last.totalRssMB = r1(totRss)
    peak.samples++
    if (totRss > peak.totalRssMB) peak.totalRssMB = r1(totRss)
    if (totRss + totSwap > peak.totalWithSwapMB) peak.totalWithSwapMB = r1(totRss + totSwap)
    if (nodeRss > peak.fixtureNodeRssMB) peak.fixtureNodeRssMB = r1(nodeRss)
    if (rendRss > peak.rendererRssMB) peak.rendererRssMB = r1(rendRss)
    if (rendRss + rendSwap > peak.rendererWithSwapMB) peak.rendererWithSwapMB = r1(rendRss + rendSwap)
    if (gpuRss > peak.gpuRssMB) peak.gpuRssMB = r1(gpuRss)
    if (gpuRss + gpuSwap > peak.gpuWithSwapMB) peak.gpuWithSwapMB = r1(gpuRss + gpuSwap)
    if (brRss > peak.browserRssMB) peak.browserRssMB = r1(brRss)
    if (otherRss > peak.otherChromeRssMB) peak.otherChromeRssMB = r1(otherRss)
    try {
      const mi = readFileSync('/proc/meminfo', 'utf8')
      const avail = Number(/^MemAvailable:\s+(\d+)/m.exec(mi)?.[1] ?? NaN) / 1024
      const swapFree = Number(/^SwapFree:\s+(\d+)/m.exec(mi)?.[1] ?? NaN) / 1024
      if (Number.isFinite(avail) && (peak.minAvailMB === null || avail < peak.minAvailMB)) peak.minAvailMB = r1(avail)
      if (Number.isFinite(swapFree) && (peak.minSwapFreeMB === null || swapFree < peak.minSwapFreeMB)) peak.minSwapFreeMB = r1(swapFree)
    } catch { /* ignore */ }
    if (drmPaths.length) {
      try {
        const vram = Number(readFileSync(drmPaths[0].vram, 'utf8').trim()) / 1048576
        if (Number.isFinite(vram)) last.vramMB = r1(vram)
        if (Number.isFinite(vram) && (peak.vramMB === null || vram > peak.vramMB)) peak.vramMB = r1(vram)
        if (drmPaths[0].gtt) {
          const gtt = Number(readFileSync(drmPaths[0].gtt, 'utf8').trim()) / 1048576
          if (Number.isFinite(gtt) && (peak.gttMB === null || gtt > peak.gttMB)) peak.gttMB = r1(gtt)
        }
      } catch { /* ignore */ }
    }
  }
  press(); sample()
  const timer = setInterval(sample, 1000), pressTimer = setInterval(press, 250)
  timer.unref(); pressTimer.unref()
  let stopped = false
  return { last, between, stop() { if (!stopped) { stopped = true; clearInterval(timer); clearInterval(pressTimer); press(); sample() } return peak } }
}

// A dead renderer can leave even a Playwright wait with a timeout pending forever.
// Race the whole operation, including setup, and cancel Node-side beat timers too.
export const rendererLost = error => error?.code === 'renderer-crash' ||
  /(?:target|page|browser|context) (?:.* )?(?:crashed|closed)\b/i.test(error?.message)

export async function guardRenderer(page, run, timeoutMs) {
  const started = performance.now(), tail = [], controller = new AbortController()
  const remember = (text) => {
    if (tail.length === 12) tail.shift()
    tail.push(text.slice(0, 300))
  }
  const { promise, reject } = Promise.withResolvers()
  const failure = (event, cause) => {
    const elapsedMs = Math.round(performance.now() - started)
    const code = event === 'timeout' ? 'renderer-timeout' : 'renderer-crash'
    return Object.assign(new Error(`${code} (${event}) after ${elapsedMs} ms`, { cause }),
      { code, event, elapsedMs, tail: tail.slice() })
  }
  const fail = event => {
    const error = failure(event)
    reject(error)
    controller.abort(error)
  }
  const listeners = {
    console: (msg) => remember(msg.text()),
    pageerror: (error) => remember(`pageerror: ${error.message}`),
    crash: () => fail('crash'),
    close: () => fail('close'),
  }
  const deadline = timeoutMs === undefined ? null : setTimeout(() => fail('timeout'), timeoutMs)
  for (const [event, listener] of Object.entries(listeners)) page.on(event, listener)
  try {
    if (page.isClosed?.()) throw failure('close')
    return await Promise.race([promise, run(controller.signal)])
  } catch (error) {
    if (error?.code !== 'renderer-crash' && rendererLost(error)) {
      throw failure('protocol', error)
    }
    throw error
  } finally {
    clearTimeout(deadline)
    for (const [event, listener] of Object.entries(listeners)) page.off(event, listener)
  }
}

/**
 * What `--json` keeps of a run whose frames are not the game's (#2872): the GPU refused the page's commands, or a gap
 * from outside the window was counted. Its verdict is void and never ok, so a reader of the file alone, without the
 * exit code (3), cannot take it for a measurement. A run already void keeps the reason it was given.
 */
export function faultRecord(verdict, { gpuErrors, outsideWindow } = {}) {
  const errors = gpuErrors ?? [], outside = Boolean(outsideWindow)
  const voidReason = errors.length ? 'gpu-error' : outside ? 'outside-window' : null
  return { verdict: voidReason ? { ...verdict, ok: false, void: verdict.void || true, voidReason } : verdict, gpuErrors: errors, outsideWindow: outside }
}

/** Only the blank page can be retried. Its context closes before the game opens. */
export async function probeOwnerScreen(measure, log = console.log) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const probe = await measure()
    const { medianMs, frames, window: [width, height] } = probe
    const reasons = []
    if (width !== SCREEN.width) reasons.push(`expected width ${SCREEN.width}`)
    if (height !== SCREEN.height) reasons.push(`expected height ${SCREEN.height}`)
    const onRefresh = Math.abs(medianMs - SCREEN.periodMs) / SCREEN.periodMs <= 0.03
    if (!onRefresh) reasons.push('refresh outside 3% tolerance')
    log(`the private display: blank page ${attempt}/3, ${Math.round(medianMs * 100) / 100} ms apart (median of ${frames}), window ${width} x ${height}: ${reasons.join(', ') || 'ok'}`)
    if (!reasons.length) return probe
  }
  return null
}

async function main() {
  // First, before a folder, a server, a turn on the GPU or Chrome.
  try {
    if (validatePlayGateArgs(process.argv.slice(2)).help) { console.log(PLAY_GATE_USAGE); return 0 }
  } catch (error) { console.error(error.message); return 2 }
  try { assertGpuSlot('Chrome launch') } catch (error) { console.error(`play-gate: ${error.message}`); return 2 }
  const profileName = arg('profile', 'desktop-ultrawide'), prefs = arg('prefs', 'auto'), limit = Number(arg('limit', '0'))
  const destruction = has('destruction'), demolition = arg('demolition', '')
  const shots = demolition && demolition !== 'drive' ? demolitionShots(demolition) : null
  if (demolition && (destruction || has('stand') || has('route') !== (demolition === 'drive'))) throw new Error('Use --demolition tower|shops alone, or --demolition drive with --route')
  const routeName = arg('route', ''), route = ROUTES[routeName] ?? null, recordTo = arg('record', '') ? resolve(arg('record', '')) : ''
  const seconds = Number(arg('seconds', route ? '45' : '30')), seed = Number(arg('seed', '1')), stand = !!shots || destruction || has('stand')
  const framesOut = arg('frames-out', '')
  const tracing = has('trace'), traceGiven = arg('trace', '')
  const traceDir = tracing ? resolve(!traceGiven || traceGiven.startsWith('--') ? join(tmpdir(), 'voxelwright-play-trace') : traceGiven) : null
  // Every process's own trace (the GPU process, the compositor), for when the page's thread was waiting: `--chrome-trace file`.
  const chromeTrace = arg('chrome-trace', '') ? resolve(arg('chrome-trace', '')) : null
  const CHROME_TRACE = ['toplevel', 'gpu', 'viz', 'cc', 'benchmark', 'latencyInfo', 'blink', 'disabled-by-default-gpu.dawn', 'disabled-by-default-gpu.service', 'disabled-by-default-gpu.debug']
  /** `--ablate`: the parts `engine.off` leaves out (scripts/frame-ledger.ts `PARTS`, and the overlays a chase has). */
  const ABLATE = ['shade', 'refl', 'gi', 'restir', 'taa', 'froxelFog', 'far', 'lights', 'clusterLights', 'skyLut', 'dynShadows', 'sun', 'volClouds', 'pieces', 'fine', 'fineFar', 'streetCars', 'heroGlass', 'heroAux', 'pieceShadows', 'hero', 'wheels', 'people', 'signs', 'carplay', 'water', 'grass', 'puffs', 'glow', 'postfx', 'envProbe', 'catenary', 'shedAll']
  const SCALES = [1, 0.8, 0.65, 0.5, 0.35]
  const ablating = has('ablate'), ablateNames = ablating && arg('ablate', '') ? arg('ablate', '').split(',').filter(Boolean) : ABLATE
  if (!PROFILES[profileName]) { console.error(`--profile is one of ${Object.keys(PROFILES).join(', ')}`); process.exit(1) }
  if (prefs !== 'auto' && !TIERS.includes(prefs)) { console.error(`--prefs is auto or one of ${TIERS.join(', ')}`); process.exit(1) }
  if (has('limit') && !(limit >= 30 && prefs !== 'auto')) { console.error('--limit is a frame rate from 30 up, with --prefs <tier>'); process.exit(1) }

  if (has('route') && !route) { console.error(`--route is one of ${Object.keys(ROUTES).join(', ')}`); process.exit(1) }
  if (route && stand) { console.error('--route is a drive: it cannot be a --stand or --destruction run'); process.exit(1) }

  const owner = profileName === 'owner'
  if (owner && screen165Missing()) { console.error(`VOID: --profile owner judges play on a 165 Hz display: ${screen165Missing()}. Nothing was judged.`); process.exit(2) }

  const url = arg('url', '')
  let site, core = null, staleDistWarning = null
  if (url) site = { url: url.replace(/\/+$/, ''), address: url, stop: () => {}, commit: 'deployed' }
  else {
    const dist = resolve(arg('dist', process.env.ENGINE_SF_DIST ?? join(here, 'dist-sf')))
    if (!existsSync(join(dist, 'sf', 'index.html'))) { console.error(`FAILED: nothing was judged\n  ${join(dist, 'sf', 'index.html')} is missing: build SF (node sf/build.ts --fast --out <dir>) and pass --dist <dir>`); process.exit(3) }
    core = has('built') ? inspectDistCore(dist) : inspectCore(join(resolve(arg('code', here)), 'page', 'core.wasm'))
    if (!core.release) console.error(`WARNING: this run uses a core.wasm of profile "${core.profile}", not "release" (${core.file ?? dist}): its timings are not the game's. Build one: ${RELEASE_BUILD}`)
    if (has('built')) {
      staleDistWarning = staleLinkedDist(dist, join(here, '..'))
      if (staleDistWarning) console.error(`WARNING: ${staleDistWarning}`)
      const { plain } = await import('../player/serve.ts')
      const served = await plain(dist, '127.0.0.1', 0)
      // Which build is judged, said: a folder built days ago is not the head the claim is made for.
      let which = 'the built folder'
      try {
        const release = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8')).release
        // (The commit the build stamped in its page, sf/build.ts `realm.commit`: the head the run can be claimed for.)
        const commit = /"commit":"([0-9a-f]{7,40})"/.exec(readFileSync(join(dist, 'sf', 'index.html'), 'utf8'))?.[1]
        which = `the built folder, commit ${commit ?? 'unstamped'}, release ${String(release).slice(0, 8)}, built ${statSync(join(dist, 'sf', 'index.html')).mtime.toISOString().slice(0, 10)}`
      } catch { /* said as the folder alone */ }
      site = { ...served, commit: which, address: `${served.url}/sf/index.html` }
    } else {
      const { overlay } = await import('./sf-overlay.mjs')
      const served = await overlay(dist, resolve(arg('code', here)))
      site = { ...served, address: `${served.url}/sf/index.html` }
    }
  }

  const giveBack = await turn()
  // Every turn on the GPU, so that no other check draws beside this one (kit.mjs `quiet`); after `--wait` seconds without
  // them it runs anyway, and the run is void if anyone else held a turn while it did.
  const giveQuiet = await quiet({ within: Number(arg('wait', '600')) * 1000 })
  const peers = () => turnPeers().map((h) => `pid ${h.pid} (${h.what})`)
  const peersAtStart = peers()
  // (As a player's browser: with `webdriver` set the page skips its GPU probe and takes a tier no player gets.)
  // `--chrome-arg=<switch>` (repeatable): a switch for Chrome itself, as test/metal-trace.mjs passes Dawn's
  // `--enable-dawn-features=use_user_defined_labels_in_backend` so a Metal trace names encoders by the page's pass labels.
  const chromeArgs = process.argv.filter((a) => a.startsWith('--chrome-arg=')).map((a) => a.slice('--chrome-arg='.length))
  // `--off a,b`: `engine.off` names held for the whole chase (a part, or a probe of one pass such as `nodraw:far`), so a
  // trace taken from outside the page (test/metal-trace.mjs) sees the frame with that part left out.
  const holdOff = arg('off', '') ? arg('off', '').split(',').filter(Boolean) : []
  // `--shots <folder>`: pictures of the window (a void run: reading a picture back holds the page).
  const shotsDir = arg('shots', '') ? resolve(arg('shots', '')) : ''
  const shotEverySec = Number(arg('shot-every', '2'))
  let screen = null, refresh = null, browser
  if (owner) {
    screen = await startScreen165()
    const { channel, executablePath, ...chrome } = CHROME
    browser = await launchChrome({ ...chrome, executablePath: screen.executablePath ?? executablePath, ...(screen.executablePath || executablePath ? {} : { channel }), headless: false, env: screen.env,
      ignoreDefaultArgs: ['--enable-automation'], args: [...screen.args, '--disable-gpu-shader-disk-cache', '--disable-blink-features=AutomationControlled', ...chromeArgs] })
    // Before anything is judged: this is a 165 Hz display to the page, or the run says nothing.
    refresh = await probeOwnerScreen(() => measureRefresh(browser))
    if (!refresh) {
      console.error(`\nVOID: the private display is not the owner's screen (wanted ${SCREEN.width} x ${SCREEN.height} with frames ${SCREEN.periodMs.toFixed(2)} ms apart within 3%). Nothing was judged.`)
      await browser.close().catch(() => {})
      screen.stop(); site.stop?.(); giveQuiet?.(); giveBack()
      return 2
    }
  } else browser = await launchChrome({ ...CHROME, headless: !has('headed'), args: [...CHROME.args, '--disable-blink-features=AutomationControlled', ...chromeArgs] })
  const context = await browser.newContext({ ...PROFILES[profileName], bypassCSP: true })
  if (owner) await context.addInitScript(keyProbeScript)
  // Headless Chrome on an NVIDIA card gives neither a picture nor a film anything of the world: every frame is read back
  // onto an ordinary canvas for them (such a run is void anyway).
  if (shotsDir || recordTo) await mirrorPage(context)
  if (prefs !== 'auto') {
    await context.addInitScript(([tier, fps]) => {
      const kept = fps ? { v: 4, setup: 'custom', base: tier, autoDetect: false, limit: { fps } } : { v: 4, setup: tier, autoDetect: false }
      try { localStorage.setItem('village.resolution', JSON.stringify(kept)) } catch { /* no storage: the page detects */ }
    }, [prefs, limit])
  }
  // Every frame, from before the page's own code: its gap, and once a second what the page says of itself.
  await context.addInitScript(markScript)
  // (The census also holds the probes of single passes that `--ablate frag:far` and its like ask for.)
  const probesAblated = ablateNames.some((name) => name.includes(':'))
  if (has('census') || probesAblated || holdOff.some((name) => name.includes(':'))) await context.addInitScript(censusScript, { count: has('census') || probesAblated, capacity: FRAME_COST_PASSES })
  await context.addInitScript((LAPS) => {
    // Every frame's start on the page's clock and its laps, in arrays made once: nothing is allocated as frames pass.
    const CAP = 40_000
    const G = (globalThis.__play = { on: false, openedAt: 0, gaps: [], gapAt: [], slowCalls: [], samples: [], stalls: [], lapMost: {}, gpuSum: 0, gpuN: 0, lastSample: 0, n: 0, ticks: new Float64Array(CAP), laps: new Float32Array(CAP * LAPS.length), frameGpu: new Float32Array(CAP), queued: new Float32Array(CAP), calls: {} })
    G.preChaseAt = []
    G.preChaseCalls = []
    G.coverDismissedAt = null
    // Observe the fade directly. Waiting for the next draw could credit a
    // visible upload between dismissal and that draw to the opaque loader.
    document.addEventListener?.('DOMContentLoaded', () => {
      const cover = document.getElementById('loading')
      if (!cover || !coverUp()) return
      const observer = new MutationObserver(() => {
        if (coverUp()) return
        observer.disconnect()
        if (cover.classList.contains('done')) G.coverDismissedAt = performance.now()
      })
      observer.observe(cover, { attributes: true, attributeFilter: ['class'] })
    }, { once: true })
    // The opaque loader draws at 4 Hz and drains packs in bursts. The arrival
    // dive is visible from the start of the fade, even while #loading exists.
    const coverUp = () => {
      const el = document.getElementById('loading')
      return el && !el.classList.contains('done') && !el.classList.contains('failed')
    }
    // The browser's own calls that can hold the page's thread (an upload that reads back from the GPU, a pipeline
    // compiled where it is made, a layout forced), each timed where it is called: how often, how long in all, and the
    // longest one. It needs no profiler, so it says the same of a deployed, bundled page and of a phone's. Two clock
    // reads a call: under a microsecond, on calls made a few hundred times a frame at most.
    const hold = (label, proto, names) => {
      if (!proto) return
      for (const name of names) {
        const made = proto[name]
        if (typeof made !== 'function') continue
        const row = (G.calls[`${label}.${name}`] = { n: 0, ms: 0, worst: 0 })
        proto[name] = function () {
          // A street pack can upload before the chase. Keep its slow calls
          // separately so boot never contributes to the chase totals or cap.
          const playing = G.on
          if (!playing) {
            const load = globalThis.engine?.huskLoad
            if (G.openedAt || load?.startedAt == null || load.readyAt != null || coverUp()) return made.apply(this, arguments)
          }
          const slow = playing ? G.slowCalls : G.preChaseCalls
          const t = performance.now()
          try { return made.apply(this, arguments) } finally {
            const d = performance.now() - t
            if (playing) { row.n++; row.ms += d }
            // A call of 2 ms or more, kept with when it ended and which resource it was for (the mesh car's load is judged on its own).
            if (d >= 2 && slow.length < 600) {
              const a0 = arguments[0], a1 = arguments[1]
              // A call with no labelled resource (`createImageBitmap` on a Blob or bitmap) is named by the page file
              // that made it, so the mesh car's own decode on the page's thread is judged with its uploads (#961).
              const on = String(a0?.label ?? a0?.texture?.label ?? a1?.texture?.label ?? '') || (String(new Error().stack).match(/\b(husk-[a-z-]+)(?:-[A-Za-z0-9_]{6,})?\.(?:ts|js)/)?.[1] ?? '')
              if (playing || /husk/.test(on)) slow.push({ call: `${label}.${name}`, ms: d, at: performance.now(), on })
            }
            if (playing && d > row.worst) {
              row.worst = d
              // The longest one, if it is long: who called it (this wrapper is still on their stack) and with what.
              if (d >= 8) {
                const a0 = arguments[0], a2 = arguments[2]
                row.what = [a0?.label ?? a0?.texture?.label ?? a0?.source?.constructor?.name, typeof arguments[4] === 'number' ? `${arguments[4]} of` : null, a2?.byteLength !== undefined ? `${a2.byteLength} bytes` : null].filter(Boolean).join(' ')
                row.from = String(new Error().stack).split('\n').slice(2, 6).map((l) => l.trim().replace(/^at /, '').replace(/https?:\/\/[^/]+\//, '')).join(' < ')
              }
            }
          }
        }
      }
    }
    const g = globalThis
    // What the GPU refused (a validation error, memory, a lost device): a page whose commands are refused draws nothing
    // and its frames come fast, so such a run is not judged.
    G.gpuErrors = []
    const asked = g.GPUAdapter?.prototype?.requestDevice
    if (asked) {
      g.GPUAdapter.prototype.requestDevice = function () {
        return asked.apply(this, arguments).then((device) => {
          device?.addEventListener?.('uncapturederror', (e) => { if (G.gpuErrors.length < 8) G.gpuErrors.push(String(e.error?.message ?? e.error).slice(0, 300)) })
          device?.lost?.then((lost) => { if (lost.reason !== 'destroyed' && G.gpuErrors.length < 8) G.gpuErrors.push(`device lost: ${String(lost.message).slice(0, 200)}`) })
          return device
        })
      }
    }
    hold('queue', g.GPUQueue?.prototype, ['copyExternalImageToTexture', 'writeBuffer', 'writeTexture', 'submit'])
    hold('device', g.GPUDevice?.prototype, ['createShaderModule', 'createRenderPipeline', 'createComputePipeline', 'createTexture', 'createBuffer', 'createBindGroup'])
    hold('canvas', g.GPUCanvasContext?.prototype, ['getCurrentTexture', 'configure'])
    hold('encoder', g.GPUCommandEncoder?.prototype, ['finish'])
    for (const [label, C] of [['2d', g.CanvasRenderingContext2D], ['2d', g.OffscreenCanvasRenderingContext2D]]) hold(label, C?.prototype, ['drawImage', 'getImageData', 'putImageData', 'measureText', 'fillText'])
    hold('layout', g.Element?.prototype, ['getBoundingClientRect', 'getClientRects'])
    hold('storage', g.Storage?.prototype, ['setItem', 'getItem', 'removeItem'])
    hold('worker', g.Worker?.prototype, ['postMessage'])
    hold('json', g.JSON, ['parse', 'stringify'])
    hold('text', g.TextDecoder?.prototype, ['decode'])
    hold('page', g, ['structuredClone', 'getComputedStyle', 'createImageBitmap'])
    let last = 0, drawnWas = -1
    const tick = (seen) => {
      const e = globalThis.engine
      // A frame the page drew, not a refresh its pacer let go by (#941): a page locked to 60 on a 120 Hz display draws 60
      // frames a second, and read from every refresh it was 120. Its time is the page's own (`frameAt`, the refresh it
      // was drawn on), not the refresh this reader saw it on. (A page without `engine.frames` is read as before.)
      const frames = e?.frames
      let now = seen
      if (typeof frames === 'number') {
        if (frames === drawnWas) { requestAnimationFrame(tick); return }
        drawnWas = frames
        if (typeof e.frameAt === 'number' && e.frameAt > 0) now = e.frameAt
      }
      // Keep actual draws through the first draw in the chase, closing
      // any load gap across the boundary. Never count loader-only refreshes.
      if (frames > 0 && e.frameAt > 0 && (!G.openedAt || last < G.openedAt) && !coverUp()) G.preChaseAt.push(now)
      if (G.on && e && G.n < CAP) {
        // (The laps read at a frame's start are those of the frame before it.)
        const laps = e.laps ?? {}, at = G.n * LAPS.length
        for (let i = 0; i < LAPS.length; i++) G.laps[at + i] = laps[LAPS[i]] ?? 0
        G.frameGpu[G.n] = Math.max(typeof e.gpuMs === 'number' ? e.gpuMs : 0, typeof e.totalGpuMs === 'number' ? e.totalGpuMs : 0)
        G.queued[G.n] = e.gpuPassMs?.gpuInFlight ?? -1
        G.ticks[G.n++] = performance.now()
        if (globalThis.__census) {
          const active = e.graphics?.resolution?.effective
          if (active?.shade) {
            const variants = globalThis.__census.variants ??= {}
            const key = JSON.stringify(active)
            variants[key] = (variants[key] ?? 0) + 1
          }
        }
      }
      // (A gap that began before the window opened is not the window's: starting the profiler holds the page 400 ms, and
      // read from the last frame drawn before it, that was the window's first "frame" and a freeze in its verdict, #958.)
      if (G.on && last && last >= G.openedAt && e) {
        // (The governor's lock on the pacer as the window opened: its changes in the window are counted from here.)
        G.lockAtOpen ??= { changes: e.governor?.lockChanges ?? null, visits: e.governor?.visits ?? null }
        const gap = now - last
        G.gaps.push(gap); G.gapAt.push(now)
        const laps = e.laps ?? {}
        for (const k in laps) { const v = laps[k]; if (typeof v === 'number' && v > (G.lapMost[k] ?? 0)) G.lapMost[k] = v }
        // (The whole frame's GPU time where the page clocks every pass: `gpuMs` is the march alone, and said 27 ms while the
        // smoke of a blast took the frame to 126, #1878.)
        const gpuMs = Math.max(typeof e.gpuMs === 'number' ? e.gpuMs : 0, typeof e.totalGpuMs === 'number' ? e.totalGpuMs : 0)
        if (gpuMs > 0) { G.gpuSum += gpuMs; G.gpuN++ }
        if (gap > 150 && G.stalls.length < 40) G.stalls.push({ passes: e.gpuPassMs ?? null, gapMs: gap, atS: Math.round((now - G.openedAt) / 100) / 10, gpuMs, scale: e.scale, laps: { ...laps } })
        if (now - G.lastSample >= 1000) {
          const g = e.governor
          G.samples.push({ at: now, passes: e.gpuPassMs ?? null, smoke: e.smoke?.cover ?? null, gpuMs: G.gpuN ? G.gpuSum / G.gpuN : 0, scale: e.scale, governor: g ? { role: g.role, scale: g.scale, floor: g.floor, shed: g.shed, whole: g.whole ?? null, paceMs: g.paceMs ?? 0, lockMs: g.lockMs ?? 0, lockChanges: g.lockChanges ?? null, visits: g.visits ?? null, changes: g.changes ?? null, grow: g.grow ?? null, lateShare: g.lateShare, costMs: g.cost?.p50 ?? null, costSlowMs: g.cost?.p95 ?? null } : null, frames: G.gaps.length, laps: G.lapMost, kmh: Math.abs(e.alive?.telemetry?.kmh ?? 0) })
          G.lapMost = {}; G.gpuSum = 0; G.gpuN = 0; G.lastSample = now
        }
      }
      last = now
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }, LAPS)

  const memSampler = startMemorySampler(process.pid)
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', (e) => { pageErrors.push(e.message.slice(0, 200)); console.log(`  page error: ${e.message.slice(0, 200)}`) })

  // `--off a,b` holds those parts of the frame out (`engine.off`) from before the window opens; `--off-toggle <ms>` holds
  // and lets them go in turn, each for that long, so one run has frames of both kinds in the same stretch (test/metal-trace.mjs
  // `--split` tells them apart in its trace).
  async function holdParts(scene) {
    if (!holdOff.length) return
    const toggleMs = Number(arg('off-toggle', '0'))
    await page.evaluate(([names, every]) => {
      const off = globalThis.engine.off, set = (on) => { for (const name of names) on ? off.add(name) : off.delete(name) }
      set(true)
      if (every > 0) { let on = true; setInterval(() => set(on = !on), every) }
    }, [holdOff, toggleMs])
    console.log(`held off for the whole ${scene}${toggleMs ? `, in turns of ${toggleMs} ms` : ''}: ${holdOff.join(', ')}`)
  }

  let code = 1, shooting
  async function measure() {
    const t0 = Date.now()
    const address = buildPlayGateUrl(site.address, { stand, hour: arg('hour', '21.5'), query: route ? routeQuery(route, { hour: arg('hour', '18'), rain: arg('rain', '0'), query: arg('query', '') }) : arg('query', '') })
  await page.goto(address.href)
  await page.waitForFunction(() => document.documentElement?.dataset?.failed === '1' || (globalThis.engine?.seen?.whole > 0 && globalThis.engine?.pipelines?.loaderDismissed !== false && (globalThis.engine.explore || globalThis.engine.alive?.riding || globalThis.engine.me?.feet)), null, { timeout: 300_000 })
  const failure = await page.evaluate(bootFailure)
  if (failure !== null) throw new Error(`the realm failed as it started: ${failure}`)
  if (await page.evaluate(() => Boolean(globalThis.engine?.explore))) {
    await page.evaluate(() => void globalThis.engine.explore.go())
    await page.waitForFunction(() => globalThis.engine.explore.state === 'in' && globalThis.engine.me.feet, null, { timeout: 90_000 })
  }
  const device = await page.evaluate(async () => {
    const e = globalThis.engine, r = e.graphics?.resolution ?? {}, c = document.querySelector('canvas')
    let adapter = null
    try { const i = (await navigator.gpu.requestAdapter())?.info; adapter = i ? { vendor: i.vendor, architecture: i.architecture, device: i.device, description: i.description } : null } catch { /* said as null */ }
    return { tier: e.tiles?.device ?? null, preset: e.graphics?.preset ?? null, autoDetected: e.graphics?.autoDetected ?? null, detected: r.detected ?? null, targetFps: r.target ?? null, window: [innerWidth, innerHeight], dpr: devicePixelRatio, canvas: c ? [c.width, c.height] : null, adapter, build: e.build ?? null }
  })
  console.log(`in the city in ${Math.round((Date.now() - t0) / 100) / 10} s (${site.commit ?? 'this checkout'}): ${JSON.stringify(device)}`)
  if (prefs !== 'auto' && device.preset !== prefs) throw new Error(`the page runs ${device.preset}, not the ${prefs} it was given: the saved setting was not read`)

  let chase = null, trace = null, impact = null, routeSetup = null, film = null
  const openWindow = () => page.evaluate(() => { const G = globalThis.__play, g = globalThis.engine.graphics; G.tierAtOpen = { preset: g?.preset ?? null, downshifts: g?.autoDetect?.settler?.downshifts ?? 0 }; G.openedAt = G.lastSample = performance.now(); G.on = true; globalThis.engine.huskGo?.() })
  if (route) {
    routeSetup = await setupRoute(page, route, { seed, hour: Number(arg('hour', '18')), rain: Number(arg('rain', '0')) })
    console.log(`in the car on ${route.at} in ${Math.round(routeSetup.setupMs / 100) / 10} s: ${JSON.stringify(routeSetup)}`)
    await holdParts('route')
    if (chromeTrace) await browser.startTracing(page, { categories: CHROME_TRACE })
    if (tracing) trace = await startTrace(context, page)
    if (recordTo) film = await startFilm(page)
    await openWindow()
    shooting = shoot(page, shotsDir, shotEverySec)
    if (demolition) await page.evaluate(startDemolition, null)
    chase = await driveRoute(page, route, { seconds })
    shooting.stop()
    shooting = null
  } else if (!stand) {
    const { NIGHT_CHASE_WAYPOINTS, runHighSpeedDriveBeat, setupScenario } = await import('./scenarios.mjs')
    const setup = await setupScenario(page, 'night-police-chase', { seed, inject: Boolean(url) || has('built') || resolve(arg('code', here)) !== resolve(here) })
    if (!setup?.ok) throw new Error('the night police chase could not be set up')
    console.log(`the chase was set up in ${Math.round(setup.setupMs / 100) / 10} s`)
    // The driver's first look at the roads builds the street's index (40 ms on a bundled page): done here, before the
    // window opens, so the check's own start is not counted as the game's.
    const warmMs = await page.evaluate(async () => {
      const e = globalThis.engine, t0 = performance.now()
      try { e.street?.roads?.(e.pose.x * 10, e.pose.z * 10, 3000) } catch { /* the driver will say */ }
      const took = performance.now() - t0
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      return Math.round(took * 10) / 10
    })
    console.log(`the driver's first look at the roads took ${warmMs} ms (before the window)`)
    await holdParts('chase')
    if (chromeTrace) await browser.startTracing(page, { categories: CHROME_TRACE })
    if (tracing) trace = await startTrace(context, page)
    if (recordTo) film = await startFilm(page)
    await openWindow()
    shooting = shoot(page, shotsDir, shotEverySec)
    chase = await runHighSpeedDriveBeat(page, { durationSec: seconds, seed: setup.seed, waypoints: NIGHT_CHASE_WAYPOINTS, targetKmh: 165, weave: true })
    shooting.stop()
    shooting = null
  } else {
    // `--crowd N`: N skinned people walking in place in rows from 4 m ahead of the eye (four packs in turn), so a
    // standing run can be judged with a crowd on screen (#1066 asks for 30 or more) wherever the page lands.
    const crowd = Number(arg('crowd', '0'))
    if (crowd > 0) {
      const drawn = await page.evaluate(async (count) => {
        const e = globalThis.engine, v = e.view(), fl = Math.hypot(v.forward[0], v.forward[2]) || 1
        const fx = v.forward[0] / fl, fz = v.forward[2] / fl
        const packs = ['resident-01-tech-founder', 'resident-10-chinatown-elder', 'npc-s01-sfpd-patrol', 'resident-03-marina-runner']
        const people = []
        for (let i = 0; i < count; i++) {
          const ahead = 40 + Math.floor(i / 8) * 30, side = ((i % 8) - 3.5) * 20
          const x = v.eye[0] + fx * ahead - fz * side, z = v.eye[2] + fz * ahead + fx * side
          people.push({ seed: 95000 + i, at: [x, e.feet(x, z), z], yaw: Math.atan2(-fx, fz) + (i % 8) * 0.4, walking: true, stride: 1 })
        }
        e.folk.from.push(() => people)
        for (let i = 0; i < count; i++) await e.avatar.setNpc(95000 + i, `/characters/${packs[i % packs.length]}.chr`)
        // The renderer draws at most the nearest 86 people other than the player (`NPC_DRAW_BUDGET`, #1097).
        for (let t = 0; t < 100 && e.avatar.status().drawnInstances < Math.min(count, 86) * 0.9; t++) await new Promise((r) => setTimeout(r, 100))
        return e.avatar.status().drawnInstances
      }, crowd)
      console.log(`a crowd of ${crowd} skinned people stood in front of the eye: ${drawn} drawn before the window`)
    }
    if (shots) await prepareDemolition(page, shots)
    await holdParts(destruction ? 'destruction' : 'stand')
    if (chromeTrace) await browser.startTracing(page, { categories: CHROME_TRACE })
    if (tracing) trace = await startTrace(context, page)
    if (recordTo) film = await startFilm(page)
    await openWindow()
    shooting = shoot(page, shotsDir, shotEverySec)
    if (shots) await page.evaluate(startDemolition, shots)
    if (destruction) {
      // Anchor a measured gap before asking for the edit. Otherwise the window filter
      // can discard the entire first hitch when it precedes the first drawn frame.
      await page.waitForFunction(() => globalThis.__play.gaps.length > 0 && globalThis.engine.pipelineRegistry?.().loaderDismissed, null, { timeout: 30_000 })
      impact = await page.evaluate(async () => {
        const e = globalThis.engine, g = globalThis.__play
        const before = e.pipelineRegistry(), asks = e.fell.asks
        e.pose.yaw = 0
        e.pose.pitch = -0.6
        const atMs = performance.now() - g.openedAt, firstGap = g.gaps.length
        const hit = await e.blast(12, false)
        if (!hit || e.fell.asks !== asks + 1) throw new Error('first destruction missed or the edit was blocked')
        return { atMs, firstGap, at: hit.at, material: hit.material, lateBefore: before.latePipelineCompiles, startedBefore: before.playCompilesStarted }
      })
      await page.waitForFunction(first => globalThis.__play.gaps.length > first + 1 && !globalThis.engine.settling && !globalThis.engine.world.paged?.stats.pending,
        impact.firstGap, { timeout: 60_000 })
    }
    await page.waitForTimeout(seconds * 1000)
    shooting.stop()
    shooting = null
  }
  const got = await page.evaluate(() => {
    const G = globalThis.__play, e = globalThis.engine
    G.on = false
    const endedAt = performance.now()
    const pm = performance.memory, gl = e.gpuLedger?.() ?? null, cm = e.coreMem?.() ?? null, pr = e.pipelineRegistry?.() ?? null
    return {
      demolition: globalThis.__stopDemolition?.(),
      gpuPassMs: e.gpuPassMs ?? null,
      recorderStalls: (e.recorder?.anomalies ?? []).filter(a => a.kind === 'frame_stall' && Date.parse(a.at) >= performance.timeOrigin + G.openedAt).map(a => a.detail),
      timelines: e.recorder?.readTimelines?.(G.openedAt, endedAt) ?? null,
      windowMs: endedAt - G.openedAt, openedWallMs: performance.timeOrigin + G.openedAt, openedPageMs: G.openedAt, gaps: G.gaps, gapAt: G.gapAt, slowCalls: G.preChaseCalls.concat(G.slowCalls), husk: (() => { const st = e.huskStreet?.(); return e.huskLoad ? { preChaseAt: G.preChaseAt, coverDismissedAt: G.coverDismissedAt, load: { ...e.huskLoad }, cars: st?.cars ?? null, drawn: st?.drawn ?? null, decodes: st?.decodes ?? null, byLevel: st?.byLevel ?? null, draws: st?.draws ?? null, triangles: st?.triangles ?? null, uploadQueueBytes: st?.uploadQueueBytes ?? null } : null })(), samples: G.samples, stalls: G.stalls, calls: G.calls, ticks: Array.from(G.ticks.subarray(0, G.n)), frameGpu: Array.from(G.frameGpu.subarray(0, G.n)), queued: Array.from(G.queued.subarray(0, G.n)), lock: { fps: e.perf?.lockedFps ?? null, refreshHz: e.perf?.refreshHz ?? null }, laps: Array.from(G.laps.subarray(0, G.n * (G.laps.length / G.ticks.length))), told: e.recorder?.summary?.() ?? null, arrivals: (() => { const a = e.alive?.arrivals; return a ? { worn: a.worn.slice(), kits: { ...a.kits }, openedAt: G.openedAt } : null })(), gpuErrors: G.gpuErrors, lockAtOpen: G.lockAtOpen ?? null, governor: e.governor ?? null, tiered: (() => { const g = e.graphics; return g ? { preset: g.preset ?? null, settler: g.autoDetect?.settler ?? null, atOpen: globalThis.__play.tierAtOpen ?? null } : null })(), characters: (() => { const st = e.avatar?.status?.(); return st ? { drawn: st.drawnInstances, triangles: st.drawnTriangles, shadowCasters: st.shadowCasters ?? null, dynamicShadows: Boolean(e.dynShadows?.active), dynamicShadowsMs: e.dynShadows?.ms ?? null } : null })(), resolution: (() => { const r = e.graphics?.resolution ?? {}; return { target: r.target ?? null, refreshHz: r.refreshHz ?? null, effective: r.effective ?? null } })(), pipelines: pr ? { totalCompiled: pr.totalCompiled, warmupFrames: pr.warmupFrames, latePipelineCompiles: pr.latePipelineCompiles, playCompilesStarted: pr.playCompilesStarted ?? null, playCompilesPending: pr.playCompilesPending ?? null, playCompileLabels: pr.playCompileLabels ?? [], lateCompiles: (pr.lateCompiles ?? []).slice(0, 16).map((c) => ({ ...c, atS: typeof pr.loaderDismissedAtMs === 'number' ? Math.round((pr.loaderDismissedAtMs + c.elapsedSec * 1000 - G.openedAt) / 100) / 10 : null })) } : null, pageMem: { jsUsedMB: pm ? Math.round(pm.usedJSHeapSize / 1048576) : null, jsTotalMB: pm ? Math.round(pm.totalJSHeapSize / 1048576) : null, gpuLedgerMB: gl ? Math.round((gl.totalBytes ?? 0) / 1048576) : null, gpuPeakMB: gl ? Math.round((gl.peakBytes ?? 0) / 1048576) : null, coreWasmMB: cm ? Math.round((cm.wasmBytes ?? 0) / 1048576) : null, workersWasmMB: null, workerCount: null, tilesHeldMB: null },
    }
  })
  // (The governor's feed is kept in a file of its own: 4096 rows.)
  const feed = got.governor?.feed ?? null
  if (got.governor) delete got.governor.feed
  const traced = trace ? await trace.stop() : null
  if (film) { mkdirSync(dirname(recordTo), { recursive: true }); writeFileSync(recordTo, await film.stop()); console.log(`kept ${recordTo}`) }
  if (chromeTrace) { mkdirSync(dirname(chromeTrace), { recursive: true }); writeFileSync(chromeTrace, await browser.stopTracing()); console.log(`kept ${chromeTrace}`) }
  const peersAtEnd = peers()
  const storage = await page.evaluate(worldStorage)
  if (storage) got.pageMem.world = storage
  // Query async worker memory diagnostics only after the play window and traces are closed so the >=150 ms
  // worker round-trip cannot inflate windowMs, mutate judgment inputs, or affect peer contention validity.
  const tileMem = await page.evaluate(async () => {
    const tm = globalThis.engine?.tiles?.memory ? await globalThis.engine.tiles.memory().catch(() => null) : null
    return tm ? { workersWasmMB: Math.round(tm.workers.reduce((a, b) => a + b, 0) / 1048576), workerCount: tm.workers.length, tilesHeldMB: Math.round(tm.tiles / 1048576) } : null
  }).catch(() => null)
  if (tileMem && got.pageMem) Object.assign(got.pageMem, tileMem)

  // The gaps judged are the window's own: together they cannot be longer than the window was open.
  const judgedMs = got.gaps.reduce((n, g) => n + g, 0)
  const outsideWindow = judgedMs > got.windowMs + 100 ? `the frames read add up to ${Math.round(judgedMs)} ms in a window open for ${Math.round(got.windowMs)} ms, so a gap from outside the window was counted (a fault in this gate, not in the page)` : ''
  const sorted = [...got.gaps].sort((a, b) => a - b)
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
  const r1 = (n) => Math.round(n * 10) / 10
  const judgedTargetFps = got.tiered?.preset === 'min' && got.resolution?.target === 30 ? 30 : (device.targetFps ?? 60)
  const targetFrameMs = 1000 / judgedTargetFps
  const lateFrames = got.gaps.filter((g) => g > targetFrameMs * 1.5).length
  const droppedFrames = got.gaps.reduce((n, g) => n + (g > targetFrameMs * 1.5 ? Math.max(1, Math.round(g / targetFrameMs) - 1) : 0), 0)
  const summary = {
    durationS: r1(got.gaps.reduce((n, g) => n + g, 0) / 1000),
    frames: got.gaps.length,
    fpsP50: pct(0.5) > 0 ? Math.round(1000 / pct(0.5)) : 0,
    fpsP95: pct(0.95) > 0 ? Math.round(1000 / pct(0.95)) : 0,
    gapP50Ms: r1(pct(0.5)),
    gapP95Ms: r1(pct(0.95)),
    gapP99Ms: r1(pct(0.99)),
    worstGapMs: r1(sorted.at(-1) ?? 0),
    lateFrames,
    droppedFrames,
    stalls: got.gaps.filter((g) => g > 150).length,
    stalls50: got.gaps.filter((g) => g > 50).length,
  }
  const pace = paceOf(got, judgedTargetFps)
  const contended = [...new Set([...peersAtStart, ...peersAtEnd])]
  // The chase's driver steers from the page's own thread (scenarios.mjs): if it ever held that thread, the check was
  // part of the stutter it reports.
  // Half a frame: the verdict's smallest fault is a slow frame of two frame times, so a frame that was on time needs a
  // whole extra frame time to become one; half of that leaves a margin of two. (A quarter voided honest runs on a busy
  // GPU-bound page, where the driver's 1.4 s road refresh took 5 to 7 ms.)
  const DRIVER_TICK_MS = Math.round((1000 / judgedTargetFps / 2) * 10) / 10
  const proves = provesNothing({ shots: Boolean(shotsDir), heldOut: holdOff, contended, driverMs: chase?.driverWorstMs, driverMostMs: DRIVER_TICK_MS, onRefresh: owner ? onRefreshShare(got.gaps, SCREEN.periodMs) : 1 })
  const played = judgePlay({ summary, targetFps: judgedTargetFps, samples: got.samples, stalls: got.stalls, pace, pipelines: got.pipelines })
  if (demolition) {
    const { report, failures } = judgeDemolition(demolition, got.demolition, device.preset, got.gaps)
    got.demolition = report
    played.failures.push(...failures)
    played.ok = played.failures.length === 0
    console.log(`demolition ${demolition}: ${report.fired} fired, ${report.blasts} blasts, ${report.inFlight} in flight, ${report.over} gaps over ${report.limitMs} ms`)
  }
  // On the owner's screen the run must also hold a lock (#2272): 55 fps, smooth by the other rules, is not 82.
  const onScreen = owner ? judgeScreen({ gaps: got.gaps, refreshMs: SCREEN.periodMs }) : null
  const verdict = voided(onScreen ? { ...played, ok: played.ok && onScreen.ok, failures: [...played.failures, ...onScreen.failures] } : played,
    proves ?? routeUnproven(routeName, route && chase) ?? (recordTo ? 'the window was filmed (--record): its numbers are the game and the filming together. Run it again without --record for a verdict.' : null))
  // The mesh car's load (#961, `?huskCar=<name>&huskHold=1`): every car of the model a mesh once loaded, and no frame of
  // the load longer than the run's own slow frames by more than a few ms.
  const huskLoad = got.husk ? judgeHuskLoad({ gaps: got.gaps, gapAt: got.gapAt, calls: got.slowCalls, budgetMs: 1000 / judgedTargetFps, ...got.husk }) : null
  // On a route the street's cars load while this check is still moving the player and getting them in, before the drive:
  // those frames are said and kept (`huskLoad`), and are not a verdict on the drive. A load still going on in it is.
  const loadedInSetup = Boolean(route && got.husk?.load?.readyAt <= got.openedPageMs)
  if (huskLoad) console.log(`\n${sayHuskLoad(huskLoad)}${loadedInSetup ? '\n  (it was over before the drive began: said here, not judged with it)' : ''}`)
  if (impact) {
    impact.gapsMs = got.gaps.slice(impact.firstGap).map(r1)
    impact.latePipelineCompileCount = got.pipelines.latePipelineCompiles - impact.lateBefore
    impact.playCompilesStarted = got.pipelines.playCompilesStarted - impact.startedBefore
    console.log(`  first destruction at ${r1(impact.atMs)} ms: ${impact.gapsMs.length} gaps, worst ${Math.max(...impact.gapsMs)} ms, latePipelineCompileCount ${impact.latePipelineCompileCount}, ${impact.playCompilesStarted} started`)
  }
  const label = `${profileName}, ${prefs === 'auto' ? `auto (${device.preset})` : prefs}${limit ? ` held to ${limit} fps` : ''}, ${demolition ? 'demolition ' + demolition : destruction ? 'first destruction' : stand ? 'standing' : route ? route.at : 'night chase'}`
  console.log(`\n${sayVerdict(verdict, label)}`)
  console.log(`  gaps (ms) over ${summary.durationS} s of play, ${summary.frames} frames: p50 ${summary.gapP50Ms} · p95 ${summary.gapP95Ms} · p99 ${summary.gapP99Ms} · worst ${summary.worstGapMs} · late ${summary.lateFrames} · dropped ${summary.droppedFrames} · >50 ms ${summary.stalls50} · >150 ms ${summary.stalls}`)
  let keys = null
  if (onScreen) {
    const q = (xs, p) => { const s = xs.filter((v) => v >= 0).sort((a, b) => a - b); return s.length ? r1(s[Math.min(s.length - 1, Math.floor(s.length * p))]) : null }
    const main = frameLapTotals(LAPS, got.laps)
    const gpu = got.frameGpu.filter((v) => v > 0)
    const beside = { mainP50: q(main, 0.5), mainP95: q(main, 0.95), gpuP50: q(gpu, 0.5), gpuP95: q(gpu, 0.95), queuedP50: q(got.queued, 0.5), queuedP95: q(got.queued, 0.95),
      pageRefreshHz: got.lock.refreshHz === null ? got.resolution?.refreshHz ?? null : r1(got.lock.refreshHz), pageLockFps: got.lock.fps, heldFps: got.governor?.heldFps ?? 0 }
    Object.assign(onScreen, { beside, void: verdict.void })
    console.log(`\n${sayScreen(onScreen, beside)}`)
    // After the window: pressing keys is not part of what was judged.
    keys = await measureKeys(page, { periodMs: refresh.medianMs }).catch((error) => ({ why: String(error?.message ?? error).split('\n')[0] }))
    console.log(sayKeys(keys))
  }
  if (got.pipelines) console.log(`  pipelines: ${got.pipelines.totalCompiled} compiled · warmupFrames ${got.pipelines.warmupFrames} · latePipelineCompiles ${got.pipelines.latePipelineCompiles} · in play ${got.pipelines.playCompilesStarted ?? 'unreported'} (${got.pipelines.playCompilesPending ?? '?'} unfinished)`)
  // Each late compile by name, and when: seconds into the window (under zero is before it opened).
  for (const c of got.pipelines?.lateCompiles ?? []) console.log(`    late ${c.sync ? 'synchronous ' : ''}${c.kind}: ${c.label}, ${c.atS ?? '?'} s into the window`)
  const processMem = memSampler.stop()
  const windowPressure = memSampler.between(got.openedWallMs, got.openedWallMs + got.windowMs)
  // Each stall's gap ends `atS` into the window and lasted `gapMs`.
  for (const st of got.stalls) st.memory = memSampler.between(got.openedWallMs + st.atS * 1000 - st.gapMs, got.openedWallMs + st.atS * 1000)
  const memory = { process: processMem, page: got.pageMem, window: windowPressure }
  if (storage) {
    const mib = bytes => r1(bytes / 1048576)
    console.log(`  world at window end: GPU pool ${mib(storage.usedBytes)} of ${mib(storage.capacityBytes)} MiB · main Wasm ${mib(storage.mainWasmBytes)} MiB · receiver Wasm ${mib(storage.receiverWasmBytes)} MiB · world worker Wasm ${mib(storage.worldWorkerWasmBytes)} MiB · ${storage.ready} ready, ${storage.wanted} wanted, ${storage.full} pool full, ${storage.crashed} worker crashes`)
  }
  if (processMem) console.log(`  memory HWM: tree ${processMem.totalRssMB} MB RSS (${processMem.totalWithSwapMB} MB w/swap) · fixture(node) ${processMem.fixtureNodeRssMB} · renderer ${processMem.rendererWithSwapMB} · gpu ${processMem.gpuWithSwapMB} · browser ${processMem.browserRssMB}${processMem.vramMB !== null ? ` · vram ${processMem.vramMB} MB` : ''}${processMem.gttMB !== null ? ` · gtt ${processMem.gttMB} MB` : ''} | page end: js ${got.pageMem?.jsUsedMB ?? '-'} MB · wasm ${got.pageMem?.coreWasmMB ?? '-'}+${got.pageMem?.workersWasmMB ?? '-'} MB (${got.pageMem?.workerCount ?? '-'} workers) · tiles ${got.pageMem?.tilesHeldMB ?? '-'} MB · gpuLedger ${got.pageMem?.gpuLedgerMB ?? '-'} MB`)
  const sayPressure = (p) => `${p.swapInMB} MB swapped in, ${p.swapOutMB} out, ${p.majorFaults} major faults, ${p.memoryStallMs} ms with every task waiting on memory (over ${Math.round(p.spanMs / 100) / 10} s)`
  if (processMem?.atStart) console.log(`  the machine before Chrome started: ${processMem.atStart.availMB} of ${processMem.atStart.totalMB} MB available, ${processMem.atStart.swapUsedMB} MB swapped (${processMem.atStart.swapFreeMB} MB free), ${processMem.atStart.shmemMB} MB shared/tmpfs; lowest in the run ${processMem.minAvailMB} MB available, ${processMem.minSwapFreeMB} MB swap free`)
  if (windowPressure) console.log(`  the machine's memory in the window: ${sayPressure(windowPressure)}`)
  // Each stall with when in the window it fell and what the page's own laps say of that frame: a stall its laps do
  // not account for was not the page's script (the browser, the GPU, or frames the page chose not to draw).
  // And what the GPU drew then, pass by pass: the passes that took 2 ms or more, the longest first.
  const sayPasses = (p) => p ? Object.entries(p).filter(([k, v]) => typeof v === 'number' && v >= 2 && !/^(totalGpuMs|marchMs|spanMs|marchSpan|stampedPasses|queueWaitMs|gpuInFlight)$/.test(k)).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${r1(v)}`).join(', ') : ''
  const dearest = got.samples.reduce((worst, x) => (x.passes && x.gpuMs > (worst?.gpuMs ?? 0) ? x : worst), null)
  if (dearest?.passes) console.log(`  the GPU's dearest second: ${r1(dearest.gpuMs)} ms a frame, ending ${r1((dearest.at - got.openedPageMs) / 1000)} s into the window; its passes as it ended (${r1(dearest.passes.totalGpuMs)} ms in all): ${sayPasses(dearest.passes)}`)
  for (const st of got.stalls) console.log(`  a ${r1(st.gapMs)} ms stall ${st.atS} s into the window, its GPU passes ${sayPasses(st.passes) || 'not timed'}, its laps ${Object.entries(st.laps ?? {}).filter(([, v]) => v >= 1).map(([k, v]) => `${k} ${r1(v)}`).join(', ') || 'all under 1 ms'}${st.memory ? `; in it the machine had ${sayPressure(st.memory)}` : ''}`)
  for (const st of got.recorderStalls) {
    console.log(`  recorder: ${st.gapMs} ms gap, ${st.outsideFrameMs ?? 'n/a'} ms outside frame, ${st.culprit ?? 'unknown'}, queue wait ${st.queueWaitMs ?? 'n/a'} ms, depth ${st.gpuInFlight ?? 'n/a'}`)
  }
  const share = (v) => `${Math.round(v * 1000) / 10}%`
  const told = got.governor ? { scale: got.governor.scale, shed: got.governor.shed, whole: got.governor.whole, paceMs: got.governor.paceMs, lockMs: got.governor.lockMs, cost: got.governor.cost } : null
  console.log(`  the pace: aims at ${pace.targetFps} fps${pace.fittedFps ? `, the governor fits the picture to the ${pace.fittedFps} its floor gives` : ''}${pace.heldFps ? ` and holds drawing to ${pace.heldFps}` : ''}; ${pace.evenShareByItsSecond !== null ? `${share(pace.evenShareByItsSecond)} of ${pace.frames} gaps within half a refresh (${Math.round(pace.refreshMs * 5) / 10} ms) of the usual gap of the second around each${pace.evenShareByItsSecondAfter3s !== null ? ` (${share(pace.evenShareByItsSecondAfter3s)} after the first 3 s; ${share(pace.evenShare)} against the whole run's usual ${pace.usualGapMs} ms)` : ''}, ${share(pace.threeRefreshesOrMoreShare)} of three refreshes or more` : 'too few frames to say'}; gaps in refreshes ${JSON.stringify(pace.gapsInRefreshes)}; the pacer's lock changed ${pace.lockChanges ?? '?'} times in the window, with ${pace.visits ?? '?'} visits to the floor; governor ${JSON.stringify(told)}`)
  // Where the tier the run began on did not hold the rate, the page lowers it for the session (auto-detect.ts
  // `createAutoSettler`, #941): which tier the window ended on, and how long the last one has looked exhausted.
  const tiered = got.tiered, st = tiered?.settler
  const opened = tiered?.atOpen
  if (tiered) console.log(`  the tier: ${device.preset} at boot, ${opened?.preset ?? '?'} when the window opened, ${tiered.preset} at its end${st ? `; lowered ${st.downshifts - (opened?.downshifts ?? 0)} times in the window (${st.downshifts} in the session) by the settler${st.chosen ? ` (the player's choice, ${st.chosen}, still kept)` : ''}${st.loweredRate ? `, locked to ${st.loweredRate} fps for the session` : ''}, ${Math.round(st.activeMs / 100) / 10} s of play counted (${Math.round(st.exhaustedMs / 100) / 10} s looking exhausted, ${Math.round(st.cpuBoundMs / 100) / 10} s called the thread's), ${Math.round(st.floorMs / 100) / 10} s exhausted since the last step` : ''}`)
  // Each lap over the run's frames: the usual frame, the slow one in twenty, and the worst.
  const lapRows = LAPS.map((name, i) => {
    const xs = []
    for (let f = 0; f * LAPS.length < got.laps.length; f++) xs.push(got.laps[f * LAPS.length + i])
    xs.sort((a, b) => a - b)
    const q = (p) => xs[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0
    return { name, p50: r1(q(0.5)), p95: r1(q(0.95)), worst: r1(xs.at(-1) ?? 0) }
  })
  console.log(`  the thread's laps, usual / slow one in twenty / worst (ms): ${lapRows.filter((x) => x.worst >= 1).map((x) => `${x.name} ${x.p50}/${x.p95}/${x.worst}`).join(' · ')}`)
  // The browser's calls that held the thread: any that took a quarter of a frame in one call, or a millisecond a frame in all.
  const frameMs = 1000 / judgedTargetFps
  const calls = Object.entries(got.calls ?? {}).map(([name, c]) => ({ name, n: c.n, ms: r1(c.ms), worst: r1(c.worst), aFrame: r1(c.ms / Math.max(1, got.gaps.length)), what: c.what, from: c.from })).filter((c) => c.n > 0).sort((a, b) => b.worst - a.worst)
  const callsMade = calls.reduce((n, c) => n + c.n, 0)
  const held = calls.filter((c) => c.worst >= frameMs / 4 || c.aFrame >= 1)
  console.log(`  the browser's calls that held the thread (${Math.round(callsMade / Math.max(1, got.gaps.length))} timed a frame): ${held.length ? held.map((c) => `${c.name} ${c.worst} ms at worst, ${c.aFrame} ms a frame over ${c.n}`).join(' · ') : `none over ${r1(frameMs / 4)} ms`}`)
  for (const c of held) if (c.from) console.log(`    ${c.name}'s longest${c.what ? ` (${c.what})` : ''}: ${c.from}`)
  // (60 frames a second with the governor taking quality away is not the picture the player chose: said beside the rate.)
  const shedAt = got.samples.flatMap((x) => (typeof x.governor?.shed === 'number' ? [x.governor.shed] : []))
  if (route && shedAt.length) console.log(`  quality steps the governor had shed: ${shedAt[0]} at the start, ${Math.max(...shedAt)} at most, ${shedAt.at(-1)} at the end; scale ${Math.min(...got.samples.map((x) => x.scale))} at least; slow frames cost the GPU ${r1(got.governor?.cost?.p95 ?? 0)} of ${r1(1000 / judgedTargetFps)} ms`)
  if (route) console.log(`  the drive: ${JSON.stringify({ ...chase, track: undefined })}\n  second by second: ${chase.track.map((t) => `${t.s} s ${t.m} m ${t.kmh} km/h${t.cars === undefined ? '' : ` ${t.cars} cars`}${t.world.wanted ? ` ${t.world.wanted} wanted` : ''}`).join(' · ')}`)
  else if (chase) console.log(`  the chase: ${JSON.stringify({ distM: chase.distM, maxKmh: chase.maxKmh, avgKmh: chase.avgKmh, unsticks: chase.unsticks, driverMs: chase.driverMs, driverWorstMs: chase.driverWorstMs })}`)
  // The looks worn in the run (living.ts `arrivals`, #958): how many from a kit made ahead (look-kit.ts), how many came
  // after their car woke, the longest `wear`, and what the street's kits held.
  if (got.arrivals?.worn?.length) {
    const a = got.arrivals.worn, k = got.arrivals.kits, most = (f) => Math.max(...a.map((x) => x[f])), mb = (b) => (b / 1048576).toFixed(1)
    const slowest = a.reduce((p, x) => (x.ms > p.ms ? x : p))
    console.log(`  looks worn: ${a.length}, from a kit ${a.filter((x) => x.kit).length}, without ${a.filter((x) => !x.kit).length}; after their car woke ${a.filter((x) => x.late).length} (without a kit ${a.filter((x) => x.late && !x.kit).length}); wear's longest ${slowest.ms} ms (${slowest.kit ? 'kit' : 'no kit'}, ${slowest.dents} blows, ${slowest.windows} windows), scans on the page ${a.reduce((n, x) => n + x.scans, 0)}; most cells ${most('cells')}, faces ${most('faces')}, glass ${most('glass')}, blows waiting ${most('dents')}`)
    // Which of them were worn inside the window the verdict judges (`at`, the page's clock), and the longest of those.
    const inWindow = a.filter((x) => x.at !== undefined && x.at >= got.arrivals.openedAt)
    if (inWindow.length) { const w = inWindow.reduce((p, x) => (x.ms > p.ms ? x : p)); console.log(`  looks worn in the window: ${inWindow.length}, without a kit ${inWindow.filter((x) => !x.kit).length}; the longest ${w.ms} ms (${w.kit ? 'kit' : 'no kit'}, ${w.cells} cells)`) }
    else console.log('  looks worn in the window: none (every look was worn before it opened)')
    if (k) console.log(`  kits: asked ahead ${k.asked}, made ${k.made}, kept ${k.kept} (${mb(k.keptBytes)} MB with their cells), the largest ${mb(k.mostBytes)} MB; parts in reach at most ${k.inReach}; slowest asked ahead ${k.slowestMs} ms; parts of cars woken: kit kept ${k.woke?.kept}, being made ${k.woke?.owed}, dropped ${k.woke?.dropped}, never asked ${k.woke?.unasked}; drawn as their own cells waiting for their look: ${k.coarseFrames} frames over ${k.coarseCars} cars`)
  }
  // Skinned people as the window ended (#1066): how many were drawn, how many cast their bodies into the sun's map.
  if (got.characters) console.log(`  skinned people at the end of the window: ${got.characters.drawn} drawn (${got.characters.triangles} triangles), ${got.characters.shadowCasters ?? '?'} casting their bodies into the dynamic sun shadows (${got.characters.dynamicShadows ? 'on' : 'off'}${got.characters.dynamicShadowsMs ? `, that pass ${got.characters.dynamicShadowsMs.toFixed(2)} ms on the GPU's clock` : ''})`)
  if (got.told) console.log(`  the recorder's own summary of the whole session: median ${got.told.fpsP50} fps, slow frames ${got.told.fpsP95} fps, ${got.told.stalls} stalls, worst ${got.told.worstGapMs} ms, anomalies ${JSON.stringify(got.told.anomaliesByKind ?? {})}`)
  const census = has('census') ? summarizeCensus(await page.evaluate(() => globalThis.__census ?? null), got.gaps.length) : null
  if (census) console.log(sayCensus(census))
  let attribution = null
  if (traced) {
    const budgetMs = 1000 / judgedTargetFps
    attribution = attribute({ profile: traced.profile, marks: traced.marks, ticks: got.ticks, budgetMs })
    console.log(`\n${sayTrace(attribution, { budgetMs })}`)
    mkdirSync(traceDir, { recursive: true })
    writeFileSync(join(traceDir, 'play.cpuprofile'), JSON.stringify(traced.profile))
    writeFileSync(join(traceDir, 'frames.json'), JSON.stringify({ laps: LAPS, ticks: got.ticks, lapRows: got.laps, marks: traced.marks }))
    console.log(`  kept ${join(traceDir, 'play.cpuprofile')} (DevTools, Performance, Load profile) and frames.json`)
  }
  let ablation = null
  if (ablating) {
    // In one page, one after another: the scene as it stands (again between every four parts, since the scene and
    // the GPU drift), then without a part. The governor is held where it stood so only the part changes.
    // Re-fire during attribution. The judged window ends several seconds after
    // the final blast, by which point most short-lived effects have cleared.
    if (shots) await page.evaluate(startDemolition, shots)
    ablation = await page.evaluate(async ({ names, scales, burst }) => {
      const e = globalThis.engine, raf = () => new Promise((r) => requestAnimationFrame(r))
      const read = async (settleMs = 500, ms = 2200) => {
        const until = performance.now() + settleMs
        while (performance.now() < until) await raf()
        if (burst && e.burst) {
          // Frames drawn back to back with no refresh waited for (`engine.burst`): a short burst and a long one, and
          // the frame's time is the slope between them, twice over. Not snapped to refreshes, and not floored at one.
          let sum = 0
          for (let k = 0; k < 2; k++) { const a = await e.burst(6), b = await e.burst(30); sum += (b.ms * 30 - a.ms * 6) / 24; cpu = b.cpuMs }
          return sum / 2
        }
        const t0 = await raf(); let n = 0, last = t0
        while (last - t0 < ms) { last = await raf(); n++ }
        return (last - t0) / n
      }
      let cpu = 0
      const scaleWas = e.scale, r2 = (n) => Math.round(n * 100) / 100
      e.scale = scaleWas // pinned: the governor stops driving it
      // (A burst's frames come sooner than a refresh: the frame-rate lock would let them go by undrawn.)
      const rateWas = e.perf?.rate, bursting = Boolean(burst && e.burst)
      if (bursting && e.perf) e.perf.rate = 0
      const parts = [], bases = []
      let base = await read(800)
      bases.push(base)
      for (let i = 0; i < names.length; i++) {
        // (By refreshes: the scene as it stands again between every four parts. By bursts, which are short: before and
        // after every part, and the part is set against the mean of the two, so the scene's own drift cancels.)
        if (!bursting && i && i % 4 === 0) { base = await read(); bases.push(base) }
        e.off.add(names[i])
        const without = await read()
        e.off.delete(names[i])
        if (bursting) { const after = await read(); bases.push(after); parts.push({ part: names[i], ms: r2(without), saves: r2((base + after) / 2 - without), cpuMs: r2(cpu) }); base = after }
        else parts.push({ part: names[i], ms: r2(without), saves: r2(base - without), cpuMs: r2(cpu) })
      }
      const atScale = []
      for (const s of scales) { e.scale = s; atScale.push({ scale: s, ms: r2(await read(700)) }) }
      e.scale = scaleWas
      if (burst && e.burst && e.perf && rateWas !== undefined) e.perf.rate = rateWas
      return { scale: scaleWas, baseMs: bases.map(r2), parts, atScale, gpuClockMs: r2(e.gpuMs ?? 0), burst: Boolean(burst && e.burst), cpuMs: r2(cpu) }
    }, { names: ablateNames, scales: has('no-scales') ? [] : SCALES, burst: has('burst') })
    if (shots) ablation.demolition = await page.evaluate(() => globalThis.__stopDemolition())
    const b = ablation.baseMs
    // A probe that breaks drawing must say so: what the GPU refused while parts were left out.
    const refused = (await page.evaluate(() => globalThis.__play.gpuErrors)).slice(got.gpuErrors?.length ?? 0)
    ablation.gpuErrors = refused
    if (refused.length) console.log(`\n  the GPU refused commands while parts were left out (${refused.length}): ${refused[0]}`)
    console.log(`\nablation at scale ${ablation.scale} (${ablation.burst ? `a frame's time drawn back to back, ms, of which ${ablation.cpuMs} is the page's thread` : 'the time between frames, ms'}; the page's GPU clock says ${ablation.gpuClockMs}): as it stands ${Math.min(...b)} to ${Math.max(...b)} over ${b.length} readings`)
    // (By bursts each part has its own two baselines: the spread that matters is between neighbours, not over the minutes.)
    const noise = ablation.burst ? Math.max(...b.slice(1).map((x, i) => Math.abs(x - b[i]))) : Math.max(...b) - Math.min(...b)
    for (const x of [...ablation.parts].sort((p, q) => q.saves - p.saves)) console.log(`  ${String(x.saves).padStart(7)} ms saved without ${x.part.padEnd(14)} (${x.ms})${Math.abs(x.saves) <= noise ? '  within the readings\' spread' : ''}`)
    console.log(`  by render scale: ${ablation.atScale.map((x) => `${x.scale}: ${x.ms}`).join(' · ')}`)
  }
  const out = { demolition: got.demolition, profile: profileName, prefs, limit: limit || null, off: holdOff.length ? holdOff : null, offToggleMs: Number(arg('off-toggle', '0')) || null, stand, destruction: impact, seconds, seed, site: url || site.commit, device, effective: got.resolution?.effective, coreProfile: core?.profile ?? null, staleDistWarning, summary, ...faultRecord(verdict, { gpuErrors: got.gpuErrors, outsideWindow }), pipelines: got.pipelines, memory, huskLoad, huskLoadedBeforeDrive: loadedInSetup, huskCalls: got.husk ? got.slowCalls.filter((c) => /husk/.test(c.on)) : null, pace, laps: lapRows, calls, traced: tracing, attribution, census, ablation, governor: got.governor, tiered: got.tiered, recorder: got.told, recorderStalls: got.recorderStalls, gpuPassMs: got.gpuPassMs, arrivals: got.arrivals, chase, screen: onScreen ? { ...onScreen, probe: refresh, keys } : null, route: route ? { name: routeName, ...route, setup: routeSetup } : null, recorded: recordTo || null, contended, pageErrors, samples: got.samples, stalls: got.stalls.slice(0, 10) }
  const json = arg('json', '')
  if (json) { mkdirSync(dirname(resolve(json)), { recursive: true }); writeFileSync(resolve(json), JSON.stringify(out, null, 1)) }
  // What the governor was fed frame by frame, and the window's gaps, beside it: test/res-governor.mjs replays a feed
  // through the governor in Node (`--replay <file>`), so a machine's play is tried against a change without its GPU.
  if (json && feed) writeFileSync(resolve(json).replace(/\.json$/, '') + '.feed.json', JSON.stringify({ site: out.site, profile: profileName, prefs, device, range: got.governor?.range ?? null, fields: feed.fields, rows: feed.rows, gaps: got.gaps.map((g) => Math.round(g * 100) / 100) }))
  const framesKept = writeFrameSeries(framesOut, got, LAPS)
  if (framesKept) console.log(`kept ${framesKept}`)
  if (verdict.void) {
    console.error(`\nVOID: ${verdict.void}`)
    code = 2
  } else if (got.gpuErrors?.length) {
    console.error(`\nFAILED: nothing was judged\n  the GPU refused the page's commands ${got.gpuErrors.length} time(s), so its frames are not the game's: ${got.gpuErrors[0]}`)
    code = 3
  } else if (outsideWindow) {
    console.error(`\nFAILED: nothing was judged\n  ${outsideWindow}`)
    code = 3
  } else if (pageErrors.length) {
    console.error(`\nFAILED\n  page errors: ${pageErrors.join(' | ')}`)
    code = 1
  } else if (huskLoad && !huskLoad.ok && !loadedInSetup) {
    console.error(`\nFAILED: the mesh car's load (${huskLoad.failures.map((x) => x.rule).join(', ')})`)
    code = 1
  } else if (!verdict.ok) {
    console.error(`\nFAILED: not smooth (${verdict.failures.map((x) => x.rule).join(', ')})`)
    code = 1
  } else {
    console.log('\nplay-gate: ok')
    code = 0
  }
  }
  try {
    // Allow five minutes for boot, then exploration, setup, trace export and optional ablation.
    const overheadMs = 600_000 + (ablating ? (ablateNames.length + SCALES.length) * 15_000 : 0)
    await guardRenderer(page, measure, seconds * 1000 + overheadMs)
  } catch (e) {
    // Not a verdict: the page crashed, failed to start or could not be driven (exit 3), told apart from "not smooth".
    const lastMemory = memSampler.last ? { ...memSampler.last } : null
    const pm = memSampler.stop()
    if (e?.code === 'renderer-crash' || e?.code === 'renderer-timeout') {
      const { code, event, elapsedMs, tail } = e
      console.error(JSON.stringify({ code, event, elapsedMs, tail, lastMemory, memoryPeak: pm }))
    }
    if (pm) console.error(`  memory HWM before failure: tree ${pm.totalRssMB} MB RSS (${pm.totalWithSwapMB} MB w/swap) · fixture(node) ${pm.fixtureNodeRssMB} · renderer ${pm.rendererWithSwapMB} · gpu ${pm.gpuWithSwapMB} · browser ${pm.browserRssMB}${pm.vramMB !== null ? ` · vram ${pm.vramMB} MB` : ''}`)
    console.error(`\nFAILED: nothing was judged\n  ${e?.stack ?? e}`)
    code = 3
  } finally {
    memSampler.stop()
    shooting?.stop()
    // The CLI exits explicitly. A wedged browser transport must not block that exit.
    let deadline
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise(resolve => { deadline = setTimeout(resolve, 3000) }),
    ])
    clearTimeout(deadline)
    screen?.stop()
    site.stop?.()
    giveQuiet?.()
    giveBack()
  }
  return code
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  // Let this module finish loading before the chase imports scenarios, which uses guardRenderer.
  main().then(code => process.exit(code), error => { console.error(error); process.exit(3) })
}
