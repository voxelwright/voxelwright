// Perf Lab runs on this checkout. Keep Playwright, Vulkan and the replay core out of Studio's startup path.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

/** One argument in a tool's JSON schema, as far as `validate` reads it. */
export interface ArgumentSpec {
  type?: string
  description?: string
  enum?: readonly unknown[]
  const?: boolean
  anyOf?: readonly ArgumentSpec[]
  items?: ArgumentSpec
  minLength?: number
  minItems?: number
  maxItems?: number
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
  multipleOf?: number
}

/** One Perf Lab tool, as MCP lists it. */
export interface PerfTool {
  name: string
  description: string
  inputSchema: { type: string; properties: Record<string, ArgumentSpec>; required: string[]; additionalProperties: boolean }
}

/** What a failed child process is rejected with. */
type ChildFailure = import('node:child_process').ExecFileException & { stderr?: string }

const text = { type: 'string', minLength: 1 }
const choice = (...values: string[]) => ({ type: 'string', enum: values })
const count = { type: 'integer', minimum: 1 }
// ENGINE_PASSES of perf/shader-isa.mjs, which stays out of Studio's startup path. perf/mcp-perf.test.mjs holds the two equal.
const enginePasses = ['marchVis', 'marchShade', 'taa', 'puffs', 'marchRefl', 'far', 'gi', 'gtao', 'froxelFog', 'glow', 'pagedCascadeMips']
const enginePass = { ...choice('all', ...enginePasses), description: 'all is marchVis, marchShade, taa and puffs. Ask for the others by name.' }
const worktreePath = { type: 'string', minLength: 1, description: 'Optional worktree root path (defaults to MCP server checkout). Relative paths in arguments resolve inside this directory.' }
const tool = (name: string, description: string, properties: Record<string, ArgumentSpec>, required = ['action']): PerfTool => ({
  name: 'game_perf_' + name, description,
  inputSchema: { type: 'object', properties: { ...properties, worktreePath }, required, additionalProperties: false },
})

export const perfTools = [
  tool('isa', 'Inspect Vulkan shader statistics. Supply exactly one WGSL path, vxshader path, engine pass, or diff pair of WGSL paths (before, after).', {
    wgsl: text, vxshader: text, pass: enginePass,
    diff: { type: 'array', items: text, minItems: 2, maxItems: 2 },
    stage: choice('compute', 'fragment', 'vertex'), entryPoint: text, pipeline: text,
  }, []),
  tool('frame_bench', 'List frozen frame passes, bench a pass against a WGSL file or JSON patch, or ablate with a preset or JSON matrix. Uses the GPU turn queue.', {
    action: choice('list', 'bench', 'ablate'), pass: { ...text, description: 'Required for bench and ablate. Use a pass label or prefix* from list.' },
    view: choice('clay-calm', 'clay-wide', 'tower'), size: { ...text, description: 'Width x height override (defaults by view: 3384x1289 for clay-wide, 1920x1080 for clay-calm/tower)' },
    scale: { type: 'number', exclusiveMinimum: 0, maximum: 1 }, iters: { type: 'integer', minimum: 2, multipleOf: 2, description: 'Even ABBA pair count, default 32.' },
    wgsl: text, patch: text, matrix: text, preset: choice('vis-lobes', 'shade-flags'), dist: text,
  }),
  tool('autopsy', 'Explain late frames in a trace directory or capture JSON. Uses this checkout’s core.symbols.json by default. Set symbols to false to keep numeric Wasm frames.', {
    input: text, profile: text, capture: text, symbols: { anyOf: [text, { const: false, type: 'boolean' }] }, wasm: text,
    thresholdMs: { type: 'number', minimum: 0.1 }, top: count, onTimeFrames: count, controlWindow: { ...count, minimum: 2 },
  }, ['input']),
  tool('mem_ledger', 'Analyze a saved timeline JSON or run a live allocation capture. Returns peak attribution and budget verdicts. Supply out to save a capture directory.', {
    action: choice('analyze', 'run'), timeline: text, profile: choice('desktop', 'phone'), route: choice('clay', 'tower', 'shops'),
    seconds: { type: 'number', minimum: 1 }, recovery: { type: 'number', minimum: 0 }, rockets: { type: 'integer', minimum: 0 }, out: text,
  }),
  tool('tape', 'Bench or verify a mover tape against wasm (default engine/page/core.wasm), or diff two binaries with base and cand. Pass the tape stem or .vwtape.json path.', {
    action: choice('bench', 'verify', 'diff'), tape: text, wasm: text, base: text, cand: text, reps: count, warmup: { type: 'integer', minimum: 0 },
  }, ['action', 'tape']),
  tool('ab', 'List paired benchmark presets, judge a saved matched.json, or plan a dry run with preset, base and cand (SF directories or URLs). No captures are launched.', {
    action: choice('presets', 'judge', 'plan'), matched: text, preset: text, base: text, cand: text, metric: text, pairs: count, maxAttempts: count,
  }),
  tool('ceilings', 'Rank the Pareto ceilings across Perf Lab reports. fuse reads saved JSON reports: isa, frame, autopsy, mem, tape. scan runs the chosen sources first: isa true, frameVis, frameShade, autopsy trace, mem timeline, tape.', {
    action: choice('fuse', 'scan'),
    isa: { anyOf: [text, { type: 'boolean' }], description: 'fuse: saved ISA report path. scan: true to inspect the engine passes.' },
    isaPass: enginePass,
    frame: { type: 'array', items: text, minItems: 1, description: 'fuse only: saved frame ablation report paths.' },
    frameVis: { type: 'boolean' }, frameShade: { type: 'boolean' }, view: choice('clay-calm', 'clay-wide', 'tower'),
    size: { ...text, description: 'scan with frameVis/frameShade: viewport WxH override (defaults by view: 3384x1289 for clay-wide, 1920x1080 for clay-calm/tower)' },
    dist: { ...text, description: 'scan with frameVis/frameShade: built SF dist directory passed to frame-lab' },
    iters: { type: 'integer', minimum: 2, multipleOf: 2 }, autopsy: text, symbols: text, mem: text, tape: text,
    wasm: { ...text, description: 'scan with tape; default engine/page/core.wasm' },
    targets: { anyOf: [text, { type: 'object' }], description: 'Target overrides as an object, JSON text or a .json path.' }, out: text,
  }),
]

