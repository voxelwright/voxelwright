#!/usr/bin/env node
// WGSL static quality, hygiene, complexity, compiler-validation, and CPU<->GPU struct-ABI parity gate (#2883).
//
// Purely offline (zero browser, zero GPU/Vulkan required). Reuses `shader-isa.mjs` pass extraction and
// `sass-analyze.ts` comment stripping to lint all 11 engine passes (108 pipelines), `.vxshader` files,
// and standalone `.wgsl` modules.
//
// Usage:
//   node engine/perf/shader-lint.ts [--pass all|core|<name>] [--wgsl <file> ...] [--vxshader [file ...]] [--all]
//     [--rules struct-abi,spill-hazard,nan-hazard,complexity,compiler-validate]
//     [--validate] [--compilers naga,tint] [--abi-map <file>]
//     [--max-overrides N] [--max-fn-lines N] [--max-nesting N]
//     [--baseline <file>] [--json] [--md] [--out <file>] [--strict] [--help]

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileShader } from '../shader/compile.ts'
import { shaderBundle } from '../shader/bundle.ts'
import { stripWgslComments } from './sass-analyze.ts'
import {
  CORE_ENGINE_PASSES,
  ENGINE_PASSES,
  enginePassName,
  extractEnginePassShaders,
  findNaga,
  materializeOverrides,
  wrapVxShaderWgsl,
} from './shader-isa.mjs'

// ── Public types & constants ─────────────────────────────────────────────────

export const ALL_RULES = ['struct-abi', 'spill-hazard', 'nan-hazard', 'complexity', 'compiler-validate'] as const
export type LintRuleId = (typeof ALL_RULES)[number]

export const DEFAULT_RULES: readonly LintRuleId[] = ['struct-abi', 'spill-hazard', 'nan-hazard', 'complexity']

export const SUPPORTED_COMPILERS = ['naga', 'tint'] as const
export type CompilerName = (typeof SUPPORTED_COMPILERS)[number]

export type Severity = 'error' | 'warning' | 'info'

export interface ComplexityThresholds {
  readonly maxOverrides: number
  readonly maxFnLines: number
  readonly maxNesting: number
}

export const DEFAULT_THRESHOLDS: ComplexityThresholds = {
  maxOverrides: 24,
  maxFnLines: 300,
  maxNesting: 8,
}

export interface WgslStructFieldLayout {
  readonly name: string
  readonly type: string
  readonly line: number
  readonly offset: number
  readonly size: number | null
  readonly align: number
  readonly paddingBefore: number
  readonly explicitAlign: number | null
  readonly explicitSize: number | null
  readonly arrayStride: number | null
  readonly arrayLength: number | null
  readonly runtimeSized: boolean
}

export interface WgslStructLayout {
  readonly name: string
  readonly line: number
  readonly align: number
  readonly size: number | null
  readonly runtimeSized: boolean
  readonly trailingPadding: number
  readonly fields: readonly WgslStructFieldLayout[]
  readonly addressSpaces: readonly ('uniform' | 'storage')[]
}

export interface AbiFieldExpectation {
  readonly offset: number
  readonly size?: number
}

export interface AbiStructExpectation {
  readonly byteSize?: number
  readonly stride?: number
  readonly align?: number
  readonly fields?: Readonly<Record<string, number | AbiFieldExpectation>>
}

export type AbiMap = Readonly<Record<string, AbiStructExpectation>>

export interface ComplexityMetrics {
  readonly bytes: number
  readonly lines: number
  readonly overrides: number
  readonly booleanOverrides: number
  readonly booleanCombinations: number | null
  readonly reachableOverrides: number
  readonly reachableBooleanOverrides: number
  readonly reachableBooleanCombinations: number | null
  readonly functions: number
  readonly maxFnLines: number
  readonly maxFnName: string | null
  readonly maxNestingDepth: number
  readonly maxNestingFn: string | null
}

export interface CompilerValidationResult {
  readonly compiler: CompilerName
  readonly ok: boolean
  readonly variantsChecked: number
  readonly errors: number
  readonly warnings: number
}

export interface LintFinding {
  readonly rule: LintRuleId
  readonly code: string
  readonly severity: Severity
  readonly shader: string
  readonly pass?: string
  readonly line: number
  readonly column?: number
  readonly message: string
  readonly snippet?: string
}

export interface ShaderLintResult {
  readonly shader: string
  readonly pass?: string
  readonly entryPoint?: string
  readonly pipelines: readonly string[]
  readonly findings: readonly LintFinding[]
  readonly suppressedCount: number
  readonly structs: Readonly<Record<string, WgslStructLayout>>
  readonly complexity: ComplexityMetrics
  readonly validation: readonly CompilerValidationResult[]
  readonly ruleCounts: Readonly<Record<LintRuleId, number>>
  readonly status: 'PASS' | 'WARN' | 'FAIL'
}

export interface BaselineDiff {
  readonly baselineFile: string
  readonly newFindings: readonly LintFinding[]
  readonly resolvedCount: number
  readonly unchangedCount: number
}

export interface LintReport {
  readonly rules: readonly LintRuleId[]
  readonly thresholds: ComplexityThresholds
  readonly strict: boolean
  readonly totalPipelines: number
  readonly totalShaders: number
  readonly shaders: readonly ShaderLintResult[]
  readonly findings: readonly LintFinding[]
  readonly suppressedCount: number
  readonly totals: {
    readonly errors: number
    readonly warnings: number
    readonly infos: number
    readonly byRule: Readonly<Record<LintRuleId, number>>
  }
  readonly baseline?: BaselineDiff
  readonly passed: boolean
}

export interface LintWgslOptions {
  readonly shader?: string
  readonly pass?: string
  readonly entryPoint?: string
  readonly pipelines?: readonly string[]
  readonly rules?: readonly LintRuleId[]
  readonly thresholds?: Partial<ComplexityThresholds>
  readonly abiMap?: AbiMap
  readonly overrides?: Readonly<Record<string, number | boolean>>
  readonly overrideVariants?: readonly Readonly<Record<string, number | boolean>>[]
  readonly compilers?: readonly CompilerName[]
  readonly compilerBins?: Readonly<Partial<Record<CompilerName, string>>>
}

export class UsageError extends Error {
  readonly exitCode = 2
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

// ── Shared helpers ───────────────────────────────────────────────────────────

type JsonObject = Record<string, unknown>

function isObject(v: unknown): v is JsonObject {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function roundUp(align: number, value: number): number {
  if (align <= 1) return value
  return Math.ceil(value / align) * align
}

function isRuleId(value: string): value is LintRuleId {
  return ALL_RULES.some((r) => r === value)
}

function isCompilerName(value: string): value is CompilerName {
  return SUPPORTED_COMPILERS.some((c) => c === value)
}

function buildLineStarts(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1)
  }
  return starts
}

function lineAtOffset(lineStarts: readonly number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (lineStarts[mid] <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, hi + 1)
}

function closingBracket(text: string, open: number, left: string, right: string): number {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === left) depth++
    else if (ch === right && --depth === 0) return i + 1
  }
  return text.length
}

function splitTopLevel(text: string, sep = ','): string[] {
  const out: string[] = []
  let angle = 0
  let paren = 0
  let bracket = 0
  let brace = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '<') angle++
    else if (ch === '>' && angle > 0) angle--
    else if (ch === '(') paren++
    else if (ch === ')' && paren > 0) paren--
    else if (ch === '[') bracket++
    else if (ch === ']' && bracket > 0) bracket--
    else if (ch === '{') brace++
    else if (ch === '}' && brace > 0) brace--
    else if (ch === sep && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
      out.push(text.slice(start, i))
      start = i + 1
    }
  }
  out.push(text.slice(start))
  return out.map((s) => s.trim()).filter(Boolean)
}

function splitTopLevelTypeArgs(text: string): string[] {
  // Inside `<...>`, angle depth handles nested templates like `array<vec4<f32>, 8>`.
  return splitTopLevel(text, ',')
}

function snippetAt(origLines: readonly string[], line: number): string {
  const raw = origLines[line - 1] ?? ''
  const trimmed = raw.trim()
  return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed
}

function hashWgsl(wgsl: string): string {
  return createHash('sha256').update(wgsl).digest('hex').slice(0, 16)
}

// ── Inline suppression comments ──────────────────────────────────────────────

interface Suppression {
  readonly tokens: ReadonlySet<string>
  readonly reason: string
}

const SUPPRESS_RE = /\/\/\s*shader-lint\s*:\s*allow\(\s*([^)]+?)\s*\)(?:\s*:\s*(.*))?$/

function parseSuppressions(origLines: readonly string[]): Map<number, Suppression[]> {
  const byLine = new Map<number, Suppression[]>()
  for (let i = 0; i < origLines.length; i++) {
    const m = SUPPRESS_RE.exec(origLines[i])
    if (!m) continue
    const tokens = new Set(m[1].split(',').map((t) => t.trim()).filter(Boolean))
    const reason = (m[2] ?? '').trim()
    const lineNo = i + 1
    const existing = byLine.get(lineNo) ?? []
    existing.push({ tokens, reason })
    byLine.set(lineNo, existing)
  }
  return byLine
}

function isSuppressedAt(
  origLines: readonly string[],
  suppressions: ReadonlyMap<number, readonly Suppression[]>,
  line: number,
  rule: LintRuleId,
  code: string,
): boolean {
  const checkLine = (ln: number): boolean => {
    const entries = suppressions.get(ln)
    if (!entries) return false
    return entries.some((e) => e.tokens.has(rule) || e.tokens.has(code) || e.tokens.has('all'))
  }
  if (checkLine(line)) return true
  // Walk upward through immediately preceding comment-only lines.
  for (let ln = line - 1; ln >= 1; ln--) {
    const raw = (origLines[ln - 1] ?? '').trim()
    if (!raw) break
    if (checkLine(ln)) return true
    if (!raw.startsWith('//')) break
  }
  return false
}

// ── Constant integer expression evaluator (for array sizes & attributes) ─────

function collectNumericConsts(code: string): Map<string, string> {
  const consts = new Map<string, string>()
  for (const m of code.matchAll(/\b(?:const|override)\s+(\w+)\s*(?::\s*[^=;]+)?=\s*([^;]+);/g)) {
    consts.set(m[1], m[2].trim())
  }
  return consts
}

