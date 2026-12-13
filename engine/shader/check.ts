// Static type checker, semantic domain validator, WGSL layout planner, and IR/graph builder (#1527).

import type {
  ConstValue,
  Diagnostic,
  ExprAst,
  FnDeclAst,
  InputFieldIr,
  LayerDeclAst,
  LayerStmtAst,
  LayoutField,
  OutputFieldIr,
  ParamFieldIr,
  RangeBound,
  ShaderAst,
  ShaderGraph,
  ShaderGraphEdge,
  ShaderGraphNode,
  ShaderIr,
  ShaderStage,
  ShaderType,
  Span,
  StructLayout,
  TextureBinding,
  TypedExpr,
  TypedFn,
  TypedFnStmt,
  TypedLayer,
  TypedLayerStmt,
} from './types.ts'

export interface CheckResult {
  readonly ir: ShaderIr | null
  readonly graph: ShaderGraph | null
  readonly diagnostics: readonly Diagnostic[]
}

const isNumericScalar = (t: ShaderType): boolean => t === 'float' || t === 'unit'
const isVector = (t: ShaderType): boolean => t === 'vec2' || t === 'vec3' || t === 'vec4'

const WGSL_TYPE_INFO: Record<ShaderType, { readonly wgsl: string; readonly size: number; readonly align: number; readonly components: number }> = {
  float: { wgsl: 'f32', size: 4, align: 4, components: 1 },
  unit: { wgsl: 'f32', size: 4, align: 4, components: 1 },
  bool: { wgsl: 'u32', size: 4, align: 4, components: 1 },
  color: { wgsl: 'vec3f', size: 12, align: 16, components: 3 },
  vec2: { wgsl: 'vec2f', size: 8, align: 8, components: 2 },
  vec3: { wgsl: 'vec3f', size: 12, align: 16, components: 3 },
  vec4: { wgsl: 'vec4f', size: 16, align: 16, components: 4 },
}

const roundUp = (align: number, value: number): number =>
  Math.ceil(value / align) * align

export function computeStructLayout(fields: readonly { readonly name: string; readonly type: ShaderType }[]): StructLayout {
  if (fields.length === 0) {
    return { fields: [], byteSize: 4, wordSize: 1, align: 4 }
  }
  const out: LayoutField[] = []
  let offset = 0
  let maxAlign = 4
  for (const f of fields) {
    const info = WGSL_TYPE_INFO[f.type]
    offset = roundUp(info.align, offset)
    if (info.align > maxAlign) maxAlign = info.align
    out.push({
      name: f.name,
      type: f.type,
      wgslType: info.wgsl,
      byteOffset: offset,
      byteSize: info.size,
      align: info.align,
      wordOffset: offset / 4,
      components: info.components,
    })
    offset += info.size
  }
  const byteSize = roundUp(maxAlign, offset)
  return {
    fields: out,
    byteSize,
    wordSize: byteSize / 4,
    align: maxAlign,
  }
}

const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4

const canAssign = (expected: ShaderType, actual: ShaderType): boolean =>
  expected === actual || (expected === 'float' && actual === 'unit')

const joinNumeric = (a: ShaderType, b: ShaderType): ShaderType | null => {
  if (a === b) return a
  if (isNumericScalar(a) && isNumericScalar(b)) return 'float'
  return null
}

const evalConstNumber = (expr: TypedExpr): number | null => {
  if (expr.kind === 'number') return expr.value
  if (expr.kind === 'unary' && expr.op === '-') {
    const v = evalConstNumber(expr.operand)
    return v === null ? null : -v
  }
  if (expr.kind === 'binary') {
    const l = evalConstNumber(expr.left)
    const r = evalConstNumber(expr.right)
    if (l === null || r === null) return null
    if (expr.op === '+') return l + r
    if (expr.op === '-') return l - r
    if (expr.op === '*') return l * r
    if (expr.op === '/' && r !== 0) return l / r
  }
  return null
}

const evalConstValue = (expr: TypedExpr): ConstValue | null => {
  if (expr.kind === 'bool') return { kind: 'bool', value: expr.value }
  const n = evalConstNumber(expr)
  if (n !== null) return { kind: 'scalar', value: n }
  if (expr.kind === 'builtin') {
    if (expr.name === 'color' || expr.name === 'vec2' || expr.name === 'vec3' || expr.name === 'vec4') {
      const nums = expr.args.map(evalConstNumber)
      if (nums.some((v) => v === null)) return null
      const arr = nums as number[]
      const arity = expr.name === 'vec2' ? 2 : expr.name === 'vec4' ? 4 : 3
      if (arr.length === 1) return { kind: 'vec', values: Array.from({ length: arity }, () => arr[0]!) }
      return { kind: 'vec', values: arr }
    }
    if (expr.name === 'srgb') {
      const nums = expr.args.map(evalConstNumber)
      if (nums.some((v) => v === null)) return null
      return { kind: 'vec', values: (nums as number[]).map(srgbToLinear) }
    }
  }
  return null
}

const isPositiveExpr = (expr: TypedExpr, paramRanges: ReadonlyMap<string, RangeBound | null>): boolean => {
  const c = evalConstNumber(expr)
  if (c !== null) return c > 0
  if (expr.kind === 'var' && expr.scope === 'param') {
    const r = paramRanges.get(expr.name)
    return r !== null && r !== undefined && r.min > 0
  }
  return false
}

export const BUILTIN_NAMES = new Set([
  'saturate', 'invert', 'clamp', 'smoothstep', 'step', 'mix',
  'min', 'max', 'abs', 'floor', 'fract', 'sqrt', 'pow',
  'dot', 'length', 'normalize', 'luminance',
  'color', 'srgb', 'vec2', 'vec3', 'vec4', 'sample', 'sample_level',
])

// Conservative proof for guards and short-circuit operands. Locals and
// mutable channels may depend on a per-fragment input or an earlier mask.
function uniform(expr: TypedExpr): boolean {
  switch (expr.kind) {
    case 'number': case 'bool': return true
    case 'var': return expr.scope === 'param'
    case 'unary': return uniform(expr.operand)
    case 'member': return uniform(expr.object)
    case 'binary': return uniform(expr.left) && uniform(expr.right)
    case 'if_expr': return uniform(expr.cond) && uniform(expr.thenExpr) && uniform(expr.elseExpr)
    case 'builtin': case 'call_fn': return expr.args.every(uniform)
    case 'sample': return false
  }
}

