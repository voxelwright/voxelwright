#!/usr/bin/env node
// Static scalar liveness of optimized SSA. A scalar is one component, regardless of bit width.
// This describes the SPIR-V instruction order, before hardware scheduling and register allocation.
import { execFileSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { parseArgs } from 'node:util'
import {
  entryStages, extractEnginePassShaders, findNaga, materializeOverrides, parseOverrideAssignment, parseOverrideDecls,
} from './shader-isa.mjs'

interface AnalysisOptions { top?: number; contributors?: number; entry?: string; entryPoint?: string }
interface Contributor { defLine: number; defSource: string; scalars: number; spanLines: number }
interface Hotspot { line: number; source: string; liveScalars: number; topContributors: Contributor[] }
export interface LivenessReport {
  peakLiveScalars: number
  peakBlockId: string
  peakLine: number
  blockCount: number
  instructionCount: number
  hotspots: Hotspot[]
}

interface Instruction { id: string; op: string; args: string[]; line: number }
interface Block { id: string; instructions: Instruction[]; successors: string[] }

// Strings (including multiline OpSource) and comments are opaque to each other.
// Preserve quoted entry names as single tokens, even when they contain spaces.
function* instructions(text: string) {
  let tokens: string[] = []
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|;[^\n]*|\n|=|[^\s";=]+/gs)) {
    if (token === '\n') {
      if (tokens.length) yield tokens
      tokens = []
    } else if (!token.startsWith(';')) tokens.push(token)
  }
  if (tokens.length) yield tokens
}

function parseModule(text: string, entry?: string) {
  const defs = new Map<string, Instruction>()
  const functions = new Map<string, Block[]>()
  const entries: { name: string; id: string }[] = []
  let functionId = '' // Bare blocks in a partial listing form one anonymous function.
  let current: Block | undefined
  let line = 0
  for (const tokens of instructions(text)) {
    const id = tokens[1] === '=' ? tokens[0] : ''
    const op = tokens[id ? 2 : 0]
    const args = tokens.slice(id ? 3 : 1)
    if (op === 'OpEntryPoint') {
      const [, target, quoted] = args
      if (!/^".*"$/s.test(quoted)) throw new Error('Invalid OpEntryPoint name')
      entries.push({ id: target, name: quoted.slice(1, -1).replace(/\\(["\\])/g, '$1') })
      continue
    }
    if (op === 'OpLine' || op === 'OpNoLine') {
      line = op === 'OpLine' ? Number(args[1]) : 0
      if (!Number.isSafeInteger(line) || line < 0) throw new Error('Invalid OpLine')
      continue
    }
    if (op === 'OpFunction' || op === 'OpFunctionEnd') {
      functionId = id
      current = undefined
      line = 0
    }
    if (op === 'OpLabel') line = 0
    const instruction = { id, op, args, line }
    if (id) {
      if (defs.has(id)) throw new Error(`Duplicate SPIR-V ID ${id}`)
      defs.set(id, instruction)
    }
    if (op === 'OpLabel' && id) {
      current = { id, instructions: [], successors: [] }
      const body = functions.get(functionId) ?? []
      body.push(current)
      functions.set(functionId, body)
    } else if (current) {
      current.instructions.push(instruction)
      if (op === 'OpBranch') current.successors = [args[0]]
      if (op === 'OpBranchConditional') current.successors = args.slice(1, 3)
      if (op === 'OpSwitch') current.successors = args.filter((_, i) => i % 2 === 1)
      if (current.successors.length || /^Op(Return|Kill|Unreachable|TerminateInvocation)/.test(op)) line = 0
    }
  }
  if (!functions.size) throw new Error('No SPIR-V blocks. Use spirv-dis --no-color --raw-id.')
  // Select a single CFG. A helper's pressure cannot be combined with its caller's
  // without first inlining it, which the WGSL path does in spirv-opt.
  const choices = entries.length ? entries : [...functions.keys()].map(id => ({ name: id, id }))
  const matches = entry === undefined ? choices : choices.filter(e => e.name === entry)
  if (matches.length !== 1) {
    const reason = matches.length ? 'Multiple entry points' : `Unknown entry point '${entry}'`
    throw new Error(`${reason}. Choose --entry from ${choices.map(e => e.name || '(anonymous)').join(', ')}`)
  }
  const blocks = functions.get(matches[0].id)
  if (!blocks) throw new Error(`No SPIR-V blocks for entry point '${matches[0].name}'`)
  return { defs, blocks }
}

// Lane zero denotes a constant or undef. A copied component retains its defining lane,
// so a shuffle, even one repeating an input, does not create or use any registers itself.
function scalarize(defs: Map<string, Instruction>) {
  const widths = new Map<string, number>()
  const sizing = new Set<string>()
  const defLines = [0]
  const lanes = new Map<string, number[]>()
  const aliases = new Set<string>()
  const resolving = new Set<string>()

  function memberCount(shape: Instruction): number {
    const count = shape.args[1]
    switch (shape.op) {
      case 'OpTypeStruct': return shape.args.length
      case 'OpTypeVector': case 'OpTypeMatrix': return Number(count)
      case 'OpTypeArray': return Number(defs.get(count)?.args[1])
      default: return 0
    }
  }

  function width(type: string): number {
    const known = widths.get(type)
    if (known !== undefined) return known
    const d = defs.get(type)
    if (!d) return 0
    if (sizing.has(type)) throw new Error(`Cyclic SPIR-V type ${type}`)
    sizing.add(type)
    let n = 0
    switch (d.op) {
      case 'OpTypeBool': case 'OpTypeFloat': case 'OpTypeInt': n = 1; break
      case 'OpTypeVector': case 'OpTypeMatrix': case 'OpTypeArray': n = width(d.args[0]) * memberCount(d); break
      case 'OpTypeStruct': n = d.args.reduce((sum, field) => sum + width(field), 0); break
    }
    // Reject corrupt or impractically large aggregates before allocating their lane arrays.
    if (!Number.isSafeInteger(n) || n < 0 || n > 1_000_000) throw new Error(`Invalid or excessive scalar width for ${type}`)
    sizing.delete(type)
    widths.set(type, n)
    return n
  }

  function offset(value: string, indices: string[]) {
    if (!indices.length) throw new Error(`Missing composite index for ${value}`)
    let type = defs.get(value)?.args[0]
    let start = 0
    for (const index of indices) {
      const shape: Instruction | undefined = type ? defs.get(type) : undefined
      if (!shape) throw new Error(`Unknown composite type for ${value}`)
      const i = Number(index)
      if (!Number.isSafeInteger(i) || i < 0 || !(i < memberCount(shape))) {
        throw new Error(`Invalid composite index '${index}' for ${type}`)
      }
      if (shape.op === 'OpTypeStruct') {
        for (const member of shape.args.slice(0, i)) start += width(member)
        type = shape.args[i]
      } else {
        type = shape.args[0]
        start += i * width(type)
      }
    }
    return start
  }

  function components(id: string): number[] {
    const known = lanes.get(id)
    if (known) return known
    const d = defs.get(id)
    if (!d || !id.startsWith('%')) return []
    if (resolving.has(id)) throw new Error(`Cyclic composite or pointer ${id}`)
    resolving.add(id)
    const [type, a, b] = d.args
    const n = width(type)
    let result: number[]
    let alias = true
    if (/^Op(SpecConstant|Constant|Undef)/.test(d.op)) {
      result = Array<number>(n).fill(0)
    } else if (d.op === 'OpCompositeConstruct') {
      result = d.args.slice(1).flatMap(components)
    } else if (d.op === 'OpCompositeExtract') {
      const start = offset(a, d.args.slice(2))
      result = components(a).slice(start, start + n)
    } else if (d.op === 'OpCompositeInsert') {
      const start = offset(b, d.args.slice(3))
      result = components(b).slice()
      const inserted = components(a)
      for (let i = 0; i < inserted.length; i++) result[start + i] = inserted[i]
    } else if (d.op === 'OpVectorShuffle') {
      const pair = components(a).concat(components(b))
      result = d.args.slice(3).map(index => pair[Number(index)] ?? 0)
    } else if (d.op === 'OpCopyObject') {
      result = components(a)
    } else if (d.op === 'OpAccessChain' || d.op === 'OpInBoundsAccessChain' || d.op === 'OpSampledImage') {
      // Rematerialize addresses at each use. Keep every dynamic index through nested chains.
      result = [...new Set(d.args.slice(1).flatMap(components).filter(Boolean))]
    } else {
      result = Array.from({ length: n }, () => defLines.push(d.line) - 1)
      alias = false
    }
    if (alias) aliases.add(id)
    lanes.set(id, result)
    resolving.delete(id)
    return result
  }
  return { components, aliases, defLines }
}

type Live = Set<number>
interface Step { line: number; defs: number[]; uses: number[] }
interface Flow {
  steps: Step[]
  // Each predecessor supplies a different set of operands to the parallel phi assignment.
  inputs: Map<string, Map<number, number>>
  entry: Live
  exit: Live
}

function transfer(live: Live, step: Step) {
  for (const lane of step.defs) live.delete(lane)
  for (const lane of step.uses) live.add(lane)
}

function solve(blocks: Block[], scalar: ReturnType<typeof scalarize>) {
  const flows = new Map<string, Flow>()
  const { components, aliases } = scalar
  for (const block of blocks) {
    const flow: Flow = { steps: [], inputs: new Map(), entry: new Set(), exit: new Set() }
    flows.set(block.id, flow)
    for (const { op, id, args, line } of block.instructions) {
      const defs = components(id)
      if (op === 'OpPhi') {
        for (let i = 1; i < args.length; i += 2) {
          const pred = args[i + 1]
          const input = components(args[i])
          const edge = flow.inputs.get(pred) ?? new Map<number, number>()
          defs.forEach((lane, j) => edge.set(lane, input[j] ?? 0))
          flow.inputs.set(pred, edge)
        }
      }
      // Phi definitions are simultaneous. Entry here means just after all of them.
      // A copy changes no live lanes, but its source line can still cross the peak.
      if (op === 'OpPhi' || aliases.has(id)) {
        flow.steps.push({ line, defs: [], uses: [] })
      } else {
        const operands = args.slice(op === 'OpFunctionCall' ? 2 : id ? 1 : 0)
        flow.steps.push({ line, defs, uses: operands.flatMap(components).filter(Boolean) })
      }
    }
  }

  // Start at the empty set. Only growth of a successor's entry can change an exit.
  // Reverse traversal normally settles in a few sweeps, including loop back edges.
  const reverse = blocks.toReversed()
  // Each changing sweep must add at least one (block, lane) pair.
  const maxSweeps = blocks.length * scalar.defLines.length
  for (let iteration = 0; iteration <= maxSweeps; iteration++) {
    let changed = false
    for (const block of reverse) {
      const flow = flows.get(block.id)
      if (!flow) throw new Error(`Missing block ${block.id}`)
      const out: Live = new Set()
      for (const target of block.successors) {
        const next = flows.get(target)
        if (!next) throw new Error(`Unknown branch target ${target}`)
        const edge = next.inputs.get(block.id)
        for (const lane of next.entry) {
          const incoming = edge?.get(lane) ?? lane
          if (incoming) out.add(incoming)
        }
      }
      flow.exit = out
      const live = new Set(out)
      for (let i = flow.steps.length - 1; i >= 0; i--) transfer(live, flow.steps[i])
      if (live.size !== flow.entry.size) changed = true
      flow.entry = live
    }
    if (!changed) return flows
  }
  throw new Error('SPIR-V liveness did not converge')
}

function positive(n: number, flag: string) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`--${flag} requires a positive integer`)
  return n
}

/** Line zero means no OpLine was in force. The peak samples both sides of each instruction,
 * without counting dead results or requiring inputs and outputs to coexist. */
export function analyzeSpirvDisassembly(disasmText: string, wgslSource = '', opts: AnalysisOptions = {}): LivenessReport {
  const top = positive(opts.top ?? 10, 'top')
  const contributors = positive(opts.contributors ?? 12, 'contributors')
  const { blocks, defs } = parseModule(disasmText, opts.entryPoint ?? opts.entry)
  const scalar = scalarize(defs)
  const flows = solve(blocks, scalar)
  const peaks = new Map<number, { blockId: string; line: number; live: Live }>()
  for (const [blockId, flow] of flows) {
    const live = new Set(flow.exit)
    function sample(line: number) {
      if (live.size > (peaks.get(line)?.live.size ?? -1)) peaks.set(line, { blockId, line, live: new Set(live) })
    }
    for (let i = flow.steps.length - 1; i >= 0; i--) {
      const step = flow.steps[i]
      sample(step.line)
      transfer(live, step)
      sample(step.line)
    }
  }
  const ranked = [...peaks.values()].sort((a, b) => b.live.size - a.live.size || (a.line || Infinity) - (b.line || Infinity))
  if (!ranked.length) throw new Error('No executable SPIR-V instructions')
  const lines = wgslSource.split('\n')
  const source = (line: number) => lines[line - 1]?.trim() ?? ''
  const hotspots = ranked.slice(0, top).map(({ line, live }) => {
    const byLine = new Map<number, number>()
    for (const lane of live) {
      const def = scalar.defLines[lane]
      byLine.set(def, (byLine.get(def) ?? 0) + 1)
    }
    const topContributors = [...byLine].map(([defLine, scalars]) => ({
      defLine, defSource: source(defLine), scalars, spanLines: line && defLine ? Math.abs(line - defLine) : 0,
    })).sort((a, b) => b.scalars - a.scalars || b.spanLines - a.spanLines || a.defLine - b.defLine).slice(0, contributors)
    return { line, source: source(line), liveScalars: live.size, topContributors }
  })
  return {
    peakLiveScalars: ranked[0].live.size, peakBlockId: ranked[0].blockId, peakLine: ranked[0].line,
    blockCount: blocks.length, instructionCount: blocks.reduce((n, b) => n + b.instructions.length, 0), hotspots,
  }
}

function spirvTool(name: string) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = join(dir, process.platform === 'win32' ? name + '.exe' : name)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* try the next PATH entry */ }
  }
  throw new Error(`Missing ${name}. Install SPIRV-Tools (spirv-tools) and add it to PATH.`)
}

export function findLivenessTools() {
  return { naga: findNaga(), opt: spirvTool('spirv-opt'), dis: spirvTool('spirv-dis') }
}

interface ProfileOptions extends AnalysisOptions {
  stage?: string
  overrides?: Record<string, number | boolean>
}

// Materialization can collapse a multiline @id, type or initializer. Restore those
// newlines at the end of each declaration so OpLine still indexes the user's file.
function specialize(wgsl: string, overrides: ProfileOptions['overrides']) {
  const specialized = materializeOverrides(wgsl, overrides)
  let result = ''
  let cursor = 0
  let original = 0
  for (const { start, end } of parseOverrideDecls(wgsl)) {
    const from = cursor + start - original
    const to = specialized.indexOf(';', from) + 1
    const lost = wgsl.slice(start, end).split('\n').length - specialized.slice(from, to).split('\n').length
    result += specialized.slice(cursor, to) + '\n'.repeat(lost)
    cursor = to
    original = end
  }
  return result + specialized.slice(cursor)
}

const cleanup = ['--ccp', '--eliminate-dead-branches', '--merge-blocks', '--simplify-instructions', '--eliminate-dead-code-aggressive']
const optimize = [
  '--eliminate-dead-functions', '--eliminate-dead-branches', '--merge-return', '--inline-entry-points-exhaustive',
  '--eliminate-dead-functions', '--private-to-local', '--scalar-replacement=0', '--eliminate-local-single-block',
  '--eliminate-local-single-store', '--ssa-rewrite', ...cleanup, '--scalar-replacement=0', '--ssa-rewrite',
  '--redundancy-elimination', '--vector-dce', '--eliminate-dead-inserts', ...cleanup, '--ssa-rewrite',
  ...cleanup, '--cfg-cleanup', '--redundancy-elimination', '--eliminate-dead-code-aggressive',
]

export function profileWgslLiveness(wgsl: string, opts: ProfileOptions = {}): LivenessReport {
  const entry = opts.entryPoint ?? opts.entry
  if (!entry) throw new Error('Specify --entry <fn>')
  const stage = entryStages(wgsl).get(entry)
  if (!stage || (opts.stage && stage !== opts.stage)) throw new Error(`No ${opts.stage ?? 'WGSL'} entry point '${entry}'`)
  const source = specialize(wgsl, opts.overrides)
  const { naga, opt, dis } = findLivenessTools()
  const dir = mkdtempSync(join(tmpdir(), 'vw-liveness-'))
  try {
    const input = join(dir, 'input.wgsl')
    const binary = join(dir, 'input.spv')
    const optimized = join(dir, 'optimized.spv')
    const output = join(dir, 'optimized.txt')
    const run = (bin: string, args: string[]) => execFileSync(bin, args, { timeout: 60_000, stdio: 'pipe' })
    writeFileSync(input, source)
    run(naga, ['-g', '--spirv-version', '1.5', '--entry-point', entry, input, binary])
    run(opt, [...optimize, binary, '-o', optimized])
    run(dis, ['--no-color', '--raw-id', optimized, '-o', output])
    return analyzeSpirvDisassembly(readFileSync(output, 'utf8'), wgsl, opts)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const help = `Usage:
  node engine/perf/spirv-liveness.ts --wgsl <file> --entry <fn> [--stage compute|fragment|vertex]
  npm --prefix engine run -s perf -- liveness --pass <name> [--pipeline <label>] [--entry <fn>]
  node engine/perf/spirv-liveness.ts --disasm <spirv-dis.txt> [--entry <fn>] [--wgsl <source>]

  --const K=V, --override K=V   Specialize a WGSL override (repeatable)
  --top N                       Show the N busiest source lines (default 10)
  --contributors N              Show N definitions per peak (default 12)
  --json                        Print JSON (an array for multiple pipelines)
  --out <file>                  Save the same report to a file
  -h, --help                    Show usage

WGSL compilation requires naga-cli and SPIRV-Tools. Saved spirv-dis --no-color --raw-id
text needs neither. Line 0 means no debug location. Counts are static live scalars,
before hardware register allocation. Span is the absolute distance in WGSL lines.`

function format(report: LivenessReport) {
  const { peakLiveScalars, peakLine, peakBlockId, blockCount, instructionCount } = report
  const rows = [
    `Peak ${peakLiveScalars} live scalars at line ${peakLine}, block ${peakBlockId} (${blockCount} blocks, ${instructionCount} instructions)`,
    '  Live   Line   WGSL   (contributors show scalars, definition line and span)',
  ]
  const col = (n: number) => String(n).padStart(6)
  for (const h of report.hotspots) {
    rows.push(`${col(h.liveScalars)} ${col(h.line)}   ${h.source.slice(0, 120)}`)
    for (const c of h.topContributors) {
      rows.push(`  ${col(c.scalars)}  L${c.defLine}  span ${c.spanLines}  ${c.defLine ? c.defSource.slice(0, 100) : '(no debug location)'}`)
    }
  }
  return rows.join('\n')
}

async function main() {
  const { values: v } = parseArgs({ options: {
    wgsl: { type: 'string' }, entry: { type: 'string' }, stage: { type: 'string' }, disasm: { type: 'string' },
    pass: { type: 'string' }, pipeline: { type: 'string' }, top: { type: 'string' }, contributors: { type: 'string' },
    const: { type: 'string', multiple: true }, override: { type: 'string', multiple: true },
    json: { type: 'boolean' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } })
  if (v.help) return console.log(help)
  const limits = { top: positive(Number(v.top ?? 10), 'top'), contributors: positive(Number(v.contributors ?? 12), 'contributors') }
  if (v.stage && !['compute', 'fragment', 'vertex'].includes(v.stage)) throw new Error('Invalid --stage')
  if (v.pipeline && !v.pass) throw new Error('--pipeline requires --pass')
  if (v.pass && (v.wgsl || v.disasm)) throw new Error('--pass cannot be combined with --wgsl or --disasm')
  const assignments = [...v.const ?? [], ...v.override ?? []]
  const overrides = Object.fromEntries(assignments.map(raw => parseOverrideAssignment(raw)))
  const reports: (LivenessReport & { label?: string; entryPoint?: string })[] = []
  if (v.disasm) {
    if (v.stage || assignments.length) throw new Error('--disasm accepts only --entry, --wgsl and output options')
    reports.push(analyzeSpirvDisassembly(readFileSync(v.disasm, 'utf8'), v.wgsl ? readFileSync(v.wgsl, 'utf8') : '', { ...limits, entry: v.entry }))
  } else if (v.pass) {
    const specs = await extractEnginePassShaders(v.pass, { pipeline: v.pipeline, entryPoint: v.entry, stage: v.stage, overrides })
    for (const spec of specs) {
      if (v.stage && v.stage !== spec.stage) continue
      const { label, entryPoint, wgsl } = spec
      reports.push({ label, entryPoint, ...profileWgslLiveness(wgsl, { ...limits, entryPoint, overrides: spec.overrides }) })
    }
    if (!reports.length) throw new Error('No matching pipeline')
  } else {
    if (!v.wgsl || !v.entry) throw new Error('Specify --wgsl <file> --entry <fn>, --pass <name> or --disasm <file>')
    reports.push(profileWgslLiveness(readFileSync(v.wgsl, 'utf8'), { ...limits, entry: v.entry, stage: v.stage, overrides }))
  }
  const output = v.json ? JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2)
    : reports.map(r => (r.label ? `${r.label} (${r.entryPoint})\n` : '') + format(r)).join('\n\n')
  if (v.out) writeFileSync(v.out, output + '\n')
  console.log(output)
}

if (import.meta.main) {
  try { await main() } catch (error) {
    console.error('liveness:', error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
