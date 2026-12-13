// Deterministic WGSL code generator and host struct packing helpers (#1527).
// Emits readable, single-exit WGSL functions and explicit host-shareable structs.

import type {
  ShaderIr,
  ShaderType,
  StructLayout,
  TypedExpr,
  TypedFn,
  TypedLayerStmt,
} from './types.ts'

// WGSL keywords + reserved words (WGSL spec §15.1–15.2) plus local emitter names.
const WGSL_RESERVED = new Set([
  'alias', 'break', 'case', 'const', 'const_assert', 'continue', 'continuing', 'default',
  'diagnostic', 'discard', 'else', 'enable', 'false', 'fn', 'for', 'if', 'let', 'loop',
  'override', 'requires', 'return', 'struct', 'switch', 'true', 'var', 'while',
  // Reserved words from WGSL spec & known Dawn/Tint traps (raw-webgpu skill)
  'NULL', 'Self', 'abstract', 'active', 'alignas', 'alignof', 'as', 'asm', 'asm_fragment',
  'async', 'attribute', 'auto', 'await', 'become', 'binding_array', 'cast', 'catch', 'class',
  'co_await', 'co_return', 'co_yield', 'coherent', 'column_major', 'common', 'compile',
  'compile_fragment', 'concept', 'const_cast', 'consteval', 'constexpr', 'constinit', 'crate',
  'debugger', 'decltype', 'delete', 'demote', 'demote_to_helper', 'do', 'dynamic_cast', 'enum',
  'explicit', 'export', 'extends', 'extern', 'external', 'fallthrough', 'filter', 'final',
  'finally', 'friend', 'from', 'fxgroup', 'get', 'goto', 'groupshared', 'highp', 'impl',
  'implements', 'import', 'inline', 'instanceof', 'interface', 'layout', 'lowp', 'macro',
  'macro_rules', 'match', 'mediump', 'meta', 'mod', 'module', 'move', 'mut', 'mutable',
  'namespace', 'new', 'nil', 'noexcept', 'noinline', 'nointerpolation', 'non_coherent',
  'noncoherent', 'noperspective', 'null', 'nullptr', 'of', 'operator', 'package', 'packoffset',
  'partition', 'pass', 'patch', 'pixelfragment', 'precise', 'precision', 'premerge', 'priv',
  'protected', 'pub', 'public', 'readonly', 'ref', 'regardless', 'register', 'reinterpret_cast',
  'require', 'resource', 'restrict', 'self', 'set', 'shared', 'sizeof', 'smooth', 'snorm',
  'static', 'static_assert', 'static_cast', 'std', 'subroutine', 'super', 'target', 'template',
  'this', 'thread_local', 'throw', 'trait', 'try', 'type', 'typedef', 'typeid', 'typename',
  'typeof', 'union', 'unless', 'unorm', 'unsafe', 'unsized', 'use', 'using', 'varying',
  'virtual', 'volatile', 'wgsl', 'where', 'with', 'writeonly', 'yield',
  'half', 'far', 'sample', 'in', 'out', 'surf', 'p',
])

const safeField = (name: string): string => (WGSL_RESERVED.has(name) ? `${name}_v` : name)
const safeLocal = (name: string): string => `l_${name}`
const safeFnParam = (name: string): string => `a_${name}`
const safeFnName = (name: string): string => `fn_${name}`
const safeOutVar = (name: string): string => `out_${name}`
const safeEvalName = (name: string): string => `${safeField(name)}_eval`

const toPascal = (snake: string): string =>
  snake
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('')

const wgslValueType = (t: ShaderType): string => {
  switch (t) {
    case 'float':
    case 'unit':
      return 'f32'
    case 'bool':
      return 'bool'
    case 'color':
    case 'vec3':
      return 'vec3f'
    case 'vec2':
      return 'vec2f'
    case 'vec4':
      return 'vec4f'
  }
}

const wgslZeroValue = (t: ShaderType): string => {
  switch (t) {
    case 'float':
    case 'unit':
      return '0.0'
    case 'bool':
      return 'false'
    case 'color':
    case 'vec3':
      return 'vec3f(0.0)'
    case 'vec2':
      return 'vec2f(0.0)'
    case 'vec4':
      return 'vec4f(0.0)'
  }
}