export function checkShader(ast: ShaderAst, stage: ShaderStage = 'fragment'): CheckResult {
  const diagnostics: Diagnostic[] = []
  const error = (code: string, message: string, span: Span, hint?: string): void => {
    diagnostics.push({ severity: 'error', code, message, span, ...(hint ? { hint } : {}) })
  }

  // ── 1. Collect and validate inputs, params, outputs ──────────────────────

  const inputMap = new Map<string, InputFieldIr>()
  const inputs: InputFieldIr[] = []
  for (const f of ast.inputs) {
    if (inputMap.has(f.name.name)) {
      error('E201', `duplicate input '${f.name.name}'`, f.name.span)
      continue
    }
    const ir: InputFieldIr = { name: f.name.name, type: f.type, span: f.span }
    inputMap.set(ir.name, ir)
    inputs.push(ir)
  }

  const textureMap = new Map<string, TextureBinding>()
  for (const field of ast.textures) {
    const name = field.name.name
    if (stage !== 'fragment') {
      error('E230', 'sampled textures require the fragment stage', field.span)
    }
    if (textureMap.has(name) || inputMap.has(name)) {
      error('E201', `duplicate input '${name}'`, field.name.span)
      continue
    }
    // One texture and one sampler per declaration, within WebGPU's default stage limits.
    if (textureMap.size >= 16) {
      error('E231', 'at most 16 textures per fragment shader', field.span)
      continue
    }
    const binding = textureMap.size * 2
    textureMap.set(name, {
      ...field, name, format: field.type === 'color' ? 'rgba8unorm-srgb' : 'r8unorm',
      group: 1, binding, samplerBinding: binding + 1,
    })
  }

  const paramMap = new Map<string, ParamFieldIr>()
  const paramRanges = new Map<string, RangeBound | null>()
  const params: ParamFieldIr[] = []

  // Helper to type-check expressions in a given scope.
  interface Scope {
    readonly divergent?: boolean
    readonly mode: 'const' | 'fn' | 'layer'
    readonly locals: Map<string, ShaderType>
    readonly fnParams?: ReadonlyMap<string, ShaderType>
    readonly initializedOutputs?: ReadonlySet<string>
    readonly readsInputs?: Set<string>
    readonly readsParams?: Set<string>
    readonly readsOutputs?: Set<string>
    readonly writtenHere?: ReadonlySet<string>
  }

  const outputMap = new Map<string, OutputFieldIr>()
  const fnMap = new Map<string, { readonly ast: FnDeclAst; readonly params: readonly { readonly name: string; readonly type: ShaderType; readonly span: Span }[]; readonly returnType: ShaderType }>()

  const checkExpr = (expr: ExprAst, scope: Scope): TypedExpr | null => {
    switch (expr.kind) {
      case 'number': {
        const isUnitLit = expr.value >= 0 && expr.value <= 1
        return { kind: 'number', value: expr.value, type: isUnitLit ? 'unit' : 'float', span: expr.span }
      }
      case 'bool':
        return { kind: 'bool', value: expr.value, type: 'bool', span: expr.span }
      case 'ident': {
        const name = expr.name
        if (scope.mode === 'const') {
          error('E202', `parameter default cannot reference variable '${name}'`, expr.span, 'Use a compile-time constant expression such as a number or color(...).')
          return null
        }
        const localTy = scope.locals.get(name)
        if (localTy) {
          return { kind: 'var', name, scope: 'local', type: localTy, span: expr.span }
        }
        if (scope.mode === 'fn') {
          const fpTy = scope.fnParams?.get(name)
          if (fpTy) return { kind: 'var', name, scope: 'fn_param', type: fpTy, span: expr.span }
          if (inputMap.has(name) || paramMap.has(name) || outputMap.has(name)) {
            error('E203', `pure function cannot implicitly read shader field '${name}'`, expr.span, `Pass '${name}' explicitly as a function argument.`)
            return null
          }
          error('E204', `unknown identifier '${name}'`, expr.span)
          return null
        }
        // Layer scope: outputs shadow inputs of the same name (live mutable channel state).
        const outIr = outputMap.get(name)
        if (outIr) {
          if (scope.initializedOutputs && !scope.initializedOutputs.has(name) && !scope.writtenHere?.has(name)) {
            error(
              'E229',
              `output '${name}' is read before it is initialized`,
              expr.span,
              `Assign '${name} = ...' earlier, or declare '${name}: ${outIr.type}' in 'input' for pass-through initialization.`,
            )
            return null
          }
          if (!scope.writtenHere?.has(name)) scope.readsOutputs?.add(name)
          return { kind: 'var', name, scope: 'output', type: outIr.type, span: expr.span }
        }
        const inIr = inputMap.get(name)
        if (inIr) {
          scope.readsInputs?.add(name)
          return { kind: 'var', name, scope: 'input', type: inIr.type, span: expr.span }
        }
        const pIr = paramMap.get(name)
        if (pIr) {
          scope.readsParams?.add(name)
          return { kind: 'var', name, scope: 'param', type: pIr.type, span: expr.span }
        }
        if (textureMap.has(name)) {
          error('E231', `texture '${name}' needs coordinates`, expr.span, `Use sample(${name}, uv) or sample_level(${name}, uv, level).`)
          return null
        }
        error('E204', `unknown identifier '${name}'`, expr.span, 'Check spelling or declare it in `input`, `param`, or a `let` binding.')
        return null
      }
      case 'unary': {
        const inner = checkExpr(expr.operand, scope)
        if (!inner) return null
        if (expr.op === '!') {
          if (inner.type !== 'bool') {
            error('E212', `logical '!' expects 'bool', got '${inner.type}'`, expr.span)
            return null
          }
          return { kind: 'unary', op: '!', operand: inner, type: 'bool', span: expr.span }
        }
        // Unary '-'
        if (inner.type === 'bool') {
          error('E212', `cannot negate 'bool'`, expr.span)
          return null
        }
        const outTy: ShaderType = inner.type === 'unit' ? 'float' : inner.type
        return { kind: 'unary', op: '-', operand: inner, type: outTy, span: expr.span }
      }
      case 'binary': {
        const left = checkExpr(expr.left, scope)
        const shortCircuit = expr.op === '&&' || expr.op === '||'
        const right = checkExpr(expr.right, shortCircuit && left && !uniform(left) ? { ...scope, divergent: true } : scope)
        if (!left || !right) return null
        const op = expr.op
        if (op === '&&' || op === '||') {
          if (left.type !== 'bool' || right.type !== 'bool') {
            error('E213', `logical '${op}' requires 'bool' operands, got '${left.type}' and '${right.type}'`, expr.span)
            return null
          }
          return { kind: 'binary', op, left, right, type: 'bool', span: expr.span }
        }
        if (op === '<' || op === '<=' || op === '>' || op === '>=') {
          if (!isNumericScalar(left.type) || !isNumericScalar(right.type)) {
            error('E213', `comparison '${op}' requires scalar numbers ('float' or 'unit'), got '${left.type}' and '${right.type}'`, expr.span)
            return null
          }
          return { kind: 'binary', op, left, right, type: 'bool', span: expr.span }
        }
        if (op === '==' || op === '!=') {
          const joined = joinNumeric(left.type, right.type)
          if (!joined) {
            error('E213', `equality '${op}' requires matching types, got '${left.type}' and '${right.type}'`, expr.span)
            return null
          }
          return { kind: 'binary', op, left, right, type: 'bool', span: expr.span }
        }
        // Arithmetic: +, -, *, /
        if (left.type === 'bool' || right.type === 'bool') {
          error('E214', `arithmetic '${op}' is not allowed on 'bool'`, expr.span)
          return null
        }
        if ((left.type === 'color' && isVector(right.type)) || (isVector(left.type) && right.type === 'color')) {
          error(
            'E211',
            `cannot combine '${left.type}' and '${right.type}' with '${op}'`,
            expr.span,
            "Linear 'color' and geometric vectors are distinct domain types; convert explicitly with color(v.x, v.y, v.z) if intended.",
          )
          return null
        }
        // Scalar * Scalar -> unit only when unit * unit!
        if (isNumericScalar(left.type) && isNumericScalar(right.type)) {
          if (op === '/' && evalConstNumber(right) === 0) {
            error('E215', 'division by zero literal', expr.right.span)
            return null
          }
          const outTy: ShaderType = (op === '*' && left.type === 'unit' && right.type === 'unit') ? 'unit' : 'float'
          return { kind: 'binary', op, left, right, type: outTy, span: expr.span }
        }
        // Vector/Color op Vector/Color (same type)
        if (left.type === right.type) {
          return { kind: 'binary', op, left, right, type: left.type, span: expr.span }
        }
        // Color/Vec * Scalar or Scalar * Color/Vec or Color/Vec / Scalar
        if ((op === '*' || op === '/') && (left.type === 'color' || isVector(left.type)) && isNumericScalar(right.type)) {
          if (op === '/' && evalConstNumber(right) === 0) {
            error('E215', 'division by zero literal', expr.right.span)
            return null
          }
          return { kind: 'binary', op, left, right, type: left.type, span: expr.span }
        }
        if (op === '*' && isNumericScalar(left.type) && (right.type === 'color' || isVector(right.type))) {
          return { kind: 'binary', op, left, right, type: right.type, span: expr.span }
        }
        error(
          'E214',
          `operator '${op}' cannot be applied to '${left.type}' and '${right.type}'`,
          expr.span,
        )
        return null
      }
      case 'member': {
        const obj = checkExpr(expr.object, scope)
        if (!obj) return null
        const f = expr.field.name
        if (obj.type === 'color') {
          if (f === 'r' || f === 'g' || f === 'b') {
            return { kind: 'member', object: obj, field: f, type: 'float', span: expr.span }
          }
          if (f === 'x' || f === 'y' || f === 'z') {
            error('E216', `invalid channel '.${f}' on 'color'`, expr.field.span, "Use '.r', '.g', or '.b' on 'color' values.")
            return null
          }
          error('E216', `unknown channel '.${f}' on 'color'`, expr.field.span, "Valid 'color' channels are .r, .g, .b.")
          return null
        }
        if (obj.type === 'vec2') {
          if (f === 'x' || f === 'y') return { kind: 'member', object: obj, field: f, type: 'float', span: expr.span }
          error('E216', `unknown field '.${f}' on 'vec2'`, expr.field.span, "Valid 'vec2' fields are .x, .y.")
          return null
        }
        if (obj.type === 'vec3') {
          if (f === 'x' || f === 'y' || f === 'z') return { kind: 'member', object: obj, field: f, type: 'float', span: expr.span }
          if (f === 'xy') return { kind: 'member', object: obj, field: f, type: 'vec2', span: expr.span }
          error('E216', `unknown field '.${f}' on 'vec3'`, expr.field.span, "Valid 'vec3' fields are .x, .y, .z, .xy.")
          return null
        }
        if (obj.type === 'vec4') {
          if (f === 'x' || f === 'y' || f === 'z' || f === 'w') return { kind: 'member', object: obj, field: f, type: 'float', span: expr.span }
          if (f === 'xy') return { kind: 'member', object: obj, field: f, type: 'vec2', span: expr.span }
          if (f === 'xyz') return { kind: 'member', object: obj, field: f, type: 'vec3', span: expr.span }
          error('E216', `unknown field '.${f}' on 'vec4'`, expr.field.span, "Valid 'vec4' fields are .x, .y, .z, .w, .xy, .xyz.")
          return null
        }
        error('E216', `type '${obj.type}' has no member '.${f}'`, expr.field.span)
        return null
      }
      case 'if_expr': {
        const cond = checkExpr(expr.cond, scope)
        const thenExpr = checkExpr(expr.thenExpr, scope)
        const elseExpr = checkExpr(expr.elseExpr, scope)
        if (!cond || !thenExpr || !elseExpr) return null
        if (cond.type !== 'bool') {
          error('E217', `'if' condition must be 'bool', got '${cond.type}'`, expr.cond.span)
          return null
        }
        const joined = joinNumeric(thenExpr.type, elseExpr.type)
        if (!joined) {
          error('E217', `'if' branches must match in type, got '${thenExpr.type}' and '${elseExpr.type}'`, expr.span)
          return null
        }
        return { kind: 'if_expr', cond, thenExpr, elseExpr, type: joined, span: expr.span }
      }
      case 'call': {
        const callee = expr.callee.name
        if (callee === 'sample' || callee === 'sample_level') {
          const implicit = callee === 'sample'
          if (scope.mode !== 'layer') {
            error('E230', 'sample textures in a fragment layer and pass the result to helpers', expr.span)
            return null
          }
          if (expr.args.length !== (implicit ? 2 : 3)) {
            error('E218', `expected ${callee}(texture, uv${implicit ? '' : ', level'})`, expr.span)
            return null
          }
          const [map, coords, lod] = expr.args
          const texture = map.kind === 'ident' && textureMap.get(map.name)
          if (!texture) {
            error('E231', `'${callee}' requires a declared texture name`, map.span)
            return null
          }
          if (implicit && scope.divergent) {
            error('E232', 'implicit derivatives require uniform control flow', expr.span,
              'Sample before the guard or use sample_level(texture, uv, level).')
            return null
          }
          const uv = checkExpr(coords, scope)
          if (!uv) return null
          if (uv.type !== 'vec2') {
            error('E218', `texture coordinates must be 'vec2', got '${uv.type}'`, coords.span)
            return null
          }
          const level = lod ? checkExpr(lod, scope) : null
          if (lod && !level) return null
          if (level && !isNumericScalar(level.type)) {
            error('E218', 'mip level must be a scalar number', level.span)
            return null
          }
          scope.readsInputs?.add(texture.name)
          return { kind: 'sample', texture, uv, level, type: texture.type, span: expr.span }
        }
        const args: TypedExpr[] = []
        let ok = true
        for (const a of expr.args) {
          const t = checkExpr(a, scope)
          if (!t) ok = false
          else args.push(t)
        }
        if (!ok) return null

        if (BUILTIN_NAMES.has(callee)) {
          return checkBuiltinCall(callee, args, expr.span, expr.callee.span, scope)
        }
        const userFn = fnMap.get(callee)
        if (userFn) {
          if (scope.mode === 'const') {
            error('E202', `parameter default cannot call function '${callee}'`, expr.span)
            return null
          }
          if (args.length !== userFn.params.length) {
            error('E218', `function '${callee}' expects ${userFn.params.length} argument(s), got ${args.length}`, expr.span)
            return null
          }
          for (let i = 0; i < args.length; i++) {
            const p = userFn.params[i]!
            const a = args[i]!
            if (!canAssign(p.type, a.type)) {
              error('E218', `argument ${i + 1} ('${p.name}') to '${callee}' expects '${p.type}', got '${a.type}'`, a.span)
              return null
            }
          }
          return { kind: 'call_fn', name: callee, args, type: userFn.returnType, span: expr.span }
        }
        if (callee === 'select') {
          error('E219', `unknown function 'select'`, expr.callee.span, "Use 'if <cond> then <when_true> else <when_false>' instead of WGSL's reversed select(false, true, cond).")
          return null
        }
        error('E219', `unknown function '${callee}'`, expr.callee.span)
        return null
      }
    }
  }

  const checkBuiltinCall = (
    name: string,
    args: readonly TypedExpr[],
    span: Span,
    calleeSpan: Span,
    _scope: Scope,
  ): TypedExpr | null => {
    const requireArity = (expected: number): boolean => {
      if (args.length !== expected) {
        error('E218', `'${name}' expects ${expected} argument(s), got ${args.length}`, span)
        return false
      }
      return true
    }

    switch (name) {
      case 'saturate': {
        if (!requireArity(1)) return null
        if (!isNumericScalar(args[0]!.type)) {
          error('E218', `'saturate' expects 'float' or 'unit', got '${args[0]!.type}'`, args[0]!.span)
          return null
        }
        return { kind: 'builtin', name, args, type: 'unit', span }
      }
      case 'invert': {
        if (!requireArity(1)) return null
        if (args[0]!.type !== 'unit') {
          error('E210', `'invert' expects 'unit' (0..1), got '${args[0]!.type}'`, args[0]!.span, 'Wrap the argument in saturate(...) first if it is an unbounded float.')
          return null
        }
        return { kind: 'builtin', name, args, type: 'unit', span }
      }
      case 'clamp': {
        if (!requireArity(3)) return null
        const [x, lo, hi] = args as [TypedExpr, TypedExpr, TypedExpr]
        if (!isNumericScalar(x.type) || !isNumericScalar(lo.type) || !isNumericScalar(hi.type)) {
          error('E218', `'clamp' expects scalar arguments, got (${x.type}, ${lo.type}, ${hi.type})`, span)
          return null
        }
        const loC = evalConstNumber(lo)
        const hiC = evalConstNumber(hi)
        if (loC !== null && hiC !== null && loC > hiC) {
          error('E209', `clamp lower bound (${loC}) exceeds upper bound (${hiC})`, span, `Swap bounds to clamp(..., ${hiC}, ${loC}).`)
          return null
        }
        const outTy: ShaderType = loC !== null && hiC !== null && loC >= 0 && hiC <= 1 ? 'unit' : 'float'
        return { kind: 'builtin', name, args, type: outTy, span }
      }
      case 'smoothstep': {
        if (!requireArity(3)) return null
        const [lo, hi, x] = args as [TypedExpr, TypedExpr, TypedExpr]
        if (!isNumericScalar(lo.type) || !isNumericScalar(hi.type) || !isNumericScalar(x.type)) {
          error('E218', `'smoothstep' expects scalar arguments, got (${lo.type}, ${hi.type}, ${x.type})`, span)
          return null
        }
        const loC = evalConstNumber(lo)
        const hiC = evalConstNumber(hi)
        if (loC !== null && hiC !== null && loC >= hiC) {
          error(
            'E209',
            `smoothstep edge0 (${loC}) must be strictly less than edge1 (${hiC})`,
            span,
            loC > hiC
              ? `WGSL smoothstep(edge0, edge1, x) is undefined when edge0 >= edge1; use 1.0 - smoothstep(${hiC}, ${loC}, x) for a falling ramp.`
              : 'Use distinct edge values so edge0 < edge1.',
          )
          return null
        }
        return { kind: 'builtin', name, args, type: 'unit', span }
      }
      case 'step': {
        if (!requireArity(2)) return null
        const [edge, x] = args as [TypedExpr, TypedExpr]
        if (!isNumericScalar(edge.type) || !isNumericScalar(x.type)) {
          error('E218', `'step' expects scalar arguments, got (${edge.type}, ${x.type})`, span)
          return null
        }
        return { kind: 'builtin', name, args, type: 'unit', span }
      }
      case 'mix': {
        if (!requireArity(3)) return null
        const [a, b, t] = args as [TypedExpr, TypedExpr, TypedExpr]
        if ((a.type === 'color' && isVector(b.type)) || (isVector(a.type) && b.type === 'color')) {
          error(
            'E211',
            `cannot mix '${a.type}' with '${b.type}'`,
            span,
            "Linear 'color' and geometric vectors are distinct; pass matching types to mix(a, b, weight).",
          )
          return null
        }
        const joined = joinNumeric(a.type, b.type)
        if (!joined || joined === 'bool') {
          error('E218', `'mix' requires matching numeric, color, or vector endpoints, got '${a.type}' and '${b.type}'`, span)
          return null
        }
        if (t.type !== 'unit') {
          error(
            'E210',
            `mix blend weight must be 'unit' (0..1), got '${t.type}'`,
            t.span,
            'Wrap the weight in saturate(...) or smoothstep(...) so blending stays in [0, 1].',
          )
          return null
        }
        return { kind: 'builtin', name, args, type: joined, span }
      }
      case 'min':
      case 'max': {
        if (!requireArity(2)) return null
        const [a, b] = args as [TypedExpr, TypedExpr]
        const joined = joinNumeric(a.type, b.type)
        if (!joined || joined === 'bool') {
          error('E218', `'${name}' requires matching numeric, color, or vector arguments, got '${a.type}' and '${b.type}'`, span)
          return null
        }
        return { kind: 'builtin', name, args, type: joined, span }
      }
      case 'abs':
      case 'floor':
      case 'fract': {
        if (!requireArity(1)) return null
        const x = args[0]!
        if (x.type === 'bool') {
          error('E218', `'${name}' cannot take 'bool'`, x.span)
          return null
        }
        const outTy: ShaderType = name === 'fract' && isNumericScalar(x.type) ? 'unit' : (x.type === 'unit' ? 'float' : x.type)
        return { kind: 'builtin', name, args, type: outTy, span }
      }
      case 'sqrt': {
        if (!requireArity(1)) return null
        const x = args[0]!
        if (!isNumericScalar(x.type)) {
          error('E218', `'sqrt' expects 'float' or 'unit', got '${x.type}'`, x.span)
          return null
        }
        const c = evalConstNumber(x)
        if (c !== null && c < 0) {
          error('E209', `sqrt of negative constant (${c}) produces NaN`, x.span)
          return null
        }
        return { kind: 'builtin', name, args, type: x.type === 'unit' ? 'unit' : 'float', span }
      }
      case 'pow': {
        if (!requireArity(2)) return null
        const [base, exp] = args as [TypedExpr, TypedExpr]
        if (!isNumericScalar(base.type) || !isNumericScalar(exp.type)) {
          error('E218', `'pow' expects scalar arguments, got (${base.type}, ${exp.type})`, span)
          return null
        }
        const baseC = evalConstNumber(base)
        if (baseC !== null && baseC < 0) {
          error('E209', `WGSL pow(x, y) is undefined for negative base (${baseC})`, base.span, 'Use a non-negative base (e.g. saturate(...)).')
          return null
        }
        const outTy: ShaderType = base.type === 'unit' && isPositiveExpr(exp, paramRanges) ? 'unit' : 'float'
        return { kind: 'builtin', name, args, type: outTy, span }
      }
      case 'dot': {
        if (!requireArity(2)) return null
        const [a, b] = args as [TypedExpr, TypedExpr]
        if (!isVector(a.type) || a.type !== b.type) {
          error(
            'E218',
            `'dot' expects two matching geometric vectors (vec2/vec3/vec4), got '${a.type}' and '${b.type}'`,
            span,
            a.type === 'color' || b.type === 'color' ? "For linear RGB luminance, use 'luminance(color)'." : undefined,
          )
          return null
        }
        return { kind: 'builtin', name, args, type: 'float', span }
      }
      case 'length': {
        if (!requireArity(1)) return null
        if (!isVector(args[0]!.type)) {
          error('E218', `'length' expects vec2, vec3, or vec4, got '${args[0]!.type}'`, args[0]!.span)
          return null
        }
        return { kind: 'builtin', name, args, type: 'float', span }
      }
      case 'normalize': {
        if (!requireArity(1)) return null
        if (!isVector(args[0]!.type)) {
          error('E218', `'normalize' expects vec2, vec3, or vec4, got '${args[0]!.type}'`, args[0]!.span)
          return null
        }
        return { kind: 'builtin', name, args, type: args[0]!.type, span }
      }
      case 'luminance': {
        if (!requireArity(1)) return null
        if (args[0]!.type !== 'color') {
          error(
            'E211',
            `'luminance' expects linear 'color', got '${args[0]!.type}'`,
            args[0]!.span,
            "Convert a geometric vector explicitly with color(v.x, v.y, v.z) only if it holds linear RGB.",
          )
          return null
        }
        return { kind: 'builtin', name, args, type: 'float', span }
      }
      case 'color': {
        if (args.length !== 1 && args.length !== 3) {
          error('E218', `'color' expects 1 or 3 scalar arguments, got ${args.length}`, span)
          return null
        }
        for (const a of args) {
          if (!isNumericScalar(a.type)) {
            error('E218', `'color' arguments must be scalar numbers, got '${a.type}'`, a.span)
            return null
          }
        }
        return { kind: 'builtin', name, args, type: 'color', span }
      }
      case 'srgb': {
        if (!requireArity(3)) return null
        for (const a of args) {
          if (!isNumericScalar(a.type)) {
            error('E218', `'srgb' expects 3 scalar values in [0, 1], got '${a.type}'`, a.span)
            return null
          }
          const c = evalConstNumber(a)
          if (c !== null && (c < 0 || c > 1)) {
            error('E208', `sRGB channel ${c} is outside [0, 1]`, a.span, 'Normalize 8-bit sRGB channels by dividing by 255 (e.g. 0.5).')
            return null
          }
        }
        return { kind: 'builtin', name, args, type: 'color', span }
      }
      case 'vec2':
      case 'vec3':
      case 'vec4': {
        const dim = name === 'vec2' ? 2 : name === 'vec3' ? 3 : 4
        if (args.length !== 1 && args.length !== dim) {
          error('E218', `'${name}' expects 1 or ${dim} scalar arguments, got ${args.length}`, span)
          return null
        }
        for (const a of args) {
          if (!isNumericScalar(a.type)) {
            error('E218', `'${name}' arguments must be scalar numbers, got '${a.type}'`, a.span)
            return null
          }
        }
        return { kind: 'builtin', name, args, type: name, span }
      }
      default:
        error('E219', `unknown builtin '${name}'`, calleeSpan)
        return null
    }
  }

  // Validate params
  for (const p of ast.params) {
    if (paramMap.has(p.name.name)) {
      error('E201', `duplicate param '${p.name.name}'`, p.name.span)
      continue
    }
    if (inputMap.has(p.name.name) || textureMap.has(p.name.name)) {
      error('E201', `param '${p.name.name}' collides with input of the same name`, p.name.span)
      continue
    }
    if (p.range) {
      if (!isNumericScalar(p.type)) {
        error('E205', `range bound 'in ${p.range.min}..${p.range.max}' is only valid on 'float' or 'unit' params, not '${p.type}'`, p.range.span)
      } else if (p.range.min >= p.range.max) {
        error('E205', `param '${p.name.name}' range min (${p.range.min}) must be strictly less than max (${p.range.max})`, p.range.span)
      } else if (p.type === 'unit' && (p.range.min < 0 || p.range.max > 1)) {
        error('E206', `'unit' param '${p.name.name}' range ${p.range.min}..${p.range.max} must stay inside 0..1`, p.range.span)
      }
    }
    const defTyped = checkExpr(p.defaultExpr, { mode: 'const', locals: new Map() })
    if (!defTyped) continue
    if (!canAssign(p.type, defTyped.type)) {
      error('E207', `param '${p.name.name}' has type '${p.type}', but default has type '${defTyped.type}'`, p.defaultExpr.span)
      continue
    }
    const constVal = evalConstValue(defTyped)
    if (!constVal) {
      error('E202', `param '${p.name.name}' default must evaluate to a compile-time constant`, p.defaultExpr.span)
      continue
    }
    if (constVal.kind === 'scalar') {
      if (p.type === 'unit' && (constVal.value < 0 || constVal.value > 1)) {
        error('E208', `'unit' param '${p.name.name}' default (${constVal.value}) must be within [0, 1]`, p.defaultExpr.span)
      } else if (p.range && (constVal.value < p.range.min || constVal.value > p.range.max)) {
        error('E207', `param '${p.name.name}' default (${constVal.value}) is outside declared range ${p.range.min}..${p.range.max}`, p.defaultExpr.span)
      }
    }
    const ir: ParamFieldIr = {
      name: p.name.name,
      type: p.type,
      range: p.range,
      defaultExpr: defTyped,
      defaultValue: constVal,
      span: p.span,
    }
    paramMap.set(ir.name, ir)
    paramRanges.set(ir.name, p.range)
    params.push(ir)
  }

  // Validate outputs
  const outputs: OutputFieldIr[] = []
  if (ast.outputs.length === 0) {
    error('E223', `shader '${ast.name.name}' must declare at least one output channel`, ast.name.span, 'Add an `output { albedo: color }` block.')
  }
  for (const o of ast.outputs) {
    if (outputMap.has(o.name.name)) {
      error('E201', `duplicate output '${o.name.name}'`, o.name.span)
      continue
    }
    if (paramMap.has(o.name.name)) {
      error('E201', `output '${o.name.name}' collides with param of the same name`, o.name.span)
      continue
    }
    if (textureMap.has(o.name.name)) {
      error('E201', `output '${o.name.name}' collides with a texture`, o.name.span)
      continue
    }
    const matchingInput = inputMap.get(o.name.name)
    if (matchingInput && matchingInput.type !== o.type) {
      error(
        'E224',
        `output '${o.name.name}' has type '${o.type}', which conflicts with input '${o.name.name}' of type '${matchingInput.type}'`,
        o.typeSpan,
        'Match the input type for pass-through channels or give the output a distinct name.',
      )
      continue
    }
    const ir: OutputFieldIr = {
      name: o.name.name,
      type: o.type,
      initializedFromInput: Boolean(matchingInput),
      span: o.span,
    }
    outputMap.set(ir.name, ir)
    outputs.push(ir)
  }

  // ── 2. Check pure helper functions ───────────────────────────────────────

  for (const fn of ast.functions) {
    if (BUILTIN_NAMES.has(fn.name.name)) {
      error('E225', `function '${fn.name.name}' cannot shadow built-in function`, fn.name.span)
      continue
    }
    if (fnMap.has(fn.name.name)) {
      error('E201', `duplicate function '${fn.name.name}'`, fn.name.span)
      continue
    }
    fnMap.set(fn.name.name, {
      ast: fn,
      params: fn.params.map((p) => ({ name: p.name.name, type: p.type, span: p.span })),
      returnType: fn.returnType,
    })
  }

  const typedFunctions: TypedFn[] = []
  for (const fn of ast.functions) {
    if (BUILTIN_NAMES.has(fn.name.name) || fnMap.get(fn.name.name)?.ast !== fn) continue
    const fnParams = new Map<string, ShaderType>()
    for (const p of fn.params) {
      if (fnParams.has(p.name.name)) {
        error('E201', `duplicate parameter '${p.name.name}' in function '${fn.name.name}'`, p.name.span)
        continue
      }
      fnParams.set(p.name.name, p.type)
    }
    const locals = new Map<string, ShaderType>()
    const typedBody: TypedFnStmt[] = []
    let sawReturn = false
    for (const stmt of fn.body) {
      if (sawReturn) {
        error('E226', `unreachable statement after 'return' in function '${fn.name.name}'`, stmt.span)
        break
      }
      if (stmt.kind === 'let') {
        if (locals.has(stmt.name.name) || fnParams.has(stmt.name.name)) {
          error('E201', `duplicate local '${stmt.name.name}' in function '${fn.name.name}'`, stmt.name.span)
          continue
        }
        const init = checkExpr(stmt.init, { mode: 'fn', locals, fnParams })
        if (!init) continue
        const declTy = stmt.type ?? init.type
        if (stmt.type && !canAssign(stmt.type, init.type)) {
          error('E227', `cannot assign '${init.type}' to local '${stmt.name.name}' of type '${stmt.type}'`, stmt.init.span)
          continue
        }
        locals.set(stmt.name.name, declTy)
        typedBody.push({ kind: 'let', name: stmt.name.name, type: declTy, init, span: stmt.span })
      } else {
        const val = checkExpr(stmt.value, { mode: 'fn', locals, fnParams })
        if (val) {
          if (!canAssign(fn.returnType, val.type)) {
            error('E227', `function '${fn.name.name}' returns '${fn.returnType}', got '${val.type}'`, stmt.value.span)
          } else {
            typedBody.push({ kind: 'return', value: val, span: stmt.span })
          }
        }
        sawReturn = true
      }
    }
    if (!sawReturn) {
      error('E228', `function '${fn.name.name}' must end with a 'return' statement`, fn.span)
    }
    typedFunctions.push({
      name: fn.name.name,
      params: fn.params.map((p) => ({ name: p.name.name, type: p.type, span: p.span })),
      returnType: fn.returnType,
      body: typedBody,
      ...(fn.span.file && { calls: fn.calls.filter(call => fnMap.has(call.name)) }),
      span: fn.span,
    })
  }

  // ── 3. Check layers and track definite initialization + dependency graph ─

  const layerNames = new Set<string>()
  const typedLayers: TypedLayer[] = []
  const definitelyInitialized = new Set<string>(
    outputs.filter((o) => o.initializedFromInput).map((o) => o.name),
  )

  const checkLayerStmts = (
    stmts: readonly LayerStmtAst[],
    outerLocals: ReadonlyMap<string, ShaderType>,
    readsInputs: Set<string>,
    readsParams: Set<string>,
    readsOutputs: Set<string>,
    writesOutputs: Set<string>,
    writtenHere: Set<string>,
    divergent: boolean,
  ): TypedLayerStmt[] => {
    const locals = new Map(outerLocals)
    const scope: Scope = { mode: 'layer', divergent, locals, initializedOutputs: definitelyInitialized, readsInputs, readsParams, readsOutputs, writtenHere }
    const out: TypedLayerStmt[] = []
    for (const stmt of stmts) {
      if (stmt.kind === 'let') {
        if (locals.has(stmt.name.name)) {
          error('E201', `duplicate local variable '${stmt.name.name}' in the same scope`, stmt.name.span)
          continue
        }
        if (textureMap.has(stmt.name.name) || inputMap.has(stmt.name.name) || paramMap.has(stmt.name.name) || outputMap.has(stmt.name.name)) {
          error('E201', `local '${stmt.name.name}' cannot shadow shader field of the same name`, stmt.name.span)
          continue
        }
        const init = checkExpr(stmt.init, scope)
        if (!init) continue
        const declTy = stmt.type ?? init.type
        if (stmt.type && !canAssign(stmt.type, init.type)) {
          error(
            'E227',
            `cannot assign '${init.type}' to '${stmt.name.name}: ${stmt.type}'`,
            stmt.init.span,
            stmt.type === 'unit' && init.type === 'float' ? 'Wrap the value in saturate(...) to clamp it to [0, 1].' : undefined,
          )
          continue
        }
        locals.set(stmt.name.name, declTy)
        out.push({ kind: 'let', name: stmt.name.name, type: declTy, init, span: stmt.span })
      } else if (stmt.kind === 'assign') {
        const targetName = stmt.target.name
        const targetOut = outputMap.get(targetName)
        if (!targetOut) {
          if (textureMap.has(targetName)) {
            error('E221', `cannot assign to texture '${targetName}'`, stmt.target.span)
          } else if (inputMap.has(targetName)) {
            error('E221', `cannot assign to read-only input '${targetName}'`, stmt.target.span, `Add '${targetName}' to the 'output' block to make it a mutable pass-through channel.`)
          } else if (paramMap.has(targetName)) {
            error('E221', `cannot assign to read-only param '${targetName}'`, stmt.target.span)
          } else if (locals.has(targetName)) {
            error('E221', `cannot reassign immutable local '${targetName}'`, stmt.target.span, 'Introduce a new `let` binding or assign to a declared `output` channel.')
          } else {
            error('E222', `unknown assignment target '${targetName}'`, stmt.target.span, 'Only declared `output` channels can be assigned.')
          }
          continue
        }
        const val = checkExpr(stmt.value, scope)
        if (!val) continue
        if (!canAssign(targetOut.type, val.type)) {
          error(
            'E227',
            `cannot assign '${val.type}' to output '${targetName}' of type '${targetOut.type}'`,
            stmt.value.span,
            targetOut.type === 'unit' && val.type === 'float'
              ? 'Wrap the expression in saturate(...) to guarantee [0, 1].'
              : (targetOut.type === 'color' && isVector(val.type))
                ? "Convert explicitly with color(v.x, v.y, v.z) only if the vector holds linear RGB."
                : undefined,
          )
          continue
        }
        writesOutputs.add(targetName)
        writtenHere.add(targetName)
        out.push({ kind: 'assign', target: targetName, type: targetOut.type, value: val, span: stmt.span })
      } else {
        const cond = checkExpr(stmt.cond, scope)
        if (cond && cond.type !== 'bool') {
          error('E217', `'when' condition must be 'bool', got '${cond.type}'`, stmt.cond.span)
        }
        const inner = checkLayerStmts(stmt.body, locals, readsInputs, readsParams, readsOutputs, writesOutputs,
          new Set(writtenHere), divergent || !cond || !uniform(cond))
        if (cond && cond.type === 'bool') {
          out.push({ kind: 'when', cond, body: inner, span: stmt.span })
        }
      }
    }
    return out
  }

  for (const layer of ast.layers) {
    if (layerNames.has(layer.name.name)) {
      error('E201', `duplicate layer '${layer.name.name}'`, layer.name.span)
      continue
    }
    layerNames.add(layer.name.name)
    const readsInputs = new Set<string>()
    const readsParams = new Set<string>()
    const readsOutputs = new Set<string>()
    const writesOutputs = new Set<string>()
    const topLevelWrites = new Set<string>()

    let typedGuard: TypedExpr | null = null
    if (layer.guard) {
      const g = checkExpr(layer.guard, { mode: 'layer', locals: new Map(), initializedOutputs: definitelyInitialized, readsInputs, readsParams, readsOutputs })
      if (g) {
        if (g.type !== 'bool') {
          error('E217', `layer '${layer.name.name}' guard must be 'bool', got '${g.type}'`, layer.guard.span)
        } else {
          typedGuard = g
        }
      }
    }

    const typedBody = checkLayerStmts(
      layer.body,
      new Map(),
      readsInputs,
      readsParams,
      readsOutputs,
      writesOutputs,
      topLevelWrites,
      typedGuard !== null && !uniform(typedGuard),
    )

    // A skipped write passes through the value at layer entry. A top-level
    // assignment kills that fallback only when the layer itself always runs.
    for (const w of writesOutputs) {
      if (layer.guard || !topLevelWrites.has(w)) readsOutputs.add(w)
      else definitelyInitialized.add(w)
    }

    typedLayers.push({
      name: layer.name.name,
      guard: typedGuard,
      body: typedBody,
      readsInputs: [...readsInputs].sort(),
      readsParams: [...readsParams].sort(),
      readsOutputs: [...readsOutputs].sort(),
      writesOutputs: [...writesOutputs].sort(),
      ...(layer.span.file && { calls: layer.calls.filter(call => fnMap.has(call.name)) }),
      span: layer.span,
    })
  }

  // Verify every non-pass-through output is definitely initialized.
  for (const o of outputs) {
    if (!definitelyInitialized.has(o.name)) {
      error(
        'E220',
        `output '${o.name}' is not initialized from an input and is not unconditionally assigned`,
        o.span,
        `Either declare '${o.name}: ${o.type}' in 'input' as a pass-through channel, or assign '${o.name} = ...' in an unguarded layer.`,
      )
    }
  }

  if (diagnostics.some((d) => d.severity === 'error')) {
    return { ir: null, graph: null, diagnostics }
  }

  const ir: ShaderIr = {
    name: ast.name.name,
    textures: [...textureMap.values()],
    inputs,
    params,
    outputs,
    functions: typedFunctions,
    layers: typedLayers,
    inputLayout: computeStructLayout(inputs),
    paramLayout: computeStructLayout(params),
    outputLayout: computeStructLayout(outputs),
    span: ast.span,
  }

  return { ir, graph: toGraph(ir), diagnostics }
}