function evalIntExpr(rawExpr: string, consts: ReadonlyMap<string, string>, depth = 0): number | null {
  if (depth > 12) return null
  const expr = rawExpr.trim()
  if (!expr) return null

  let pos = 0
  const skipWs = (): void => { while (pos < expr.length && /\s/.test(expr[pos])) pos++ }

  const parseAdd = (): number | null => {
    let left = parseMul()
    if (left === null) return null
    while (true) {
      skipWs()
      const op = expr[pos]
      if (op !== '+' && op !== '-') break
      pos++
      const right = parseMul()
      if (right === null) return null
      left = op === '+' ? left + right : left - right
    }
    return left
  }

  const parseMul = (): number | null => {
    let left = parseUnary()
    if (left === null) return null
    while (true) {
      skipWs()
      const op = expr[pos]
      if (op !== '*' && op !== '/') break
      pos++
      const right = parseUnary()
      if (right === null) return null
      if (op === '/') {
        if (right === 0) return null
        left = Math.trunc(left / right)
      } else {
        left *= right
      }
    }
    return left
  }

  const parseUnary = (): number | null => {
    skipWs()
    if (expr[pos] === '+') { pos++; return parseUnary() }
    if (expr[pos] === '-') { pos++; const v = parseUnary(); return v === null ? null : -v }
    return parseAtom()
  }

  const parseAtom = (): number | null => {
    skipWs()
    if (expr[pos] === '(') {
      pos++
      const v = parseAdd()
      skipWs()
      if (v === null || expr[pos] !== ')') return null
      pos++
      return v
    }
    const rest = expr.slice(pos)
    const hex = /^0[xX]([0-9a-fA-F]+)[iu]?(?!\w)/.exec(rest)
    if (hex) {
      pos += hex[0].length
      return Number.parseInt(hex[1], 16)
    }
    const dec = /^(\d+)[iu]?(?!\w|\.)/.exec(rest)
    if (dec) {
      pos += dec[0].length
      return Number(dec[1])
    }
    const cast = /^(?:u32|i32)\s*\(/.exec(rest)
    if (cast) {
      pos += cast[0].length
      const v = parseAdd()
      skipWs()
      if (v === null || expr[pos] !== ')') return null
      pos++
      return v
    }
    const ident = /^([A-Za-z_]\w*)/.exec(rest)
    if (ident) {
      pos += ident[0].length
      const def = consts.get(ident[1])
      return def === undefined ? null : evalIntExpr(def, consts, depth + 1)
    }
    return null
  }

  const result = parseAdd()
  skipWs()
  return pos === expr.length && result !== null && Number.isFinite(result) ? result : null
}

// ── Rule 1: WGSL Host-Shareable Struct Layout & ABI Parity ───────────────────

interface RawStructField {
  readonly name: string
  readonly type: string
  readonly line: number
  readonly explicitAlign: number | null
  readonly explicitSize: number | null
}

interface RawStructDecl {
  readonly name: string
  readonly line: number
  readonly fields: readonly RawStructField[]
}

interface TypeMetrics {
  readonly align: number
  readonly size: number | null
  readonly runtimeSized: boolean
  readonly arrayStride: number | null
  readonly arrayLength: number | null
  readonly arrayElementType: string | null
  readonly structName: string | null
  readonly isVec3: boolean
  readonly isVec4: boolean
  readonly isBool: boolean
}

function normalizeType(type: string): string {
  return type.replace(/\s+/g, '')
}

function scalarMetrics(t: string): { align: number; size: number; isBool: boolean } | null {
  if (t === 'f32' || t === 'i32' || t === 'u32') return { align: 4, size: 4, isBool: false }
  if (t === 'f16') return { align: 2, size: 2, isBool: false }
  if (t === 'bool') return { align: 4, size: 4, isBool: true }
  return null
}

function shorthandScalar(suffix: string): { align: number; size: number } | null {
  if (suffix === 'f' || suffix === 'i' || suffix === 'u') return { align: 4, size: 4 }
  if (suffix === 'h') return { align: 2, size: 2 }
  return null
}

function parseRawStructs(code: string, lineStarts: readonly number[], consts: ReadonlyMap<string, string>): Map<string, RawStructDecl> {
  const structs = new Map<string, RawStructDecl>()
  for (const m of code.matchAll(/\bstruct\s+(\w+)\s*\{/g)) {
    const name = m[1]
    const declOffset = m.index
    const open = declOffset + m[0].length - 1
    const close = closingBracket(code, open, '{', '}')
    const body = code.slice(open + 1, close - 1)
    const bodyStart = open + 1
    const fields: RawStructField[] = []

    // Split top-level members while preserving their character offset inside `body`.
    let angle = 0
    let paren = 0
    let bracket = 0
    let brace = 0
    let segStart = 0
    const pushMember = (segEnd: number): void => {
      const raw = body.slice(segStart, segEnd)
      const trimmed = raw.trim()
      if (!trimmed) return
      const leadingWs = raw.length - raw.trimStart().length
      const memberOffset = bodyStart + segStart + leadingWs
      const line = lineAtOffset(lineStarts, memberOffset)

      let explicitAlign: number | null = null
      let explicitSize: number | null = null
      let cursor = 0
      // Consume leading `@attr(...)` / `@attr` sequences.
      while (cursor < trimmed.length) {
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) cursor++
        if (trimmed[cursor] !== '@') break
        cursor++
        const attrNameMatch = /^(\w+)/.exec(trimmed.slice(cursor))
        if (!attrNameMatch) break
        const attrName = attrNameMatch[1]
        cursor += attrName.length
        while (cursor < trimmed.length && /\s/.test(trimmed[cursor])) cursor++
        if (trimmed[cursor] === '(') {
          const endParen = closingBracket(trimmed, cursor, '(', ')')
          const arg = trimmed.slice(cursor + 1, endParen - 1).trim()
          if (attrName === 'align') explicitAlign = evalIntExpr(arg, consts)
          else if (attrName === 'size') explicitSize = evalIntExpr(arg, consts)
          cursor = endParen
        }
      }
      const rest = trimmed.slice(cursor).trim()
      const colon = rest.indexOf(':')
      if (colon < 1) return
      const fieldName = rest.slice(0, colon).trim()
      const fieldType = rest.slice(colon + 1).trim()
      if (!/^\w+$/.test(fieldName) || !fieldType) return
      fields.push({ name: fieldName, type: fieldType, line, explicitAlign, explicitSize })
    }

    for (let i = 0; i < body.length; i++) {
      const ch = body[i]
      if (ch === '<') angle++
      else if (ch === '>' && angle > 0) angle--
      else if (ch === '(') paren++
      else if (ch === ')' && paren > 0) paren--
      else if (ch === '[') bracket++
      else if (ch === ']' && bracket > 0) bracket--
      else if (ch === '{') brace++
      else if (ch === '}' && brace > 0) brace--
      else if (ch === ',' && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
        pushMember(i)
        segStart = i + 1
      }
    }
    pushMember(body.length)
    structs.set(name, { name, line: lineAtOffset(lineStarts, declOffset), fields })
  }
  return structs
}

function parseAliases(code: string): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const m of code.matchAll(/\balias\s+(\w+)\s*=\s*([^;]+);/g)) {
    aliases.set(m[1], m[2].trim())
  }
  return aliases
}

interface ResourceBinding {
  readonly addressSpace: 'uniform' | 'storage'
  readonly name: string
  readonly type: string
  readonly line: number
}

function parseResourceBindings(code: string, lineStarts: readonly number[]): ResourceBinding[] {
  const bindings: ResourceBinding[] = []
  for (const m of code.matchAll(/\bvar\s*<\s*(uniform|storage)(?:\s*,\s*(?:read|read_write|write))?\s*>\s*(\w+)\s*:\s*([^;=]+);/g)) {
    const space = m[1]
    if (space !== 'uniform' && space !== 'storage') continue
    bindings.push({
      addressSpace: space,
      name: m[2],
      type: m[3].trim(),
      line: lineAtOffset(lineStarts, m.index),
    })
  }
  return bindings
}

interface LayoutEngine {
  readonly structs: ReadonlyMap<string, WgslStructLayout>
  readonly rawStructs: ReadonlyMap<string, RawStructDecl>
  readonly bindings: readonly ResourceBinding[]
  readonly structsInArrays: ReadonlySet<string>
  resolveType(type: string, depth?: number): TypeMetrics | null
}

function buildLayoutEngine(wgsl: string): LayoutEngine {
  const code = stripWgslComments(wgsl)
  const lineStarts = buildLineStarts(code)
  const consts = collectNumericConsts(code)
  const aliases = parseAliases(code)
  const rawStructs = parseRawStructs(code, lineStarts, consts)
  const bindings = parseResourceBindings(code, lineStarts)

  // Determine which structs are reachable from `var<uniform>` or `var<storage>` bindings,
  // and which structs are used as array elements.
  const addressSpaceMap = new Map<string, Set<'uniform' | 'storage'>>()
  const structsInArrays = new Set<string>()

  const unwrapTypeRefs = (type: string, depth = 0): { structs: string[]; inArray: string[] } => {
    if (depth > 16) return { structs: [], inArray: [] }
    const norm = normalizeType(type)
    const aliased = aliases.get(norm)
    if (aliased !== undefined) return unwrapTypeRefs(aliased, depth + 1)
    if (norm.startsWith('array<') && norm.endsWith('>')) {
      const args = splitTopLevelTypeArgs(norm.slice(6, -1))
      const elem = args[0] ?? ''
      const inner = unwrapTypeRefs(elem, depth + 1)
      return { structs: inner.structs, inArray: [...inner.structs, ...inner.inArray] }
    }
    if (rawStructs.has(norm)) return { structs: [norm], inArray: [] }
    return { structs: [], inArray: [] }
  }

  const markReachable = (structName: string, space: 'uniform' | 'storage', visited: Set<string>): void => {
    const key = `${space}:${structName}`
    if (visited.has(key)) return
    visited.add(key)
    const set = addressSpaceMap.get(structName) ?? new Set<'uniform' | 'storage'>()
    set.add(space)
    addressSpaceMap.set(structName, set)
    const decl = rawStructs.get(structName)
    if (!decl) return
    for (const f of decl.fields) {
      const refs = unwrapTypeRefs(f.type)
      for (const s of refs.inArray) structsInArrays.add(s)
      for (const s of refs.structs) markReachable(s, space, visited)
    }
  }

  const visited = new Set<string>()
  for (const b of bindings) {
    const refs = unwrapTypeRefs(b.type)
    for (const s of refs.inArray) structsInArrays.add(s)
    for (const s of refs.structs) markReachable(s, b.addressSpace, visited)
  }

  const computed = new Map<string, WgslStructLayout>()
  const computing = new Set<string>()

  const resolveType = (rawType: string, depth = 0): TypeMetrics | null => {
    if (depth > 16) return null
    const t = normalizeType(rawType)
    const aliased = aliases.get(t)
    if (aliased !== undefined) return resolveType(aliased, depth + 1)

    const sc = scalarMetrics(t)
    if (sc) {
      return {
        align: sc.align, size: sc.size, runtimeSized: false,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: null, isVec3: false, isVec4: false, isBool: sc.isBool,
      }
    }

    const atomic = /^atomic<(u32|i32)>$/.exec(t)
    if (atomic) {
      return {
        align: 4, size: 4, runtimeSized: false,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: null, isVec3: false, isVec4: false, isBool: false,
      }
    }

    const vec = /^vec([234])(?:<(\w+)>|([fiuh]))$/.exec(t)
    if (vec) {
      const n = Number(vec[1])
      const comp = vec[2] ? scalarMetrics(vec[2]) : shorthandScalar(vec[3] ?? '')
      if (!comp) return null
      const align = n === 2 ? comp.size * 2 : comp.size * 4
      const size = comp.size * n
      return {
        align, size, runtimeSized: false,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: null, isVec3: n === 3, isVec4: n === 4,
        isBool: vec[2] === 'bool',
      }
    }

    const mat = /^mat([234])x([234])(?:<(\w+)>|([fh]))$/.exec(t)
    if (mat) {
      const cols = Number(mat[1])
      const rows = Number(mat[2])
      const comp = mat[3] ? scalarMetrics(mat[3]) : shorthandScalar(mat[4] ?? '')
      if (!comp) return null
      const colAlign = rows === 2 ? comp.size * 2 : comp.size * 4
      const colSize = comp.size * rows
      const colStride = roundUp(colAlign, colSize)
      return {
        align: colAlign, size: cols * colStride, runtimeSized: false,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: null, isVec3: false, isVec4: false, isBool: false,
      }
    }

    if (t.startsWith('array<') && t.endsWith('>')) {
      const args = splitTopLevelTypeArgs(t.slice(6, -1))
      if (args.length < 1 || args.length > 2) return null
      const elem = resolveType(args[0], depth + 1)
      if (!elem || elem.size === null) return null
      const stride = roundUp(elem.align, elem.size)
      if (args.length === 1) {
        return {
          align: elem.align, size: null, runtimeSized: true,
          arrayStride: stride, arrayLength: null, arrayElementType: args[0],
          structName: null, isVec3: false, isVec4: false, isBool: false,
        }
      }
      const len = evalIntExpr(args[1], consts)
      if (len === null || len < 0) return null
      return {
        align: elem.align, size: len * stride, runtimeSized: false,
        arrayStride: stride, arrayLength: len, arrayElementType: args[0],
        structName: null, isVec3: false, isVec4: false, isBool: false,
      }
    }

    if (rawStructs.has(t)) {
      const layout = computeStruct(t)
      if (!layout) return null
      return {
        align: layout.align, size: layout.size, runtimeSized: layout.runtimeSized,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: t, isVec3: false, isVec4: false, isBool: false,
      }
    }
    return null
  }

  const computeStruct = (name: string): WgslStructLayout | null => {
    const cached = computed.get(name)
    if (cached) return cached
    if (computing.has(name)) return null
    const decl = rawStructs.get(name)
    if (!decl) return null
    computing.add(name)

    const fields: WgslStructFieldLayout[] = []
    let cursor = 0
    let maxAlign = 1
    let runtimeSized = false

    for (const f of decl.fields) {
      const info = resolveType(f.type)
      const baseAlign = info?.align ?? 4
      const memberAlign = Math.max(baseAlign, f.explicitAlign ?? 0)
      const offset = roundUp(memberAlign, cursor)
      const paddingBefore = offset - cursor
      const baseSize = info ? info.size : 4
      const memberSize = baseSize === null ? null : Math.max(baseSize, f.explicitSize ?? 0)
      if (memberAlign > maxAlign) maxAlign = memberAlign
      if (info?.runtimeSized) runtimeSized = true

      fields.push({
        name: f.name,
        type: f.type,
        line: f.line,
        offset,
        size: memberSize,
        align: memberAlign,
        paddingBefore,
        explicitAlign: f.explicitAlign,
        explicitSize: f.explicitSize,
        arrayStride: info?.arrayStride ?? null,
        arrayLength: info?.arrayLength ?? null,
        runtimeSized: info?.runtimeSized ?? false,
      })

      cursor = memberSize === null ? offset : offset + memberSize
    }

    const spaces = [...(addressSpaceMap.get(name) ?? [])].sort()
    const totalSize = runtimeSized ? null : roundUp(maxAlign, cursor)
    const trailingPadding = totalSize === null ? 0 : totalSize - cursor

    const layout: WgslStructLayout = {
      name: decl.name,
      line: decl.line,
      align: maxAlign,
      size: totalSize,
      runtimeSized,
      trailingPadding,
      fields,
      addressSpaces: spaces,
    }
    computing.delete(name)
    computed.set(name, layout)
    return layout
  }

  for (const name of rawStructs.keys()) computeStruct(name)
  return { structs: computed, rawStructs, bindings, structsInArrays, resolveType }
}

/**
 * Pure WGSL Host-Shareable struct layout calculator (WGSL spec §13.3.1 & §13.4.3).
 * Returns exact byte offsets, alignments, padding gaps, and total struct strides for every `struct` in `wgsl`.
 */
export function computeWgslStructLayout(wgsl: string): Record<string, WgslStructLayout> {
  const engine = buildLayoutEngine(wgsl)
  const out: Record<string, WgslStructLayout> = {}
  for (const [name, layout] of engine.structs) out[name] = layout
  return out
}

