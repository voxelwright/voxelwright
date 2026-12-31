// Why frames came late, from a kept run (#2862): what ran before each late frame that does not run before a smooth one.
//
//   node engine/perf/autopsy.mjs <traceDirOrCaptureJson> [--symbols <symbols.json|unstripped.wasm>]
//        [--dist <dir>] [--threshold-ms 25] [--top 15] [--json] [--inclusive] [--drill <pattern>] [--drill-only]
//        [--onsets] [--profile <file.cpuprofile>] [--capture <capture.json>] [--wasm <stripped.wasm>]
//        [--on-time-frames 4] [--control-window 40] [--frame-root <regular expression>] [--snippet-chars 240]
//
//   <traceDir>      the folder of `play-gate.mjs --trace <dir>`: `play.cpuprofile` and `frames.json`
//   <capture.json>  a file with `ticks` and `marks`, or `play-gate.mjs --json` output (its trace is looked for in
//                   `<name>.trace/` and beside it); the profile is `<name>.cpuprofile`, `play.cpuprofile` or `--profile`
//   --symbols       names for `wasm-function[N]` (wasm-symbols.mjs). Refused when they are not this build's
//   --wasm          the module that ran, to check the names against every function body as well as the profile
//   --dist          built SF folder (e.g. `dist-sf`) to attribute minified JS bundle culprits with source snippets
//   --snippet-chars how many characters of a bundle each --dist snippet shows, 40 to 2000: a quarter before the function's
//                   start and the rest after it. --drill searches the same text
//   --inclusive     also rank the whole run's functions by time, with what they called and alone (steady cost, not spikes)
//   --drill         also show the callers and direct children of the functions a pattern finds: a regular expression, any
//                   case, looked for in names, files and (with --dist) snippets. Repeatable; multiple --drill flags combine
//                   with |. The largest 5, or --top
//   --drill-only    print the drill and the warnings and leave out the rest (--json still holds the whole report)
//   --onsets        also print each compared late-frame onset (frame, atMs, gapMs, class, and onset-less-control ms deltas;
//                   worst --top in frame order when truncated; onFrame is weighted by stampPhase)
//
// The model, the columns and the classes are in autopsy-lib.mjs. As a library: `runAutopsy(options)` returns the report.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProfile, assertReport, autopsy, bundleScriptPath, drillProfile, resolveBundleSnippet, sayAutopsy, SNIPPET_CHARS_RANGE, summarizeProfile } from './autopsy-lib.mjs'
import { loadSymbols, readFlags, verifyAgainstProfile, verifySymbols, WASM_FRAME, withVerified } from './wasm-symbols.mjs'

export { assertReport, autopsy, drillProfile, resolveBundleSnippet, sayAutopsy, summarizeProfile }

const RECORD = 'Record one: node engine/test/play-gate.mjs ... --trace <dir> --json <capture.json>'

function readJson(path, what) {
  let text
  try { text = readFileSync(path, 'utf8') } catch (e) { throw new Error(`${what} ${path} cannot be read (${e.code ?? e.message})`) }
  let value
  try { value = JSON.parse(text) } catch (e) { throw new Error(`${what} ${path} is not JSON (${e.message}). Was the recording cut short?`) }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} ${path} should hold an object, not ${value === null ? 'null' : Array.isArray(value) ? 'a list' : `a ${typeof value}`}. ${RECORD}`)
  return value
}

/** Finds and reads a run: `{ profile, marks, ticks, gaps, gpuFrames, gpuSamples, budgetMs, files }`. */
export function loadCapture(input, { profile: profileGiven = null, capture: captureGiven = null } = {}) {
  if (!existsSync(input)) throw new Error(`${input} does not exist. ${RECORD}`)
  const stem = input.replace(/\.json$/, '')
  let framesFile, captureFile = captureGiven, profiles
  if (statSync(input).isDirectory()) {
    framesFile = join(input, 'frames.json')
    profiles = [join(input, 'play.cpuprofile')]
    if (!existsSync(framesFile)) throw new Error(`${input} has no frames.json, so it is not a trace folder. ${RECORD}`)
  } else {
    if (!input.endsWith('.json')) throw new Error(`${input} is neither a trace folder nor a capture .json. ${RECORD}`)
    framesFile = input
    profiles = [`${stem}.cpuprofile`, join(`${stem}.trace`, 'play.cpuprofile'), join(dirname(input), 'play.cpuprofile')]
  }
  const profileFile = profileGiven ?? profiles.find((p) => existsSync(p))
  if (!profileFile) throw new Error(`no .cpuprofile for ${input} (looked for ${profiles.join(', ')}). Pass --profile <file>. ${RECORD}`)
  let frames = readJson(framesFile, 'the capture')
  if (!Array.isArray(frames.ticks)) {
    // The gate's own report: its frames are kept with the profile.
    captureFile ??= framesFile
    framesFile = join(dirname(profileFile), 'frames.json')
    if (!existsSync(framesFile)) throw new Error(`${input} holds no frame \`ticks\`, and there is no frames.json beside ${profileFile}. ${RECORD}`)
    frames = readJson(framesFile, 'the frames file')
  }
  const capture = captureFile ? readJson(captureFile, 'the capture') : frames
  const targetFps = capture.device?.targetFps ?? capture.summary?.targetFps
  return {
    profile: readJson(profileFile, 'the profile'), marks: frames.marks, ticks: frames.ticks,
    gaps: frames.gaps ?? null, gpuFrames: frames.gpuFrames ?? null,
    gpuSamples: Array.isArray(capture.samples) ? capture.samples.map((s) => s?.passes).filter(Boolean) : null,
    budgetMs: frames.budgetMs ?? (targetFps > 0 ? 1000 / targetFps : null),
    files: { profile: profileFile, frames: framesFile, capture: captureFile ?? null },
  }
}