// The bridge and direct JSON-RPC clients can bypass client-side schema validation.
function validate(name: string, args: unknown, tools = perfTools) {
  const schema = tools.find(t => t.name === name)?.inputSchema
  if (!schema) throw Error('Unknown Perf Lab tool ' + name)
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected an arguments object')
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw Error(name + ' requires ' + key)
  for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
    if (!Object.hasOwn(schema.properties, key)) throw Error(name + ' has no argument ' + key)
    const spec = schema.properties[key]
    if (spec.enum && !spec.enum.includes(value)) throw Error(key + ' must be one of ' + spec.enum.join(', '))
    // The non-string branch of a union (symbols false, isa true, a targets object); strings are checked below.
    const other = spec.anyOf?.[1]
    if (other && value !== null && !Array.isArray(value) && typeof value === other.type && (!('const' in other) || value === other.const)) continue
    if (spec.type === 'array') {
      if (!Array.isArray(value) || value.length < spec.minItems! || value.length > (spec.maxItems ?? Infinity) || !value.every((s: unknown) => typeof s === 'string' && s.trim())) {
        throw Error(key === 'diff' ? 'diff needs two WGSL paths' : key + ' needs a list of nonempty paths')
      }
    } else if (spec.type === 'boolean') {
      if (typeof value !== 'boolean') throw Error(key + ' must be true or false')
    } else if (spec.type === 'number' || spec.type === 'integer') {
      // `value` is a number once it is finite. A bound the schema leaves out is undefined, and compares as false.
      if (!Number.isFinite(value) || (spec.type === 'integer' && !Number.isSafeInteger(value)) ||
          (value as number) < (spec.minimum as number) || (value as number) <= (spec.exclusiveMinimum as number) || (value as number) > (spec.maximum as number)) throw Error('Invalid ' + key + ' value: ' + (value as number))
      if (spec.multipleOf && (value as number) % spec.multipleOf) throw Error(key + ' must be a multiple of ' + spec.multipleOf)
    } else if (typeof value !== 'string' || !value.trim()) throw Error(key + ' must be a nonempty string')
  }
}

function resolveWorktreeRoot(wtPath: unknown) {
  if (wtPath === undefined) return null
  if (typeof wtPath !== 'string' || !wtPath.trim()) throw Error('worktreePath must be a nonempty string')
  const root = resolve(wtPath)
  let st: import('node:fs').Stats
  try { st = statSync(root) } catch {
    throw Error(`worktreePath "${wtPath}" does not exist (resolved: ${root}). Pass the root directory of a Voxelwright checkout containing engine/perf/cli.mjs.`)
  }
  if (!st.isDirectory()) {
    throw Error(`worktreePath "${wtPath}" is not a directory (resolved: ${root}). Pass the root directory of a Voxelwright checkout containing engine/perf/cli.mjs.`)
  }
  const cli = join(root, 'engine', 'perf', 'cli.mjs')
  if (!existsSync(cli)) {
    throw Error(`worktreePath "${wtPath}" is not a Voxelwright checkout (missing ${cli}). Pass the repo or worktree root directory.`)
  }
  return root
}