function checkStructAbi(
  engine: LayoutEngine,
  origLines: readonly string[],
  shader: string,
  pass: string | undefined,
  abiMap: AbiMap | undefined,
  emit: (f: LintFinding) => void,
): void {
  // 1. Check direct top-level `var<uniform>` bindings (e.g. `var<uniform> arr: array<f32, 4>;`).
  for (const b of engine.bindings) {
    if (b.addressSpace !== 'uniform') continue
    const info = engine.resolveType(b.type)
    if (!info) continue
    if (info.arrayStride !== null && info.arrayStride % 16 !== 0) {
      emit({
        rule: 'struct-abi',
        code: 'uniform-array-stride',
        severity: 'error',
        shader,
        ...(pass ? { pass } : {}),
        line: b.line,
        message: `var<uniform> '${b.name}' has array type '${b.type}' with element stride ${info.arrayStride} B (WGSL uniform arrays require a multiple of 16 B)`,
        snippet: snippetAt(origLines, b.line),
      })
    }
  }

  // 2. Check structs reachable from `var<uniform>` or `var<storage>`.
  for (const layout of engine.structs.values()) {
    const inUniform = layout.addressSpaces.includes('uniform')
    const inStorage = layout.addressSpaces.includes('storage')
    if (!inUniform && !inStorage) continue

    for (let i = 0; i < layout.fields.length; i++) {
      const f = layout.fields[i]
      const info = engine.resolveType(f.type)

      // Host-shareable check (`bool` is illegal in uniform/storage).
      if (info?.isBool) {
        emit({
          rule: 'struct-abi',
          code: 'non-host-shareable-type',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: f.line,
          message: `struct '${layout.name}.${f.name}' uses non-host-shareable type '${f.type}' in var<${layout.addressSpaces.join('/')}> (use u32)`,
          snippet: snippetAt(origLines, f.line),
        })
      }

      // Uniform array stride constraint (§13.4.3).
      if (inUniform && f.arrayStride !== null && f.arrayStride % 16 !== 0) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-array-stride',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: f.line,
          message: `struct '${layout.name}.${f.name}' (${f.type}) has element stride ${f.arrayStride} B inside var<uniform>; WGSL requires a multiple of 16 B`,
          snippet: snippetAt(origLines, f.line),
        })
      }

      // Uniform nested struct alignment & spacing constraint (§13.4.3).
      if (inUniform && info?.structName) {
        const reqAlign = roundUp(16, info.align)
        if (f.offset % reqAlign !== 0) {
          emit({
            rule: 'struct-abi',
            code: 'uniform-struct-alignment',
            severity: 'error',
            shader,
            ...(pass ? { pass } : {}),
            line: f.line,
            message: `nested struct '${layout.name}.${f.name}' (${f.type}) at offset ${f.offset} B is not aligned to ${reqAlign} B in var<uniform>`,
            snippet: snippetAt(origLines, f.line),
          })
        }
        const next = layout.fields[i + 1]
        if (next && info.size !== null) {
          const reqGap = roundUp(16, info.size)
          if (next.offset - f.offset < reqGap) {
            emit({
              rule: 'struct-abi',
              code: 'uniform-struct-alignment',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: next.line,
              message: `member '${layout.name}.${next.name}' at offset ${next.offset} B violates uniform 16 B tail spacing after nested struct '${f.name}' (requires offset >= ${f.offset + reqGap} B)`,
              snippet: snippetAt(origLines, next.line),
            })
          }
        }
      }

      // Implicit padding before vec3/vec4 or after vec3 (when not tightly packed with a 4-byte scalar).
      const prev = i > 0 ? layout.fields[i - 1] : null
      const prevInfo = prev ? engine.resolveType(prev.type) : null
      if (prev && prevInfo?.isVec3 && f.paddingBefore > 0 && f.explicitAlign === null) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-vec3-padding',
          severity: 'warning',
          shader,
          ...(pass ? { pass } : {}),
          line: f.line,
          message: `implicit ${f.paddingBefore} B padding gap after '${prev.name}: ${prev.type}' before '${f.name}: ${f.type}' in ${layout.name} (offset ${f.offset} B); pack a 4 B scalar tail or use vec4`,
          snippet: snippetAt(origLines, f.line),
        })
      } else if ((info?.isVec3 || info?.isVec4) && f.paddingBefore > 0 && f.explicitAlign === null) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-vec3-padding',
          severity: 'warning',
          shader,
          ...(pass ? { pass } : {}),
          line: f.line,
          message: `implicit ${f.paddingBefore} B padding gap before '${f.name}: ${f.type}' in ${layout.name} (offset ${f.offset} B, align ${f.align} B); add explicit pad fields to prevent TS packing drift`,
          snippet: snippetAt(origLines, f.line),
        })
      }
    }

    // Trailing vec3 padding in an array element struct.
    const last = layout.fields[layout.fields.length - 1]
    if (last && layout.trailingPadding > 0 && engine.structsInArrays.has(layout.name) && last.explicitSize === null) {
      const lastInfo = engine.resolveType(last.type)
      if (lastInfo?.isVec3) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-vec3-padding',
          severity: 'warning',
          shader,
          ...(pass ? { pass } : {}),
          line: last.line,
          message: `trailing '${last.name}: ${last.type}' in array element struct '${layout.name}' leaves ${layout.trailingPadding} B implicit tail padding (stride ${layout.size} B); add an explicit 4 B pad scalar`,
          snippet: snippetAt(origLines, last.line),
        })
      }
    }
  }

  // 3. Explicit CPU<->GPU ABI parity verification against `--abi-map`.
  if (abiMap) {
    for (const [structName, expected] of Object.entries(abiMap)) {
      const layout = engine.structs.get(structName)
      if (!layout) continue
      const expectedSize = expected.byteSize ?? expected.stride
      if (expectedSize !== undefined && layout.size !== expectedSize) {
        emit({
          rule: 'struct-abi',
          code: 'struct-size-mismatch',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: layout.line,
          message: `struct '${structName}' byte size mismatch: WGSL layout is ${layout.size ?? 'runtime-sized'} B, expected ${expectedSize} B`,
          snippet: snippetAt(origLines, layout.line),
        })
      }
      if (expected.align !== undefined && layout.align !== expected.align) {
        emit({
          rule: 'struct-abi',
          code: 'struct-size-mismatch',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: layout.line,
          message: `struct '${structName}' alignment mismatch: WGSL layout is ${layout.align} B, expected ${expected.align} B`,
          snippet: snippetAt(origLines, layout.line),
        })
      }
      if (expected.fields) {
        const byName = new Map(layout.fields.map((f) => [f.name, f]))
        for (const [fieldName, spec] of Object.entries(expected.fields)) {
          const actual = byName.get(fieldName)
          const expOffset = typeof spec === 'number' ? spec : spec.offset
          const expFieldSize = typeof spec === 'number' ? undefined : spec.size
          if (!actual) {
            emit({
              rule: 'struct-abi',
              code: 'struct-size-mismatch',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: layout.line,
              message: `struct '${structName}' is missing expected ABI field '${fieldName}' (expected offset ${expOffset} B)`,
              snippet: snippetAt(origLines, layout.line),
            })
            continue
          }
          if (actual.offset !== expOffset) {
            emit({
              rule: 'struct-abi',
              code: 'struct-size-mismatch',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: actual.line,
              message: `struct '${structName}.${fieldName}' byte offset mismatch: WGSL offset is ${actual.offset} B, expected ${expOffset} B`,
              snippet: snippetAt(origLines, actual.line),
            })
          }
          if (expFieldSize !== undefined && actual.size !== expFieldSize) {
            emit({
              rule: 'struct-abi',
              code: 'struct-size-mismatch',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: actual.line,
              message: `struct '${structName}.${fieldName}' byte size mismatch: WGSL size is ${actual.size ?? 'runtime-sized'} B, expected ${expFieldSize} B`,
              snippet: snippetAt(origLines, actual.line),
            })
          }
        }
      }
    }
  }
}

// ── Function parsing (shared by Rules 2, 3, 4) ───────────────────────────────

interface ParsedFunction {
  readonly name: string
  readonly stage: 'compute' | 'fragment' | 'vertex' | null
  readonly headerLine: number
  readonly bodyStartOffset: number
  readonly body: string
  readonly params: string
  readonly lines: number
  readonly maxNesting: number
  readonly calls: ReadonlySet<string>
}

function measureNesting(body: string): number {
  let depth = 0
  let max = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '{') {
      depth++
      if (depth > max) max = depth
    } else if (ch === '}') {
      if (depth > 0) depth--
    }
  }
  return max
}

