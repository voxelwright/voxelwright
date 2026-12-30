// node engine/perf/tape.mjs --help
// node engine/perf/tape.mjs verify <tape> --wasm <core.wasm> [--quiet|-q]
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { coreBuildOf } from '../page/core-meta.ts'
import { readTape, recorderInitScript, runTape, writeTape } from './tape-lib.mjs'

const usage = `node engine/perf/tape.mjs <command> [--json] [--quiet|-q]
  record --out <stem> [--route clay|columbus] [--demolition drive] [--seconds 30] [--dist <dir>] [--audio-base a.json]
  bench <tape> --wasm <core.wasm> [--reps 1] [--warmup 1]
  bench <tape> --compare <base.wasm> <cand.wasm> [--reps 2] [--warmup 1]
  diff <tape> --base <base.wasm> --cand <cand.wasm> [--reps 2] [--warmup 1]
  verify <tape> --wasm <core.wasm> [--reps 1] [--warmup 0]
  verify/diff also accept [--audio-base a.json] --audio-cand b.json
    [--max-audio-shift-ms 10] [--max-audio-p99-ms 10]
Audio files are arrays of {id,kind,scheduledMs,travelMs,pos:[x,y,z]} on one simulation clock.
Onset is scheduledMs + travelMs. Added or dropped events fail verification.
Omit --audio-base to compare against the tape's track. Tape paths accept a stem or either file.`

const audioFile = async path => path ? JSON.parse(await readFile(path, 'utf8')) : undefined
const mover = /\/mover\.(?:js|ts)(?:\?.*)?$/