/** Reads the names and proves they are this profile's; throws when they are not. */
export function symbolsFor(profile, symbolsFile, wasmFile = null) {
  assertProfile(profile)
  const urls = [...new Set(profile.nodes.filter((n) => WASM_FRAME.test(n.callFrame.functionName)).map((n) => n.callFrame.url))]
  if (!urls.length) return { table: null, proof: null }
  if (urls.length > 1) throw new Error(`the profile holds ${urls.length} wasm modules (${urls.map((u) => basename(u)).join(', ')}) and --symbols names one: leave --symbols out`)
  let table = loadSymbols(symbolsFile)
  const redo = `Make the names from the build that ran: node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out <symbols.json> --verify <the shipped ${basename(urls[0])}>`
  if (wasmFile) {
    const v = verifySymbols(table, readFileSync(wasmFile))
    if (!v.ok) throw new Error(`${symbolsFile} does not name ${wasmFile}: ${v.why}. ${redo}`)
    table = withVerified(table, v, wasmFile)
  }
  const seen = verifyAgainstProfile(table, profile)
  if (!seen.ok) throw new Error(`${symbolsFile} does not name ${basename(urls[0])}: ${seen.why}. ${redo}`)
  const bodies = table.verified
  // The build puts the first of the module's hash in its name (`core-a0ca2341.wasm`): the module checked is the one that ran.
  const inName = /-([0-9a-f]{8,})\.wasm$/.exec(urls[0])?.[1]
  if (bodies && inName && !bodies.sha256.startsWith(inName)) throw new Error(`the names were verified against another module (sha256 ${bodies.sha256.slice(0, 8)}…) than the profile's ${basename(urls[0])}. ${redo}`)
  return { table, proof: { profiled: `${seen.matched} / ${seen.total}`, bodies: bodies ? `${bodies.matched} / ${bodies.total}` : null } }
}

export function runAutopsy({ input, symbols = null, wasm = null, dist = null, profile = null, capture = null, ...options }) {
  const run = loadCapture(input, { profile, capture })
  const { files, ...data } = run
  const named = symbols ? symbolsFor(run.profile, symbols, wasm) : { table: null, proof: null }
  const report = autopsy({ ...data, symbols: named.table, dist, options })
  report.files = dist ? { ...files, dist } : files
  report.symbols = named.proof ? { file: symbols, ...named.proof } : null
  if (dist) {
    if (!existsSync(dist) || !statSync(dist).isDirectory()) {
      report.warnings.push(`--dist ${dist} is not a directory: minified JS snippets were not resolved`)
    } else {
      const jsKeys = new Set([...report.byOwner, ...report.bySelf].filter((r) => r.kind === 'js' && r.fileLine).map((r) => `${r.name}\u0000${r.fileLine}`))
      const hasJsCulprit = report.diagnosis.culprits.some((c) => jsKeys.has(`${c.name}\u0000${c.fileLine}`) || (c.hotspot && jsKeys.has(`${c.hotspot.name}\u0000${c.hotspot.fileLine}`)))
      const hasSnippet = report.diagnosis.culprits.some((c) => Boolean(c.snippet || c.hotspot?.snippet))
      // The whole-run tables are looked up in the same folder: one snippet there shows that it is the right one.
      const wholeRun = [...(report.profileSummary?.topInclusive ?? []), ...(report.profileSummary?.topSelf ?? []), ...(report.drill?.targets ?? []).flatMap((t) => [t, ...t.callers, ...t.children])]
      const hasJs = hasJsCulprit || wholeRun.some((r) => r.kind === 'js' && r.fileLine)
      if (hasJs && !hasSnippet && !wholeRun.some((r) => r.snippet)) {
        report.warnings.push(`--dist ${dist} resolved 0 JS ${hasJsCulprit ? 'culprit ' : ''}snippets (pass the dist root containing assets/, not a subdirectory like assets/)`)
      }
    }
  } else if (run.profile.nodes.some(({ callFrame }) => bundleScriptPath(callFrame.url, callFrame.lineNumber)?.startsWith('assets/'))) {
    report.warnings.push('minified JS bundle frames found: pass --dist <dist-sf> for source snippets')
  }
  if (!symbols && run.profile.nodes.some((n) => WASM_FRAME.test(n.callFrame.functionName))) report.warnings.push('wasm functions are shown by number: pass --symbols <symbols.json|unstripped.wasm>')
  else if (named.proof && !named.proof.bodies) report.warnings.push('the names fit where the profile puts each function, but the function bodies were not compared: pass --wasm <stripped.wasm>, or extract the names with --verify')
  return assertReport(report)
}