function parseFunctions(code: string, lineStarts: readonly number[]): ParsedFunction[] {
  const fns: ParsedFunction[] = []
  const rawNames = new Set<string>()
  interface RawFn {
    name: string
    stage: 'compute' | 'fragment' | 'vertex' | null
    headerLine: number
    bodyStartOffset: number
    body: string
    params: string
    lines: number
    maxNesting: number
  }
  const raw: RawFn[] = []

  for (const m of code.matchAll(/\bfn\s+(\w+)\s*\(/g)) {
    const name = m[1]
    const openParen = m.index + m[0].length - 1
    const closeParen = closingBracket(code, openParen, '(', ')')
    const openBrace = code.indexOf('{', closeParen)
    if (openBrace < 0) continue
    const closeBrace = closingBracket(code, openBrace, '{', '}')
    const body = code.slice(openBrace + 1, closeBrace - 1)
    const prevBoundary = Math.max(code.lastIndexOf('}', m.index), code.lastIndexOf(';', m.index))
    const header = code.slice(prevBoundary + 1, m.index)
    const stageMatch = /@(compute|fragment|vertex)\b/.exec(header)
    const stage = stageMatch && (stageMatch[1] === 'compute' || stageMatch[1] === 'fragment' || stageMatch[1] === 'vertex')
      ? stageMatch[1]
      : null
    const loc = body.split('\n').filter((l) => l.trim().length > 0).length
    rawNames.add(name)
    raw.push({
      name,
      stage,
      headerLine: lineAtOffset(lineStarts, m.index),
      bodyStartOffset: openBrace + 1,
      body,
      params: code.slice(openParen + 1, closeParen - 1),
      lines: loc,
      maxNesting: measureNesting(body),
    })
  }

  for (const f of raw) {
    const calls = new Set<string>()
    for (const c of f.body.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
      if (rawNames.has(c[1]) && c[1] !== f.name) calls.add(c[1])
    }
    fns.push({ ...f, calls })
  }
  return fns
}

// ── Rule 2: Spill Hazards (Dynamic Local/Private Arrays & Large Locals) ──────

const LARGE_LOCAL_ARRAY_BYTES = 64

interface LocalArrayDecl {
  readonly name: string
  readonly kind: 'function' | 'private' | 'let'
  readonly type: string
  readonly bytes: number | null
  readonly line: number
  readonly fnName: string | null
  readonly searchText: string
  readonly searchOffset: number
}

function readTypeAt(text: string, from: number): string {
  const m = /^\s*(\w+)\s*/.exec(text.slice(from, from + 256))
  if (!m) return ''
  const next = from + m[0].length
  if (text[next] === '<') {
    const end = closingBracket(text, next, '<', '>')
    return m[1] + text.slice(next, end)
  }
  return m[1]
}

function checkSpillHazards(
  code: string,
  lineStarts: readonly number[],
  origLines: readonly string[],
  fns: readonly ParsedFunction[],
  engine: LayoutEngine,
  consts: ReadonlyMap<string, string>,
  shader: string,
  pass: string | undefined,
  emit: (f: LintFinding, extraSuppressLine?: number) => void,
): void {
  const isHotPass = fns.some((f) => f.stage === 'fragment' || f.stage === 'compute')
  const decls: LocalArrayDecl[] = []

  // Module-scope `var<private>` arrays.
  for (const m of code.matchAll(/\bvar\s*<\s*private\s*>\s*(\w+)\s*([:=])/g)) {
    const name = m[1]
    const rhsStart = m.index + m[0].length
    const type = readTypeAt(code, rhsStart)
    if (!/^array\b/.test(type)) continue
    const info = engine.resolveType(type)
    decls.push({
      name,
      kind: 'private',
      type: type.replace(/\s+/g, ' '),
      bytes: info?.size ?? null,
      line: lineAtOffset(lineStarts, m.index),
      fnName: null,
      searchText: code,
      searchOffset: 0,
    })
  }

  // Function-scope `var`, `var<function>`, and `let` fixed-size arrays.
  for (const f of fns) {
    for (const m of f.body.matchAll(/\b(var(?:\s*<\s*function\s*>)?|let)\s+(\w+)\s*([:=])/g)) {
      const kw = m[1].startsWith('let') ? 'let' : 'function'
      const name = m[2]
      const rhsStart = m.index + m[0].length
      const type = readTypeAt(f.body, rhsStart)
      if (!/^array\b/.test(type)) continue
      const info = engine.resolveType(type)
      decls.push({
        name,
        kind: kw,
        type: type.replace(/\s+/g, ' '),
        bytes: info?.size ?? null,
        line: lineAtOffset(lineStarts, f.bodyStartOffset + m.index),
        fnName: f.name,
        searchText: f.body,
        searchOffset: f.bodyStartOffset,
      })
    }
  }

  for (const d of decls) {
    const indexRe = new RegExp(`(?<![\\w.])${d.name}\\s*\\[`, 'g')
    const dynLines: number[] = []

    for (const m of d.searchText.matchAll(indexRe)) {
      const open = m.index + m[0].length - 1
      const close = closingBracket(d.searchText, open, '[', ']')
      const idxExpr = d.searchText.slice(open + 1, close - 1).trim()
      if (evalIntExpr(idxExpr, consts) !== null) continue
      const useLine = lineAtOffset(lineStarts, d.searchOffset + m.index)
      dynLines.push(useLine)
    }

    if (dynLines.length > 0) {
      const firstLine = dynLines[0]
      const sizeStr = d.bytes !== null ? `, ${d.bytes} B` : ''
      const scopeStr = d.fnName ? `in fn '${d.fnName}'` : 'module-scope var<private>'
      emit({
        rule: 'spill-hazard',
        code: 'spill-dynamic-index',
        severity: 'warning',
        shader,
        ...(pass ? { pass } : {}),
        line: firstLine,
        message: `dynamic index into ${d.kind} array '${d.name}' (${d.type}${sizeStr}, ${scopeStr}) at ${dynLines.length} site${dynLines.length > 1 ? 's' : ''} forces local-memory spills on NVIDIA/Metal`,
        snippet: snippetAt(origLines, firstLine),
      }, d.line)
    } else if (
      d.kind !== 'let'
      && isHotPass
      && d.bytes !== null
      && d.bytes >= LARGE_LOCAL_ARRAY_BYTES
    ) {
      const scopeStr = d.fnName ? `in fn '${d.fnName}'` : 'module-scope var<private>'
      emit({
        rule: 'spill-hazard',
        code: 'spill-large-local-array',
        severity: 'warning',
        shader,
        ...(pass ? { pass } : {}),
        line: d.line,
        message: `large ${d.kind} array '${d.name}' (${d.type}, ${d.bytes} B >= ${LARGE_LOCAL_ARRAY_BYTES} B, ${scopeStr}) inflates register/local-memory pressure in hot pass`,
        snippet: snippetAt(origLines, d.line),
      })
    }
  }
}

// ── Rule 3: NaN Hazards (normalize, pow, inverseSqrt, sqrt, acos/asin, / 0) ─

const FLOAT_LIT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[fh]?$/
const INT_LIT_RE = /^[+-]?(?:0[xX][0-9a-fA-F]+|\d+)[iu]?$/

function parseNumericLiteral(raw: string): number | null {
  const s = unwrapParens(raw)
  if (FLOAT_LIT_RE.test(s)) {
    const cleaned = s.replace(/[fh]$/, '')
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : null
  }
  if (INT_LIT_RE.test(s)) {
    const cleaned = s.replace(/[iu]$/, '')
    const n = cleaned.startsWith('0x') || cleaned.startsWith('0X') || cleaned.startsWith('-0x') || cleaned.startsWith('+0x')
      ? Number.parseInt(cleaned, 16)
      : Number(cleaned)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function unwrapParens(raw: string): string {
  let s = raw.trim()
  while (s.startsWith('(') && s.endsWith(')') && closingBracket(s, 0, '(', ')') === s.length) {
    s = s.slice(1, -1).trim()
  }
  return s
}

function parseCallExpr(raw: string): { name: string; args: string[] } | null {
  const s = unwrapParens(raw)
  const m = /^([A-Za-z_]\w*(?:<\w+>)?)\s*\(/.exec(s)
  if (!m) return null
  const open = m[0].length - 1
  if (closingBracket(s, open, '(', ')') !== s.length) return null
  const inner = s.slice(open + 1, -1)
  return { name: m[1], args: splitTopLevel(inner, ',') }
}

function splitTopLevelAddTerms(raw: string): { sign: 1 | -1; term: string }[] {
  const s = unwrapParens(raw)
  const terms: { sign: 1 | -1; term: string }[] = []
  let depth = 0
  let start = 0
  let sign: 1 | -1 = 1
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '(' || ch === '[' || ch === '<') depth++
    else if ((ch === ')' || ch === ']' || ch === '>') && depth > 0) depth--
    else if (depth === 0 && (ch === '+' || ch === '-') && i > 0) {
      const prev = s.slice(start, i).trimEnd()
      // Ignore scientific notation `1e-6` or binary operators right before unary `-` (`a * -b`).
      if (!prev || /[eE]$/.test(prev) || /[*/+\-,(<>=!&|^?:]$/.test(prev)) continue
      terms.push({ sign, term: prev.trim() })
      sign = ch === '+' ? 1 : -1
      start = i + 1
    }
  }
  const tail = s.slice(start).trim()
  if (tail) terms.push({ sign, term: tail })
  return terms
}

function splitTopLevelMulDiv(raw: string): { op: '*' | '/'; expr: string }[] {
  const s = unwrapParens(raw)
  const items: { op: '*' | '/'; expr: string }[] = []
  let depth = 0
  let start = 0
  let op: '*' | '/' = '*'
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '(' || ch === '[' || ch === '<') depth++
    else if ((ch === ')' || ch === ']' || ch === '>') && depth > 0) depth--
    else if (depth === 0 && (ch === '*' || ch === '/')) {
      items.push({ op, expr: s.slice(start, i).trim() })
      op = ch
      start = i + 1
    }
  }
  const tail = s.slice(start).trim()
  if (tail) items.push({ op, expr: tail })
  return items
}

function isVectorCtor(name: string): boolean {
  return /^vec[234](?:[fiuh]|<\w+>)?$/.test(name)
}

interface GuardContext {
  readonly locals: ReadonlyMap<string, string>
  readonly consts: ReadonlyMap<string, string>
  readonly guardText: string
}

function resolveIdent(raw: string, ctx: GuardContext, depth: number): string | null {
  if (depth >= 3) return null
  const s = unwrapParens(raw)
  if (!/^[A-Za-z_]\w*$/.test(s)) return null
  return ctx.locals.get(s) ?? ctx.consts.get(s) ?? null
}

/** True when `raw` is provably >= 0 everywhere. */
function isProvablyNonNeg(raw: string, ctx: GuardContext, depth = 0): boolean {
  if (depth > 4) return false
  const s = unwrapParens(raw)
  const num = parseNumericLiteral(s)
  if (num !== null) return num >= 0

  const call = parseCallExpr(s)
  if (call) {
    const { name, args } = call
    if (name === 'abs' || name === 'length' || name === 'distance' || name === 'saturate'
      || name === 'smoothstep' || name === 'step' || name === 'exp' || name === 'exp2'
      || name === 'sqrt' || name === 'inverseSqrt' || name === 'fract') {
      return true
    }
    if (name === 'max' && args.length === 2) {
      return isProvablyNonNeg(args[0], ctx, depth + 1) || isProvablyNonNeg(args[1], ctx, depth + 1)
    }
    if (name === 'clamp' && args.length === 3) {
      return isProvablyNonNeg(args[1], ctx, depth + 1)
    }
    if (name === 'min' && args.length === 2) {
      return isProvablyNonNeg(args[0], ctx, depth + 1) && isProvablyNonNeg(args[1], ctx, depth + 1)
    }
    if (name === 'mix' && args.length === 3) {
      return isProvablyNonNeg(args[0], ctx, depth + 1) && isProvablyNonNeg(args[1], ctx, depth + 1)
    }
    if (name === 'select' && args.length === 3) {
      return isProvablyNonNeg(args[0], ctx, depth + 1) && isProvablyNonNeg(args[1], ctx, depth + 1)
    }
    if (name === 'dot' && args.length === 2 && unwrapParens(args[0]) === unwrapParens(args[1])) {
      return true
    }
    if (isVectorCtor(name) && args.length >= 1) {
      return args.every((a) => isProvablyNonNeg(a, ctx, depth + 1))
    }
    if (name === 'f32' || name === 'f16') {
      if (args.length !== 1) return false
      const inner = args[0]
      return isProvablyNonNeg(inner, ctx, depth + 1)
        || /^u32\b/.test(inner)
        || (/\b\d+u\b/.test(inner) && !/-/.test(inner))
    }
  }

  // `x * x`, product of non-negative terms, or `nonNeg / positive`.
  const md = splitTopLevelMulDiv(s)
  if (md.length === 2 && md[1].op === '*' && unwrapParens(md[0].expr) === unwrapParens(md[1].expr)) return true
  if (md.length >= 2 && md.every((item) => (
    item.op === '/'
      ? isProvablyPositive(item.expr, ctx, depth + 1)
      : isProvablyNonNeg(item.expr, ctx, depth + 1)
  ))) {
    return true
  }

  // Sum of non-negative terms (`a + b`).
  const terms = splitTopLevelAddTerms(s)
  if (terms.length >= 2 && terms.every((t) => t.sign === 1 && isProvablyNonNeg(t.term, ctx, depth + 1))) {
    return true
  }

  const def = resolveIdent(s, ctx, depth)
  if (def !== null) return isProvablyNonNeg(def, ctx, depth + 1)
  return false
}

/** True when `raw` is provably strictly > 0 everywhere. */
function isProvablyPositive(raw: string, ctx: GuardContext, depth = 0): boolean {
  if (depth > 4) return false
  const s = unwrapParens(raw)
  const num = parseNumericLiteral(s)
  if (num !== null) return num > 0

  const call = parseCallExpr(s)
  if (call) {
    const { name, args } = call
    if (name === 'exp' || name === 'exp2') return true
    if (name === 'max' && args.length === 2) {
      return isProvablyPositive(args[0], ctx, depth + 1) || isProvablyPositive(args[1], ctx, depth + 1)
    }
    if (name === 'clamp' && args.length === 3) {
      return isProvablyPositive(args[1], ctx, depth + 1)
    }
    if (name === 'min' && args.length === 2) {
      return isProvablyPositive(args[0], ctx, depth + 1) && isProvablyPositive(args[1], ctx, depth + 1)
    }
    if (name === 'mix' && args.length === 3) {
      return (isProvablyPositive(args[0], ctx, depth + 1) && isProvablyPositive(args[1], ctx, depth + 1))
        || (isProvablyPositive(args[0], ctx, depth + 1) && isProvablyNonNeg(args[1], ctx, depth + 1)
          && (parseNumericLiteral(args[2]) ?? 1) < 1)
    }
    if (name === 'select' && args.length === 3) {
      return isProvablyPositive(args[0], ctx, depth + 1) && isProvablyPositive(args[1], ctx, depth + 1)
    }
    if (name === 'sqrt' && args.length === 1) {
      return isProvablyPositive(args[0], ctx, depth + 1)
    }
    if (isVectorCtor(name) && args.length >= 1) {
      return args.every((a) => isProvablyPositive(a, ctx, depth + 1))
    }
  }

  // Product/quotient of strictly positive factors.
  const md = splitTopLevelMulDiv(s)
  if (md.length >= 2 && md.every((item) => isProvablyPositive(item.expr, ctx, depth + 1))) return true

  // Sum of all non-negative terms with at least one strictly positive term (`1.0 + x * x`, `eps + abs(y)`).
  const terms = splitTopLevelAddTerms(s)
  if (terms.length >= 2) {
    const allNonNeg = terms.every((t) => t.sign === 1 && isProvablyNonNeg(t.term, ctx, depth + 1))
    const anyPos = terms.some((t) => t.sign === 1 && isProvablyPositive(t.term, ctx, depth + 1))
    if (allNonNeg && anyPos) return true
  }

  const def = resolveIdent(s, ctx, depth)
  if (def !== null) return isProvablyPositive(def, ctx, depth + 1)
  return false
}

/** True when `raw` is a vector expression provably non-zero (cannot be the zero vector). */
function isProvablyNonZeroVector(raw: string, ctx: GuardContext, depth = 0): boolean {
  if (depth > 4) return false
  const s = unwrapParens(raw)
  const call = parseCallExpr(s)
  if (call) {
    const { name, args } = call
    if (isVectorCtor(name) && args.length >= 1) {
      return args.some((a) => {
        const lit = parseNumericLiteral(a)
        if (lit !== null && lit !== 0) return true
        return isProvablyPositive(a, ctx, depth + 1)
      })
    }
    if (name === 'select' && args.length === 3) {
      return isProvablyNonZeroVector(args[0], ctx, depth + 1) || isProvablyNonZeroVector(args[1], ctx, depth + 1)
    }
    if (name === 'normalize' && args.length === 1) return true
  }
  const def = resolveIdent(s, ctx, depth)
  if (def !== null) return isProvablyNonZeroVector(def, ctx, depth + 1)
  return false
}

/** True when `raw` is provably within `[-1, 1]`. */
function isProvablyUnitRange(raw: string, ctx: GuardContext, depth = 0): boolean {
  if (depth > 4) return false
  const s = unwrapParens(raw)
  const num = parseNumericLiteral(s)
  if (num !== null) return num >= -1 && num <= 1

  const call = parseCallExpr(s)
  if (call) {
    const { name, args } = call
    if (name === 'saturate' || name === 'smoothstep' || name === 'step' || name === 'sin' || name === 'cos') {
      return true
    }
    if (name === 'clamp' && args.length === 3) {
      const lo = parseNumericLiteral(args[1])
      const hi = parseNumericLiteral(args[2])
      return lo !== null && hi !== null && lo >= -1 && hi <= 1
    }
  }
  const def = resolveIdent(s, ctx, depth)
  if (def !== null) return isProvablyUnitRange(def, ctx, depth + 1)
  return false
}

/** Extracts identifiers referenced in an expression (for matching nearby guards). */
function exprIdentifiers(raw: string): string[] {
  const names = new Set<string>()
  for (const m of raw.matchAll(/\b([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)\b/g)) {
    const id = m[1]
    if (/^(?:vec[234][fiuh]?|f32|f16|i32|u32|bool|max|min|clamp|abs|dot|length|select|saturate|mix)$/.test(id)) continue
    names.add(id)
  }
  return [...names]
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function hasNearbyGuard(expr: string, guardText: string, mode: 'nonzero' | 'positive' | 'nonneg' | 'unit'): boolean {
  if (!guardText) return false
  const ids = exprIdentifiers(expr)
  if (!ids.length) return false
  for (const id of ids) {
    const esc = escapeRegExp(id)
    if (mode === 'unit') {
      if (new RegExp(`abs\\s*\\(\\s*${esc}\\s*\\)\\s*<=?\\s*1`).test(guardText)) return true
      continue
    }
    // Check `id > ...`, `id >= ...`, `id != 0`, `abs(id) > ...`, `id < eps { return/continue }`, `dot(id, id) > ...`, `length(id) > ...`
    const patterns = [
      new RegExp(`\\b${esc}\\s*(?:>=?|!=)\\s*(?:0(?:\\.0*)?|[0-9]+\\.?[0-9]*(?:e[+-]?\\d+)?)`, 'i'),
      new RegExp(`\\b${esc}\\s*<=?\\s*(?:0(?:\\.0*)?|[0-9]+\\.?[0-9]*(?:e[+-]?\\d+)?)\\s*\\)\\s*\\{[^}]*\\b(?:return|continue|break)\\b`, 'i'),
      new RegExp(`(?:abs|length)\\s*\\(\\s*${esc}\\s*\\)\\s*(?:>=?|!=)\\s*`, 'i'),
      new RegExp(`dot\\s*\\(\\s*${esc}\\s*,\\s*${esc}\\s*\\)\\s*(?:>=?|!=)\\s*`, 'i'),
    ]
    if (patterns.some((re) => re.test(guardText))) return true
  }
  return false
}

/** Collects surrounding guard text: preceding lines in the same function (up to 4 lines) + enclosing `select(...)` condition. */
function surroundingGuardText(fnBody: string, localOffset: number): string {
  // Preceding ~450 chars inside the function (covers enclosing `if (...) {` and preceding early-exit checks).
  const lookbackStart = Math.max(0, localOffset - 450)
  let text = fnBody.slice(lookbackStart, localOffset)

  // Check if inside a `select(a, b, cond)` call on the same statement — include `cond`!
  const stmtEnd = fnBody.indexOf(';', localOffset)
  if (stmtEnd > localOffset && stmtEnd - localOffset < 320) {
    const tail = fnBody.slice(localOffset, stmtEnd)
    if (/\bselect\s*\(/.test(fnBody.slice(Math.max(0, localOffset - 160), localOffset))) {
      text += '\n' + tail
    }
  }
  return text
}

function collectLocalBindings(fnBody: string, upToOffset: number): Map<string, string> {
  const locals = new Map<string, string>()
  const prefix = fnBody.slice(0, upToOffset)
  for (const m of prefix.matchAll(/\b(?:let|var)\s+(\w+)\s*(?::\s*[^=;]+)?=\s*([^;]+);/g)) {
    locals.set(m[1], m[2].trim())
  }
  return locals
}

function isSafeDenominator(raw: string, ctx: GuardContext, depth = 0): boolean {
  if (depth > 4) return false
  const s = unwrapParens(raw)
  const num = parseNumericLiteral(s)
  if (num !== null) return num !== 0

  if (isProvablyPositive(s, ctx, depth + 1)) return true

  const call = parseCallExpr(s)
  if (call) {
    const { name, args } = call
    if (name === 'clamp' && args.length === 3) {
      const lo = parseNumericLiteral(args[1])
      const hi = parseNumericLiteral(args[2])
      if ((lo !== null && lo > 0) || (hi !== null && hi < 0)) return true
    }
    if (name === 'select' && args.length === 3) {
      return isSafeDenominator(args[0], ctx, depth + 1) && isSafeDenominator(args[1], ctx, depth + 1)
    }
    if (name === 'textureDimensions' || name === 'f32' || name === 'f16' || name === 'vec2f' || name === 'vec3f' || name === 'vec4f') {
      if (name === 'textureDimensions') return true
      if (args.length >= 1 && args.every((a) => isSafeDenominator(a, ctx, depth + 1))) return true
    }
  }

  // Known resolution / scale uniforms (e.g. `g.res`, `u.size`, `ROAD_UNIT`).
  if (/\b(?:res|size|dims|dimensions|width|height|scale|period|span|range)\b/i.test(s) && s.includes('.')) return true

  // Product/quotient of safe denominators (`2.0 * max(w, 1e-4)`).
  const md = splitTopLevelMulDiv(s)
  if (md.length >= 2 && md.every((item) => isSafeDenominator(item.expr, ctx, depth + 1))) return true

  // Resolve local binding or constant.
  const def = resolveIdent(s, ctx, depth)
  if (def !== null && isSafeDenominator(def, ctx, depth + 1)) return true

  return hasNearbyGuard(s, ctx.guardText, 'nonzero')
}

function extractDivRhs(body: string, slashIdx: number): string {
  let i = slashIdx + 1
  if (body[i] === '=') i++ // handle `/=`
  while (i < body.length && /\s/.test(body[i])) i++
  if (i >= body.length) return ''
  if (body[i] === '(') {
    const end = closingBracket(body, i, '(', ')')
    return body.slice(i, end).trim()
  }
  // Read primary expression: optional unary +/-, identifier/number, optional call `(...)`, member `.x`, index `[...]`
  const start = i
  if (body[i] === '+' || body[i] === '-') i++
  while (i < body.length) {
    if (/[A-Za-z0-9_.]/.test(body[i])) {
      i++
      continue
    }
    if (body[i] === '(') {
      i = closingBracket(body, i, '(', ')')
      continue
    }
    if (body[i] === '[') {
      i = closingBracket(body, i, '[', ']')
      continue
    }
    break
  }
  return body.slice(start, i).trim()
}

function checkNanHazards(
  lineStarts: readonly number[],
  origLines: readonly string[],
  fns: readonly ParsedFunction[],
  consts: ReadonlyMap<string, string>,
  shader: string,
  pass: string | undefined,
  emit: (f: LintFinding) => void,
): void {
  const builtinRe = /(?<![.\w])(normalize|pow|inverseSqrt|sqrt|acos|asin)\s*\(/g

  for (const f of fns) {
    // 1. Builtin domain hazards.
    for (const m of f.body.matchAll(builtinRe)) {
      const fnName = m[1]
      const openParen = m.index + m[0].length - 1
      const closeParen = closingBracket(f.body, openParen, '(', ')')
      const args = splitTopLevel(f.body.slice(openParen + 1, closeParen - 1), ',')
      const line = lineAtOffset(lineStarts, f.bodyStartOffset + m.index)
      const guardText = surroundingGuardText(f.body, m.index)
      const locals = collectLocalBindings(f.body, m.index)
      const ctx: GuardContext = { locals, consts, guardText }

      if (fnName === 'normalize' && args.length === 1) {
        const arg = args[0]
        const safe = isProvablyNonZeroVector(arg, ctx) || hasNearbyGuard(arg, guardText, 'nonzero')
        if (!safe) {
          emit({
            rule: 'nan-hazard',
            code: 'nan-normalize',
            severity: 'warning',
            shader,
            ...(pass ? { pass } : {}),
            line,
            message: `unguarded normalize(${arg}) yields NaN if vector length is 0 (guard with dot(v, v) > eps or select)`,
            snippet: snippetAt(origLines, line),
          })
        }
      } else if (fnName === 'pow' && args.length === 2) {
        const [base, exp] = args
        const basePos = isProvablyPositive(base, ctx) || hasNearbyGuard(base, guardText, 'positive')
        const baseNonNegAndPosExp = (isProvablyNonNeg(base, ctx) || hasNearbyGuard(base, guardText, 'nonneg'))
          && isProvablyPositive(exp, ctx)
        if (!basePos && !baseNonNegAndPosExp) {
          emit({
            rule: 'nan-hazard',
            code: 'nan-pow',
            severity: 'warning',
            shader,
            ...(pass ? { pass } : {}),
            line,
            message: `unguarded pow(${base}, ${exp}) is undefined/NaN in WGSL for negative base (or base == 0 with exp <= 0); clamp with max(..., eps)`,
            snippet: snippetAt(origLines, line),
          })
        }
      } else if (fnName === 'inverseSqrt' && args.length === 1) {
        const arg = args[0]
        const safe = isProvablyPositive(arg, ctx) || hasNearbyGuard(arg, guardText, 'positive')
        if (!safe) {
          emit({
            rule: 'nan-hazard',
            code: 'nan-inverse-sqrt',
            severity: 'warning',
            shader,
            ...(pass ? { pass } : {}),
            line,
            message: `unguarded inverseSqrt(${arg}) yields Inf/NaN when argument <= 0; wrap with max(..., 1e-6)`,
            snippet: snippetAt(origLines, line),
          })
        }
      } else if (fnName === 'sqrt' && args.length === 1) {
        const arg = args[0]
        const safe = isProvablyNonNeg(arg, ctx) || hasNearbyGuard(arg, guardText, 'nonneg')
        if (!safe) {
          emit({
            rule: 'nan-hazard',
            code: 'nan-sqrt',
            severity: 'warning',
            shader,
            ...(pass ? { pass } : {}),
            line,
            message: `unguarded sqrt(${arg}) yields NaN when argument < 0; wrap with max(..., 0.0)`,
            snippet: snippetAt(origLines, line),
          })
        }
      } else if ((fnName === 'acos' || fnName === 'asin') && args.length === 1) {
        const arg = args[0]
        const safe = isProvablyUnitRange(arg, ctx) || hasNearbyGuard(arg, guardText, 'unit')
        if (!safe) {
          emit({
            rule: 'nan-hazard',
            code: 'nan-trig-domain',
            severity: 'warning',
            shader,
            ...(pass ? { pass } : {}),
            line,
            message: `unguarded ${fnName}(${arg}) yields NaN outside [-1, 1]; wrap with clamp(..., -1.0, 1.0)`,
            snippet: snippetAt(origLines, line),
          })
        }
      }
    }

    // 2. Suspicious divisions by unguarded variables (`/ var` or `/= var`).
    for (let i = 0; i < f.body.length; i++) {
      if (f.body[i] !== '/') continue
      // Comment stripping removed `//` and `/*`, but double-check adjacent `/` or `*`.
      if (f.body[i + 1] === '/' || f.body[i + 1] === '*' || f.body[i - 1] === '*') continue
      const rhs = extractDivRhs(f.body, i)
      if (!rhs) continue
      // Only inspect variable/expression denominators (skip obvious literals right away).
      if (parseNumericLiteral(rhs) !== null) continue
      const line = lineAtOffset(lineStarts, f.bodyStartOffset + i)
      const guardText = surroundingGuardText(f.body, i)
      const locals = collectLocalBindings(f.body, i)
      const ctx: GuardContext = { locals, consts, guardText }
      if (isSafeDenominator(rhs, ctx)) continue
      // Only flag simple unguarded variable/member denominators (`d`, `len`, `v.x`, `denom`) to keep precision high.
      if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/.test(unwrapParens(rhs))) continue
      emit({
        rule: 'nan-hazard',
        code: 'nan-zero-div',
        severity: 'warning',
        shader,
        ...(pass ? { pass } : {}),
        line,
        message: `division by unguarded '${rhs}' may produce Inf/NaN when zero; guard with max(..., eps) or select`,
        snippet: snippetAt(origLines, line),
      })
    }
  }
}

// ── Rule 4: Complexity & Uber-Shader Maintainability Ceilings ────────────────

interface OverrideDecl {
  readonly name: string
  readonly isBool: boolean
  readonly line: number
}

const OVERRIDE_DECL_RE = /^(\s*)(?:@id\(\d+\)\s+)?override\s+(\w+)(?:\s*:\s*([^=;]+?))?(?:\s*=\s*([^;]+?))?\s*;/gm

function parseOverrides(code: string, lineStarts: readonly number[]): OverrideDecl[] {
  const out: OverrideDecl[] = []
  for (const m of code.matchAll(OVERRIDE_DECL_RE)) {
    const type = (m[3] ?? '').trim()
    const def = (m[4] ?? '').trim()
    const isBool = type === 'bool' || (!type && (def === 'true' || def === 'false'))
    out.push({ name: m[2], isBool, line: lineAtOffset(lineStarts, m.index) })
  }
  return out
}

function reachableFunctions(fns: readonly ParsedFunction[], entryPoint?: string): ParsedFunction[] {
  const byName = new Map(fns.map((f) => [f.name, f]))
  const roots = entryPoint && byName.has(entryPoint)
    ? [entryPoint]
    : fns.filter((f) => f.stage !== null).map((f) => f.name)
  if (!roots.length) return [...fns]
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length) {
    const cur = queue.shift()
    if (cur === undefined || seen.has(cur)) continue
    seen.add(cur)
    const fn = byName.get(cur)
    if (!fn) continue
    for (const callee of fn.calls) {
      if (!seen.has(callee)) queue.push(callee)
    }
  }
  return fns.filter((f) => seen.has(f.name))
}

function boolCombinations(count: number): number | null {
  if (count <= 0) return 1
  return count <= 52 ? 2 ** count : null
}

function analyzeComplexity(
  wgsl: string,
  code: string,
  lineStarts: readonly number[],
  origLines: readonly string[],
  fns: readonly ParsedFunction[],
  entryPoint: string | undefined,
  thresholds: ComplexityThresholds,
  shader: string,
  pass: string | undefined,
  emit: (f: LintFinding) => void,
  emitFindings: boolean,
): ComplexityMetrics {
  const overrides = parseOverrides(code, lineStarts)
  const boolOv = overrides.filter((o) => o.isBool).length

  const reached = reachableFunctions(fns, entryPoint)
  const reachedText = reached.map((f) => f.body).join('\n')
  const reachableOvList = overrides.filter((o) => new RegExp(`\\b${o.name}\\b`).test(reachedText))
  const reachableBoolOv = reachableOvList.filter((o) => o.isBool).length

  let maxFnLines = 0
  let maxFnName: string | null = null
  let maxNestingDepth = 0
  let maxNestingFn: string | null = null

  for (const f of fns) {
    if (f.lines > maxFnLines) { maxFnLines = f.lines; maxFnName = f.name }
    if (f.maxNesting > maxNestingDepth) { maxNestingDepth = f.maxNesting; maxNestingFn = f.name }
  }

  const metrics: ComplexityMetrics = {
    bytes: Buffer.byteLength(wgsl, 'utf8'),
    lines: origLines.length,
    overrides: overrides.length,
    booleanOverrides: boolOv,
    booleanCombinations: boolCombinations(boolOv),
    reachableOverrides: reachableOvList.length,
    reachableBooleanOverrides: reachableBoolOv,
    reachableBooleanCombinations: boolCombinations(reachableBoolOv),
    functions: fns.length,
    maxFnLines,
    maxFnName,
    maxNestingDepth,
    maxNestingFn,
  }

  if (!emitFindings) return metrics

  if (overrides.length > thresholds.maxOverrides) {
    const firstOvLine = overrides[0]?.line ?? 1
    const combLabel = metrics.booleanCombinations !== null
      ? String(metrics.booleanCombinations)
      : `2^${boolOv}`
    emit({
      rule: 'complexity',
      code: 'complexity-overrides',
      severity: 'warning',
      shader,
      ...(pass ? { pass } : {}),
      line: firstOvLine,
      message: `module declares ${overrides.length} overrides (${boolOv} bool -> ${combLabel} combinations), exceeding ceiling --max-overrides=${thresholds.maxOverrides}`,
      snippet: snippetAt(origLines, firstOvLine),
    })
  }

  for (const f of fns) {
    if (f.lines > thresholds.maxFnLines) {
      emit({
        rule: 'complexity',
        code: 'complexity-fn-lines',
        severity: 'warning',
        shader,
        ...(pass ? { pass } : {}),
        line: f.headerLine,
        message: `function '${f.name}' has ${f.lines} LOC, exceeding ceiling --max-fn-lines=${thresholds.maxFnLines}`,
        snippet: snippetAt(origLines, f.headerLine),
      })
    }
    if (f.maxNesting > thresholds.maxNesting) {
      emit({
        rule: 'complexity',
        code: 'complexity-nesting',
        severity: 'warning',
        shader,
        ...(pass ? { pass } : {}),
        line: f.headerLine,
        message: `function '${f.name}' reaches brace nesting depth ${f.maxNesting}, exceeding ceiling --max-nesting=${thresholds.maxNesting}`,
        snippet: snippetAt(origLines, f.headerLine),
      })
    }
  }

  return metrics
}

// ── Rule 5: Compiler Validation (`naga` and optional `tint`) ─────────────────

function findExecutableInPath(exe: string): string | null {
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
  for (const dir of dirs) {
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  return null
}

export function findTint(): string | null {
  if (process.env.TINT_BIN && existsSync(process.env.TINT_BIN)) return process.env.TINT_BIN
  return findExecutableInPath(process.platform === 'win32' ? 'tint.exe' : 'tint')
}

export function resolveCompilerBinaries(
  requested: readonly CompilerName[] | undefined,
  overrides?: Readonly<Partial<Record<CompilerName, string>>>,
): { compiler: CompilerName; bin: string }[] {
  const explicit = requested !== undefined && requested.length > 0
  const list: readonly CompilerName[] = explicit ? requested : ['naga', 'tint']
  const found: { compiler: CompilerName; bin: string }[] = []

  for (const compiler of list) {
    const custom = overrides?.[compiler]
    if (custom !== undefined) {
      if (!existsSync(custom)) throw new UsageError(`Requested compiler '${compiler}' not found at ${custom}`)
      found.push({ compiler, bin: custom })
      continue
    }
    if (compiler === 'naga') {
      try {
        found.push({ compiler: 'naga', bin: findNaga() })
      } catch (err) {
        throw new UsageError(err instanceof Error ? err.message : String(err))
      }
    } else if (compiler === 'tint') {
      const tint = findTint()
      if (tint) {
        found.push({ compiler: 'tint', bin: tint })
      } else if (explicit) {
        throw new UsageError(
          "Requested compiler 'tint' not found in TINT_BIN or PATH. Install Dawn/tint or set TINT_BIN=/path/to/tint.",
        )
      }
    }
  }
  return found
}

function extractCompilerLine(output: string): number {
  // Naga format: `shader.wgsl:12:5` ; Tint format: `shader.wgsl:12:5 error:`
  const m = /(?:shader\.wgsl|\bline)\s*:(\d+)/i.exec(output) ?? /:(\d+):\d+/.exec(output)
  return m ? Math.max(1, Number(m[1])) : 1
}

function cleanNagaDiagnostics(stdout: string, stderr: string): { errors: string[]; warnings: string[] } {
  const lines = `${stdout}\n${stderr}`.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const meaningful = lines.filter((l) => l !== 'Validation successful')
  const warnings = meaningful.filter((l) => /\bwarn(?:ing)?\b/i.test(l))
  const errors = meaningful.filter((l) => !/\bwarn(?:ing)?\b/i.test(l))
  return { errors, warnings }
}

function runCompilerValidate(
  wgsl: string,
  overrideVariants: readonly Readonly<Record<string, number | boolean>>[],
  compilers: readonly { compiler: CompilerName; bin: string }[],
  shader: string,
  pass: string | undefined,
  emit: (f: LintFinding) => void,
): CompilerValidationResult[] {
  // Materialize each override variant and deduplicate identical materialized sources.
  const variants: { key: string; code: string; desc: string }[] = []
  const seen = new Set<string>()
  const effectiveVariants = overrideVariants.length ? overrideVariants : [{}]

  for (const ov of effectiveVariants) {
    let mat: string
    try {
      mat = String(materializeOverrides(wgsl, ov, { allowUnknown: true }))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      emit({
        rule: 'compiler-validate',
        code: 'compiler-override-error',
        severity: 'error',
        shader,
        ...(pass ? { pass } : {}),
        line: 1,
        message: `failed to materialize overrides before validation: ${msg}`,
      })
      return compilers.map((c) => ({ compiler: c.compiler, ok: false, variantsChecked: 0, errors: 1, warnings: 0 }))
    }
    const key = hashWgsl(mat)
    if (seen.has(key)) continue
    seen.add(key)
    const desc = Object.entries(ov).map(([k, v]) => `${k}=${v}`).join(', ')
    variants.push({ key, code: mat, desc })
  }

  const results: CompilerValidationResult[] = []
  for (const { compiler, bin } of compilers) {
    let errors = 0
    let warnings = 0
    let tmpDir: string | null = null
    try {
      for (const variant of variants) {
        if (compiler === 'naga') {
          const res = spawnSync(bin, ['--stdin-file-path', 'shader.wgsl'], {
            input: variant.code,
            encoding: 'utf8',
            timeout: 30_000,
            maxBuffer: 16 * 1024 * 1024,
          })
          if (res.error) {
            errors++
            emit({
              rule: 'compiler-validate',
              code: 'compiler-naga-error',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: 1,
              message: `naga execution failed: ${res.error.message}`,
            })
            continue
          }
          const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim()
          if (res.status !== 0) {
            errors++
            const line = extractCompilerLine(combined)
            const firstLines = combined.split(/\r?\n/).slice(0, 4).join(' | ')
            emit({
              rule: 'compiler-validate',
              code: 'compiler-naga-error',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line,
              message: `naga validation failed${variant.desc ? ` [${variant.desc}]` : ''}: ${firstLines}`,
            })
          } else {
            const diag = cleanNagaDiagnostics(res.stdout ?? '', res.stderr ?? '')
            for (const w of [...diag.warnings, ...diag.errors]) {
              warnings++
              emit({
                rule: 'compiler-validate',
                code: 'compiler-naga-warning',
                severity: 'warning',
                shader,
                ...(pass ? { pass } : {}),
                line: extractCompilerLine(w),
                message: `naga warning${variant.desc ? ` [${variant.desc}]` : ''}: ${w}`,
              })
            }
          }
        } else {
          tmpDir ??= mkdtempSync(join(tmpdir(), 'vw-shader-lint-tint-'))
          const filePath = join(tmpDir, 'shader.wgsl')
          writeFileSync(filePath, variant.code)
          const res = spawnSync(bin, ['--validate', filePath], {
            encoding: 'utf8',
            timeout: 30_000,
            maxBuffer: 16 * 1024 * 1024,
          })
          if (res.error) {
            errors++
            emit({
              rule: 'compiler-validate',
              code: 'compiler-tint-error',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: 1,
              message: `tint execution failed: ${res.error.message}`,
            })
            continue
          }
          const combined = `${res.stderr ?? ''}\n${res.stdout ?? ''}`.trim()
          if (res.status !== 0) {
            errors++
            const line = extractCompilerLine(combined)
            const firstLines = combined.split(/\r?\n/).slice(0, 4).join(' | ')
            emit({
              rule: 'compiler-validate',
              code: 'compiler-tint-error',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line,
              message: `tint validation failed${variant.desc ? ` [${variant.desc}]` : ''}: ${firstLines}`,
            })
          } else if (/\bwarning\b/i.test(combined)) {
            warnings++
            emit({
              rule: 'compiler-validate',
              code: 'compiler-tint-warning',
              severity: 'warning',
              shader,
              ...(pass ? { pass } : {}),
              line: extractCompilerLine(combined),
              message: `tint warning${variant.desc ? ` [${variant.desc}]` : ''}: ${combined.split(/\r?\n/)[0] ?? combined}`,
            })
          }
        }
      }
    } finally {
      if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    }
    results.push({
      compiler,
      ok: errors === 0 && warnings === 0,
      variantsChecked: variants.length,
      errors,
      warnings,
    })
  }
  return results
}

// ── Single-module linter entry point ─────────────────────────────────────────

export function lintWgsl(wgsl: string, opts: LintWgslOptions = {}): ShaderLintResult {
  const shader = opts.shader ?? '<inline-wgsl>'
  const pass = opts.pass
  const rules = new Set<LintRuleId>(opts.rules ?? DEFAULT_RULES)
  const thresholds: ComplexityThresholds = {
    maxOverrides: opts.thresholds?.maxOverrides ?? DEFAULT_THRESHOLDS.maxOverrides,
    maxFnLines: opts.thresholds?.maxFnLines ?? DEFAULT_THRESHOLDS.maxFnLines,
    maxNesting: opts.thresholds?.maxNesting ?? DEFAULT_THRESHOLDS.maxNesting,
  }

  const origLines = wgsl.split(/\r?\n/)
  const suppressions = parseSuppressions(origLines)
  const code = stripWgslComments(wgsl)
  const lineStarts = buildLineStarts(code)
  const consts = collectNumericConsts(code)
  const fns = parseFunctions(code, lineStarts)
  const layoutEngine = buildLayoutEngine(wgsl)

  const findings: LintFinding[] = []
  let suppressedCount = 0

  const emit = (finding: LintFinding, extraSuppressLine?: number): void => {
    if (
      isSuppressedAt(origLines, suppressions, finding.line, finding.rule, finding.code)
      || (extraSuppressLine !== undefined && isSuppressedAt(origLines, suppressions, extraSuppressLine, finding.rule, finding.code))
    ) {
      suppressedCount++
      return
    }
    findings.push(finding)
  }

  if (rules.has('struct-abi')) {
    checkStructAbi(layoutEngine, origLines, shader, pass, opts.abiMap, emit)
  }
  if (rules.has('spill-hazard')) {
    checkSpillHazards(code, lineStarts, origLines, fns, layoutEngine, consts, shader, pass, emit)
  }
  if (rules.has('nan-hazard')) {
    checkNanHazards(lineStarts, origLines, fns, consts, shader, pass, emit)
  }
  const complexity = analyzeComplexity(
    wgsl, code, lineStarts, origLines, fns, opts.entryPoint, thresholds, shader, pass, emit,
    rules.has('complexity'),
  )

  let validation: CompilerValidationResult[] = []
  if (rules.has('compiler-validate')) {
    const compilers = resolveCompilerBinaries(opts.compilers, opts.compilerBins)
    const variants: readonly Readonly<Record<string, number | boolean>>[] = opts.overrideVariants?.length
      ? opts.overrideVariants
      : opts.overrides
        ? [opts.overrides]
        : [{}]
    validation = runCompilerValidate(wgsl, variants, compilers, shader, pass, emit)
  }

  const ruleCounts: Record<LintRuleId, number> = {
    'struct-abi': 0,
    'spill-hazard': 0,
    'nan-hazard': 0,
    'complexity': 0,
    'compiler-validate': 0,
  }
  let hasError = false
  let hasWarn = false
  for (const f of findings) {
    ruleCounts[f.rule]++
    if (f.severity === 'error') hasError = true
    else if (f.severity === 'warning') hasWarn = true
  }

  const structs: Record<string, WgslStructLayout> = {}
  for (const [k, v] of layoutEngine.structs) structs[k] = v

  return {
    shader,
    ...(pass ? { pass } : {}),
    ...(opts.entryPoint ? { entryPoint: opts.entryPoint } : {}),
    pipelines: opts.pipelines ?? [shader],
    findings,
    suppressedCount,
    structs,
    complexity,
    validation,
    ruleCounts,
    status: hasError ? 'FAIL' : hasWarn ? 'WARN' : 'PASS',
  }
}

// ── Target loading (engine passes, .vxshader, .wgsl files) ───────────────────

interface LintTarget {
  readonly shader: string
  readonly pass?: string
  readonly entryPoint?: string
  readonly pipelines: readonly string[]
  readonly wgsl: string
  readonly overrideVariants: readonly Readonly<Record<string, number | boolean>>[]
}

interface ExtractedSpec {
  readonly label: string
  readonly shader?: string
  readonly entryPoint?: string
  readonly wgsl: string
  readonly overrides: Record<string, number | boolean>
}

function parseOverrideRecord(raw: unknown): Record<string, number | boolean> {
  if (!isObject(raw)) return {}
  const out: Record<string, number | boolean> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) out[k] = v
  }
  return out
}

function parseExtractedSpecs(raw: unknown): ExtractedSpec[] {
  if (!Array.isArray(raw)) return []
  const specs: ExtractedSpec[] = []
  for (const item of raw) {
    if (!isObject(item) || typeof item.wgsl !== 'string') continue
    specs.push({
      label: typeof item.label === 'string' ? item.label : 'shader',
      shader: typeof item.shader === 'string' ? item.shader : undefined,
      entryPoint: typeof item.entryPoint === 'string' ? item.entryPoint : undefined,
      wgsl: item.wgsl,
      overrides: parseOverrideRecord(item.overrides),
    })
  }
  return specs
}

export async function collectEngineTargets(passSelection: string): Promise<{ targets: LintTarget[]; totalPipelines: number }> {
  const passNames: readonly string[] = passSelection === 'all'
    ? ENGINE_PASSES
    : passSelection === 'core'
      ? CORE_ENGINE_PASSES
      : [enginePassName(passSelection)]

  for (const p of passNames) {
    if (!ENGINE_PASSES.some((known: string) => known === p)) {
      throw new UsageError(`Unknown engine pass '${passSelection}'. Expected: all, core, or one of ${ENGINE_PASSES.join(', ')}`)
    }
  }

  const targets: LintTarget[] = []
  let totalPipelines = 0

  for (const pass of passNames) {
    const rawSpecs: unknown = await extractEnginePassShaders(pass, pass === 'puffs' ? { pipeline: 'all' } : {})
    const specs = parseExtractedSpecs(rawSpecs)
    totalPipelines += specs.length

    // Group pipelines by unique WGSL source within each pass so static rules don't spam duplicates,
    // while keeping every pipeline's override combination for `--validate`.
    const byHash = new Map<string, {
      shader: string
      entryPoint?: string
      wgsl: string
      pipelines: string[]
      overrideVariants: Record<string, number | boolean>[]
    }>()

    for (const spec of specs) {
      const key = hashWgsl(spec.wgsl)
      const existing = byHash.get(key)
      if (existing) {
        existing.pipelines.push(spec.label)
        existing.overrideVariants.push(spec.overrides)
      } else {
        const shaderLabel = `${pass}/${spec.shader || spec.label}`
        byHash.set(key, {
          shader: shaderLabel,
          entryPoint: specs.length === 1 ? spec.entryPoint : undefined,
          wgsl: spec.wgsl,
          pipelines: [spec.label],
          overrideVariants: [spec.overrides],
        })
      }
    }

    for (const group of byHash.values()) {
      targets.push({
        shader: group.shader,
        pass,
        entryPoint: group.entryPoint,
        pipelines: group.pipelines,
        wgsl: group.wgsl,
        overrideVariants: group.overrideVariants,
      })
    }
  }

  return { targets, totalPipelines }
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const SHARED_CURVES_PATH = join(REPO_ROOT, 'engine/shader/examples/curves.vxshader')

function discoverRepoVxShaders(rootDir = REPO_ROOT): string[] {
  const found: string[] = []
  const scanDirs = [join(rootDir, 'engine/shader'), join(rootDir, 'kits')]
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git') continue
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) walk(full)
      else if (entry.endsWith('.vxshader')) {
        const src = readFileSync(full, 'utf8')
        // Only compile entry `shader ...` files (`module ...` helpers are compiled through their importers).
        if (/^\s*shader\s+\w+/m.test(src)) found.push(full)
      }
    }
  }
  for (const d of scanDirs) walk(d)
  return found.sort()
}

