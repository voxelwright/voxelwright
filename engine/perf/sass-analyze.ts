#!/usr/bin/env node
// Offline reader of NVIDIA shader assembly (SASS) and of the WGSL behind it (Perf Lab, #2883).
//
//   node engine/perf/sass-analyze.ts <ir.txt | dump-ir.json> [--wgsl <file>] [--entry <name>] [--json]
//
// The input is plain disassembly (`nvdisasm` lines or bare opcodes) or JSON saved by `shader-isa.mjs --dump-ir --json`.
// It counts local-memory traffic, sorts the instructions by kind, and finds the blocks where the spills gather. With
// the WGSL it also says which functions grow most by inlining and which local variables are likely to leave registers.
// `shader-isa.mjs --analyze-ir` runs the same code on what the driver returns. Nothing here touches Vulkan or a GPU.
//
// What the counts mean:
//   - LDL and STL move data to and from the thread's local memory. An address in R1, the stack pointer, plus a fixed
//     offset is a spill or another fixed stack slot. Any other base register is an array indexed at run time.
//   - They are counts of instructions in the binary, not of instructions executed: `loopDepth` says which blocks repeat.
//   - The WGSL side is an estimate from the source: it assumes every call is inlined and knows nothing of unrolling.
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'

// ── Opcodes ──────────────────────────────────────────────────────────────────

export const CATEGORIES = [
  'localMem', 'tex', 'surface', 'globalMem', 'sharedMem', 'constMem', 'control', 'barrier',
  'fp32', 'fp16', 'fp64', 'int', 'special', 'convert', 'move', 'predicate', 'attribute', 'subgroup', 'nop', 'other',
] as const
export type Category = (typeof CATEGORIES)[number]

const OPCODES: Partial<Record<Category, string>> = {
  localMem: 'LDL STL',
  tex: 'TEX TEXS TLD TLDS TLD4 TLD4S TXQ TXD TXA TMML TMML2 FOOTPRINT',
  surface: 'SULD SUST SUATOM SURED SUQ SULDB SUSTB SULDGA SUSTGA',
  globalMem: 'LDG STG LD ST ATOM ATOMG RED CCTL LDTRAM',
  sharedMem: 'LDS STS ATOMS LDSLK STSCUL',
  constMem: 'LDC ULDC',
  control: 'BRA BRX BRXU JMP JMX JMXU JCAL CAL CALL RET EXIT SSY SYNC PBK BRK PCNT CONT PRET KIL KILL BSSY BSYNC BREAK BMOV BPT WARPSYNC YIELD PEXIT RTT',
  barrier: 'BAR MEMBAR',
  fp32: 'FADD FADD32I FMUL FMUL32I FFMA FFMA32I FMAD FMNMX FSEL FSET FSETP FCMP FCHK FSWZ FSWZADD',
  fp16: 'HADD2 HADD2_32I HMUL2 HMUL2_32I HFMA2 HFMA2_32I HSET2 HSETP2 HMNMX2',
  fp64: 'DADD DMUL DFMA DSET DSETP DMNMX',
  int: 'IADD IADD2 IADD3 IADD32I IADD_32I ISCADD ISCADD32I IMAD IMAD32I IMADSP IMUL IMUL32I IMNMX ISETP ISET ICMP IABS IDP IDP4A XMAD LEA LOP LOP3 LOP32 LOP32I SHF SHL SHR BFE BFI BREV BMSK FLO POPC SGXT VABSDIFF VABSDIFF4 VADD VIADD VIADDMNMX UBREV UBMSK UFLO UPOPC USGXT',
  special: 'MUFU RRO',
  convert: 'F2F F2I F2FP I2F I2I I2IP I2FP F2IP FRND',
  move: 'MOV MOV32I SEL PRMT S2R CS2R S2UR R2UR UCLEA CSM2R B2R R2B',
  predicate: 'PLOP3 PSETP PSET P2R R2P CSETP CSET PBUM P2UR UP2UR',
  attribute: 'IPA ALD AST ALDP AL2P OUT PIXLD ISBERD ISBEWR',
  subgroup: 'VOTE VOTE_VTG SHFL MATCH QMATCH',
  nop: 'NOP',
}
const CATEGORY_OF = new Map<string, Category>()
for (const category of CATEGORIES) {
  for (const op of (OPCODES[category] ?? '').split(' ')) if (op) CATEGORY_OF.set(op, category)
}

/** The kind of an opcode, modifiers and all (`LDG.E.64`), or null when it is not one this file knows. */
export function categoryOf(opcode: string): Category | null {
  const base = opcode.split('.', 1)[0]
  // Uniform-register forms do the same work on UR registers: UIADD3, UMOV, USHF, ULOP3, UPLOP3.
  return CATEGORY_OF.get(base) ?? (base.startsWith('U') ? CATEGORY_OF.get(base.slice(1)) : undefined) ?? null
}

// ── Disassembly ──────────────────────────────────────────────────────────────