export function formatWgslFloat(n: number): string {
  const v = Object.is(n, -0) ? 0 : n
  const s = String(v)
  if (s.includes('.') || s.includes('e') || s.includes('E')) return s
  return `${s}.0`
}

const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4

const tryConstNum = (e: TypedExpr): number | null => {
  if (e.kind === 'number') return e.value
  if (e.kind === 'unary' && e.op === '-') {
    const v = tryConstNum(e.operand)
    return v === null ? null : -v
  }
  return null
}

const PRECEDENCE: Record<string, number> = {
  '||': 1,
  '&&': 2,
  '==': 3,
  '!=': 3,
  '<': 4,
  '<=': 4,
  '>': 4,
  '>=': 4,
  '+': 5,
  '-': 5,
  '*': 6,
  '/': 6,
}

const isLogicalOp = (op: string): boolean => op === '&&' || op === '||'
const isRelationalOrEqOp = (op: string): boolean =>
  op === '==' || op === '!=' || op === '<' || op === '<=' || op === '>' || op === '>='

export function wgslNames(ir: ShaderIr) {
  const prefix = toPascal(ir.name)
  return { input: prefix + 'In', params: prefix + 'Params', output: prefix + 'Out', evaluate: safeEvalName(ir.name) }
}

export function emitWgsl(ir: ShaderIr, textureGroup?: number): string {
  const { input: inStruct, params: paramStruct, output: outStruct, evaluate: evalFn } = wgslNames(ir)
  let needsSrgbHelper = false

  const emitExpr = (expr: TypedExpr, parentPrec = 0): string => {
    switch (expr.kind) {
      case 'number':
        return formatWgslFloat(expr.value)
      case 'bool':
        return expr.value ? 'true' : 'false'
      case 'var': {
        switch (expr.scope) {
          case 'input': {
            const id = safeField(expr.name)
            return expr.type === 'bool' ? `(surf.${id} != 0u)` : `surf.${id}`
          }
          case 'param': {
            const id = safeField(expr.name)
            return expr.type === 'bool' ? `(p.${id} != 0u)` : `p.${id}`
          }
          case 'output':
            return safeOutVar(expr.name)
          case 'local':
            return safeLocal(expr.name)
          case 'fn_param':
            return safeFnParam(expr.name)
        }
      }
      case 'unary': {
        const inner = emitExpr(expr.operand, 7)
        const wrapped = expr.operand.kind === 'unary' ? `(${inner})` : inner
        const out = `${expr.op}${wrapped}`
        return parentPrec > 7 ? `(${out})` : out
      }
      case 'binary': {
        const prec = PRECEDENCE[expr.op] ?? 5
        // WGSL forbids unparenthesized mixed `&&`/`||` and chained relational/equality expressions.
        const needWrap = (child: TypedExpr): boolean => {
          if (child.kind !== 'binary') return false
          if (isLogicalOp(expr.op) && isLogicalOp(child.op) && child.op !== expr.op) return true
          if (isRelationalOrEqOp(expr.op) && isRelationalOrEqOp(child.op)) return true
          return false
        }
        const rawL = emitExpr(expr.left, prec)
        const rawR = emitExpr(expr.right, prec + 1)
        const l = needWrap(expr.left) ? `(${rawL})` : rawL
        const r = needWrap(expr.right) ? `(${rawR})` : rawR
        // In WGSL, vector == / != yields vecN<bool>; reduce to scalar bool via all() / any().
        if (
          (expr.op === '==' || expr.op === '!=')
          && (expr.left.type === 'color' || expr.left.type === 'vec2' || expr.left.type === 'vec3' || expr.left.type === 'vec4')
        ) {
          return expr.op === '==' ? `all(${l} == ${r})` : `any(${l} != ${r})`
        }
        const out = `${l} ${expr.op} ${r}`
        return prec < parentPrec ? `(${out})` : out
      }
      case 'member': {
        const obj = emitExpr(expr.object, 8)
        const field = expr.object.type === 'color'
          ? (expr.field === 'r' ? 'x' : expr.field === 'g' ? 'y' : 'z')
          : expr.field
        return `${obj}.${field}`
      }
      case 'if_expr': {
        const cond = emitExpr(expr.cond, 0)
        const t = emitExpr(expr.thenExpr, 0)
        const f = emitExpr(expr.elseExpr, 0)
        return `select(${f}, ${t}, ${cond})`
      }
      case 'sample': {
        const { texture, uv, level } = expr
        const args = `tex_${texture.binding}, smp_${texture.samplerBinding}, ${emitExpr(uv)}`
        const read = level ? `textureSampleLevel(${args}, ${emitExpr(level)})` : `textureSample(${args})`
        return read + (texture.type === 'color' ? '.rgb' : '.r')
      }
      case 'call_fn': {
        const args = expr.args.map((a) => emitExpr(a, 0)).join(', ')
        return `${safeFnName(expr.name)}(${args})`
      }
      case 'builtin': {
        // Emit once at the required precedence, even for nested invert calls.
        const args = expr.args.map((a) => emitExpr(a, expr.name === 'invert' ? 6 : 0))
        switch (expr.name) {
          case 'saturate':
            return `clamp(${args[0]!}, 0.0, 1.0)`
          case 'invert':
            return `(1.0 - ${args[0]!})`
          case 'luminance':
            return `dot(${args[0]!}, vec3f(0.2126, 0.7152, 0.0722))`
          case 'color':
            return `vec3f(${args.join(', ')})`
          case 'srgb': {
            const c0 = tryConstNum(expr.args[0]!)
            const c1 = tryConstNum(expr.args[1]!)
            const c2 = tryConstNum(expr.args[2]!)
            if (c0 !== null && c1 !== null && c2 !== null) {
              return `vec3f(${formatWgslFloat(Number(srgbToLinear(c0).toFixed(6)))}, ${formatWgslFloat(Number(srgbToLinear(c1).toFixed(6)))}, ${formatWgslFloat(Number(srgbToLinear(c2).toFixed(6)))})`
            }
            needsSrgbHelper = true
            return `vx_srgb_to_linear(vec3f(${args.join(', ')}))`
          }
          case 'vec2':
            return `vec2f(${args.join(', ')})`
          case 'vec3':
            return `vec3f(${args.join(', ')})`
          case 'vec4':
            return `vec4f(${args.join(', ')})`
          default:
            return `${expr.name}(${args.join(', ')})`
        }
      }
    }
  }

  const emitStruct = (name: string, layout: StructLayout): string => {
    if (layout.fields.length === 0) {
      return `struct ${name} {\n  _empty: u32,\n}`
    }
    const lines = layout.fields.map((f) => `  ${safeField(f.name)}: ${f.wgslType},`)
    return `struct ${name} {\n${lines.join('\n')}\n}`
  }

  const emitFnDecl = (fn: TypedFn): string => {
    const params = fn.params.map((p) => `${safeFnParam(p.name)}: ${wgslValueType(p.type)}`).join(', ')
    const lines: string[] = [`fn ${safeFnName(fn.name)}(${params}) -> ${wgslValueType(fn.returnType)} {`]
    for (const stmt of fn.body) {
      if (stmt.kind === 'let') {
        lines.push(`  let ${safeLocal(stmt.name)}: ${wgslValueType(stmt.type)} = ${emitExpr(stmt.init)};`)
      } else {
        lines.push(`  return ${emitExpr(stmt.value)};`)
      }
    }
    lines.push('}')
    return lines.join('\n')
  }

  const emitLayerStmts = (stmts: readonly TypedLayerStmt[], indent: string): string[] => {
    const lines: string[] = []
    for (const stmt of stmts) {
      if (stmt.kind === 'let') {
        lines.push(`${indent}let ${safeLocal(stmt.name)}: ${wgslValueType(stmt.type)} = ${emitExpr(stmt.init)};`)
      } else if (stmt.kind === 'assign') {
        lines.push(`${indent}${safeOutVar(stmt.target)} = ${emitExpr(stmt.value)};`)
      } else {
        lines.push(`${indent}if (${emitExpr(stmt.cond)}) {`)
        lines.push(...emitLayerStmts(stmt.body, `${indent}  `))
        lines.push(`${indent}}`)
      }
    }
    return lines
  }

  // Emit function bodies first so we know if `vx_srgb_to_linear` helper is needed.
  const fnBlocks = ir.functions.map(emitFnDecl)

  const evalLines: string[] = [
    `fn ${evalFn}(surf: ${inStruct}, p: ${paramStruct}) -> ${outStruct} {`,
  ]
  for (const out of ir.outputs) {
    const outVar = safeOutVar(out.name)
    const fieldId = safeField(out.name)
    const init = out.initializedFromInput
      ? (out.type === 'bool' ? `(surf.${fieldId} != 0u)` : `surf.${fieldId}`)
      : wgslZeroValue(out.type)
    evalLines.push(`  var ${outVar}: ${wgslValueType(out.type)} = ${init};`)
  }

  for (const layer of ir.layers) {
    evalLines.push(`  // layer ${layer.name}`)
    if (layer.guard) {
      evalLines.push(`  if (${emitExpr(layer.guard)}) {`)
      evalLines.push(...emitLayerStmts(layer.body, '    '))
      evalLines.push('  }')
    } else if (layer.body.length > 0) {
      evalLines.push('  {')
      evalLines.push(...emitLayerStmts(layer.body, '    '))
      evalLines.push('  }')
    }
  }

  if (ir.outputs.length === 0) {
    evalLines.push(`  return ${outStruct}(0u);`)
  } else {
    const retFields = ir.outputs
      .map((o) => {
        const outVar = safeOutVar(o.name)
        return o.type === 'bool' ? `select(0u, 1u, ${outVar})` : outVar
      })
      .join(', ')
    evalLines.push(`  return ${outStruct}(${retFields});`)
  }
  evalLines.push('}')

  const sections: string[] = [
    `// Generated by Voxelwright shader compiler from '${ir.name}'.`,
    emitStruct(inStruct, ir.inputLayout),
    emitStruct(paramStruct, ir.paramLayout),
    emitStruct(outStruct, ir.outputLayout),
  ]

  for (const map of ir.textures) {
    sections.push(`@group(${textureGroup ?? map.group}) @binding(${map.binding}) var tex_${map.binding}: texture_2d<f32>;
@group(${textureGroup ?? map.group}) @binding(${map.samplerBinding}) var smp_${map.samplerBinding}: sampler;`)
  }

  if (needsSrgbHelper) {
    sections.push([
      'fn vx_srgb_ch(c: f32) -> f32 {',
      '  let cl = clamp(c, 0.0, 1.0);',
      '  return select(pow((cl + 0.055) / 1.055, 2.4), cl / 12.92, cl <= 0.04045);',
      '}',
      'fn vx_srgb_to_linear(c: vec3f) -> vec3f {',
      '  return vec3f(vx_srgb_ch(c.x), vx_srgb_ch(c.y), vx_srgb_ch(c.z));',
      '}',
    ].join('\n'))
  }

  sections.push(...fnBlocks)
  sections.push(evalLines.join('\n'))

  return sections.join('\n\n') + '\n'
}