function loadVxBundleMap(entryAbs: string): { files: Map<string, string>; entryName: string } {
  const rootDir = dirname(entryAbs)
  const entryName = entryAbs.slice(rootDir.length + 1).replaceAll('\\', '/')
  const files = new Map<string, string>()
  const queue = [entryName]

  while (queue.length) {
    const rel = queue.shift()
    if (rel === undefined || files.has(rel)) continue
    let abs = resolve(rootDir, rel)
    if (!existsSync(abs) && rel === 'curves.vxshader' && existsSync(SHARED_CURVES_PATH)) {
      abs = SHARED_CURVES_PATH
    }
    if (!existsSync(abs)) continue
    const src = readFileSync(abs, 'utf8')
    files.set(rel, src)
    for (const m of src.matchAll(/\bimport\s+\w+\s+from\s+"([^"]+)"/g)) {
      const target = resolve(dirname(abs), m[1])
      if (target.startsWith(rootDir + '/')) {
        queue.push(target.slice(rootDir.length + 1).replaceAll('\\', '/'))
      } else if (m[1].endsWith('curves.vxshader') && existsSync(SHARED_CURVES_PATH)) {
        queue.push('curves.vxshader')
      }
    }
  }
  return { files, entryName }
}

export function compileVxShaderTarget(vxPath: string): LintTarget {
  const abs = resolve(vxPath)
  if (!existsSync(abs)) throw new UsageError(`Cannot find .vxshader file: ${abs}`)
  if (statSync(abs).isDirectory()) throw new UsageError(`Expected a .vxshader file, got a directory: ${abs}`)
  const src = readFileSync(abs, 'utf8')
  const compiled = /\bimport\s+\w+\s+from\s+"/.test(src)
    ? (() => {
      const { files, entryName } = loadVxBundleMap(abs)
      return shaderBundle(files).compile(entryName, 'fragment')
    })()
    : compileShader(src, 'fragment')

  if (!compiled.ok || !compiled.wgsl || !compiled.ir) {
    const msgs = compiled.diagnostics.map((d) => `${d.code}: ${d.message}`).join('; ')
    throw new Error(`Failed to compile .vxshader '${abs}': ${msgs || 'unknown error'}`)
  }

  let wrapped = String(wrapVxShaderWgsl(compiled.ir, compiled.wgsl, 'fragment'))
  // `emit-wgsl.ts` always emits `<name>_eval(surf, p)` with a dummy Params struct even when `params` is empty.
  if (compiled.ir.params.length === 0) {
    const pascal = compiled.ir.name
      .split(/[^a-zA-Z0-9]+/)
      .filter(Boolean)
      .map((p) => p[0].toUpperCase() + p.slice(1))
      .join('')
    const evalFn = `${compiled.ir.name}_eval`
    wrapped = wrapped.replace(
      `let res = ${evalFn}(`,
      `let _vx_empty_p = ${pascal}Params(0u);\n  let res = ${evalFn}(`,
    )
    wrapped = wrapped.replace(
      new RegExp(`(let res = ${escapeRegExp(evalFn)}\\([^;]+)\\);`),
      '$1, _vx_empty_p);',
    )
  }
  const rel = relative(REPO_ROOT, abs).replaceAll('\\', '/')
  const label = rel.startsWith('..') ? abs : rel
  return {
    shader: label,
    pass: 'vxshader',
    entryPoint: 'fs_vx',
    pipelines: [label],
    wgsl: wrapped,
    overrideVariants: [{}],
  }
}