export interface SassInstruction {
  /** Position among the instructions of the text, from 0. */
  index: number
  /** Line of the text, from 1. */
  line: number
  address: number | null
  opcode: string
  operands: string
  category: Category
}

interface Parsed {
  instructions: SassInstruction[]
  /** Label to the index of the instruction after it. */
  labels: Map<string, number>
  /** Why the text is not SASS, although lines of it may look like instructions. Null when nothing speaks against it. */
  refused: string | null
}

const ADDRESS = /^(?:\/\*([0-9a-fA-F]+)\*\/|(?:0x)?([0-9a-fA-F]{4,16}):(?=\s))\s*/
const LABEL = /^(\.?[A-Za-z_$][\w$.]*):$/
const PREDICATE = /^@!?U?P(?:\d+|T)\s+/
const OPCODE = /^([A-Z][A-Z0-9_]*(?:\.[A-Za-z0-9_]+)*)(?=[\s;,]|$)\s*(.*)$/
/** Known opcodes that are also English words or opcodes of NVIDIA's older assembly: alone they do not prove SASS. */
const COMMON_WORDS = new Set('ATOM BAR BFE BFI BREAK BRK CAL CALL CONT EXIT IPA JMP KIL KILL LD LDC LEA MATCH MEMBAR MOV NOP OUT RED RET SEL SHL SHR ST SYNC TEX TXD TXQ VOTE YIELD'.split(' '))
/** The header of a program in ARB or NV_gpu_program assembly (GLASM). */
const GLASM = /^\s*(!!(?:NV|ARB)[\w.]*)/m
const FIRST_OPERAND = /^[-+~!|]*(?:(?:U?R(?:\d+|Z)|U?P(?:\d+|T)|SR_\w+|S?B\d+|CC|0x[\da-fA-F]+)\b|[a-z]{0,4}\[|`\(|\.L|\(\*)/
/** A bare lower-case word. Modifiers (`R4.reuse`), relocations (`32@lo`) and memory spaces (`desc[`) are not one. */
const PROSE = /(?<![\w.@])[a-z]{2,}(?!\w*\[)/
const looksLikeOperands = (text: string): boolean => FIRST_OPERAND.test(text) && !PROSE.test(text.replace(/(?:`|@\w+)\([^)]*\)/g, ''))
const OPERAND = /\b(?:U?R(?:\d+|Z)|U?P(?:\d|T)|SR_\w+)\b/

function parseSass(text: string): Parsed {
  const instructions: SassInstruction[] = []
  const labels = new Map<string, number>()
  const glasm = GLASM.exec(text)
  if (glasm) return { instructions, labels, refused: `the driver returned GLASM (NV_gpu_program assembly, ${glasm[1]}), not SASS: it is written before registers are allocated and shows no spills` }
  // An address or an opcode that only SASS has proves it. Without either, the text has to read like a listing.
  let proven = false, shaped = false
  const lines = text.split(/\r\n?|\n/)
  for (let n = 0; n < lines.length; n++) {
    let rest = lines[n].trim()
    let address: number | null = null
    const at = ADDRESS.exec(rest)
    if (at) {
      address = parseInt(at[1] ?? at[2], 16)
      rest = rest.slice(at[0].length)
    }
    // The encoding (`/* 0x000fe200078e00ff */`) and other comments, and the braces of instructions issued in pairs.
    rest = rest.replace(/\/\*.*?\*\//g, ' ').replace(/(?:\/\/|#).*$/, '').replace(/[{}]/g, ' ').trim()
    if (!rest) continue
    const label = LABEL.exec(rest)
    if (label) {
      labels.set(label[1], instructions.length)
      continue
    }
    const op = OPCODE.exec(rest.replace(PREDICATE, ''))
    if (!op) continue
    const category = categoryOf(op[1])
    // Without an address or a semicolon the line must have the shape of an instruction, so that prose is not counted.
    if (address === null && !rest.endsWith(';')) {
      if (op[2] ? !looksLikeOperands(op[2]) : category === null) continue
      if (category === null && !OPERAND.test(op[2])) continue
    }
    if (category !== null) {
      proven ||= address !== null || !COMMON_WORDS.has(op[1].split('.', 1)[0])
      shaped ||= op[2] !== ''
    }
    instructions.push({
      index: instructions.length, line: n + 1, address, opcode: op[1],
      operands: op[2].replace(/;\s*$/, '').trim(), category: category ?? 'other',
    })
  }
  const known = instructions.filter((i) => i.category !== 'other').length
  const refused = proven || (shaped && known * 2 > instructions.length) ? null : 'the text the driver returned holds no NVIDIA SASS instruction'
  return { instructions, labels, refused }
}

// ── Blocks and spills ────────────────────────────────────────────────────────

export interface SpillCounts {
  /** LDL instructions. */
  loads: number
  /** STL instructions. */
  stores: number
  total: number
  /** Share of all instructions, %. */
  densityPct: number
  /** Those at a fixed offset from the stack pointer R1: spills and other fixed slots. */
  fixedSlot: number
  /** Those at an address computed at run time: local arrays. */
  indexed: number
}

export interface SassRange {
  /** The label the block starts at, or `block <n>`. */
  label: string
  firstIndex: number
  lastIndex: number
  firstLine: number
  /** Null in text without addresses. */
  address: string | null
  instructions: number
  loads: number
  stores: number
  spillOps: number
  densityPct: number
  /** How many loops are around it, from the backward branches. */
  loopDepth: number
}

export interface SassAnalysis {
  totalInstructions: number
  spills: SpillCounts
  mix: Record<Category, number>
  /** Highest R<n> named, or null when there is none. Wide operands also use the registers after it. */
  maxRegister: number | null
  blocks: number
  /** Basic blocks with the most spill operations. */
  hotBlocks: SassRange[]
  /** Runs of spill operations with few other instructions between them. They may cross blocks. */
  spillClusters: SassRange[]
  /** Opcodes counted as `other`, the most frequent first. */
  unrecognized: { opcode: string; count: number }[]
}

export interface SassOptions {
  /** How many blocks and clusters to name. */
  top?: number
  /** The most other instructions between two spill operations of a cluster. */
  clusterGap?: number
}

const ENDS_BLOCK = new Set(['BRA', 'BRX', 'BRXU', 'JMP', 'JMX', 'JMXU', 'EXIT', 'RET', 'BRK', 'CONT', 'SYNC', 'KIL', 'KILL'])
const JUMPS = new Set(['BRA', 'JMP'])
const round2 = (n: number): number => Math.round(n * 100) / 100
const share = (part: number, whole: number): number => (whole ? round2((part / whole) * 100) : 0)
const baseOf = (opcode: string): string => opcode.split('.', 1)[0]
const isStore = (i: SassInstruction): boolean => baseOf(i.opcode) === 'STL'

function jumpTarget(operands: string, labels: Map<string, number>, byAddress: Map<number, number>): number | null {
  const named = /\.?[A-Za-z_$][\w$.]*(?=\)?\s*$)/.exec(operands)
  if (named && labels.has(named[0])) return labels.get(named[0]) ?? null
  const absolute = /\b0x([0-9a-fA-F]+)\s*$/.exec(operands)
  return absolute ? byAddress.get(parseInt(absolute[1], 16)) ?? null : null
}