// The kit owns a process-wide GPU lease and logs waits on stdout. Isolate it and CPU-heavy replays
// from the bridge and its JSON-RPC stream. Only the requested provider loads in the child.
export async function callPerf(name: string, args: unknown): Promise<unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('Expected an arguments object')
  const wtRoot = resolveWorktreeRoot((args as Record<string, unknown>).worktreePath)
  if (!wtRoot) validate(name, args)
  // Pass the already-resolved absolute worktreePath so a relative path is never resolved twice inside cwd=wtRoot.
  const childArgs = wtRoot ? { ...args, worktreePath: wtRoot } : args
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), name, JSON.stringify(childArgs)],
      { timeout: 660_000, maxBuffer: 32 * 1024 * 1024, ...(wtRoot ? { cwd: wtRoot } : {}) })
    return JSON.parse(stdout)
  } catch (err) {
    const interrupted = (err as ChildFailure).killed || (err as ChildFailure).signal || (err as ChildFailure).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    const stderr = (err as ChildFailure).stderr?.trim()
    if (!interrupted) throw Error(stderr || (err as ChildFailure).message)
    const reason = (err as ChildFailure).signal ? `${(err as ChildFailure).signal} ${(err as ChildFailure).message}` : (err as ChildFailure).message
    throw Error(stderr && !reason.includes(stderr) ? reason + '\n' + stderr : reason)
  }
}

const flags = (options: Record<string, unknown>) => Object.entries(options).map(([key, value]) => '--' + key + '=' + value)

// The A/B CLI prints its JSON report synchronously. Forward unrelated messages to stderr
// and restore logging even when argument or capture validation throws.
function abReport(main: (arg0: string[]) => void, argv: string[]) {
  const log = console.log
  let report: unknown
  console.log = (...values) => {
    const [message] = values
    if (values.length !== 1 || typeof message !== 'string') return log(...values)
    let parsed: { dryRun?: unknown; verdict?: unknown } | null
    try { parsed = JSON.parse(message) } catch { return log(message) }
    if (parsed?.dryRun || parsed?.verdict) report = parsed
    else log(message)
  }
  try { main(argv) } finally { console.log = log }
  if (!report) throw Error('A/B command produced no JSON report')
  return report
}