// ── Baseline loading & diffing ───────────────────────────────────────────────

function findingFingerprint(f: LintFinding): string {
  return `${f.shader}\0${f.rule}\0${f.code}\0${(f.snippet ?? f.message).trim()}`
}

function loadBaselineFingerprints(filePath: string): Map<string, number> {
  const abs = resolve(filePath)
  if (!existsSync(abs)) throw new UsageError(`Baseline file not found: ${abs}`)
  if (statSync(abs).isDirectory()) throw new UsageError(`Expected a baseline JSON file, got a directory: ${abs}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (err) {
    throw new UsageError(`Invalid JSON in baseline file ${abs}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!isObject(parsed) || !Array.isArray(parsed.findings)) {
    throw new UsageError(`Baseline file ${abs} must be a shader-lint JSON report with a 'findings' array`)
  }
  const counts = new Map<string, number>()
  for (const item of parsed.findings) {
    if (!isObject(item) || typeof item.shader !== 'string' || typeof item.rule !== 'string' || typeof item.code !== 'string') {
      throw new UsageError(`Invalid finding entry in baseline file ${abs}`)
    }
    const text = typeof item.snippet === 'string' ? item.snippet : (typeof item.message === 'string' ? item.message : '')
    const key = `${item.shader}\0${item.rule}\0${item.code}\0${text.trim()}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return counts
}

function diffAgainstBaseline(
  findings: readonly LintFinding[],
  baselineFile: string,
  baselineCounts: ReadonlyMap<string, number>,
): BaselineDiff {
  const remaining = new Map(baselineCounts)
  const newFindings: LintFinding[] = []
  let unchangedCount = 0

  for (const f of findings) {
    const key = findingFingerprint(f)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
      unchangedCount++
    } else {
      newFindings.push(f)
    }
  }
  let resolvedCount = 0
  for (const left of remaining.values()) resolvedCount += left

  return { baselineFile: resolve(baselineFile), newFindings, resolvedCount, unchangedCount }
}

function loadAbiMapFile(filePath: string): AbiMap {
  const abs = resolve(filePath)
  if (!existsSync(abs)) throw new UsageError(`ABI map file not found: ${abs}`)
  if (statSync(abs).isDirectory()) throw new UsageError(`Expected an ABI map JSON file, got a directory: ${abs}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (err) {
    throw new UsageError(`Invalid JSON in ABI map file ${abs}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!isObject(parsed)) throw new UsageError(`ABI map ${abs} must be a JSON object keyed by WGSL struct name`)

  const out: Record<string, AbiStructExpectation> = {}
  for (const [structName, rawEntry] of Object.entries(parsed)) {
    if (!isObject(rawEntry)) throw new UsageError(`ABI map entry '${structName}' must be an object`)
    const numOpt = (k: string): number | undefined => {
      const v = rawEntry[k]
      if (v === undefined) return undefined
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        throw new UsageError(`ABI map '${structName}.${k}' must be a non-negative integer`)
      }
      return v
    }
    let fields: Record<string, number | AbiFieldExpectation> | undefined
    if (rawEntry.fields !== undefined) {
      if (!isObject(rawEntry.fields)) throw new UsageError(`ABI map '${structName}.fields' must be an object`)
      fields = {}
      for (const [fn, fv] of Object.entries(rawEntry.fields)) {
        if (typeof fv === 'number' && Number.isInteger(fv) && fv >= 0) {
          fields[fn] = fv
        } else if (isObject(fv) && typeof fv.offset === 'number' && Number.isInteger(fv.offset) && fv.offset >= 0) {
          const size = fv.size
          if (size !== undefined && (typeof size !== 'number' || !Number.isInteger(size) || size < 0)) {
            throw new UsageError(`ABI map '${structName}.fields.${fn}.size' must be a non-negative integer`)
          }
          fields[fn] = size === undefined ? { offset: fv.offset } : { offset: fv.offset, size }
        } else {
          throw new UsageError(`ABI map '${structName}.fields.${fn}' must be a byte offset or { offset, size? }`)
        }
      }
    }
    out[structName] = {
      byteSize: numOpt('byteSize'),
      stride: numOpt('stride'),
      align: numOpt('align'),
      fields,
    }
  }
  return out
}

// ── Markdown & human-readable report formatting ──────────────────────────────

function formatValidateCell(result: ShaderLintResult, ranValidate: boolean): string {
  if (!ranValidate) return '-'
  if (!result.validation.length) return '-'
  const parts = result.validation.map((v) => `${v.compiler}:${v.ok ? 'ok' : `${v.errors}E/${v.warnings}W`}`)
  return parts.join(', ')
}

export function formatMarkdownReport(report: LintReport): string {
  const ranValidate = report.rules.includes('compiler-validate')
  const lines: string[] = [
    `## WGSL Shader Lint Report`,
    '',
    `- **Shaders:** ${report.totalShaders} unique modules (${report.totalPipelines} pipelines)`,
    `- **Rules:** ${report.rules.join(', ')}`,
    `- **Totals:** ${report.totals.errors} errors, ${report.totals.warnings} warnings, ${report.totals.infos} info (${report.suppressedCount} suppressed)`,
    ...(report.baseline
      ? [`- **Baseline diff:** +${report.baseline.newFindings.length} new, -${report.baseline.resolvedCount} resolved, ${report.baseline.unchangedCount} unchanged`]
      : []),
    `- **Verdict:** ${report.passed ? 'PASS' : 'FAIL'}${report.strict ? ' (strict)' : ''}`,
    '',
    '| Pass / Shader | Struct ABI | Spill Hazards | NaN Hazards | Complexity | Validate | Status |',
    '| --- | ---: | ---: | ---: | ---: | --- | --- |',
  ]

  for (const s of report.shaders) {
    const c = s.ruleCounts
    lines.push(
      `| ${s.shader} | ${c['struct-abi']} | ${c['spill-hazard']} | ${c['nan-hazard']} | ${c.complexity} | ${formatValidateCell(s, ranValidate)} | ${s.status} |`,
    )
  }

  const shownFindings = report.baseline ? report.baseline.newFindings : report.findings
  if (shownFindings.length > 0) {
    lines.push('', `### Top Findings (${Math.min(shownFindings.length, 30)} of ${shownFindings.length})`, '')
    const sorted = [...shownFindings].sort((a, b) => {
      const sevOrder: Record<Severity, number> = { error: 0, warning: 1, info: 2 }
      return sevOrder[a.severity] - sevOrder[b.severity]
        || a.shader.localeCompare(b.shader)
        || a.line - b.line
    })
    for (const f of sorted.slice(0, 30)) {
      const tag = f.severity.toUpperCase()
      const snip = f.snippet ? ` — \`${f.snippet}\`` : ''
      lines.push(`- **[${tag}]** \`${f.shader}:${f.line}\` (\`${f.rule}/${f.code}\`): ${f.message}${snip}`)
    }
  } else {
    lines.push('', 'No active findings.')
  }

  return lines.join('\n')
}

// ── CLI parser, path checks, and execution ───────────────────────────────────

export interface CliOptions {
  readonly help: boolean
  readonly pass?: string
  readonly wgslFiles: readonly string[]
  readonly vxshaderAll: boolean
  readonly vxshaderFiles: readonly string[]
  readonly all: boolean
  readonly rules: readonly LintRuleId[]
  readonly validate: boolean
  readonly compilers?: readonly CompilerName[]
  readonly abiMapPath?: string
  readonly thresholds: ComplexityThresholds
  readonly baselinePath?: string
  readonly json: boolean
  readonly md: boolean
  readonly outPath?: string
  readonly strict: boolean
}

export const USAGE = `Usage: node engine/perf/shader-lint.ts [targets] [options]

Targets (supply at least one):
  --pass all|core|<name>     Lint extracted engine WGSL (${ENGINE_PASSES.join(', ')})
                             all = all 11 passes (108 pipelines); core = ${CORE_ENGINE_PASSES.join(', ')}
  --wgsl <file>              Lint a standalone WGSL file (repeatable)
  --vxshader [file]          Compile & lint a .vxshader file (or all repo .vxshader shaders when omitted)
  --all                      Lint all 11 engine passes + all repo .vxshader shaders

Options:
  --rules <list>             Comma-separated rules (${ALL_RULES.join(',')})
  --validate                 Run compiler validation (naga, plus tint if on PATH/TINT_BIN)
  --compilers <list>         Explicit compilers to require (${SUPPORTED_COMPILERS.join(',')}; implies --validate)
  --abi-map <file>           JSON expected struct byte sizes/offsets for CPU<->GPU ABI parity check
  --max-overrides <N>        Override declaration ceiling (default ${DEFAULT_THRESHOLDS.maxOverrides})
  --max-fn-lines <N>         Function LOC ceiling (default ${DEFAULT_THRESHOLDS.maxFnLines})
  --max-nesting <N>          Maximum brace nesting ceiling (default ${DEFAULT_THRESHOLDS.maxNesting})
  --baseline <file>          Compare findings against a prior --json report
  --json                     Emit strict JSON report to stdout
  --md                       Emit Markdown summary table & findings
  --out <file>               Write report to file after stdout completes (JSON, or Markdown for --md *.md)
  --strict                   Exit 1 on warnings as well as errors
  --help, -h                 Show this help

Exit codes: 0 clean, 1 lint errors (or warnings under --strict), 2 usage/input/compiler error`

function parsePositiveIntFlag(raw: string, flag: string): number {
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new UsageError(`Expected a positive integer for ${flag}, got '${raw}'`)
  }
  return n
}

export function parseCli(argv: readonly string[]): CliOptions {
  let help = false
  let pass: string | undefined
  const wgslFiles: string[] = []
  let vxshaderAll = false
  const vxshaderFiles: string[] = []
  let all = false
  let rulesExplicit: LintRuleId[] | undefined
  let validate = false
  let compilers: CompilerName[] | undefined
  let abiMapPath: string | undefined
  let maxOverrides = DEFAULT_THRESHOLDS.maxOverrides
  let maxFnLines = DEFAULT_THRESHOLDS.maxFnLines
  let maxNesting = DEFAULT_THRESHOLDS.maxNesting
  let baselinePath: string | undefined
  let json = false
  let md = false
  let outPath: string | undefined
  let strict = false

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const needValue = (flag: string): string => {
      if (i + 1 >= argv.length) throw new UsageError(`Missing argument for ${flag}`)
      const next = argv[++i]
      if (!next.trim() || next.startsWith('-')) throw new UsageError(`Missing argument for ${flag}`)
      return next
    }
    const splitEq = (flag: string): string => {
      const val = a.slice(flag.length + 1)
      if (!val.trim()) throw new UsageError(`Missing argument for ${flag}`)
      return val
    }

    if (a === '--help' || a === '-h') help = true
    else if (a === '--all') all = true
    else if (a === '--validate') validate = true
    else if (a === '--json') json = true
    else if (a === '--md') md = true
    else if (a === '--strict') strict = true
    else if (a === '--pass' || a.startsWith('--pass=')) pass = a === '--pass' ? needValue('--pass') : splitEq('--pass')
    else if (a === '--wgsl' || a.startsWith('--wgsl=')) wgslFiles.push(a === '--wgsl' ? needValue('--wgsl') : splitEq('--wgsl'))
    else if (a === '--vxshader') {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        vxshaderFiles.push(argv[++i])
      } else {
        vxshaderAll = true
      }
    } else if (a.startsWith('--vxshader=')) {
      vxshaderFiles.push(splitEq('--vxshader'))
    } else if (a === '--rules' || a.startsWith('--rules=')) {
      const raw = a === '--rules' ? needValue('--rules') : splitEq('--rules')
      const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
      if (!list.length) throw new UsageError('Empty --rules list')
      const parsed: LintRuleId[] = []
      for (const r of list) {
        if (!isRuleId(r)) throw new UsageError(`Unknown rule '${r}'. Valid rules: ${ALL_RULES.join(', ')}`)
        if (!parsed.includes(r)) parsed.push(r)
      }
      rulesExplicit = parsed
    } else if (a === '--compilers' || a.startsWith('--compilers=')) {
      const raw = a === '--compilers' ? needValue('--compilers') : splitEq('--compilers')
      const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
      if (!list.length) throw new UsageError('Empty --compilers list')
      const parsed: CompilerName[] = []
      for (const c of list) {
        if (!isCompilerName(c)) throw new UsageError(`Unknown compiler '${c}'. Valid compilers: ${SUPPORTED_COMPILERS.join(', ')}`)
        if (!parsed.includes(c)) parsed.push(c)
      }
      compilers = parsed
      validate = true
    } else if (a === '--abi-map' || a.startsWith('--abi-map=')) {
      abiMapPath = a === '--abi-map' ? needValue('--abi-map') : splitEq('--abi-map')
    } else if (a === '--max-overrides' || a.startsWith('--max-overrides=')) {
      maxOverrides = parsePositiveIntFlag(a === '--max-overrides' ? needValue('--max-overrides') : splitEq('--max-overrides'), '--max-overrides')
    } else if (a === '--max-fn-lines' || a.startsWith('--max-fn-lines=')) {
      maxFnLines = parsePositiveIntFlag(a === '--max-fn-lines' ? needValue('--max-fn-lines') : splitEq('--max-fn-lines'), '--max-fn-lines')
    } else if (a === '--max-nesting' || a.startsWith('--max-nesting=')) {
      maxNesting = parsePositiveIntFlag(a === '--max-nesting' ? needValue('--max-nesting') : splitEq('--max-nesting'), '--max-nesting')
    } else if (a === '--baseline' || a.startsWith('--baseline=')) {
      baselinePath = a === '--baseline' ? needValue('--baseline') : splitEq('--baseline')
    } else if (a === '--out' || a.startsWith('--out=')) {
      outPath = a === '--out' ? needValue('--out') : splitEq('--out')
    } else {
      throw new UsageError(`Unknown CLI argument: ${a}`)
    }
  }

  const rules: LintRuleId[] = rulesExplicit ? [...rulesExplicit] : [...DEFAULT_RULES]
  if (validate && !rules.includes('compiler-validate')) rules.push('compiler-validate')

  if (!help && !pass && !wgslFiles.length && !vxshaderAll && !vxshaderFiles.length && !all) {
    throw new UsageError('Supply at least one target (--pass, --wgsl, --vxshader, or --all). See --help.')
  }

  return {
    help,
    pass,
    wgslFiles,
    vxshaderAll,
    vxshaderFiles,
    all,
    rules,
    validate: rules.includes('compiler-validate'),
    compilers,
    abiMapPath,
    thresholds: { maxOverrides, maxFnLines, maxNesting },
    baselinePath,
    json,
    md,
    outPath,
    strict,
  }
}