/** Counts and locates local-memory traffic in SASS text. Text with no instruction in it gives zeros, not an error. */
export function analyzeSassIr(text: string, options: SassOptions = {}): SassAnalysis {
  return analyzeParsed(parseSass(text), options)
}

function analyzeParsed({ instructions, labels }: Parsed, { top = 5, clusterGap = 6 }: SassOptions = {}): SassAnalysis {
  const mix: Record<Category, number> = {
    localMem: 0, tex: 0, surface: 0, globalMem: 0, sharedMem: 0, constMem: 0, control: 0, barrier: 0, fp32: 0,
    fp16: 0, fp64: 0, int: 0, special: 0, convert: 0, move: 0, predicate: 0, attribute: 0, subgroup: 0, nop: 0, other: 0,
  }
  const unknown = new Map<string, number>()
  // Addresses start again in each function of a listing, so one that repeats names no single place.
  const byAddress = new Map<number, number>()
  const repeated = new Set<number>()
  let maxRegister: number | null = null
  let stores = 0, fixedSlot = 0
  for (const i of instructions) {
    mix[i.category]++
    if (i.category === 'other') unknown.set(baseOf(i.opcode), (unknown.get(baseOf(i.opcode)) ?? 0) + 1)
    for (const r of i.operands.matchAll(/\bR(\d+)\b/g)) maxRegister = Math.max(maxRegister ?? 0, Number(r[1]))
    if (i.address !== null) {
      if (byAddress.has(i.address)) repeated.add(i.address)
      byAddress.set(i.address, i.index)
    }
    if (i.category !== 'localMem') continue
    if (isStore(i)) stores++
    if (/\[\s*R1(?:\s*\+\s*URZ)?\s*(?:[+-]\s*-?(?:0x)?[0-9a-fA-F]+\s*)?\]/.test(i.operands)) fixedSlot++
  }
  for (const address of repeated) byAddress.delete(address)

  // Block starts: the first instruction, every label, every jump target, and what follows a jump.
  const starts = new Set<number>(instructions.length ? [0, ...labels.values()] : [])
  const loops: { from: number; to: number }[] = []
  for (const i of instructions) {
    const op = baseOf(i.opcode)
    if (ENDS_BLOCK.has(op)) starts.add(i.index + 1)
    if (!JUMPS.has(op)) continue
    const target = jumpTarget(i.operands, labels, byAddress)
    if (target === null) continue
    starts.add(target)
    // A branch to itself is the padding after EXIT.
    if (target < i.index) loops.push({ from: target, to: i.index })
  }
  starts.delete(instructions.length)
  const labelAt = new Map([...labels].map(([label, index]) => [index, label]))

  const range = (first: number, last: number, label: string): SassRange => {
    const part = instructions.slice(first, last + 1)
    const spills = part.filter((i) => i.category === 'localMem')
    const kept = spills.filter(isStore).length
    const { address, line } = instructions[first]
    return {
      label, firstIndex: first, lastIndex: last, firstLine: line,
      address: address === null ? null : `0x${address.toString(16).padStart(4, '0')}`,
      instructions: part.length, loads: spills.length - kept, stores: kept, spillOps: spills.length,
      densityPct: share(spills.length, part.length),
      loopDepth: new Set(loops.filter((l) => l.from <= first && last <= l.to).map((l) => l.from)).size,
    }
  }
  const hottest = (ranges: SassRange[]): SassRange[] => ranges
    .filter((r) => r.spillOps > 0)
    .sort((a, b) => b.spillOps - a.spillOps || b.densityPct - a.densityPct || a.firstIndex - b.firstIndex)
    .slice(0, top)

  const at = [...starts].sort((a, b) => a - b)
  const blocks = at.map((first, n) => range(first, (at[n + 1] ?? instructions.length) - 1, labelAt.get(first) ?? `block ${n}`))
  const blockOf = (index: number): string => blocks.findLast((b) => b.firstIndex <= index)?.label ?? 'block 0'

  const clusters: SassRange[] = []
  const spillAt = instructions.filter((i) => i.category === 'localMem').map((i) => i.index)
  for (let from = 0; from < spillAt.length;) {
    let to = from
    while (to + 1 < spillAt.length && spillAt[to + 1] - spillAt[to] - 1 <= clusterGap) to++
    if (to > from) clusters.push(range(spillAt[from], spillAt[to], blockOf(spillAt[from])))
    from = to + 1
  }

  const total = mix.localMem
  return {
    totalInstructions: instructions.length,
    spills: { loads: total - stores, stores, total, densityPct: share(total, instructions.length), fixedSlot, indexed: total - fixedSlot },
    mix,
    maxRegister,
    blocks: blocks.length,
    hotBlocks: hottest(blocks),
    spillClusters: hottest(clusters),
    unrecognized: [...unknown].map(([opcode, n]) => ({ opcode, count: n })).sort((a, b) => b.count - a.count || a.opcode.localeCompare(b.opcode)),
  }
}