const USAGE = 'usage: node engine/perf/autopsy.mjs <traceDirOrCaptureJson> [--symbols <symbols.json|unstripped.wasm>] [--dist <dir>] [--threshold-ms 25] [--top 15] [--json]\n       [--profile <file.cpuprofile>] [--capture <capture.json>] [--wasm <stripped.wasm>] [--on-time-frames 4] [--control-window 40] [--frame-root <regexp>]\n       [--inclusive] [--drill <name, file or snippet, a regexp> (repeatable; multiple combine with |)] [--drill-only] [--onsets] [--snippet-chars 240]'
const TEXT = { '--symbols': 'symbols', '--dist': 'dist', '--profile': 'profile', '--capture': 'capture', '--wasm': 'wasm', '--frame-root': 'frameRoot', '--drill': 'drill' }
const NUMBER = { '--threshold-ms': ['thresholdMs', 0.1], '--top': ['top', 1], '--on-time-frames': ['onTimeFrames', 1], '--control-window': ['controlWindow', 2], '--snippet-chars': ['snippetChars', ...SNIPPET_CHARS_RANGE] }
const ALL_TAKES = [...Object.keys(TEXT), ...Object.keys(NUMBER)]

export function parseArgs(argv) {
  const { files, flags, help } = readFlags(argv, { takes: ALL_TAKES, bare: ['--json', '--inclusive', '--drill-only', '--onsets'], usage: USAGE })
  if (help) return { help }
  const drillPatterns = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-')) continue
    const eq = a.indexOf('='), name = eq < 0 ? a : a.slice(0, eq)
    if (!ALL_TAKES.includes(name)) continue
    const value = eq < 0 ? argv[++i] : a.slice(eq + 1)
    if (name === '--drill') drillPatterns.push(value)
  }
  for (const pat of drillPatterns) {
    try { new RegExp(pat, 'i') } catch (e) {
      throw new Error(`--drill ${pat} is not a regular expression (${e.message}). Escape what should be read as it is, like \\( or \\$`)
    }
  }
  const out = { json: flags['--json'] ?? false, ...(flags['--inclusive'] ? { inclusive: true } : {}), ...(flags['--drill-only'] ? { drillOnly: true } : {}), ...(flags['--onsets'] ? { onsets: true } : {}) }
  for (const [flag, key] of Object.entries(TEXT)) if (flags[flag] !== undefined) out[key] = flags[flag]
  if (drillPatterns.length === 1) out.drill = drillPatterns[0]
  else if (drillPatterns.length > 1) out.drill = drillPatterns.map((p) => `(?:${p})`).join('|')
  for (const [flag, [key, least, most = Infinity]] of Object.entries(NUMBER)) {
    if (flags[flag] === undefined) continue
    const n = Number(flags[flag])
    if (!(n >= least && n <= most && n < Infinity) || (key !== 'thresholdMs' && !Number.isInteger(n))) throw new Error(`${flag} should be ${key === 'thresholdMs' ? 'a number' : 'a whole number'} ${most < Infinity ? `from ${least} to ${most}` : `of at least ${least}`}, not ${flags[flag]}`)
    out[key] = n
  }
  if (!files.length) throw new Error(USAGE)
  if (files.length > 1) throw new Error(`one run at a time, not ${files.join(' and ')}\n${USAGE}`)
  out.input = files[0]
  if (out.wasm && !out.symbols) throw new Error('--wasm checks the names of --symbols: pass both')
  if (out.drillOnly && !out.drill) throw new Error('--drill-only requires --drill <pattern>')
  return out
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { help, json, drillOnly, onsets, ...options } = parseArgs(process.argv.slice(2))
    const report = help ? null : runAutopsy(options)
    if (help) console.log(USAGE)
    else {
      for (const w of report.warnings) if (/^--(dist|drill) /.test(w)) console.error(`autopsy: warning: ${w}`)
      if (json) console.log(JSON.stringify(report, null, 2))
      else {
        console.log(sayAutopsy(report, { drillOnly, onsets }))
        if (report.symbols) console.log(`\nnames: ${report.symbols.profiled} profiled wasm functions fit${report.symbols.bodies ? `, ${report.symbols.bodies} bodies match the shipped module` : ''}`)
      }
    }
  } catch (e) { console.error(`autopsy: ${e.message}`); process.exitCode = 1 }
}