function validateOutFile(outPath: string, inputFiles: readonly string[]): void {
  if (!outPath.trim() || outPath.endsWith('/') || outPath.endsWith('\\')) {
    throw new UsageError(`--out must name a regular file: ${outPath}`)
  }
  const abs = resolve(outPath)
  const existing = existsSync(abs) ? statSync(abs) : null
  if (existing && !existing.isFile()) {
    throw new UsageError(`--out path is not a regular file: ${abs}`)
  }
  const parent = dirname(abs)
  if (!existsSync(parent)) {
    // Walk up to ensure no non-directory blocks mkdirSync.
    let cur = parent
    while (true) {
      if (existsSync(cur)) {
        if (!statSync(cur).isDirectory()) throw new UsageError(`--out parent path is not a directory: ${cur}`)
        accessSync(cur, constants.W_OK)
        break
      }
      const next = dirname(cur)
      if (next === cur) break
      cur = next
    }
  } else {
    if (!statSync(parent).isDirectory()) throw new UsageError(`--out parent path is not a directory: ${parent}`)
    try {
      accessSync(existing ? abs : parent, constants.W_OK)
    } catch {
      throw new UsageError(`--out path is not writable: ${abs}`)
    }
  }
  if (existing) {
    for (const input of inputFiles) {
      const inAbs = resolve(input)
      if (!existsSync(inAbs)) continue
      const inStat = statSync(inAbs)
      if (inStat.dev === existing.dev && inStat.ino === existing.ino) {
        throw new UsageError(`--out would overwrite input file: ${inAbs}`)
      }
    }
  }
}