/**
 * Wraps compiled shader WGSL in a deterministic compute harness for offscreen WebGPU execution and benchmarking.
 */
export function emitComputeHarness(ir: ShaderIr, workgroupSize = 64): string {
  const pascal = toPascal(ir.name)
  if (ir.textures.length) throw new Error('Sampled textures require the fragment stage')
  const core = emitWgsl(ir)
  const evalFn = safeEvalName(ir.name)
  return [
    core.trimEnd(),
    '',
    `@group(0) @binding(0) var<uniform> u_params: ${pascal}Params;`,
    `@group(0) @binding(1) var<storage, read> buf_in: array<${pascal}In>;`,
    `@group(0) @binding(2) var<storage, read_write> buf_out: array<${pascal}Out>;`,
    '',
    `@compute @workgroup_size(${workgroupSize})`,
    'fn main(@builtin(global_invocation_id) gid: vec3u) {',
    '  let idx = gid.x;',
    '  if (idx >= arrayLength(&buf_in)) { return; }',
    `  buf_out[idx] = ${evalFn}(buf_in[idx], u_params);`,
    '}',
    '',
  ].join('\n')
}

// ── Host Packing & Unpacking (single owner of GPU struct offsets) ──────────

export type HostFieldValue = number | boolean | readonly number[]

