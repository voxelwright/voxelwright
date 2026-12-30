// Perf Lab runs on this checkout. Keep Playwright, Vulkan and the replay core out of Studio's startup path.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const text = { type: 'string', minLength: 1 }
const choice = (...values) => ({ type: 'string', enum: values })
const count = { type: 'integer', minimum: 1 }
const tool = (name, description, properties, required = ['action']) => ({
  name: 'game_perf_' + name, description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
})

export const perfTools = [
  tool('isa', 'Inspect Vulkan shader statistics. Supply exactly one WGSL path, vxshader path, engine pass, or diff pair of WGSL paths (before, after).', {
    wgsl: text, vxshader: text, pass: choice('marchVis', 'marchShade', 'taa', 'puffs', 'all'),
    diff: { type: 'array', items: text, minItems: 2, maxItems: 2 },
    stage: choice('compute', 'fragment', 'vertex'), entryPoint: text, pipeline: text,
  }, []),
  tool('frame_bench', 'List frozen frame passes, bench a pass against a WGSL file or JSON patch, or ablate with a preset or JSON matrix. Uses the GPU turn queue.', {
    action: choice('list', 'bench', 'ablate'), pass: { ...text, description: 'Required for bench and ablate. Use a pass label or prefix* from list.' },
    view: choice('clay-calm', 'clay-wide', 'tower'), size: { ...text, description: 'Width x height, e.g. 1280x720' },
    scale: { type: 'number', exclusiveMinimum: 0, maximum: 1 }, iters: { type: 'integer', minimum: 2, multipleOf: 2, description: 'Even ABBA pair count, default 32.' },
    wgsl: text, patch: text, matrix: text, preset: choice('vis-lobes', 'shade-flags'), dist: text,
  }),
  tool('autopsy', 'Explain late frames in a trace directory or capture JSON. Uses this checkout’s core.symbols.json by default. Set symbols to false to keep numeric Wasm frames.', {
    input: text, profile: text, capture: text, symbols: { anyOf: [text, { const: false, type: 'boolean' }] }, wasm: text,
    thresholdMs: { type: 'number', minimum: 0.1 }, top: count, onTimeFrames: count, controlWindow: { ...count, minimum: 2 },
  }, ['input']),
  tool('mem_ledger', 'Analyze a saved timeline JSON or run a live allocation capture. Returns peak attribution and budget verdicts. Supply out to save a capture directory.', {
    action: choice('analyze', 'run'), timeline: text, profile: choice('desktop', 'phone'), route: choice('clay', 'tower', 'shops'),
    seconds: { type: 'number', minimum: 1 }, recovery: { type: 'number', minimum: 0 }, out: text,
  }),
  tool('tape', 'Bench or verify a mover tape against wasm (default engine/page/core.wasm), or diff two binaries with base and cand. Pass the tape stem or .vwtape.json path.', {
    action: choice('bench', 'verify', 'diff'), tape: text, wasm: text, base: text, cand: text, reps: count, warmup: { type: 'integer', minimum: 0 },
  }, ['action', 'tape']),
  tool('ab', 'List paired benchmark presets, judge a saved matched.json, or plan a dry run with preset, base and cand (SF directories or URLs). No captures are launched.', {
    action: choice('presets', 'judge', 'plan'), matched: text, preset: text, base: text, cand: text, metric: text, pairs: count, maxAttempts: count,
  }),
]

// The bridge and direct JSON-RPC clients can bypass client-side schema validation.
function validate(name, args) {
  const schema = perfTools.find(t => t.name === name)?.inputSchema
  if (!schema) throw Error('Unknown Perf Lab tool ' + name)
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected an arguments object')
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw Error(name + ' requires ' + key)
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw Error(name + ' has no argument ' + key)
    const spec = schema.properties[key]
    if (spec.enum && !spec.enum.includes(value)) throw Error(key + ' must be one of ' + spec.enum.join(', '))
    if (key === 'symbols' && value === false) continue
    if (spec.type === 'array') {
      if (!Array.isArray(value) || value.length !== 2 || !value.every(s => typeof s === 'string' && s.trim())) throw Error('diff needs two WGSL paths')
    } else if (spec.type === 'number' || spec.type === 'integer') {
      if (!Number.isFinite(value) || (spec.type === 'integer' && !Number.isSafeInteger(value)) ||
          value < spec.minimum || value <= spec.exclusiveMinimum || value > spec.maximum) throw Error('Invalid ' + key + ' value: ' + value)
      if (spec.multipleOf && value % spec.multipleOf) throw Error(key + ' must be a multiple of ' + spec.multipleOf)
    } else if (typeof value !== 'string' || !value.trim()) throw Error(key + ' must be a nonempty string')
  }
}

// The kit owns a process-wide GPU lease and logs waits on stdout. Isolate it and CPU-heavy replays
// from the bridge and its JSON-RPC stream. Only the requested provider loads in the child.
export async function callPerf(name, args) {
  validate(name, args)
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), name, JSON.stringify(args)],
      { timeout: 660_000, maxBuffer: 32 * 1024 * 1024 })
    return JSON.parse(stdout)
  } catch (err) {
    const interrupted = err.killed || err.signal || err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const stderr = err.stderr?.trim()
    if (!interrupted) throw Error(stderr || err.message)
    const reason = err.signal ? `${err.signal} ${err.message}` : err.message
    throw Error(stderr && !reason.includes(stderr) ? reason + '\n' + stderr : reason)
  }
}