/** Projects a typed ShaderIr into a deterministic node/edge graph for future visual and NL editors. */
export function toGraph(ir: ShaderIr): ShaderGraph {
  const nodes: ShaderGraphNode[] = []
  const edges: ShaderGraphEdge[] = []

  for (const inp of ir.inputs) {
    nodes.push({ id: `in:${inp.name}`, kind: 'input', label: inp.name, type: inp.type, span: inp.span })
  }
  for (const texture of ir.textures) {
    nodes.push({ id: `in:${texture.name}`, kind: 'texture', label: texture.name, type: texture.type, texture, span: texture.span })
  }
  for (const p of ir.params) {
    nodes.push({
      id: `param:${p.name}`,
      kind: 'param',
      label: p.name,
      type: p.type,
      defaultValue: p.defaultValue,
      range: p.range ? { min: p.range.min, max: p.range.max } : null,
      span: p.span,
    })
  }

  const addCalls = (to: string, owner: TypedFn | TypedLayer) => {
    for (const call of owner.calls ?? []) {
      edges.push({ from: `fn:${call.name}`, to, channel: call.name, callSite: call.span })
    }
  }
  for (const fn of ir.functions) {
    if (!fn.span.file) continue
    const id = `fn:${fn.name}`
    nodes.push({ id, kind: 'function', label: fn.name, type: fn.returnType, span: fn.span })
    addCalls(id, fn)
  }

  // Track latest producer node per output channel so layers form a true dataflow DAG.
  const latestProducer = new Map<string, string>()
  for (const out of ir.outputs) {
    if (out.initializedFromInput) latestProducer.set(out.name, `in:${out.name}`)
  }

  for (const layer of ir.layers) {
    const id = `layer:${layer.name}`
    addCalls(id, layer)
    nodes.push({ id, kind: 'layer', label: layer.name, guarded: layer.guard !== null, span: layer.span })
    for (const inp of layer.readsInputs) {
      edges.push({ from: `in:${inp}`, to: id, channel: inp })
    }
    for (const p of layer.readsParams) {
      edges.push({ from: `param:${p}`, to: id, channel: p })
    }
    for (const o of layer.readsOutputs) {
      const prod = latestProducer.get(o)
      if (prod) edges.push({ from: prod, to: id, channel: o })
    }
    for (const w of layer.writesOutputs) {
      latestProducer.set(w, id)
    }
  }

  for (const out of ir.outputs) {
    const id = `out:${out.name}`
    nodes.push({ id, kind: 'output', label: out.name, type: out.type, span: out.span })
    const prod = latestProducer.get(out.name)
    if (prod) edges.push({ from: prod, to: id, channel: out.name })
  }

  return { shader: ir.name, nodes, edges }
}