const writeStructAt = (
  layout: StructLayout,
  values: Readonly<Record<string, HostFieldValue>>,
  f32: Float32Array,
  u32: Uint32Array,
  baseWord: number,
  context: string,
): void => {
  const known = new Set(layout.fields.map((f) => f.name))
  for (const key of Object.keys(values)) {
    if (!known.has(key)) {
      throw new Error(`Unknown ${context} field '${key}'. Expected one of: ${[...known].join(', ')}`)
    }
  }
  for (const field of layout.fields) {
    const v = values[field.name]
    if (v === undefined) {
      throw new Error(`Missing required ${context} field '${field.name}' (${field.type})`)
    }
    const at = baseWord + field.wordOffset
    if (field.type === 'bool') {
      if (typeof v !== 'boolean') {
        throw new Error(`${context} field '${field.name}' expects boolean, got ${typeof v}`)
      }
      u32[at] = v ? 1 : 0
    } else if (field.components === 1) {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        throw new Error(`${context} field '${field.name}' expects finite number, got ${String(v)}`)
      }
      f32[at] = v
    } else {
      if (!Array.isArray(v) || v.length !== field.components) {
        throw new Error(`${context} field '${field.name}' (${field.type}) expects ${field.components}-element array`)
      }
      for (let i = 0; i < field.components; i++) {
        const n = v[i]
        if (typeof n !== 'number' || !Number.isFinite(n)) {
          throw new Error(`${context} field '${field.name}[${i}]' expects finite number, got ${String(n)}`)
        }
        f32[at + i] = n
      }
    }
  }
}