// ── WGSL: what grows and what may leave registers ────────────────────────────

export interface WgslFunctionWeight {
  name: string
  /** Lines of its body that are not blank or comment. */
  lines: number
  /** Places in the source that call it. */
  callSites: number
  /** Copies of it once every call is inlined, from the entry points down. */
  instances: number
  /** `lines` times `instances`. */
  expandedLines: number
  /** Share of the lines of all functions, expanded, %. */
  sharePct: number
}

export interface WgslSpillRisk {
  /** `dynamic-array`: indexed at run time, so it lives in local memory. The others only take many registers. */
  kind: 'dynamic-array' | 'array' | 'large-struct'
  /** The function it is in, or null for a `var<private>` of the module. */
  function: string | null
  name: string
  type: string
  /** Size of the value without padding, or null when it cannot be worked out. */
  bytes: number | null
  /** Places that index it by something other than a constant. */
  dynamicIndexes: number
  /** Whether a pointer to it is taken, so that a callee may index it. */
  addressTaken: boolean
  instances: number
}

export interface WgslRiskAnalysis {
  entryPoints: string[]
  functions: number
  /** Lines of all reachable functions with every call inlined. */
  expandedLines: number
  topFunctions: WgslFunctionWeight[]
  spillRisks: WgslSpillRisk[]
}

export interface WgslOptions {
  /** Count from this entry point alone. All of them when it is not given or not in the source. */
  entryPoint?: string
  top?: number
}

/** A struct or array smaller than this is not worth naming unless it is indexed at run time. */
const LARGE_BYTES = 64

/** Blanks out comments (WGSL block comments nest) and keeps every line break. */
export function stripWgslComments(wgsl: string): string {
  let out = ''
  let depth = 0
  for (let at = 0; at < wgsl.length;) {
    const mark = depth ? /\/\*|\*\//g : /\/\/|\/\*/g
    mark.lastIndex = at
    const next = mark.exec(wgsl)
    const part = wgsl.slice(at, next ? next.index : wgsl.length)
    out += depth ? part.replace(/[^\n]/g, ' ') : part
    if (!next) break
    at = next.index + 2
    if (next[0] === '//') {
      const end = wgsl.indexOf('\n', at)
      at = end < 0 ? wgsl.length : end
    } else {
      depth += next[0] === '/*' ? 1 : -1
      out += '  '
    }
  }
  return out
}

/** Index just after the bracket that closes the one at `open`, or the end of the text. */
function closing(text: string, open: number, left: string, right: string): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === left) depth++
    else if (text[i] === right && --depth === 0) return i + 1
  }
  return text.length
}

