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
//     [--baseline <file>] [--update-baseline [file]] [--json] [--md] [--out <file>] [--strict] [--help]

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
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
  readonly offset: number | null
  readonly size: number | null
  readonly align: number | null
  readonly paddingBefore: number
  readonly explicitAlign: number | null
  readonly explicitSize: number | null
  readonly unresolvedAttr: string | null
  readonly arrayStride: number | null
  readonly arrayLength: number | null
  readonly runtimeSized: boolean
  readonly unresolved: boolean
}

export interface WgslStructLayout {
  readonly name: string
  readonly line: number
  readonly align: number
  readonly size: number | null
  readonly runtimeSized: boolean
  readonly unresolved: boolean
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

export const ZERO_TOLERANCE_RULES = ['struct-abi', 'spill-hazard'] as const
export type BaselineCountRuleId = 'struct-abi' | 'spill-hazard' | 'nan-hazard' | 'complexity'

export interface ShaderBaselineCounts {
  readonly 'struct-abi': number
  readonly 'spill-hazard': number
  readonly 'nan-hazard': number
  readonly complexity: number
}

export interface ShaderLintBaseline {
  readonly schemaVersion: 1
  readonly zeroToleranceRules: readonly ('struct-abi' | 'spill-hazard')[]
  readonly totals: ShaderBaselineCounts
  readonly shaders: Readonly<Record<string, ShaderBaselineCounts>>
}

export interface BaselineRegression {
  readonly shader: string
  readonly rule: BaselineCountRuleId
  readonly baseline: number
  readonly actual: number
  readonly delta: number
}

export interface BaselineDiff {
  readonly baselineFile: string
  readonly format: 'report' | 'counts'
  readonly newFindings: readonly LintFinding[]
  readonly regressions?: readonly BaselineRegression[]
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
  readonly checkUnmatchedAbiStructs?: boolean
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

function closingAngle(text: string, open: number): number {
  let angle = 0
  let paren = 0
  let bracket = 0
  let brace = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '(') paren++
    else if (ch === ')' && paren > 0) paren--
    else if (ch === '[') bracket++
    else if (ch === ']' && bracket > 0) bracket--
    else if (ch === '{') brace++
    else if (ch === '}' && brace > 0) brace--
    else if (paren === 0 && bracket === 0 && brace === 0) {
      const two = text.slice(i, i + 2)
      if (two === '<<' || two === '<=' || two === '>=') {
        i++
        continue
      }
      if (ch === '<') angle++
      else if (ch === '>' && --angle === 0) return i + 1
    }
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
    if (ch === '(') paren++
    else if (ch === ')' && paren > 0) paren--
    else if (ch === '[') bracket++
    else if (ch === ']' && bracket > 0) bracket--
    else if (ch === '{') brace++
    else if (ch === '}' && brace > 0) brace--
    else if (paren === 0 && bracket === 0 && brace === 0 && (ch === '<' || ch === '>')) {
      const two = text.slice(i, i + 2)
      if (two === '<<' || two === '<=' || two === '>=') {
        i++
        continue
      }
      if (ch === '<') angle++
      else if (ch === '>' && angle > 0) angle--
    } else if (ch === sep && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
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

const SUPPRESS_RE = /\/\/\s*shader-lint\s*:\s*allow\(\s*([^)]+?)\s*\)(?:\s*:\s*(.*))?\s*$/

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
  // Walk upward through immediately preceding comment-only lines (never leak inline trailing comments on code lines).
  for (let ln = line - 1; ln >= 1; ln--) {
    const raw = (origLines[ln - 1] ?? '').trim()
    if (!raw || !raw.startsWith('//')) break
    if (checkLine(ln)) return true
  }
  return false
}

// ── Constant integer expression evaluator (for array sizes & attributes) ─────

/** Strips all brace-delimited bodies (`{ ... }`) so only module-scope declarations remain. */
function moduleScopeOnly(code: string): string {
  let out = ''
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (ch === '{') {
      depth++
      out += ' '
    } else if (ch === '}') {
      if (depth > 0) depth--
      out += ' '
    } else if (depth === 0) {
      out += ch
    } else if (ch === '\n') {
      out += '\n'
    } else {
      out += ' '
    }
  }
  return out
}

function collectModuleNumericConsts(code: string): Map<string, string> {
  const top = moduleScopeOnly(code)
  const consts = new Map<string, string>()
  for (const m of top.matchAll(/\b(?:const|override)\s+(\w+)\s*(?::\s*[^=;]+)?=\s*([^;]+);/g)) {
    consts.set(m[1], m[2].trim())
  }
  return consts
}

function collectFunctionConsts(
  moduleConsts: ReadonlyMap<string, string>,
  fnParams: string,
  fnBody: string,
): Map<string, string> {
  const scoped = new Map(moduleConsts)
  // Remove parameter names and local `var`/`let` names that shadow module-scope constants.
  for (const param of splitTopLevel(fnParams, ',')) {
    const pm = /^(?:@\w+(?:\([^)]*\))?\s*)*(\w+)\s*:/.exec(param)
    if (pm) scoped.delete(pm[1])
  }
  for (const m of fnBody.matchAll(/\b(?:var(?:\s*<\s*function\s*>)?|let)\s+(\w+)\b/g)) {
    scoped.delete(m[1])
  }
  for (const m of fnBody.matchAll(/\bconst\s+(\w+)\s*(?::\s*[^=;]+)?=\s*([^;]+);/g)) {
    scoped.set(m[1], m[2].trim())
  }
  return scoped
}