/** Packs shader params using declared defaults merged with optional overrides into a 16-byte-padded uniform buffer. */
export function packParams(
  ir: ShaderIr,
  overrides: Readonly<Record<string, HostFieldValue>> = {},
): ArrayBuffer {
  const merged: Record<string, HostFieldValue> = {}
  for (const p of ir.params) {
    if (p.defaultValue.kind === 'scalar') merged[p.name] = p.defaultValue.value
    else if (p.defaultValue.kind === 'bool') merged[p.name] = p.defaultValue.value
    else merged[p.name] = [...p.defaultValue.values]
  }
  for (const [k, v] of Object.entries(overrides)) {
    merged[k] = v
  }
  // Enforce unit [0, 1] and declared in min..max domain bounds at the host boundary too.
  for (const p of ir.params) {
    const v = merged[p.name]
    if (typeof v === 'number') {
      if (p.type === 'unit' && (v < 0 || v > 1)) {
        throw new Error(`param '${p.name}' (unit) value ${v} is outside [0, 1]`)
      }
      if (p.range && (v < p.range.min || v > p.range.max)) {
        throw new Error(`param '${p.name}' value ${v} is outside declared range ${p.range.min}..${p.range.max}`)
      }
    }
  }
  const byteSize = Math.max(16, Math.ceil(ir.paramLayout.byteSize / 16) * 16)
  const buf = new ArrayBuffer(byteSize)
  writeStructAt(ir.paramLayout, merged, new Float32Array(buf), new Uint32Array(buf), 0, 'param')
  return buf
}

/** Packs an array of input surface records into a storage-buffer-aligned ArrayBuffer. */
export function packInputs(
  ir: ShaderIr,
  rows: readonly Readonly<Record<string, HostFieldValue>>[],
): ArrayBuffer {
  const strideWords = ir.inputLayout.wordSize
  const byteSize = Math.max(4, rows.length * ir.inputLayout.byteSize)
  const buf = new ArrayBuffer(byteSize)
  const f32 = new Float32Array(buf)
  const u32 = new Uint32Array(buf)
  for (let i = 0; i < rows.length; i++) {
    writeStructAt(ir.inputLayout, rows[i]!, f32, u32, i * strideWords, `input[${i}]`)
  }
  return buf
}

/** Unpacks a GPU readback ArrayBuffer into typed output records matching `ir.outputLayout`. */
export function unpackOutputs(
  ir: ShaderIr,
  buf: ArrayBuffer,
  count: number,
): Record<string, number | boolean | number[]>[] {
  const strideWords = ir.outputLayout.wordSize
  const f32 = new Float32Array(buf)
  const u32 = new Uint32Array(buf)
  const results: Record<string, number | boolean | number[]>[] = []
  for (let i = 0; i < count; i++) {
    const base = i * strideWords
    const row: Record<string, number | boolean | number[]> = {}
    for (const field of ir.outputLayout.fields) {
      const at = base + field.wordOffset
      if (field.type === 'bool') {
        row[field.name] = (u32[at] ?? 0) !== 0
      } else if (field.components === 1) {
        row[field.name] = f32[at] ?? 0
      } else {
        const arr: number[] = []
        for (let c = 0; c < field.components; c++) arr.push(f32[at + c] ?? 0)
        row[field.name] = arr
      }
    }
    results.push(row)
  }
  return results
}