function splitTop(text: string): string[] {
  const parts: string[] = []
  let depth = 0, from = 0
  for (let i = 0; i < text.length; i++) {
    if ('<([{'.includes(text[i])) depth++
    else if ('>)]}'.includes(text[i])) depth--
    else if (text[i] === ',' && depth === 0) { parts.push(text.slice(from, i)); from = i + 1 }
  }
  return [...parts, text.slice(from)].map((p) => p.trim()).filter(Boolean)
}

/** The type that starts at `from`, with its template arguments: `array<vec4<f32>, 8>`. */
function typeAt(text: string, from: number): string {
  const name = /^\s*(\w+)\s*/.exec(text.slice(from, from + 200))
  if (!name) return ''
  const next = from + name[0].length
  return text[next] === '<' ? name[1] + text.slice(next, closing(text, next, '<', '>')) : name[1]
}

interface WgslFunction {
  name: string
  body: string
  returns: string
  params: string
  lines: number
  stage: boolean
  calls: Map<string, number>
}

class WgslTypes {
  readonly #consts = new Map<string, string>()
  readonly #structs = new Map<string, string[]>()
  readonly #aliases = new Map<string, string>()

  constructor(code: string) {
    for (const m of code.matchAll(/\b(?:const|override)\s+(\w+)\s*(?::[^=;]+)?=\s*([^;]+);/g)) this.#consts.set(m[1], m[2])
    for (const m of code.matchAll(/\balias\s+(\w+)\s*=\s*([^;]+);/g)) this.#aliases.set(m[1], m[2].trim())
    for (const m of code.matchAll(/\bstruct\s+(\w+)\s*\{([^}]*)\}/g)) {
      this.#structs.set(m[1], splitTop(m[2]).map((field) => field.slice(field.indexOf(':', field.lastIndexOf(')') + 1) + 1).trim()))
    }
  }

  /** The value of a constant expression of sums and products, or null. */
  number(text: string, depth = 0): number | null {
    if (depth > 8) return null
    const value = (atom: string): number | null => {
      const literal = /^(\d+|0x[0-9a-fA-F]+)[iu]?$/.exec(atom)
      if (literal) return Number(literal[1])
      const wrapped = /^[iu]32\((.+)\)$/.exec(atom)
      const said = wrapped ? wrapped[1] : this.#consts.get(atom)
      return said === undefined ? null : this.number(said, depth + 1)
    }
    let sum = 0
    for (const term of text.split('+')) {
      let product = 1
      for (const atom of term.split('*')) {
        const n = value(atom.trim())
        if (n === null) return null
        product *= n
      }
      sum += product
    }
    return sum
  }

  isStruct(type: string): boolean {
    return this.#structs.has(this.#aliases.get(type) ?? type)
  }

  isArray(type: string): boolean {
    return /^array\b/.test(this.#aliases.get(type) ?? type)
  }

  bytes(type: string, depth = 0): number | null {
    if (depth > 16) return null
    const t = type.replace(/\s+/g, '')
    const scalar = (s: string): number | null => (/^(?:f|i|u)32$|^bool$|^[fiu]$/.test(s) ? 4 : s === 'f16' || s === 'h' ? 2 : null)
    const plain = scalar(t)
    if (plain !== null) return plain
    const vector = /^vec([234])(?:<(\w+)>|([fiuh]))$/.exec(t)
    if (vector) { const n = scalar(vector[2] ?? vector[3]); return n === null ? null : n * Number(vector[1]) }
    const matrix = /^mat([234])x([234])(?:<(\w+)>|([fh]))$/.exec(t)
    if (matrix) { const n = scalar(matrix[3] ?? matrix[4]); return n === null ? null : n * Number(matrix[1]) * Number(matrix[2]) }
    if (t.startsWith('array<')) {
      const [element, size] = splitTop(t.slice(6, -1))
      const each = this.bytes(element ?? '', depth + 1), length = size === undefined ? null : this.number(size)
      return each === null || length === null ? null : each * length
    }
    const alias = this.#aliases.get(t)
    if (alias !== undefined) return this.bytes(alias, depth + 1)
    const fields = this.#structs.get(t)
    if (!fields) return null
    let sum = 0
    for (const field of fields) {
      const n = this.bytes(field, depth + 1)
      if (n === null) return null
      sum += n
    }
    return sum
  }
}

function wgslFunctions(code: string): WgslFunction[] {
  const found: WgslFunction[] = []
  for (const m of code.matchAll(/\bfn\s+(\w+)\s*\(/g)) {
    const params = closing(code, m.index + m[0].length - 1, '(', ')')
    const open = code.indexOf('{', params)
    if (open < 0) continue
    const body = code.slice(open + 1, closing(code, open, '{', '}') - 1)
    const before = code.slice(Math.max(code.lastIndexOf('}', m.index), code.lastIndexOf(';', m.index)) + 1, m.index)
    found.push({
      name: m[1], body,
      returns: code.slice(params, open).replace(/^\s*->\s*/, '').replace(/@\w+(?:\([^)]*\))?\s*/g, '').trim(),
      params: code.slice(m.index + m[0].length, params - 1),
      lines: body.split('\n').filter((l) => /[^\s{}]/.test(l)).length,
      stage: /@(?:compute|vertex|fragment)\b/.test(before),
      calls: new Map(),
    })
  }
  const names = new Set(found.map((f) => f.name))
  for (const f of found) {
    for (const c of f.body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) if (names.has(c[1])) f.calls.set(c[1], (f.calls.get(c[1]) ?? 0) + 1)
  }
  return found
}