function writeStdout(text: string): Promise<void> {
  return new Promise<void>((res, rej) => {
    process.stdout.write(`${text}\n`, (err) => (err ? rej(err) : res()))
  })
}

export async function runShaderLint(
  argv: readonly string[],
  output: (text: string) => Promise<void> | void = writeStdout,
): Promise<{ exitCode: number; report: LintReport | null }> {
  const opts = parseCli(argv)
  if (opts.help) {
    await output(USAGE)
    return { exitCode: 0, report: null }
  }

  const inputPaths: string[] = [
    ...opts.wgslFiles,
    ...opts.vxshaderFiles,
    ...(opts.baselinePath ? [opts.baselinePath] : []),
    ...(opts.abiMapPath ? [opts.abiMapPath] : []),
  ]
  if (opts.outPath) validateOutFile(opts.outPath, inputPaths)

  // Preflight optional external files and requested compilers before linting.
  const abiMap = opts.abiMapPath ? loadAbiMapFile(opts.abiMapPath) : undefined
  const baselineCounts = opts.baselinePath ? loadBaselineFingerprints(opts.baselinePath) : undefined
  const compilerBins = opts.validate ? resolveCompilerBinaries(opts.compilers) : []

  const targets: LintTarget[] = []
  let totalPipelines = 0

  if (opts.all || opts.pass) {
    const passSel = opts.all ? 'all' : (opts.pass ?? 'core')
    const engine = await collectEngineTargets(passSel)
    targets.push(...engine.targets)
    totalPipelines += engine.totalPipelines
  }

  for (const wgslFile of opts.wgslFiles) {
    const abs = resolve(wgslFile)
    if (!existsSync(abs)) throw new UsageError(`Cannot find WGSL file: ${abs}`)
    if (statSync(abs).isDirectory()) throw new UsageError(`Expected a WGSL file, got a directory: ${abs}`)
    const wgsl = readFileSync(abs, 'utf8')
    const rel = relative(REPO_ROOT, abs).replaceAll('\\', '/')
    const label = rel.startsWith('..') ? abs : rel
    targets.push({
      shader: label,
      pipelines: [label],
      wgsl,
      overrideVariants: [{}],
    })
    totalPipelines++
  }

  const vxPaths = [
    ...opts.vxshaderFiles,
    ...(opts.all || opts.vxshaderAll ? discoverRepoVxShaders() : []),
  ]
  const seenVx = new Set<string>()
  for (const vx of vxPaths) {
    const abs = resolve(vx)
    if (seenVx.has(abs)) continue
    seenVx.add(abs)
    targets.push(compileVxShaderTarget(abs))
    totalPipelines++
  }

  const resolvedBinsMap: Partial<Record<CompilerName, string>> = {}
  for (const c of compilerBins) resolvedBinsMap[c.compiler] = c.bin

  const results: ShaderLintResult[] = []
  const allFindings: LintFinding[] = []
  let suppressedCount = 0

  for (const target of targets) {
    const res = lintWgsl(target.wgsl, {
      shader: target.shader,
      pass: target.pass,
      entryPoint: target.entryPoint,
      pipelines: target.pipelines,
      rules: opts.rules,
      thresholds: opts.thresholds,
      abiMap,
      overrideVariants: target.overrideVariants,
      compilers: compilerBins.map((c) => c.compiler),
      compilerBins: resolvedBinsMap,
    })
    results.push(res)
    allFindings.push(...res.findings)
    suppressedCount += res.suppressedCount
  }

  const byRule: Record<LintRuleId, number> = {
    'struct-abi': 0,
    'spill-hazard': 0,
    'nan-hazard': 0,
    'complexity': 0,
    'compiler-validate': 0,
  }
  let errors = 0
  let warnings = 0
  let infos = 0
  for (const f of allFindings) {
    byRule[f.rule]++
    if (f.severity === 'error') errors++
    else if (f.severity === 'warning') warnings++
    else infos++
  }

  const baseline = opts.baselinePath && baselineCounts
    ? diffAgainstBaseline(allFindings, opts.baselinePath, baselineCounts)
    : undefined

  const activeForGate = baseline ? baseline.newFindings : allFindings
  const gateErrors = activeForGate.filter((f) => f.severity === 'error').length
  const gateWarnings = activeForGate.filter((f) => f.severity === 'warning').length
  const passed = gateErrors === 0 && (!opts.strict || gateWarnings === 0)

  const report: LintReport = {
    rules: opts.rules,
    thresholds: opts.thresholds,
    strict: opts.strict,
    totalPipelines,
    totalShaders: results.length,
    shaders: results,
    findings: allFindings,
    suppressedCount,
    totals: { errors, warnings, infos, byRule },
    ...(baseline ? { baseline } : {}),
    passed,
  }

  const jsonPayload = JSON.stringify(report, null, 2)
  const mdPayload = formatMarkdownReport(report)
  const stdoutText = opts.json ? jsonPayload : mdPayload

  // Contract: stdout finishes before writing `--out`.
  await output(stdoutText)
  if (opts.outPath) {
    const outAbs = resolve(opts.outPath)
    mkdirSync(dirname(outAbs), { recursive: true })
    const filePayload = opts.md && outAbs.toLowerCase().endsWith('.md') ? `${mdPayload}\n` : `${jsonPayload}\n`
    writeFileSync(outAbs, filePayload)
  }

  return { exitCode: passed ? 0 : 1, report }
}

if (import.meta.main) {
  try {
    const { exitCode } = await runShaderLint(process.argv.slice(2))
    process.exitCode = exitCode
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`shader-lint: ${message}\n`)
    process.exitCode = err instanceof UsageError ? err.exitCode : 1
  }
}