const pageFile = file => fileURLToPath(new URL('../page/' + file, import.meta.url))
const flags = options => Object.entries(options).map(([key, value]) => '--' + key + '=' + value)

// The A/B CLI prints its JSON report synchronously. Forward unrelated messages to stderr
// and restore logging even when argument or capture validation throws.
function abReport(main, argv) {
  const log = console.log
  let report
  console.log = (...values) => {
    const [message] = values
    if (values.length !== 1 || typeof message !== 'string') return log(...values)
    let parsed
    try { parsed = JSON.parse(message) } catch { return log(message) }
    if (parsed?.dryRun || parsed?.verdict) report = parsed
    else log(message)
  }
  try { main(argv) } finally { console.log = log }
  if (!report) throw Error('A/B command produced no JSON report')
  return report
}

async function run(name, args) {
  const { action, ...options } = args
  switch (name) {
    case 'game_perf_isa': {
      const { wgsl, vxshader, pass, diff, ...opts } = args
      if ([wgsl, vxshader, pass, diff].filter(Boolean).length !== 1) throw Error('Provide exactly one of wgsl, vxshader, pass or diff')
      const isa = await import('../perf/shader-isa.mjs')
      if (pass) return isa.inspectEnginePass(pass, opts)
      if (vxshader) return isa.inspectVxShader(vxshader, opts)
      const inspect = path => isa.inspectWgsl(path, { ...opts, isFile: true })
      return diff ? isa.diffIsa(inspect(diff[0]), inspect(diff[1])) : inspect(wgsl)
    }
    case 'game_perf_frame_bench': {
      // The CLI also accepts executable modules. Only JSON edits travel through MCP.
      for (const path of [args.patch, args.matrix]) if (path && !path.endsWith('.json')) throw Error('Use a .json patch or matrix')
      const { main } = await import('../perf/frame-lab.mjs')
      return JSON.parse(await main([action, '--json', ...flags(options)]))
    }
    case 'game_perf_autopsy': {
      const { runAutopsy } = await import('../perf/autopsy.mjs')
      const local = pageFile('core.symbols.json')
      const symbols = args.symbols ?? (existsSync(local) ? local : null)
      if (args.wasm && !symbols) throw Error('Provide symbols to verify against wasm')
      try { return runAutopsy({ ...args, symbols }) } catch (err) {
        const symbolError = err.message.includes(local) || /--symbols|names were verified/.test(err.message)
        if (args.symbols === undefined && symbols === local && symbolError) {
          throw Error(err.message + ' (pass symbols: false to keep numeric Wasm frames)')
        }
        throw err
      }
    }
    case 'game_perf_mem_ledger': {
      const { analyzeTimeline, runLedgerCapture } = await import('../perf/mem-ledger.mjs')
      if (action === 'analyze') {
        const extra = Object.keys(options).filter(key => key !== 'timeline')
        if (extra.length) throw Error('analyze does not accept ' + extra.join(', '))
        if (!args.timeline) throw Error('analyze requires a timeline JSON path')
        return analyzeTimeline(JSON.parse(readFileSync(args.timeline, 'utf8')))
      }
      if (args.timeline) throw Error('Use analyze with a saved timeline')
      const { analysis, errors, consoleErrors, cdpErrors } = await runLedgerCapture(options)
      return { analysis, errors, consoleErrors, cdpErrors }
    }
    case 'game_perf_tape': {
      const { tape, wasm, base, cand, reps, warmup } = args
      if (action === 'diff' ? !base || !cand || wasm : base || cand) throw Error('Use base and cand for diff, wasm for bench or verify')
      const { readTape, runTape } = await import('../perf/tape-lib.mjs')
      const target = action === 'diff' ? { compare: [base, cand] } : { wasm: wasm ?? pageFile('core.wasm') }
      return runTape(await readTape(tape), { ...target, reps, warmup: warmup ?? (action === 'verify' ? 0 : 1) })
    }
    case 'game_perf_ab': {
      if (action === 'presets') {
        const extra = Object.keys(options)
        if (extra.length) throw Error('presets does not accept ' + extra.join(', '))
        const { PRESETS } = await import('../perf/ab-lib.mjs')
        return { presets: Object.values(PRESETS) }
      }
      // Reuse the CLI's capture reloading and preset checks. All three verdicts are valid reports.
      const { main } = await import('../perf/ab.mjs')
      const { matched, maxAttempts, ...rest } = options
      if (action === 'judge' && !matched) throw Error('judge requires a matched.json path in matched')
      if (action === 'plan' && matched) throw Error('Use judge with matched')
      if (maxAttempts) rest['max-attempts'] = maxAttempts
      const command = action === 'judge' ? ['judge', resolve(matched)] : ['run', '--dry-run']
      return abReport(main, [...command, '--json', ...flags(rest)])
    }
    default: throw Error('Unknown Perf Lab tool ' + name)
  }
}

if (import.meta.main) {
  const [, , name, json] = process.argv
  console.log = console.error
  try {
    const result = await run(name, JSON.parse(json))
    process.stdout.write(JSON.stringify(result))
  } catch (err) { console.error(err.message); process.exitCode = 1 }
}