/** How `name` is used in `text`: places that index it by something not constant, and whether a pointer to it is taken. */
function arrayUse(text: string, name: string, types: WgslTypes): { dynamicIndexes: number; addressTaken: boolean } {
  let dynamicIndexes = 0
  for (const m of text.matchAll(new RegExp(`(?<![\\w.])${name}(?:\\s*\\.\\s*\\w+)*\\s*\\[`, 'g'))) {
    const open = m.index + m[0].length - 1
    if (types.number(text.slice(open + 1, closing(text, open, '[', ']') - 1).trim()) === null) dynamicIndexes++
  }
  return { dynamicIndexes, addressTaken: new RegExp(`(?<!&)&\\s*${name}\\b`).test(text) }
}

/** Ranks functions by how much they grow when inlined, and names the variables likely to be kept in local memory. */
export function analyzeWgslRisk(wgsl: string, { entryPoint, top = 8 }: WgslOptions = {}): WgslRiskAnalysis {
  const code = stripWgslComments(wgsl)
  const functions = wgslFunctions(code)
  const types = new WgslTypes(code)
  const callers = new Map<string, { from: string; times: number }[]>()
  for (const f of functions) {
    for (const [name, times] of f.calls) callers.set(name, [...(callers.get(name) ?? []), { from: f.name, times }])
  }
  const stages = functions.filter((f) => f.stage).map((f) => f.name)
  const roots = new Set(entryPoint !== undefined && stages.includes(entryPoint)
    ? [entryPoint]
    : stages.length ? stages : functions.filter((f) => !callers.has(f.name)).map((f) => f.name))

  const instances = new Map<string, number>()
  const open = new Set<string>()
  const instancesOf = (name: string): number => {
    const known = instances.get(name)
    if (known !== undefined) return known
    // WGSL has no recursion. A cycle is broken source, and must not hang the tool.
    if (open.has(name)) return 0
    open.add(name)
    const n = (callers.get(name) ?? []).reduce((sum, c) => sum + instancesOf(c.from) * c.times, roots.has(name) ? 1 : 0)
    open.delete(name)
    instances.set(name, n)
    return n
  }

  const reached = functions.filter((f) => instancesOf(f.name) > 0)
  const expandedLines = reached.reduce((sum, f) => sum + f.lines * instancesOf(f.name), 0)
  const topFunctions = reached.map((f): WgslFunctionWeight => {
    const expanded = f.lines * instancesOf(f.name)
    return {
      name: f.name, lines: f.lines, callSites: (callers.get(f.name) ?? []).reduce((sum, c) => sum + c.times, 0),
      instances: instancesOf(f.name), expandedLines: expanded, sharePct: share(expanded, expandedLines),
    }
  }).sort((a, b) => b.expandedLines - a.expandedLines || a.name.localeCompare(b.name)).slice(0, top)

  const spillRisks: WgslSpillRisk[] = []
  const consider = (owner: string | null, name: string, type: string, text: string, copies: number): void => {
    const array = types.isArray(type)
    if (!array && !types.isStruct(type)) return
    const bytes = types.bytes(type)
    const use = arrayUse(text, name, types)
    if (use.dynamicIndexes === 0 && (bytes === null || bytes < LARGE_BYTES)) return
    spillRisks.push({
      kind: use.dynamicIndexes > 0 ? 'dynamic-array' : array ? 'array' : 'large-struct',
      function: owner, name, type: type.replace(/\s+/g, ' '), bytes, ...use, instances: copies,
    })
  }
  const returns = new Map(functions.map((f) => [f.name, f.returns]))
  for (const f of reached) {
    const copies = instancesOf(f.name)
    for (const m of f.body.matchAll(/\b(?:var(?:\s*<\s*function\s*>)?|let)\s+(\w+)\s*([:=])/g)) {
      const said = typeAt(f.body, m.index + m[0].length)
      // `let x = make(...)` has the type `make` returns. `let x = other` stays unknown.
      consider(f.name, m[1], m[2] === ':' ? said : returns.get(said) ?? said, f.body, copies)
    }
    for (const param of splitTop(f.params)) {
      const p = /^(?:@\w+(?:\([^)]*\))?\s*)*(\w+)\s*:\s*/.exec(param)
      if (p && !f.stage) consider(f.name, p[1], typeAt(param, p[0].length), f.body, copies)
    }
  }
  const reachable = reached.map((f) => f.body).join('\n')
  for (const m of code.matchAll(/\bvar\s*<\s*private\s*>\s*(\w+)\s*([:=])/g)) {
    if (new RegExp(`\\b${m[1]}\\b`).test(reachable)) consider(null, m[1], typeAt(code, m.index + m[0].length), reachable, 1)
  }
  const order = { 'dynamic-array': 0, array: 1, 'large-struct': 2 }
  spillRisks.sort((a, b) => order[a.kind] - order[b.kind]
    || (b.bytes ?? 0) * b.instances - (a.bytes ?? 0) * a.instances || a.name.localeCompare(b.name))

  return { entryPoints: [...roots], functions: functions.length, expandedLines, topFunctions, spillRisks: spillRisks.slice(0, top) }
}