async function collect(worker) {
  const { calls, written } = JSON.parse(await worker.evaluate(async () => {
    const tape = globalThis.__vwTape
    const metadata = await tape.finish()
    tape.payload = new Blob(tape.chunks)
    tape.chunks.length = 0
    return JSON.stringify(metadata)
  }))
  const bytes = Buffer.alloc(written)
  for (let offset = 0; offset < written;) {
    const encoded = await worker.evaluate(async offset => {
      const slice = globalThis.__vwTape.payload.slice(offset, offset + 1024 * 1024)
      return (await slice.bytes()).toBase64()
    }, offset)
    const chunk = Buffer.from(encoded, 'base64')
    if (!chunk.length) throw Error('truncated worker upload')
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return { calls, bytes }
}

async function record(opts) {
  const { here, turn, launchChrome } = await import('../test/kit.mjs')
  const { overlay } = await import('../test/sf-overlay.mjs')
  const { ROUTES, driveRoute, routeQuery, setupRoute } = await import('../test/play-route.mjs')
  const { buildPlayGateUrl } = await import('../test/play-verdict.mjs')
  const { bootFailure } = await import('../test/play-census.mjs')
  const { startDemolition } = await import('../test/demolition-sites.mjs')
  const name = opts.route ?? 'clay', seconds = Number(opts.seconds ?? 30)
  if (!opts.out || !Object.hasOwn(ROUTES, name) || (opts.demolition && opts.demolition !== 'drive') ||
      !(Number.isFinite(seconds) && seconds > 0)) throw Error(usage)
  const audio = await audioFile(opts['audio-base'])
  const wasm = await readFile(resolve(here, 'page/core.wasm'))
  const coreBuild = await coreBuildOf(wasm)
  const giveBack = await turn()
  let site, browser
  try {
    site = await overlay(resolve(opts.dist ?? process.env.ENGINE_SF_DIST ?? resolve(here, 'dist-sf')), here)
    browser = await launchChrome()
    const page = await browser.newPage({ bypassCSP: true })
    page.on('pageerror', e => console.error('City error', e.message.slice(0, 300)))
    // Pin the actual bytes used by this run, even during a concurrent rebuild.
    await page.route(/\/page\/core\.wasm(?:\?.*)?$/, route => route.fulfill({ body: wasm, contentType: 'application/wasm' }))
    await page.route(mover, async route => {
      const response = await route.fetch()
      await route.fulfill({ response, body: recorderInitScript() + await response.text() })
    })
    const route = ROUTES[name], weather = { hour: 18, rain: 0 }
    const url = buildPlayGateUrl(site.url + '/sf/index.html', { query: routeQuery(route, weather) })
    await page.goto(url.href)
    await page.waitForFunction(() => document.documentElement.dataset.failed === '1' ||
      (globalThis.engine?.seen?.whole > 0 && engine.pipelines?.loaderDismissed !== false && (engine.explore || engine.me?.feet)),
    null, { timeout: 90_000 })
    const failure = await page.evaluate(bootFailure)
    if (failure !== null) throw Error('city failed to start: ' + failure)
    if (await page.evaluate(() => Boolean(engine.explore))) {
      await page.evaluate(() => void engine.explore.go())
      await page.waitForFunction(() => engine.explore.state === 'in' && engine.me.feet, null, { timeout: 90_000 })
    }
    const worker = page.workers().find(w => mover.test(w.url()))
    if (!worker || !await worker.evaluate(() => Boolean(globalThis.__vwTape))) throw Error('missing instrumented mover worker')
    if (!await page.evaluate(() => engine.carSummon?.models?.length)) throw Error('no drivable cars in this build, pass --dist <current SF build>')
    const { car } = await setupRoute(page, route, weather)
    if (opts.demolition) await page.evaluate(startDemolition, null)
    const drive = await driveRoute(page, route, { seconds })
    if (drive.error) throw Error(drive.error)
    const fired = await page.evaluate(() => globalThis.__stopDemolition?.().fired)
    const tape = await collect(worker)
    const blasts = tape.calls.filter(call => call.name === 'bodies_blast').length
    if (opts.demolition && !blasts) throw Error('no mover blasts recorded')
    const scene = { route: name, model: car.model, demolition: opts.demolition, fired, blasts, reachedM: drive.reachedM }
    const stem = await writeTape(opts.out, { ...tape, coreBuild, scene, audio })
    const hashes = tape.calls.reduce((n, call) => n + (call.outputChecks?.length ?? 0), 0)
    return { ok: true, stem, coreBuild, scene, calls: tape.calls.length, hashes, bytes: tape.bytes.length }
  } finally {
    try { await browser?.close() } finally {
      try { giveBack() } finally { await site?.stop() }
    }
  }
}

function print(result) {
  if (result.stem) return console.log(`Recorded ${result.calls} calls, ${result.bytes} upload bytes in ${result.stem}.{json,bin}`)
  for (const key of ['wasm', 'base', 'cand']) {
    const side = result[key]
    if (!side) continue
    console.log(`${key} ${side.build.sha256}  ${side.calls.count} calls, ${side.mismatches} mismatches, ${side.peakMiB} MiB peak, ${side.totalCpuMs.toFixed(3)} CPU ms`)
    const first = side.firstDivergence
    if (first) console.log(`first divergence at call #${first.index} ${first.name}, ${first.field} expected ${first.expected}, got ${first.actual}`)
    console.log('Calls over each limit (ms)', side.overMs)
    console.table(side.perExport)
  }
  if (result.paired) console.log('Paired candidate minus base (Wasm ms)', result.paired)
  if (result.audio) console.log('Audio', result.audio)
  else console.log('Audio not compared (no candidate track)')
  console.log(result.ok ? 'PASS' : 'FAIL')
}

function fmtSignedMs(ms) {
  const rounded = Math.abs(ms) < 0.005 ? 0 : ms
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(2)}`
}

function printQuiet(command, result) {
  if (result.stem) {
    return console.log(`tape record: ${result.calls} calls, ${result.hashes ?? 0} hashes -> ${result.stem}.{json,bin}`)
  }
  if (!result.ok) return print(result)
  const audioNote = result.audio ? `, audio ${result.audio.matched} matched` : ''
  if (result.paired) {
    const calls = result.cand.runs[0]?.calls ?? result.cand.calls.count
    const hashes = result.cand.runs[0]?.checks ?? 0
    const reps = result.reps ?? result.cand.runs.length
    const repNote = reps > 1 ? ` x${reps} reps` : ''
    return console.log(`tape ${command}: PASS (${calls} calls, ${hashes} hashes${repNote}, paired delta mean=${fmtSignedMs(result.paired.delta.meanMs)} ms, ${result.paired.faster}/${result.paired.deltaMs.length} faster${audioNote})`)
  }
  const side = result.wasm
  const calls = side.runs[0]?.calls ?? side.calls.count
  const hashes = side.runs[0]?.checks ?? 0
  const reps = result.reps ?? side.runs.length
  const repNote = reps > 1 ? ` x${reps} reps` : ''
  return console.log(`tape ${command}: PASS (${calls} calls, ${hashes} hashes${repNote}, ${side.totalCpuMs.toFixed(1)} ms${audioNote})`)
}

async function main() {
  const args = process.argv.slice(2)
  const audio = ['audio-base', 'audio-cand', 'max-audio-shift-ms', 'max-audio-p99-ms']
  const strings = {
    record: ['out', 'route', 'demolition', 'seconds', 'dist', 'audio-base'],
    bench: ['wasm', 'compare', 'reps', 'warmup'],
    verify: ['wasm', 'reps', 'warmup', ...audio],
    diff: ['base', 'cand', 'compare', 'reps', 'warmup', ...audio],
  }[args.find(arg => !arg.startsWith('-'))] ?? []
  const { values: opts, positionals } = parseArgs({ args, allowPositionals: true, options: {
    ...Object.fromEntries(strings.map(key => [key, { type: 'string' }])),
    json: { type: 'boolean' }, quiet: { type: 'boolean', short: 'q' }, help: { type: 'boolean', short: 'h' },
  } })
  if (opts.help) return console.log(usage)
  for (const key of strings) {
    if (key in opts && !opts[key].trim()) throw Error('empty value for --' + key)
  }
  const [command, path, second] = positionals
  if (command === 'record' && positionals.length === 1) {
    const result = await record(opts)
    return opts.json ? console.log(JSON.stringify(result)) : opts.quiet ? printQuiet(command, result) : print(result)
  }
  const compare = opts.compare ? [opts.compare, second] : command === 'diff' ? [opts.base, opts.cand] : undefined
  if (!['bench', 'verify', 'diff'].includes(command) || positionals.length !== (opts.compare ? 3 : 2) ||
      (opts.compare && (opts.base || opts.cand)) || (compare ? opts.wasm || !compare.every(Boolean) : !opts.wasm)) throw Error(usage)
  const tape = await readTape(path)
  const audioCand = await audioFile(opts['audio-cand'])
  if (audio.some(key => key in opts) && audioCand === undefined) throw Error('missing --audio-cand')
  if (audioCand !== undefined && !opts['audio-base'] && !tape.audio) throw Error('no recorded audio, supply --audio-base')
  const result = await runTape(tape, {
    wasm: opts.wasm, compare, reps: opts.reps === undefined ? undefined : Number(opts.reps),
    warmup: Number(opts.warmup ?? (command === 'verify' ? 0 : 1)),
    audioCand, audioBase: await audioFile(opts['audio-base']),
    bounds: { maxShiftMs: Number(opts['max-audio-shift-ms'] ?? 10), maxP99Ms: Number(opts['max-audio-p99-ms'] ?? 10) },
  })
  if (opts.json) console.log(JSON.stringify(result))
  else if (opts.quiet) printQuiet(command, result)
  else print(result)
  if (!result.ok) process.exitCode = 1
}

main().catch(error => {
  if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, error: error.message }))
  else console.error(error.message)
  process.exitCode = 1
})