function evalIntExpr(rawExpr: string, consts: ReadonlyMap<string, string>, depth = 0): number | null {
  if (depth > 12) return null
  const expr = rawExpr.trim()
  if (!expr) return null

  let pos = 0
  const skipWs = (): void => { while (pos < expr.length && /\s/.test(expr[pos])) pos++ }

  const parseBitOr = (): number | null => {
    let left = parseBitXor()
    if (left === null) return null
    while (true) {
      skipWs()
      if (expr[pos] !== '|' || expr[pos + 1] === '|') break
      pos++
      const right = parseBitXor()
      if (right === null) return null
      left = (left | right) >>> 0
    }
    return left
  }

  const parseBitXor = (): number | null => {
    let left = parseBitAnd()
    if (left === null) return null
    while (true) {
      skipWs()
      if (expr[pos] !== '^') break
      pos++
      const right = parseBitAnd()
      if (right === null) return null
      left = (left ^ right) >>> 0
    }
    return left
  }

  const parseBitAnd = (): number | null => {
    let left = parseShift()
    if (left === null) return null
    while (true) {
      skipWs()
      if (expr[pos] !== '&' || expr[pos + 1] === '&') break
      pos++
      const right = parseShift()
      if (right === null) return null
      left = (left & right) >>> 0
    }
    return left
  }

  const parseShift = (): number | null => {
    let left = parseAdd()
    if (left === null) return null
    while (true) {
      skipWs()
      const two = expr.slice(pos, pos + 2)
      if (two !== '<<' && two !== '>>') break
      pos += 2
      const right = parseAdd()
      if (right === null || !Number.isInteger(right) || right < 0 || right >= 32) return null
      if (two === '<<') {
        left = left >= 0 ? left * (2 ** right) : (left << right)
      } else {
        left = left >= 0 ? Math.floor(left / (2 ** right)) : (left >> right)
      }
    }
    return left
  }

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
      if (op !== '*' && op !== '/' && op !== '%') break
      pos++
      const right = parseUnary()
      if (right === null) return null
      if (op === '/') {
        if (right === 0) return null
        left = Math.trunc(left / right)
      } else if (op === '%') {
        if (right === 0) return null
        left = left % right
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
    if (expr[pos] === '~') { pos++; const v = parseUnary(); return v === null ? null : ~v }
    return parseAtom()
  }

  const parseAtom = (): number | null => {
    skipWs()
    if (expr[pos] === '(') {
      pos++
      const v = parseBitOr()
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
      const v = parseBitOr()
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

  const result = parseBitOr()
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
  readonly unresolvedAttr: string | null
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

function shorthandScalar(suffix: string): { align: number; size: number; isBool: boolean; canonical: string } | null {
  if (suffix === 'f') return { align: 4, size: 4, isBool: false, canonical: 'f32' }
  if (suffix === 'i') return { align: 4, size: 4, isBool: false, canonical: 'i32' }
  if (suffix === 'u') return { align: 4, size: 4, isBool: false, canonical: 'u32' }
  if (suffix === 'h') return { align: 2, size: 2, isBool: false, canonical: 'f16' }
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
      let unresolvedAttr: string | null = null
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
          if (attrName === 'align') {
            const val = evalIntExpr(arg, consts)
            if (val === null || val <= 0) unresolvedAttr = `@align(${arg})`
            else explicitAlign = val
          } else if (attrName === 'size') {
            const val = evalIntExpr(arg, consts)
            if (val === null || val <= 0) unresolvedAttr = `@size(${arg})`
            else explicitSize = val
          }
          cursor = endParen
        }
      }
      const rest = trimmed.slice(cursor).trim()
      const colon = rest.indexOf(':')
      if (colon < 1) return
      const fieldName = rest.slice(0, colon).trim()
      const fieldType = rest.slice(colon + 1).trim()
      if (!/^\w+$/.test(fieldName) || !fieldType) return
      fields.push({ name: fieldName, type: fieldType, line, explicitAlign, explicitSize, unresolvedAttr })
    }

    for (let i = 0; i < body.length; i++) {
      const ch = body[i]
      if (ch === '(') paren++
      else if (ch === ')' && paren > 0) paren--
      else if (ch === '[') bracket++
      else if (ch === ']' && bracket > 0) bracket--
      else if (ch === '{') brace++
      else if (ch === '}' && brace > 0) brace--
      else if (paren === 0 && bracket === 0 && brace === 0 && (ch === '<' || ch === '>')) {
        const two = body.slice(i, i + 2)
        if (two === '<<' || two === '<=' || two === '>=') {
          i++
          continue
        }
        if (ch === '<') angle++
        else if (ch === '>' && angle > 0) angle--
      } else if (ch === ',' && angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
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
  const top = moduleScopeOnly(code)
  const aliases = new Map<string, string>()
  for (const m of top.matchAll(/\b(?:alias|type)\s+(\w+)\s*=\s*([^;]+);/g)) {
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
  const consts = collectModuleNumericConsts(code)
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

  const resolveScalarAlias = (rawScalar: string, depth = 0): { align: number; size: number; isBool: boolean; canonical: string } | null => {
    if (depth > 16) return null
    const t = normalizeType(rawScalar)
    const aliased = aliases.get(t)
    if (aliased !== undefined) return resolveScalarAlias(aliased, depth + 1)
    const sc = scalarMetrics(t)
    return sc ? { ...sc, canonical: t } : null
  }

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

    const atomic = /^atomic<(\w+)>$/.exec(t)
    if (atomic) {
      const inner = resolveScalarAlias(atomic[1], depth + 1)
      if (!inner || (inner.canonical !== 'u32' && inner.canonical !== 'i32')) return null
      return {
        align: 4, size: 4, runtimeSized: false,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: null, isVec3: false, isVec4: false, isBool: false,
      }
    }

    const vec = /^vec([234])(?:<(\w+)>|([fiuh]))$/.exec(t)
    if (vec) {
      const n = Number(vec[1])
      const comp = vec[2] ? resolveScalarAlias(vec[2], depth + 1) : shorthandScalar(vec[3] ?? '')
      if (!comp) return null
      const align = n === 2 ? comp.size * 2 : comp.size * 4
      const size = comp.size * n
      return {
        align, size, runtimeSized: false,
        arrayStride: null, arrayLength: null, arrayElementType: null,
        structName: null, isVec3: n === 3, isVec4: n === 4,
        isBool: comp.isBool,
      }
    }

    const mat = /^mat([234])x([234])(?:<(\w+)>|([fh]))$/.exec(t)
    if (mat) {
      const cols = Number(mat[1])
      const rows = Number(mat[2])
      const comp = mat[3] ? resolveScalarAlias(mat[3], depth + 1) : shorthandScalar(mat[4] ?? '')
      if (!comp) return null
      if (comp.canonical !== 'f32' && comp.canonical !== 'f16') return null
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
      if (!layout || layout.unresolved) return null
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
    let cursor: number | null = 0
    let maxAlign = 1
    let runtimeSized = false
    let unresolved = false

    for (const f of decl.fields) {
      const info = resolveType(f.type)
      if (!info || f.unresolvedAttr !== null) {
        unresolved = true
        cursor = null
        fields.push({
          name: f.name,
          type: f.type,
          line: f.line,
          offset: null,
          size: null,
          align: null,
          paddingBefore: 0,
          explicitAlign: f.explicitAlign,
          explicitSize: f.explicitSize,
          unresolvedAttr: f.unresolvedAttr,
          arrayStride: null,
          arrayLength: null,
          runtimeSized: false,
          unresolved: true,
        })
        continue
      }
      const memberAlign = Math.max(info.align, f.explicitAlign ?? 0)
      const offset: number | null = cursor === null ? null : roundUp(memberAlign, cursor)
      const paddingBefore = cursor !== null && offset !== null ? offset - cursor : 0
      const memberSize = info.size === null ? null : Math.max(info.size, f.explicitSize ?? 0)
      if (memberAlign > maxAlign) maxAlign = memberAlign
      if (info.runtimeSized) runtimeSized = true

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
        unresolvedAttr: null,
        arrayStride: info.arrayStride,
        arrayLength: info.arrayLength,
        runtimeSized: info.runtimeSized,
        unresolved: false,
      })

      cursor = offset === null || memberSize === null ? null : offset + memberSize
    }

    const spaces = [...(addressSpaceMap.get(name) ?? [])].sort()
    const totalSize = runtimeSized || unresolved || cursor === null ? null : roundUp(maxAlign, cursor)
    const trailingPadding = totalSize === null || cursor === null ? 0 : totalSize - cursor

    const layout: WgslStructLayout = {
      name: decl.name,
      line: decl.line,
      align: maxAlign,
      size: totalSize,
      runtimeSized,
      unresolved,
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
  checkUnmatchedAbiStructs: boolean,
  emit: (f: LintFinding) => void,
): void {
  // Recursively validates uniform array element strides (including nested arrays like `array<array<f32, 4>, 2>`).
  const checkUniformArraysRecursive = (rawType: string, ownerLabel: string, line: number, depth = 0): void => {
    if (depth > 16) return
    const info = engine.resolveType(rawType)
    if (!info) return
    if (info.arrayStride !== null) {
      if (info.arrayStride % 16 !== 0) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-array-stride',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line,
          message: `${ownerLabel} (${rawType}) has array element stride ${info.arrayStride} B inside var<uniform>; WGSL requires a multiple of 16 B`,
          snippet: snippetAt(origLines, line),
        })
      }
      if (info.arrayElementType) {
        checkUniformArraysRecursive(info.arrayElementType, `${ownerLabel} element`, line, depth + 1)
      }
    }
  }

  // 1. Check direct top-level `var<uniform>` / `var<storage>` bindings.
  for (const b of engine.bindings) {
    const info = engine.resolveType(b.type)
    if (!info) {
      // Only flag direct unresolved non-struct bindings (struct fields report their own unresolved error below).
      if (!engine.rawStructs.has(normalizeType(b.type))) {
        emit({
          rule: 'struct-abi',
          code: 'unresolved-struct-type',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: b.line,
          message: `var<${b.addressSpace}> '${b.name}' uses unresolved type or array length '${b.type}'; layout cannot be verified`,
          snippet: snippetAt(origLines, b.line),
        })
      }
      continue
    }
    if (b.addressSpace === 'uniform') {
      checkUniformArraysRecursive(b.type, `var<uniform> '${b.name}'`, b.line)
    }
  }

  // 2. Check structs reachable from `var<uniform>` or `var<storage>`.
  for (const layout of engine.structs.values()) {
    const inUniform = layout.addressSpaces.includes('uniform')
    const inStorage = layout.addressSpaces.includes('storage')
    if (!inUniform && !inStorage) continue

    for (let i = 0; i < layout.fields.length; i++) {
      const f = layout.fields[i]
      if (f.unresolved) {
        emit({
          rule: 'struct-abi',
          code: f.unresolvedAttr !== null ? 'unresolved-layout-attr' : 'unresolved-struct-type',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: f.line,
          message: f.unresolvedAttr !== null
            ? `struct '${layout.name}.${f.name}' has unevaluable layout attribute '${f.unresolvedAttr}' in var<${layout.addressSpaces.join('/')}>; layout cannot be verified`
            : `struct '${layout.name}.${f.name}' uses unresolved type or array length '${f.type}' in var<${layout.addressSpaces.join('/')}>; layout cannot be verified`,
          snippet: snippetAt(origLines, f.line),
        })
        continue
      }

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

      // Uniform array stride constraint (§13.4.3), including nested arrays.
      if (inUniform && f.arrayStride !== null) {
        checkUniformArraysRecursive(f.type, `struct '${layout.name}.${f.name}'`, f.line)
      }

      // Uniform struct & array member 16-byte alignment & tail-spacing constraint (§13.4.3).
      if (inUniform && f.offset !== null && info && (info.structName !== null || info.arrayStride !== null)) {
        const reqAlign = roundUp(16, info.align)
        const kindLabel = info.structName !== null ? 'nested struct' : 'uniform array member'
        if (f.offset % reqAlign !== 0) {
          emit({
            rule: 'struct-abi',
            code: 'uniform-struct-alignment',
            severity: 'error',
            shader,
            ...(pass ? { pass } : {}),
            line: f.line,
            message: `${kindLabel} '${layout.name}.${f.name}' (${f.type}) at offset ${f.offset} B is not aligned to ${reqAlign} B in var<uniform>`,
            snippet: snippetAt(origLines, f.line),
          })
        }
        const next = layout.fields[i + 1]
        if (next && next.offset !== null && info.size !== null) {
          const reqGap = roundUp(16, info.size)
          if (next.offset - f.offset < reqGap) {
            emit({
              rule: 'struct-abi',
              code: 'uniform-struct-alignment',
              severity: 'error',
              shader,
              ...(pass ? { pass } : {}),
              line: next.line,
              message: `member '${layout.name}.${next.name}' at offset ${next.offset} B violates uniform 16 B tail spacing after ${kindLabel} '${f.name}' (requires offset >= ${f.offset + reqGap} B)`,
              snippet: snippetAt(origLines, next.line),
            })
          }
        }
      }

      // Implicit padding before vec3/vec4 or after vec3 (when not tightly packed with a tail scalar).
      if (f.offset === null) continue
      const prev = i > 0 ? layout.fields[i - 1] : null
      const prevInfo = prev && !prev.unresolved ? engine.resolveType(prev.type) : null
      if (prev && prevInfo?.isVec3 && f.paddingBefore > 0 && f.explicitAlign === null) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-vec3-padding',
          severity: 'warning',
          shader,
          ...(pass ? { pass } : {}),
          line: f.line,
          message: `implicit ${f.paddingBefore} B padding gap after '${prev.name}: ${prev.type}' before '${f.name}: ${f.type}' in ${layout.name} (offset ${f.offset} B); pack a ${f.paddingBefore} B scalar tail or use vec4`,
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
          message: `implicit ${f.paddingBefore} B padding gap before '${f.name}: ${f.type}' in ${layout.name} (offset ${f.offset} B, align ${f.align ?? '?'} B); add explicit ${f.paddingBefore} B pad fields to prevent TS packing drift`,
          snippet: snippetAt(origLines, f.line),
        })
      }
    }

    // Trailing vec3 padding in an array element struct.
    const last = layout.fields[layout.fields.length - 1]
    if (last && !last.unresolved && layout.trailingPadding > 0 && engine.structsInArrays.has(layout.name) && last.explicitSize === null) {
      const lastInfo = engine.resolveType(last.type)
      if (lastInfo?.isVec3) {
        emit({
          rule: 'struct-abi',
          code: 'uniform-vec3-padding',
          severity: 'warning',
          shader,
          ...(pass ? { pass } : {}),
          line: last.line,
          message: `trailing '${last.name}: ${last.type}' in array element struct '${layout.name}' leaves ${layout.trailingPadding} B implicit tail padding (stride ${layout.size} B); add an explicit ${layout.trailingPadding} B pad scalar`,
          snippet: snippetAt(origLines, last.line),
        })
      }
    }
  }

  // 3. Explicit CPU<->GPU ABI parity verification against `--abi-map`.
  if (abiMap) {
    for (const [structName, expected] of Object.entries(abiMap)) {
      const layout = engine.structs.get(structName)
      if (!layout) {
        if (checkUnmatchedAbiStructs) {
          emit({
            rule: 'struct-abi',
            code: 'struct-abi-unmatched',
            severity: 'error',
            shader,
            ...(pass ? { pass } : {}),
            line: 1,
            message: `ABI map struct '${structName}' was not found in shader '${shader}'`,
          })
        }
        continue
      }
      if (expected.byteSize !== undefined && layout.size !== expected.byteSize) {
        emit({
          rule: 'struct-abi',
          code: 'struct-size-mismatch',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: layout.line,
          message: `struct '${structName}' byte size mismatch: WGSL layout is ${layout.size ?? (layout.unresolved ? 'unresolved' : 'runtime-sized')} B, expected ${expected.byteSize} B`,
          snippet: snippetAt(origLines, layout.line),
        })
      }
      if (expected.stride !== undefined && layout.size !== expected.stride) {
        emit({
          rule: 'struct-abi',
          code: 'struct-size-mismatch',
          severity: 'error',
          shader,
          ...(pass ? { pass } : {}),
          line: layout.line,
          message: `struct '${structName}' stride mismatch: WGSL stride is ${layout.size ?? (layout.unresolved ? 'unresolved' : 'runtime-sized')} B, expected ${expected.stride} B`,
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
              message: `struct '${structName}.${fieldName}' byte offset mismatch: WGSL offset is ${actual.offset ?? 'unresolved'} B, expected ${expOffset} B`,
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
              message: `struct '${structName}.${fieldName}' byte size mismatch: WGSL size is ${actual.size ?? (actual.unresolved ? 'unresolved' : 'runtime-sized')} B, expected ${expFieldSize} B`,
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
    const end = closingAngle(text, next)
    return m[1] + text.slice(next, end)
  }
  return m[1]
}

function checkSpillHazards(
  code: string,
  lineStarts: readonly number[],
  origLines: readonly string[],
  suppressions: ReadonlyMap<number, readonly Suppression[]>,
  fns: readonly ParsedFunction[],
  engine: LayoutEngine,
  moduleConsts: ReadonlyMap<string, string>,
  shader: string,
  pass: string | undefined,
  emit: (f: LintFinding) => void,
  onSuppressed: () => void,
): void {
  const isHotPass = fns.some((f) => f.stage === 'fragment' || f.stage === 'compute')
  interface ScopedLocalArrayDecl extends LocalArrayDecl {
    readonly scopedConsts: ReadonlyMap<string, string>
  }
  const decls: ScopedLocalArrayDecl[] = []

  const isFixedArrayType = (type: string): { isArray: boolean; bytes: number | null } => {
    const info = engine.resolveType(type)
    if (info && info.arrayStride !== null && !info.runtimeSized) {
      return { isArray: true, bytes: info.size }
    }
    return { isArray: /^array\b/.test(type), bytes: info?.size ?? null }
  }

  // Module-scope `var<private>` arrays (including aliased array types).
  for (const m of code.matchAll(/\bvar\s*<\s*private\s*>\s*(\w+)\s*([:=])/g)) {
    const name = m[1]
    const rhsStart = m.index + m[0].length
    const type = readTypeAt(code, rhsStart)
    const { isArray, bytes } = isFixedArrayType(type)
    if (!isArray) continue
    decls.push({
      name,
      kind: 'private',
      type: type.replace(/\s+/g, ' '),
      bytes,
      line: lineAtOffset(lineStarts, m.index),
      fnName: null,
      searchText: code,
      searchOffset: 0,
      scopedConsts: moduleConsts,
    })
  }

  // Function-scope `var`, `var<function>`, and `let` fixed-size arrays (including aliased array types).
  for (const f of fns) {
    const fnConsts = collectFunctionConsts(moduleConsts, f.params, f.body)
    for (const m of f.body.matchAll(/\b(var(?:\s*<\s*function\s*>)?|let)\s+(\w+)\s*([:=])/g)) {
      const kw = m[1].startsWith('let') ? 'let' : 'function'
      const name = m[2]
      const rhsStart = m.index + m[0].length
      const type = readTypeAt(f.body, rhsStart)
      const { isArray, bytes } = isFixedArrayType(type)
      if (!isArray) continue
      decls.push({
        name,
        kind: kw,
        type: type.replace(/\s+/g, ' '),
        bytes,
        line: lineAtOffset(lineStarts, f.bodyStartOffset + m.index),
        fnName: f.name,
        searchText: f.body,
        searchOffset: f.bodyStartOffset,
        scopedConsts: fnConsts,
      })
    }
  }

  for (const d of decls) {
    const indexRe = new RegExp(`(?<![\\w.])${d.name}\\s*\\[`, 'g')
    const allDynLines: number[] = []

    if (d.kind === 'private') {
      // Evaluate `var<private>` array indices using each enclosing function's own local consts & parameter shadowing.
      const shadowRe = new RegExp(`\\b(?:var(?:\\s*<\\s*function\\s*>)?|let|const)\\s+${d.name}\\b`)
      for (const f of fns) {
        const paramShadow = splitTopLevel(f.params, ',').some((p) => {
          const pm = /^(?:@\w+(?:\([^)]*\))?\s*)*(\w+)\s*:/.exec(p)
          return pm !== null && pm[1] === d.name
        })
        if (paramShadow || shadowRe.test(f.body)) continue
        const fnConsts = collectFunctionConsts(moduleConsts, f.params, f.body)
        for (const m of f.body.matchAll(indexRe)) {
          const open = m.index + m[0].length - 1
          const close = closingBracket(f.body, open, '[', ']')
          const idxExpr = f.body.slice(open + 1, close - 1).trim()
          if (evalIntExpr(idxExpr, fnConsts) !== null) continue
          allDynLines.push(lineAtOffset(lineStarts, f.bodyStartOffset + m.index))
        }
      }
    } else {
      for (const m of d.searchText.matchAll(indexRe)) {
        const open = m.index + m[0].length - 1
        const close = closingBracket(d.searchText, open, '[', ']')
        const idxExpr = d.searchText.slice(open + 1, close - 1).trim()
        if (evalIntExpr(idxExpr, d.scopedConsts) !== null) continue
        allDynLines.push(lineAtOffset(lineStarts, d.searchOffset + m.index))
      }
    }

    if (allDynLines.length > 0) {
      // A suppression on the declaration line covers the whole array; otherwise check each access site independently.
      if (isSuppressedAt(origLines, suppressions, d.line, 'spill-hazard', 'spill-dynamic-index')) {
        onSuppressed()
        continue
      }
      const unsuppressedLines: number[] = []
      for (const useLine of allDynLines) {
        if (isSuppressedAt(origLines, suppressions, useLine, 'spill-hazard', 'spill-dynamic-index')) {
          onSuppressed()
        } else {
          unsuppressedLines.push(useLine)
        }
      }
      if (unsuppressedLines.length > 0) {
        const firstLine = unsuppressedLines[0]
        const sizeStr = d.bytes !== null ? `, ${d.bytes} B` : ''
        const scopeStr = d.fnName ? `in fn '${d.fnName}'` : 'module-scope var<private>'
        emit({
          rule: 'spill-hazard',
          code: 'spill-dynamic-index',
          severity: 'warning',
          shader,
          ...(pass ? { pass } : {}),
          line: firstLine,
          message: `dynamic index into ${d.kind} array '${d.name}' (${d.type}${sizeStr}, ${scopeStr}) at ${unsuppressedLines.length} site${unsuppressedLines.length > 1 ? 's' : ''} forces local-memory spills on NVIDIA/Metal`,
          snippet: snippetAt(origLines, firstLine),
        })
      }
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

interface ActiveGuard {
  readonly cond: string
  readonly negated: boolean
}

interface GuardContext {
  readonly locals: ReadonlyMap<string, string>
  readonly consts: ReadonlyMap<string, string>
  readonly guards: readonly ActiveGuard[]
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
      // Both arms must be provably non-zero (either intrinsically or under `select`'s own condition).
      const arm0Safe = isProvablyNonZeroVector(args[0], ctx, depth + 1)
        || conditionImpliesExpr(args[2], true, args[0], 'nonzero')
      const arm1Safe = isProvablyNonZeroVector(args[1], ctx, depth + 1)
        || conditionImpliesExpr(args[2], false, args[1], 'nonzero')
      return arm0Safe && arm1Safe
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

type GuardMode = 'nonzero' | 'positive' | 'nonneg' | 'unit'

function splitTopLevelLogical(expr: string, op: '&&' | '||'): string[] {
  const s = unwrapParens(expr)
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < s.length - 1; i++) {
    const ch = s[i]
    if (ch === '(' || ch === '[' || ch === '<') depth++
    else if ((ch === ')' || ch === ']' || ch === '>') && depth > 0) depth--
    else if (depth === 0 && s[i] === op[0] && s[i + 1] === op[1]) {
      out.push(s.slice(start, i).trim())
      start = i + 2
      i++
    }
  }
  out.push(s.slice(start).trim())
  return out.filter(Boolean)
}

function flipComparisonOp(op: string): string {
  switch (op) {
    case '>': return '<'
    case '>=': return '<='
    case '<': return '>'
    case '<=': return '>='
    default: return op
  }
}

function negateComparisonOp(op: string): string | null {
  switch (op) {
    case '>': return '<='
    case '>=': return '<'
    case '<': return '>='
    case '<=': return '>'
    case '==': return '!='
    case '!=': return '=='
    default: return null
  }
}

/**
 * Checks whether a single atomic comparison (already oriented so `lhs <op> rhsNum` holds true)
 * proves `mode` for `id`.
 */
function atomicComparisonImplies(
  lhsKind: 'raw' | 'abs' | 'length' | 'dot',
  op: string,
  rhsNum: number,
  mode: GuardMode,
): boolean {
  if (mode === 'unit') {
    if (lhsKind === 'abs') return (op === '<=' || op === '<') && rhsNum <= 1
    return false
  }
  if (mode === 'positive') {
    if (lhsKind === 'raw') return (op === '>' && rhsNum >= 0) || (op === '>=' && rhsNum > 0)
    return false
  }
  if (mode === 'nonneg') {
    if (lhsKind === 'raw') return (op === '>' || op === '>=') && rhsNum >= 0
    return false
  }
  // mode === 'nonzero'
  if (lhsKind === 'raw') {
    if (op === '!=' && rhsNum === 0) return true
    if ((op === '>' && rhsNum >= 0) || (op === '>=' && rhsNum > 0)) return true
    if ((op === '<' && rhsNum <= 0) || (op === '<=' && rhsNum < 0)) return true
    return false
  }
  // abs(id), length(id), dot(id, id) are >= 0; strictly > 0 or >= pos > 0 or != 0 proves nonzero!
  return (op === '>' && rhsNum >= 0) || (op === '>=' && rhsNum > 0) || (op === '!=' && rhsNum === 0)
}

function normalizeExprForGuard(raw: string): string {
  return unwrapParens(raw).replace(/\s+/g, '')
}

function parseTargetLhs(rawLhs: string, targetNorm: string): 'raw' | 'abs' | 'length' | 'dot' | null {
  const s = unwrapParens(rawLhs)
  if (normalizeExprForGuard(s) === targetNorm) return 'raw'
  const call = parseCallExpr(s)
  if (!call) return null
  if (call.name === 'abs' && call.args.length === 1 && normalizeExprForGuard(call.args[0]) === targetNorm) return 'abs'
  if (call.name === 'length' && call.args.length === 1 && normalizeExprForGuard(call.args[0]) === targetNorm) return 'length'
  if (call.name === 'dot' && call.args.length === 2
    && normalizeExprForGuard(call.args[0]) === targetNorm
    && normalizeExprForGuard(call.args[1]) === targetNorm) {
    return 'dot'
  }
  return null
}

function atomicConditionImplies(atomRaw: string, negated: boolean, id: string, mode: GuardMode): boolean {
  let atom = unwrapParens(atomRaw)
  let neg = negated
  while (atom.startsWith('!')) {
    atom = unwrapParens(atom.slice(1))
    neg = !neg
  }
  // Find top-level comparison operator: `>=`, `<=`, `!=`, `==`, `>`, `<`.
  let depth = 0
  let opPos = -1
  let opLen = 0
  let opStr = ''
  for (let i = 0; i < atom.length; i++) {
    const ch = atom[i]
    if (ch === '(' || ch === '[' || ch === '<') {
      // Distinguish `<` / `<=` comparison from generic `<T>` only when not part of comparison.
      if (ch === '<') {
        const two = atom.slice(i, i + 2)
        if (depth === 0 && two === '<=') { opPos = i; opLen = 2; opStr = '<='; break }
        if (depth === 0 && two !== '<<' && !/^[A-Za-z_]\w*$/.test(atom.slice(0, i).trim())) {
          opPos = i; opLen = 1; opStr = '<'; break
        }
        if (depth === 0 && two !== '<<') {
          // Identifier `< expr`: in conditions this is a less-than comparison (e.g. `x < 0.5`).
          opPos = i; opLen = 1; opStr = '<'; break
        }
      }
      depth++
    } else if ((ch === ')' || ch === ']') && depth > 0) {
      depth--
    } else if (depth === 0) {
      const two = atom.slice(i, i + 2)
      if (two === '>=' || two === '<=' || two === '!=' || two === '==') {
        opPos = i; opLen = 2; opStr = two; break
      }
      if (ch === '>' && atom[i + 1] !== '>') {
        opPos = i; opLen = 1; opStr = '>'; break
      }
    }
  }
  if (opPos < 0) return false
  const effectiveOp = neg ? negateComparisonOp(opStr) : opStr
  if (!effectiveOp) return false

  const leftText = atom.slice(0, opPos).trim()
  const rightText = atom.slice(opPos + opLen).trim()

  const leftNum = parseNumericLiteral(leftText)
  const rightNum = parseNumericLiteral(rightText)

  if (rightNum !== null) {
    const kind = parseTargetLhs(leftText, id)
    if (kind !== null) return atomicComparisonImplies(kind, effectiveOp, rightNum, mode)
  }
  if (leftNum !== null) {
    const kind = parseTargetLhs(rightText, id)
    if (kind !== null) return atomicComparisonImplies(kind, flipComparisonOp(effectiveOp), leftNum, mode)
  }
  return false
}

function conditionImpliesExpr(cond: string, negated: boolean, expr: string, mode: GuardMode): boolean {
  const targetNorm = normalizeExprForGuard(expr)
  if (!targetNorm) return false
  // When `!negated`, `A && B` implies both `A` and `B` (`A || B` implies neither).
  // When `negated`, `!(A || B)` == `!A && !B` implies both `!A` and `!B` (`!(A && B)` implies neither).
  const clauses = splitTopLevelLogical(cond, negated ? '||' : '&&')
  return clauses.some((clause) => atomicConditionImplies(clause, negated, targetNorm, mode))
}

function hasActiveGuard(expr: string, guards: readonly ActiveGuard[], mode: GuardMode): boolean {
  if (!guards.length) return false
  for (const g of guards) {
    if (conditionImpliesExpr(g.cond, g.negated, expr, mode)) return true
  }
  return false
}

/** True when a block body unconditionally exits control flow (`return`, `continue`, `break`, or `discard`). */
function blockAlwaysExits(blockBody: string): boolean {
  // Check for top-level (depth 0 inside this block) exit statement.
  let depth = 0
  let stmtStart = 0
  for (let i = 0; i < blockBody.length; i++) {
    const ch = blockBody[i]
    if (ch === '{') depth++
    else if (ch === '}') { if (depth > 0) depth-- }
    else if (ch === ';' && depth === 0) {
      const stmt = blockBody.slice(stmtStart, i).trim()
      if (/^(?:return\b|continue$|break$|discard$)/.test(stmt)) return true
      stmtStart = i + 1
    }
  }
  return false
}

/**
 * Scope-aware guard extraction at `localOffset` inside `fnBody`:
 * - Tracks enclosing `if (cond) { ... }` and `else { ... }` blocks (discarding conditions once a block closes!).
 * - Promotes `if (cond) { return/continue/break/discard; }` (without an `else` branch) as a **negated** guard (`!cond`)
 *   for subsequent statements in the SAME enclosing scope!
 * - Tracks enclosing `select(falseArm, trueArm, cond)` calls, adding `cond` in `trueArm` and `!cond` in `falseArm`.
 */
function extractActiveGuards(fnBody: string, localOffset: number): ActiveGuard[] {
  interface ScopeFrame {
    readonly guard: ActiveGuard | null
    readonly fallthroughGuards: ActiveGuard[]
    readonly ifCond: string | null
    readonly blockStart: number
  }
  const stack: ScopeFrame[] = [{ guard: null, fallthroughGuards: [], ifCond: null, blockStart: 0 }]

  let i = 0
  let lastClosedIf: { cond: string; depth: number; endPos: number; exited: boolean } | null = null

  while (i < localOffset) {
    const ch = fnBody[i]
    // Match `if (cond) {` or `else if (cond) {` or `else {`.
    if (/[A-Za-z_]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(fnBody[i - 1]))) {
      const rest = fnBody.slice(i)
      const ifMatch = /^if\s*\(/.exec(rest)
      if (ifMatch) {
        const openParen = i + ifMatch[0].length - 1
        const closeParen = closingBracket(fnBody, openParen, '(', ')')
        let afterParen = closeParen
        while (afterParen < fnBody.length && /\s/.test(fnBody[afterParen])) afterParen++
        if (fnBody[afterParen] === '{') {
          const cond = fnBody.slice(openParen + 1, closeParen - 1).trim()
          const isElseIf = lastClosedIf !== null
            && lastClosedIf.depth === stack.length
            && /^else\s+$/.test(fnBody.slice(lastClosedIf.endPos, i).trimStart())
          // If this was `else if`, the preceding `if` branch is false here; keep this `if`'s condition.
          const negPrev = isElseIf && lastClosedIf ? { cond: lastClosedIf.cond, negated: true } : null
          const activeGuard: ActiveGuard = { cond, negated: false }
          stack.push({
            guard: activeGuard,
            fallthroughGuards: negPrev ? [negPrev] : [],
            ifCond: cond,
            blockStart: afterParen + 1,
          })
          lastClosedIf = null
          i = afterParen + 1
          continue
        }
      }
      const elseMatch = /^else\b/.exec(rest)
      if (elseMatch) {
        let afterElse = i + elseMatch[0].length
        while (afterElse < fnBody.length && /\s/.test(fnBody[afterElse])) afterElse++
        if (fnBody[afterElse] === '{') {
          const prevCond = lastClosedIf && lastClosedIf.depth === stack.length ? lastClosedIf.cond : null
          stack.push({
            guard: prevCond ? { cond: prevCond, negated: true } : null,
            fallthroughGuards: [],
            ifCond: null,
            blockStart: afterElse + 1,
          })
          lastClosedIf = null
          i = afterElse + 1
          continue
        }
      }
    }

    if (ch === '{') {
      stack.push({ guard: null, fallthroughGuards: [], ifCond: null, blockStart: i + 1 })
      lastClosedIf = null
      i++
      continue
    }

    if (ch === '}') {
      if (stack.length > 1) {
        const popped = stack.pop()
        if (popped && popped.ifCond !== null) {
          const bodyText = fnBody.slice(popped.blockStart, i)
          const exited = blockAlwaysExits(bodyText)
          const afterBrace = fnBody.slice(i + 1).trimStart()
          const hasElse = /^else\b/.test(afterBrace)
          if (exited && !hasElse) {
            // `if (cond) { return; }` -> `!cond` holds for the rest of the enclosing block!
            stack[stack.length - 1].fallthroughGuards.push({ cond: popped.ifCond, negated: true })
          }
          lastClosedIf = { cond: popped.ifCond, depth: stack.length, endPos: i + 1, exited }
        } else {
          lastClosedIf = null
        }
      }
      i++
      continue
    }

    i++
  }

  const guards: ActiveGuard[] = []
  for (const frame of stack) {
    if (frame.guard) guards.push(frame.guard)
    for (const fg of frame.fallthroughGuards) guards.push(fg)
  }

  // Also inspect enclosing `select(falseArm, trueArm, cond)` calls wrapping `localOffset`.
  const scanStart = Math.max(0, localOffset - 260)
  const slice = fnBody.slice(scanStart, localOffset)
  for (const m of slice.matchAll(/\bselect\s*\(/g)) {
    const openParen = scanStart + m.index + m[0].length - 1
    const closeParen = closingBracket(fnBody, openParen, '(', ')')
    if (closeParen <= localOffset) continue
    // Split arguments while tracking exact spans so we know which arm contains `localOffset`.
    const innerStart = openParen + 1
    const inner = fnBody.slice(innerStart, closeParen - 1)
    const argSpans: { start: number; end: number; text: string }[] = []
    let depth = 0
    let start = 0
    for (let k = 0; k < inner.length; k++) {
      const ch = inner[k]
      if (ch === '(' || ch === '[' || ch === '<' || ch === '{') depth++
      else if ((ch === ')' || ch === ']' || ch === '>' || ch === '}') && depth > 0) depth--
      else if (ch === ',' && depth === 0) {
        argSpans.push({ start: innerStart + start, end: innerStart + k, text: inner.slice(start, k).trim() })
        start = k + 1
      }
    }
    argSpans.push({ start: innerStart + start, end: innerStart + inner.length, text: inner.slice(start).trim() })
    if (argSpans.length === 3) {
      const cond = argSpans[2].text
      if (localOffset >= argSpans[1].start && localOffset <= argSpans[1].end) {
        guards.push({ cond, negated: false })
      } else if (localOffset >= argSpans[0].start && localOffset <= argSpans[0].end) {
        guards.push({ cond, negated: true })
      }
    }
  }

  return guards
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

  return hasActiveGuard(s, ctx.guards, 'nonzero')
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
  moduleConsts: ReadonlyMap<string, string>,
  shader: string,
  pass: string | undefined,
  emit: (f: LintFinding) => void,
): void {
  const builtinRe = /(?<![.\w])(normalize|pow|inverseSqrt|sqrt|acos|asin)\s*\(/g

  for (const f of fns) {
    const fnConsts = collectFunctionConsts(moduleConsts, f.params, f.body)

    // 1. Builtin domain hazards.
    for (const m of f.body.matchAll(builtinRe)) {
      const fnName = m[1]
      const openParen = m.index + m[0].length - 1
      const closeParen = closingBracket(f.body, openParen, '(', ')')
      const args = splitTopLevel(f.body.slice(openParen + 1, closeParen - 1), ',')
      const line = lineAtOffset(lineStarts, f.bodyStartOffset + m.index)
      const guards = extractActiveGuards(f.body, m.index)
      const locals = collectLocalBindings(f.body, m.index)
      const ctx: GuardContext = { locals, consts: fnConsts, guards }

      if (fnName === 'normalize' && args.length === 1) {
        const arg = args[0]
        const safe = isProvablyNonZeroVector(arg, ctx) || hasActiveGuard(arg, guards, 'nonzero')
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
        const basePos = isProvablyPositive(base, ctx) || hasActiveGuard(base, guards, 'positive')
        const baseNonNegAndPosExp = (isProvablyNonNeg(base, ctx) || hasActiveGuard(base, guards, 'nonneg'))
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
        const safe = isProvablyPositive(arg, ctx) || hasActiveGuard(arg, guards, 'positive')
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
        const safe = isProvablyNonNeg(arg, ctx) || hasActiveGuard(arg, guards, 'nonneg')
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
        const safe = isProvablyUnitRange(arg, ctx) || hasActiveGuard(arg, guards, 'unit')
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
      const guards = extractActiveGuards(f.body, i)
      const locals = collectLocalBindings(f.body, i)
      const ctx: GuardContext = { locals, consts: fnConsts, guards }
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

const OVERRIDE_DECL_RE = /(?:@id\(\s*\d+\s*\)\s+)?\boverride\s+(\w+)(?:\s*:\s*([^=;]+?))?(?:\s*=\s*([^;]+?))?\s*;/g

function parseOverrides(code: string, lineStarts: readonly number[]): OverrideDecl[] {
  const top = moduleScopeOnly(code)
  const out: OverrideDecl[] = []
  for (const m of top.matchAll(OVERRIDE_DECL_RE)) {
    const type = (m[2] ?? '').trim()
    const def = (m[3] ?? '').trim()
    const isBool = type === 'bool' || (!type && (def === 'true' || def === 'false'))
    out.push({ name: m[1], isBool, line: lineAtOffset(lineStarts, m.index) })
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
  const moduleConsts = collectModuleNumericConsts(code)
  const fns = parseFunctions(code, lineStarts)
  const layoutEngine = buildLayoutEngine(wgsl)

  const findings: LintFinding[] = []
  let suppressedCount = 0

  const emit = (finding: LintFinding): void => {
    if (isSuppressedAt(origLines, suppressions, finding.line, finding.rule, finding.code)) {
      suppressedCount++
      return
    }
    findings.push(finding)
  }

  if (rules.has('struct-abi')) {
    checkStructAbi(
      layoutEngine, origLines, shader, pass, opts.abiMap, opts.checkUnmatchedAbiStructs !== false, emit,
    )
  }
  if (rules.has('spill-hazard')) {
    checkSpillHazards(
      code, lineStarts, origLines, suppressions, fns, layoutEngine, moduleConsts, shader, pass, emit,
      () => { suppressedCount++ },
    )
  }
  if (rules.has('nan-hazard')) {
    checkNanHazards(lineStarts, origLines, fns, moduleConsts, shader, pass, emit)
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

function loadVxBundleMap(entryAbs: string): { files: Map<string, string>; entryName: string; absPaths: string[] } {
  const rootDir = dirname(entryAbs)
  const entryName = entryAbs.slice(rootDir.length + 1).replaceAll('\\', '/')
  const files = new Map<string, string>()
  const absPaths: string[] = []
  const seenAbs = new Set<string>()
  const queue = [entryName]

  while (queue.length) {
    const rel = queue.shift()
    if (rel === undefined || files.has(rel)) continue
    let abs = resolve(rootDir, rel)
    if (!existsSync(abs) && rel === 'curves.vxshader' && existsSync(SHARED_CURVES_PATH)) {
      abs = SHARED_CURVES_PATH
    }
    if (!existsSync(abs)) continue
    if (!seenAbs.has(abs)) {
      seenAbs.add(abs)
      absPaths.push(abs)
    }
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
  return { files, entryName, absPaths }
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

// ── Baseline loading, building & diffing ─────────────────────────────────────

const COUNT_BASELINE_RULES: readonly BaselineCountRuleId[] = [
  'struct-abi',
  'spill-hazard',
  'nan-hazard',
  'complexity',
]

type LoadedBaseline =
  | { readonly format: 'report'; readonly fingerprints: ReadonlyMap<string, number> }
  | { readonly format: 'counts'; readonly shaders: ReadonlyMap<string, ShaderBaselineCounts> }

function findingFingerprint(f: {
  readonly shader: string
  readonly rule: string
  readonly code: string
  readonly severity: string
  readonly message: string
  readonly snippet?: string
}): string {
  return `${f.shader}\0${f.rule}\0${f.code}\0${f.severity}\0${f.message.trim()}\0${(f.snippet ?? '').trim()}`
}

function readBaselineCount(obj: JsonObject, key: BaselineCountRuleId, required: boolean, abs: string, shaderName: string): number {
  const value = obj[key]
  if (value === undefined) {
    if (required) throw new UsageError(`Baseline file ${abs} is missing '${key}' count for shader '${shaderName}'`)
    return 0
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new UsageError(`Baseline file ${abs} has invalid '${key}' count for shader '${shaderName}' (expected non-negative integer)`)
  }
  return value
}

function loadBaseline(filePath: string): LoadedBaseline {
  const abs = resolve(filePath)
  if (!existsSync(abs)) throw new UsageError(`Baseline file not found: ${abs}`)
  if (statSync(abs).isDirectory()) throw new UsageError(`Expected a baseline JSON file, got a directory: ${abs}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'))
  } catch (err) {
    throw new UsageError(`Invalid JSON in baseline file ${abs}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!isObject(parsed)) {
    throw new UsageError(`Baseline file ${abs} must be a JSON object`)
  }

  // Format A: full shader-lint `--json` report with exact finding fingerprints.
  if (Array.isArray(parsed.findings)) {
    const counts = new Map<string, number>()
    for (const item of parsed.findings) {
      if (
        !isObject(item)
        || typeof item.shader !== 'string'
        || typeof item.rule !== 'string'
        || typeof item.code !== 'string'
        || typeof item.severity !== 'string'
        || typeof item.message !== 'string'
      ) {
        throw new UsageError(`Invalid finding entry in baseline file ${abs}`)
      }
      const key = findingFingerprint({
        shader: item.shader,
        rule: item.rule,
        code: item.code,
        severity: item.severity,
        message: item.message,
        snippet: typeof item.snippet === 'string' ? item.snippet : undefined,
      })
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return { format: 'report', fingerprints: counts }
  }

  // Format B: compact per-shader count baseline (`schemaVersion: 1`, `shaders` map).
  if (parsed.schemaVersion === 1 && isObject(parsed.shaders)) {
    const shaders = new Map<string, ShaderBaselineCounts>()
    for (const [shaderName, rawEntry] of Object.entries(parsed.shaders)) {
      if (FORBIDDEN_ABI_KEYS.has(shaderName) || !shaderName.trim()) {
        throw new UsageError(`Baseline file ${abs} contains unsafe or invalid shader name '${shaderName}'`)
      }
      if (!isObject(rawEntry)) {
        throw new UsageError(`Baseline file ${abs} entry for '${shaderName}' must be an object`)
      }
      shaders.set(shaderName, {
        'struct-abi': readBaselineCount(rawEntry, 'struct-abi', false, abs, shaderName),
        'spill-hazard': readBaselineCount(rawEntry, 'spill-hazard', false, abs, shaderName),
        'nan-hazard': readBaselineCount(rawEntry, 'nan-hazard', true, abs, shaderName),
        complexity: readBaselineCount(rawEntry, 'complexity', true, abs, shaderName),
      })
    }
    return { format: 'counts', shaders }
  }

  throw new UsageError(`Baseline file ${abs} must be a shader-lint JSON report ('findings' array) or count baseline (schemaVersion: 1 with 'shaders' map)`)
}

export function buildCountBaseline(results: readonly ShaderLintResult[]): ShaderLintBaseline {
  const sorted = [...results].sort((a, b) => a.shader.localeCompare(b.shader))
  const shaders: Record<string, ShaderBaselineCounts> = {}
  for (const s of sorted) {
    const prev = shaders[s.shader]
    shaders[s.shader] = prev
      ? {
          'struct-abi': Math.max(prev['struct-abi'], s.ruleCounts['struct-abi']),
          'spill-hazard': Math.max(prev['spill-hazard'], s.ruleCounts['spill-hazard']),
          'nan-hazard': Math.max(prev['nan-hazard'], s.ruleCounts['nan-hazard']),
          complexity: Math.max(prev.complexity, s.ruleCounts.complexity),
        }
      : {
          'struct-abi': s.ruleCounts['struct-abi'],
          'spill-hazard': s.ruleCounts['spill-hazard'],
          'nan-hazard': s.ruleCounts['nan-hazard'],
          complexity: s.ruleCounts.complexity,
        }
  }
  let structAbi = 0
  let spillHazard = 0
  let nanHazard = 0
  let complexity = 0
  for (const entry of Object.values(shaders)) {
    structAbi += entry['struct-abi']
    spillHazard += entry['spill-hazard']
    nanHazard += entry['nan-hazard']
    complexity += entry.complexity
  }
  return {
    schemaVersion: 1,
    zeroToleranceRules: [...ZERO_TOLERANCE_RULES],
    totals: {
      'struct-abi': structAbi,
      'spill-hazard': spillHazard,
      'nan-hazard': nanHazard,
      complexity,
    },
    shaders,
  }
}

function diffAgainstReportBaseline(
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

  return { baselineFile: resolve(baselineFile), format: 'report', newFindings, resolvedCount, unchangedCount }
}

function diffAgainstCountBaseline(
  results: readonly ShaderLintResult[],
  allFindings: readonly LintFinding[],
  baselineFile: string,
  baselineShaders: ReadonlyMap<string, ShaderBaselineCounts>,
): BaselineDiff {
  const regressions: BaselineRegression[] = []
  const newFindings: LintFinding[] = allFindings.filter((f) => f.severity === 'error')
  let resolvedCount = 0
  let unchangedCount = 0

  for (const s of results) {
    const base = baselineShaders.get(s.shader)
    for (const rule of COUNT_BASELINE_RULES) {
      // Zero-tolerance rules (`struct-abi`, `spill-hazard`) always have an allowed ceiling of 0.
      const allowed = rule === 'struct-abi' || rule === 'spill-hazard'
        ? 0
        : (base ? base[rule] : 0)
      const actual = s.ruleCounts[rule]
      if (actual > allowed) {
        regressions.push({
          shader: s.shader,
          rule,
          baseline: allowed,
          actual,
          delta: actual - allowed,
        })
        unchangedCount += allowed
        for (const f of s.findings) {
          if (f.rule === rule && f.severity !== 'error') newFindings.push(f)
        }
      } else {
        unchangedCount += actual
        if (base && rule !== 'struct-abi' && rule !== 'spill-hazard') {
          resolvedCount += allowed - actual
        }
      }
    }
  }

  return {
    baselineFile: resolve(baselineFile),
    format: 'counts',
    newFindings,
    regressions,
    resolvedCount,
    unchangedCount,
  }
}

const FORBIDDEN_ABI_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function nullPrototypeRecord<V>(): Record<string, V> {
  const obj: Record<string, V> = {}
  Object.setPrototypeOf(obj, null)
  return obj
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

  const out = nullPrototypeRecord<AbiStructExpectation>()
  for (const [structName, rawEntry] of Object.entries(parsed)) {
    if (FORBIDDEN_ABI_KEYS.has(structName) || !/^[A-Za-z_]\w*$/.test(structName)) {
      throw new UsageError(`ABI map contains unsafe or invalid struct name '${structName}'`)
    }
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
      fields = nullPrototypeRecord<number | AbiFieldExpectation>()
      for (const [fn, fv] of Object.entries(rawEntry.fields)) {
        if (FORBIDDEN_ABI_KEYS.has(fn) || !/^[A-Za-z_]\w*$/.test(fn)) {
          throw new UsageError(`ABI map '${structName}.fields' contains unsafe or invalid field name '${fn}'`)
        }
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
      ? report.baseline.format === 'counts'
        ? [`- **Baseline diff:** +${(report.baseline.regressions ?? []).reduce((s, r) => s + r.delta, 0)} regression(s), -${report.baseline.resolvedCount} resolved, ${report.baseline.unchangedCount} within baseline`]
        : [`- **Baseline diff:** +${report.baseline.newFindings.length} new, -${report.baseline.resolvedCount} resolved, ${report.baseline.unchangedCount} unchanged`]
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

  if (report.baseline?.regressions && report.baseline.regressions.length > 0) {
    lines.push('', `### Baseline Regressions (${report.baseline.regressions.length})`, '')
    for (const r of report.baseline.regressions) {
      lines.push(`- \`${r.shader}\` (\`${r.rule}\`): baseline ${r.baseline} -> actual ${r.actual} (+${r.delta})`)
    }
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
  readonly updateBaseline: boolean
  readonly updateBaselinePath?: string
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
  --baseline <file>          Gate against a count baseline (schemaVersion: 1) or prior --json report
  --update-baseline [file]   Write/refresh a per-shader count baseline JSON file (uses --baseline path if omitted)
  --json                     Emit strict JSON report to stdout
  --md                       Emit Markdown summary table & findings
  --out <file>               Write report to file after stdout completes (JSON, or Markdown for --md *.md)
  --strict                   Exit 1 on warnings (or any baseline regression / struct-abi / spill-hazard finding)
  --help, -h                 Show this help

Exit codes: 0 clean, 1 lint errors (or warnings/regressions under --strict), 2 usage/input/compiler error`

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
  let updateBaseline = false
  let updateBaselinePath: string | undefined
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
    } else if (a === '--update-baseline') {
      updateBaseline = true
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        updateBaselinePath = argv[++i]
      }
    } else if (a.startsWith('--update-baseline=')) {
      updateBaseline = true
      updateBaselinePath = splitEq('--update-baseline')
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

  if (!help && updateBaseline) {
    if (baselinePath && updateBaselinePath && !pathsAliasSameFile(baselinePath, updateBaselinePath)) {
      throw new UsageError('Conflicting paths passed to --baseline and --update-baseline')
    }
    if (!baselinePath && !updateBaselinePath) {
      throw new UsageError('--update-baseline requires a file path (pass --update-baseline <file> or --baseline <file> --update-baseline)')
    }
    const target = updateBaselinePath ?? baselinePath
    if (outPath && target && pathsAliasSameFile(outPath, target)) {
      throw new UsageError('--out and --update-baseline cannot point to the same file')
    }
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
    updateBaseline,
    updateBaselinePath: updateBaseline ? (updateBaselinePath ?? baselinePath) : undefined,
    json,
    md,
    outPath,
    strict,
  }
}

function canonicalPathForCheck(filePath: string): string {
  let cur = resolve(filePath)
  for (let hop = 0; hop < 16; hop++) {
    if (existsSync(cur)) {
      try {
        return realpathSync(cur)
      } catch {
        return cur
      }
    }
    // Resolve dangling symlinks so two aliases pointing to the same missing target still match.
    try {
      const lst = lstatSync(cur)
      if (lst.isSymbolicLink()) {
        cur = resolve(dirname(cur), readlinkSync(cur))
        continue
      }
    } catch {
      // Path does not exist yet; canonicalize its deepest existing ancestor below.
    }
    break
  }
  const tail: string[] = []
  let probe = cur
  while (!existsSync(probe)) {
    const parent = dirname(probe)
    if (parent === probe) break
    tail.push(basename(probe))
    probe = parent
  }
  let base = probe
  if (existsSync(probe)) {
    try {
      base = realpathSync(probe)
    } catch {
      base = probe
    }
  }
  return tail.length ? join(base, ...tail.reverse()) : base
}

function pathsAliasSameFile(a: string, b: string): boolean {
  if (canonicalPathForCheck(a) === canonicalPathForCheck(b)) return true
  const absA = resolve(a)
  const absB = resolve(b)
  if (existsSync(absA) && existsSync(absB)) {
    try {
      const stA = statSync(absA)
      const stB = statSync(absB)
      return stA.dev === stB.dev && stA.ino === stB.ino
    } catch {
      return false
    }
  }
  return false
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

  // Collect all explicit, discovered, and recursively imported input paths BEFORE validating `--out`.
  const vxPaths = [
    ...opts.vxshaderFiles,
    ...(opts.all || opts.vxshaderAll ? discoverRepoVxShaders() : []),
  ]
  const seenVxInputs = new Set<string>()
  const uniqueVxPaths: string[] = []
  const importedVxPaths: string[] = []
  for (const vx of vxPaths) {
    const abs = resolve(vx)
    if (seenVxInputs.has(abs)) continue
    seenVxInputs.add(abs)
    uniqueVxPaths.push(abs)
    if (existsSync(abs) && statSync(abs).isFile()) {
      const src = readFileSync(abs, 'utf8')
      if (/\bimport\s+\w+\s+from\s+"/.test(src)) {
        const { absPaths } = loadVxBundleMap(abs)
        for (const p of absPaths) importedVxPaths.push(p)
      }
    }
  }

  const baseInputPaths: string[] = [
    ...opts.wgslFiles,
    ...uniqueVxPaths,
    ...importedVxPaths,
    ...(opts.abiMapPath ? [opts.abiMapPath] : []),
  ]
  const inputPaths: string[] = [
    ...baseInputPaths,
    ...(!opts.updateBaseline && opts.baselinePath ? [opts.baselinePath] : []),
  ]
  if (opts.outPath) validateOutFile(opts.outPath, inputPaths)
  if (opts.updateBaseline && opts.updateBaselinePath) {
    validateOutFile(opts.updateBaselinePath, baseInputPaths)
  }

  // Preflight optional external files and requested compilers before linting.
  const abiMap = opts.abiMapPath ? loadAbiMapFile(opts.abiMapPath) : undefined
  const loadedBaseline = !opts.updateBaseline && opts.baselinePath ? loadBaseline(opts.baselinePath) : undefined
  const compilerBins = opts.validate ? resolveCompilerBinaries(opts.compilers) : []

  const targets: LintTarget[] = []
  let totalPipelines = 0

  if (opts.all || opts.pass) {
    const passSel = opts.all ? 'all' : (opts.pass ?? 'core')
    const engine = await collectEngineTargets(passSel)
    targets.push(...engine.targets)
    totalPipelines += engine.totalPipelines
  }

  const seenWgslInputs = new Set<string>()
  const uniqueWgslPaths: string[] = []
  for (const wgslFile of opts.wgslFiles) {
    const abs = resolve(wgslFile)
    if (seenWgslInputs.has(abs)) continue
    seenWgslInputs.add(abs)
    uniqueWgslPaths.push(abs)
  }

  for (const abs of uniqueWgslPaths) {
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

  for (const abs of uniqueVxPaths) {
    targets.push(compileVxShaderTarget(abs))
    totalPipelines++
  }

  const resolvedBinsMap: Partial<Record<CompilerName, string>> = {}
  for (const c of compilerBins) resolvedBinsMap[c.compiler] = c.bin

  const results: ShaderLintResult[] = []
  const allFindings: LintFinding[] = []
  let suppressedCount = 0
  const seenStructNames = new Set<string>()

  for (const target of targets) {
    const res = lintWgsl(target.wgsl, {
      shader: target.shader,
      pass: target.pass,
      entryPoint: target.entryPoint,
      pipelines: target.pipelines,
      rules: opts.rules,
      thresholds: opts.thresholds,
      abiMap,
      checkUnmatchedAbiStructs: false,
      overrideVariants: target.overrideVariants,
      compilers: compilerBins.map((c) => c.compiler),
      compilerBins: resolvedBinsMap,
    })
    for (const structName of Object.keys(res.structs)) seenStructNames.add(structName)
    results.push(res)
    allFindings.push(...res.findings)
    suppressedCount += res.suppressedCount
  }

  // Report any `--abi-map` struct names that were never matched across all linted targets.
  if (abiMap && opts.rules.includes('struct-abi')) {
    const abiSource = opts.abiMapPath ?? '<abi-map>'
    for (const structName of Object.keys(abiMap)) {
      if (!seenStructNames.has(structName)) {
        allFindings.push({
          rule: 'struct-abi',
          code: 'struct-abi-unmatched',
          severity: 'error',
          shader: abiSource,
          line: 1,
          message: `ABI map struct '${structName}' was not found in any linted shader`,
        })
      }
    }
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

  const baseline = opts.baselinePath && loadedBaseline
    ? loadedBaseline.format === 'counts'
      ? diffAgainstCountBaseline(results, allFindings, opts.baselinePath, loadedBaseline.shaders)
      : diffAgainstReportBaseline(allFindings, opts.baselinePath, loadedBaseline.fingerprints)
    : undefined

  let passed: boolean
  if (opts.updateBaseline) {
    const zeroToleranceViolations = byRule['struct-abi'] + byRule['spill-hazard']
    passed = errors === 0 && (!opts.strict || zeroToleranceViolations === 0)
  } else if (baseline?.format === 'counts') {
    const regressionCount = baseline.regressions?.length ?? 0
    passed = errors === 0 && (!opts.strict || regressionCount === 0)
  } else {
    const activeForGate = baseline ? baseline.newFindings : allFindings
    const gateErrors = activeForGate.filter((f) => f.severity === 'error').length
    const gateWarnings = activeForGate.filter((f) => f.severity === 'warning').length
    passed = gateErrors === 0 && (!opts.strict || gateWarnings === 0)
  }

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

  // Contract: stdout finishes before writing `--out` or `--update-baseline`.
  await output(stdoutText)
  if (opts.outPath) {
    const outAbs = resolve(opts.outPath)
    mkdirSync(dirname(outAbs), { recursive: true })
    const filePayload = opts.md && outAbs.toLowerCase().endsWith('.md') ? `${mdPayload}\n` : `${jsonPayload}\n`
    writeFileSync(outAbs, filePayload)
  }
  if (opts.updateBaseline && opts.updateBaselinePath && passed) {
    const baseAbs = resolve(opts.updateBaselinePath)
    mkdirSync(dirname(baseAbs), { recursive: true })
    writeFileSync(baseAbs, `${JSON.stringify(buildCountBaseline(results), null, 2)}\n`)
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