// ── What a driver returned for one executable ────────────────────────────────

export type IrAnalysis = { wgslRisk: WgslRiskAnalysis | null } & (
  | ({ available: true; representation: string } & SassAnalysis)
  | { available: false; reason: string }
)

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Analyses the text a driver gave for one executable (`internalRepresentations` of `vk-shader-isa --dump-ir`). When it
 * gave several, the one with the most known SASS instructions is read. When none of them is SASS, the result says why.
 */
export function analyzeExecutableIr(executable: unknown, { wgsl, entryPoint }: { wgsl?: string; entryPoint?: string } = {}): IrAnalysis {
  const wgslRisk = wgsl === undefined ? null : analyzeWgslRisk(wgsl, { entryPoint })
  const listed = isRecord(executable) && Array.isArray(executable.internalRepresentations) ? executable.internalRepresentations : []
  let best: { representation: string; known: number; sass: SassAnalysis } | null = null
  const refusals: string[] = []
  for (const ir of listed) {
    if (!isRecord(ir) || typeof ir.text !== 'string' || !ir.text.trim()) continue
    const parsed = parseSass(ir.text)
    if (parsed.refused) { refusals.push(parsed.refused); continue }
    const sass = analyzeParsed(parsed)
    const known = sass.totalInstructions - sass.mix.other
    if (known > (best?.known ?? 0)) best = { representation: typeof ir.name === 'string' ? ir.name : 'IR', known, sass }
  }
  if (best) return { available: true, representation: best.representation, ...best.sass, wgslRisk }
  return {
    available: false,
    reason: refusals.find((r) => r.includes('GLASM')) ?? refusals[0] ?? 'the driver returned no text representation',
    wgslRisk,
  }
}

// ── Reports ──────────────────────────────────────────────────────────────────

const kindName = (r: WgslSpillRisk): string => (r.kind === 'dynamic-array' ? 'indexed at run time' : r.kind === 'array' ? 'array' : 'large struct')

export function formatWgslRisk(risk: WgslRiskAnalysis): string {
  const lines = [`WGSL (estimate): ${risk.functions} functions, ${risk.expandedLines} lines with every call inlined from ${risk.entryPoints.join(', ') || 'no entry point'}`]
  for (const f of risk.topFunctions.slice(0, 5)) {
    lines.push(`  ${f.name}: ${f.expandedLines} lines (${f.sharePct}%) = ${f.lines} x ${f.instances} copies, ${f.callSites} call sites`)
  }
  for (const r of risk.spillRisks) {
    lines.push(`  spill risk: ${r.function === null ? '(module) ' : `${r.function}: `}${r.name}: ${r.type}, ${r.bytes ?? '?'} B, ${kindName(r)}${r.dynamicIndexes ? ` in ${r.dynamicIndexes} places` : ''}${r.addressTaken ? ', pointer taken' : ''}, x${r.instances}`)
  }
  return lines.join('\n')
}

const formatRange = (r: SassRange): string =>
  `${r.label}${r.address === null ? '' : ` @${r.address}`} (line ${r.firstLine}): ${r.spillOps} of ${r.instructions} (${r.densityPct}%), ${r.loads} loads ${r.stores} stores${r.loopDepth ? `, in ${r.loopDepth} loop${r.loopDepth > 1 ? 's' : ''}` : ''}`

/** The summary a person reads. */
export function formatSassAnalysis(a: SassAnalysis): string {
  const s = a.spills
  const lines = [
    `SASS: ${a.totalInstructions} instructions in ${a.blocks} blocks, highest register ${a.maxRegister === null ? 'none' : `R${a.maxRegister}`}`,
    `  local memory: ${s.total} ops (${s.densityPct}%) = ${s.loads} loads + ${s.stores} stores; ${s.fixedSlot} fixed stack slots (spills), ${s.indexed} indexed`,
    `  mix: ${CATEGORIES.filter((c) => a.mix[c] > 0).sort((x, y) => a.mix[y] - a.mix[x]).map((c) => `${c} ${a.mix[c]}`).join(', ') || 'none'}`,
    ...a.hotBlocks.map((b) => `  hot block ${formatRange(b)}`),
    ...a.spillClusters.map((c) => `  spill cluster in ${formatRange(c)}`),
  ]
  if (a.unrecognized.length) lines.push(`  opcodes not recognised: ${a.unrecognized.slice(0, 8).map((u) => `${u.opcode} ${u.count}`).join(', ')}`)
  return lines.join('\n')
}