async function run(name: string, args: Record<string, unknown>, engineRoot: string): Promise<unknown> {
  // `import()` takes a URL object, which its type does not say.
  const perfMod = (file: string) => import(pathToFileURL(join(engineRoot, 'perf', file)) as URL & string)
  const pageFile = (file: string) => join(engineRoot, 'page', file)
  const { action, ...options } = args
  switch (name) {
    case 'game_perf_isa': {
      const { wgsl, vxshader, pass, diff, ...opts } = args
      if ([wgsl, vxshader, pass, diff].filter(Boolean).length !== 1) throw Error('Provide exactly one of wgsl, vxshader, pass or diff')
      const isa = await perfMod('shader-isa.mjs')
      if (pass) return isa.inspectEnginePass(pass, opts)
      if (vxshader) return isa.inspectVxShader(vxshader, opts)
      const inspect = (path: unknown) => isa.inspectWgsl(path, { ...opts, isFile: true })
      return diff ? isa.diffIsa(inspect((diff as string[])[0]), inspect((diff as string[])[1])) : inspect(wgsl)
    }
    case 'game_perf_frame_bench': {
      // The CLI also accepts executable modules. Only JSON edits travel through MCP.
      for (const path of [args.patch, args.matrix]) if (path && !(path as string).endsWith('.json')) throw Error('Use a .json patch or matrix')
      const { main } = await perfMod('frame-lab.mjs')
      return JSON.parse(await main([action, '--json', ...flags(options)]))
    }
    case 'game_perf_autopsy': {
      const { runAutopsy } = await perfMod('autopsy.mjs')
      const local = pageFile('core.symbols.json')
      const symbols = args.symbols ?? (existsSync(local) ? local : null)
      if (args.wasm && !symbols) throw Error('Provide symbols to verify against wasm')
      try { return runAutopsy({ ...args, symbols }) } catch (err) {
        const symbolError = (err as Error).message.includes(local) || /--symbols|names were verified/.test((err as Error).message)
        if (args.symbols === undefined && symbols === local && symbolError) {
          throw Error((err as Error).message + ' (pass symbols: false to keep numeric Wasm frames)')
        }
        throw err
      }
    }
    case 'game_perf_mem_ledger': {
      const { analyzeTimeline, runLedgerCapture } = await perfMod('mem-ledger.mjs')
      if (action === 'analyze') {
        const extra = Object.keys(options).filter(key => key !== 'timeline')
        if (extra.length) throw Error('analyze does not accept ' + extra.join(', '))
        if (!args.timeline) throw Error('analyze requires a timeline JSON path')
        return analyzeTimeline(JSON.parse(readFileSync(args.timeline as string, 'utf8')))
      }
      if (args.timeline) throw Error('Use analyze with a saved timeline')
      const { analysis, errors, consoleErrors, cdpErrors } = await runLedgerCapture(options)
      return { analysis, errors, consoleErrors, cdpErrors }
    }
    case 'game_perf_tape': {
      const { tape, wasm, base, cand, reps, warmup } = args
      if (action === 'diff' ? !base || !cand || wasm : base || cand) throw Error('Use base and cand for diff, wasm for bench or verify')
      const { readTape, runTape } = await perfMod('tape-lib.mjs')
      const target = action === 'diff' ? { compare: [base, cand] } : { wasm: wasm ?? pageFile('core.wasm') }
      return runTape(await readTape(tape), { ...target, reps, warmup: warmup ?? (action === 'verify' ? 0 : 1) })
    }
    case 'game_perf_ab': {
      if (action === 'presets') {
        const extra = Object.keys(options)
        if (extra.length) throw Error('presets does not accept ' + extra.join(', '))
        const { PRESETS } = await perfMod('ab-lib.mjs')
        return { presets: Object.values(PRESETS) }
      }
      // Reuse the CLI's capture reloading and preset checks. All three verdicts are valid reports.
      const { main } = await perfMod('ab.mjs')
      const { matched, maxAttempts, ...rest } = options
      if (action === 'judge' && !matched) throw Error('judge requires a matched.json path in matched')
      if (action === 'plan' && matched) throw Error('Use judge with matched')
      if (maxAttempts) rest['max-attempts'] = maxAttempts
      const command = action === 'judge' ? ['judge', resolve(matched as string)] : ['run', '--dry-run']
      return abReport(main, [...command, '--json', ...flags(rest)])
    }
    case 'game_perf_ceilings': {
      if (action === 'fuse') {
        const extra = Object.keys(options).filter(key => !['isa', 'frame', 'autopsy', 'mem', 'tape', 'targets', 'out'].includes(key))
        if (extra.length) throw Error('fuse does not accept ' + extra.join(', '))
        if (typeof args.isa === 'boolean') throw Error('fuse takes isa as a saved report path; use scan to inspect')
        const { fuseFiles } = await perfMod('ceilings.mjs')
        return fuseFiles(options)
      }
      if (args.frame) throw Error('scan does not accept frame; set frameVis or frameShade, or use fuse with saved reports')
      if (typeof args.isa === 'string') throw Error('scan takes isa: true; use fuse for a saved ISA report')
      for (const [key, ok, needs] of [['isaPass', args.isa, 'isa: true'], ['view', args.frameVis || args.frameShade, 'frameVis or frameShade'],
        ['size', args.frameVis || args.frameShade, 'frameVis or frameShade'], ['dist', args.frameVis || args.frameShade, 'frameVis or frameShade'],
        ['iters', args.frameVis || args.frameShade, 'frameVis or frameShade'], ['symbols', args.autopsy, 'autopsy'], ['wasm', args.tape, 'tape']] as [string, unknown, string][]) {
        if (args[key] !== undefined && !ok) throw Error(key + ' needs ' + needs)
      }
      const { scanCeilings } = await perfMod('ceilings.mjs')
      return scanCeilings(args.tape ? { ...options, wasm: args.wasm ?? pageFile('core.wasm') } : options)
    }
    default: throw Error('Unknown Perf Lab tool ' + name)
  }
}

if (import.meta.main) {
  const [, , name, json] = process.argv
  console.log = console.error
  try {
    // `callPerf` checked that this is an object.
    const parsed: Record<string, unknown> = JSON.parse(json)
    const wtRoot = resolveWorktreeRoot(parsed.worktreePath)
    const { worktreePath: _wt, ...toolArgs } = parsed
    const engineRoot = wtRoot ? join(wtRoot, 'engine') : fileURLToPath(new URL('..', import.meta.url))
    if (wtRoot) {
      let targetTools = perfTools
      const targetPerf = join(engineRoot, 'studio', 'perf.ts')
      if (existsSync(targetPerf) && resolve(targetPerf) !== resolve(fileURLToPath(import.meta.url))) {
        const mod = await import(pathToFileURL(targetPerf) as URL & string)
        if (Array.isArray(mod.perfTools)) targetTools = mod.perfTools
      }
      validate(name, toolArgs, targetTools)
    }
    const result = await run(name, toolArgs, engineRoot)
    process.stdout.write(JSON.stringify(result))
  } catch (err) { console.error((err as Error).message); process.exitCode = 1 }
}