export function formatIrAnalysis(a: IrAnalysis): string {
  const sass = a.available ? formatSassAnalysis(a) : `SASS: not available, ${a.reason}`
  return a.wgslRisk ? `${sass}\n${formatWgslRisk(a.wgslRisk)}` : sass
}

// ── Command line ─────────────────────────────────────────────────────────────

class UsageError extends Error {}

export interface LabelledAnalysis { label: string; analysis: IrAnalysis }

/**
 * Every executable with a driver's text in a saved report, whatever mode of `shader-isa.mjs` saved it. The WGSL counts
 * from `entryPoint`, or else from the one the report says was compiled.
 */
export function analyzeSavedReport(report: unknown, { wgsl, entryPoint }: { wgsl?: string; entryPoint?: string } = {}): LabelledAnalysis[] {
  const found: LabelledAnalysis[] = []
  const visit = (node: unknown, label: string, compiled?: string): void => {
    if (Array.isArray(node)) { for (const item of node) visit(item, label, compiled); return }
    if (!isRecord(node)) return
    if (Array.isArray(node.internalRepresentations)) {
      found.push({ label: typeof node.name === 'string' ? `${label} [${node.name}]` : label, analysis: analyzeExecutableIr(node, { wgsl, entryPoint: entryPoint ?? compiled }) })
      return
    }
    const named = [node.label, node.source, node.name].find((v) => typeof v === 'string')
    const entry = typeof node.entryPoint === 'string' ? node.entryPoint : compiled
    for (const child of Object.values(node)) visit(child, typeof named === 'string' ? named : label, entry)
  }
  visit(report, 'shader')
  return found
}

function read(path: string, what: string): string {
  const file = resolve(path)
  try {
    if (statSync(file).isDirectory()) throw new Error('it is a directory')
    return readFileSync(file, 'utf8')
  } catch (error) {
    throw new UsageError(`cannot read the ${what} ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const USAGE = `node engine/perf/sass-analyze.ts <ir.txt | dump-ir.json> [--wgsl <file>] [--entry <name>] [--json]
  Reads saved NVIDIA SASS text, or JSON from \`shader-isa.mjs --dump-ir --json\`. Needs no GPU.
  --wgsl <file>   Also rank the functions of the shader's source by inlined size and name likely spills
  --entry <name>  Count the WGSL from this entry point alone
  --json          Print the analysis as JSON`

/** Runs the command and returns what it prints. */
export function runSassAnalyze(argv: string[]): string {
  let args
  try {
    args = parseArgs({ args: argv, allowPositionals: true, options: {
      wgsl: { type: 'string' }, entry: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    } })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
  const { values, positionals } = args
  if (values.help) return USAGE
  if (positionals.length !== 1) throw new UsageError(`expected one file\n${USAGE}`)
  if (values.entry !== undefined && values.wgsl === undefined) throw new UsageError('--entry needs --wgsl')
  const text = read(positionals[0], 'IR file')
  const wgsl = values.wgsl === undefined ? undefined : read(values.wgsl, 'WGSL file')
  if (wgsl !== undefined && values.entry !== undefined && !analyzeWgslRisk(wgsl).entryPoints.includes(values.entry)) {
    throw new UsageError(`${values.wgsl} has no entry point '${values.entry}'`)
  }
  const options = { wgsl, entryPoint: values.entry }

  let analyses: LabelledAnalysis[]
  if (/^\s*[{[]\s*(?:["{[\]}]|$)/.test(text)) {
    let report: unknown
    try { report = JSON.parse(text) } catch (error) {
      throw new UsageError(`${positionals[0]} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    analyses = analyzeSavedReport(report, options)
    if (!analyses.length) throw new UsageError(`${positionals[0]} holds no internal representation. Save it with: shader-isa.mjs ... --dump-ir --json`)
  } else {
    analyses = [{ label: positionals[0], analysis: analyzeExecutableIr({ internalRepresentations: [{ name: 'text', text }] }, options) }]
  }
  if (!analyses.some((a) => a.analysis.available)) {
    const [{ analysis }] = analyses
    throw new UsageError(`no SASS in ${positionals[0]}${analysis.available ? '' : `: ${analysis.reason}`}`)
  }
  return values.json
    ? JSON.stringify({ file: resolve(positionals[0]), analyses }, null, 2)
    : analyses.map((a) => `${a.label}\n${formatIrAnalysis(a.analysis)}`).join('\n\n')
}

if (import.meta.main) {
  try {
    process.stdout.write(`${runSassAnalyze(process.argv.slice(2))}\n`)
  } catch (error) {
    process.stderr.write(`sass-analyze: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = error instanceof UsageError ? 2 : 1
  }
}
