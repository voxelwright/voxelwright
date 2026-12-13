// Recursive-descent parser for Voxelwright's shader language (#1527).
// Recovers at block/statement boundaries and reports source-spanned diagnostics.

import { spans, type Token, type TokenKind } from './lexer.ts'
import {
  SHADER_TYPES,
  type BinaryOp,
  type Diagnostic,
  type ExprAst,
  type FnDeclAst,
  type FnParamAst,
  type FnStmtAst,
  type FunctionImport,
  type IdentNode,
  type InputFieldAst,
  type LayerDeclAst,
  type LayerStmtAst,
  type OutputFieldAst,
  type ParamFieldAst,
  type RangeBound,
  type ShaderAst,
  type ShaderType,
  type Span,
  type TextureAst,
} from './types.ts'

export interface ParseResult {
  readonly ast: ShaderAst | null
  readonly diagnostics: readonly Diagnostic[]
}

const TYPE_SET = new Set<string>(SHADER_TYPES)

const WGSL_TYPE_HINTS: Record<string, string> = {
  f32: "Use 'float' for unbounded scalars or 'unit' for normalized [0, 1] scalars.",
  f16: "Use 'float' for unbounded scalars or 'unit' for normalized [0, 1] scalars.",
  vec2f: "Use 'vec2' instead of raw WGSL 'vec2f'.",
  vec3f: "Use 'color' for linear RGB values or 'vec3' for geometric 3D vectors.",
  vec4f: "Use 'vec4' instead of raw WGSL 'vec4f'.",
  u32: "Use 'float' or 'unit'; integer storage types are not exposed directly in surface shaders.",
  i32: "Use 'float' or 'unit'; integer storage types are not exposed directly in surface shaders.",
}

const RAW_WGSL_TOP_LEVEL = new Set(['struct', 'var', 'const', 'override', 'alias', 'enable'])

export function parse(tokens: readonly Token[], module = false): ParseResult {
  const file = tokens[0].span.file
  const spanOf = spans(file)
  const calls: IdentNode[] = []
  const diagnostics: Diagnostic[] = []
  let idx = 0

  const peek = (ahead = 0): Token => tokens[Math.min(idx + ahead, tokens.length - 1)]!
  const prev = (): Token => tokens[Math.max(0, idx - 1)]!
  const atEof = (): boolean => peek().kind === 'eof'

  const advance = (): Token => {
    const t = peek()
    if (idx < tokens.length - 1) idx++
    return t
  }

  const check = (kind: TokenKind, text?: string): boolean => {
    const t = peek()
    return t.kind === kind && (text === undefined || t.text === text)
  }

  const match = (kind: TokenKind, text?: string): Token | null => {
    if (check(kind, text)) return advance()
    return null
  }

  const error = (code: string, message: string, span: Span, hint?: string): void => {
    diagnostics.push({ severity: 'error', code, message, span, ...(hint ? { hint } : {}) })
  }

  const expect = (kind: TokenKind, what: string, text?: string): Token | null => {
    const t = match(kind, text)
    if (t) return t
    const cur = peek()
    error(
      'E101',
      `expected ${what}, found ${cur.kind === 'eof' ? 'end of file' : `'${cur.text}'`}`,
      cur.span,
    )
    return null
  }

  const expectIdent = (what: string): IdentNode | null => {
    const t = peek()
    if (t.kind === 'ident') {
      advance()
      return { name: t.text, span: t.span }
    }
    error(
      'E102',
      `expected ${what} name, found ${t.kind === 'eof' ? 'end of file' : `'${t.text}'`}`,
      t.span,
      t.kind === 'keyword' ? `'${t.text}' is a reserved language keyword; pick another identifier.` : undefined,
    )
    return null
  }

  const parseType = (): { readonly type: ShaderType; readonly span: Span } | null => {
    const t = peek()
    if ((t.kind === 'ident' || t.kind === 'keyword') && TYPE_SET.has(t.text)) {
      advance()
      return { type: t.text as ShaderType, span: t.span }
    }
    if (t.kind === 'ident' && t.text in WGSL_TYPE_HINTS) {
      advance()
      error('E103', `unknown type '${t.text}'`, t.span, WGSL_TYPE_HINTS[t.text])
      return null
    }
    error(
      'E103',
      `expected a type (${SHADER_TYPES.join(', ')}), found ${t.kind === 'eof' ? 'end of file' : `'${t.text}'`}`,
      t.span,
    )
    if (!atEof() && t.kind !== 'rbrace' && t.kind !== 'rparen' && t.kind !== 'eq') advance()
    return null
  }

  const skipOptionalSep = (): void => {
    while (match('semicolon') || match('comma')) { /* optional */ }
  }

  const syncTo = (stopKinds: readonly TokenKind[], stopKeywords: readonly string[] = []): void => {
    while (!atEof()) {
      const t = peek()
      if (stopKinds.includes(t.kind)) return
      if (t.kind === 'keyword' && stopKeywords.includes(t.text)) return
      advance()
    }
  }

  // ── Expressions (precedence climbing) ────────────────────────────────────

  const parseExpr = (): ExprAst | null => parseIfExpr()

  const parseIfExpr = (): ExprAst | null => {
    const ifTok = match('keyword', 'if')
    if (!ifTok) return parseOr()
    const cond = parseOr()
    if (!cond) return null
    if (!expect('keyword', `'then' after 'if' condition`, 'then')) return null
    const thenExpr = parseExpr()
    if (!thenExpr) return null
    if (!expect('keyword', `'else' branch for 'if' expression`, 'else')) return null
    const elseExpr = parseExpr()
    if (!elseExpr) return null
    return { kind: 'if_expr', cond, thenExpr, elseExpr, span: spanOf(ifTok.span.start, elseExpr.span.end) }
  }

  const parseBinary = (
    next: () => ExprAst | null,
    ops: ReadonlyMap<TokenKind, BinaryOp>,
  ): ExprAst | null => {
    let left = next()
    if (!left) return null
    while (true) {
      const op = ops.get(peek().kind)
      if (!op) break
      advance()
      const right = next()
      if (!right) return null
      left = { kind: 'binary', op, left, right, span: spanOf(left.span.start, right.span.end) }
    }
    return left
  }

  const OR_OPS = new Map<TokenKind, BinaryOp>([['pipepipe', '||']])
  const AND_OPS = new Map<TokenKind, BinaryOp>([['ampamp', '&&']])
  const EQ_OPS = new Map<TokenKind, BinaryOp>([['eqeq', '=='], ['bangeq', '!=']])
  const CMP_OPS = new Map<TokenKind, BinaryOp>([['lt', '<'], ['lteq', '<='], ['gt', '>'], ['gteq', '>=']])
  const ADD_OPS = new Map<TokenKind, BinaryOp>([['plus', '+'], ['minus', '-']])
  const MUL_OPS = new Map<TokenKind, BinaryOp>([['star', '*'], ['slash', '/']])

  const parseOr = (): ExprAst | null => parseBinary(parseAnd, OR_OPS)
  const parseAnd = (): ExprAst | null => parseBinary(parseEq, AND_OPS)
  const parseEq = (): ExprAst | null => parseBinary(parseCmp, EQ_OPS)
  const parseCmp = (): ExprAst | null => parseBinary(parseAdd, CMP_OPS)
  const parseAdd = (): ExprAst | null => parseBinary(parseMul, ADD_OPS)
  const parseMul = (): ExprAst | null => parseBinary(parseUnary, MUL_OPS)

  const parseUnary = (): ExprAst | null => {
    const t = peek()
    if (t.kind === 'minus' || t.kind === 'bang') {
      advance()
      const operand = parseUnary()
      if (!operand) return null
      return {
        kind: 'unary',
        op: t.kind === 'minus' ? '-' : '!',
        operand,
        span: spanOf(t.span.start, operand.span.end),
      }
    }
    return parsePostfix()
  }

  const parsePostfix = (): ExprAst | null => {
    let expr = parsePrimary()
    if (!expr) return null
    while (match('dot')) {
      const field = expectIdent('member field')
      if (!field) return null
      expr = { kind: 'member', object: expr, field, span: spanOf(expr.span.start, field.span.end) }
    }
    return expr
  }

  const parsePrimary = (): ExprAst | null => {
    const t = peek()
    if (t.kind === 'number') {
      advance()
      const value = Number(t.text)
      if (!Number.isFinite(value) || Math.abs(value) > 3.4028234e38) {
        error('E104', `numeric literal '${t.text}' overflows f32 range`, t.span, 'Keep numeric literals within finite IEEE-754 float32 bounds (<= 3.4e38).')
        return null
      }
      return { kind: 'number', value, raw: t.text, span: t.span }
    }
    if (t.kind === 'keyword' && (t.text === 'true' || t.text === 'false')) {
      advance()
      return { kind: 'bool', value: t.text === 'true', span: t.span }
    }
    if (t.kind === 'ident') {
      advance()
      if (match('lparen')) {
        const callee = { name: t.text, span: t.span }
        calls.push(callee)
        const args: ExprAst[] = []
        if (!check('rparen')) {
          while (true) {
            const arg = parseExpr()
            if (!arg) {
              syncTo(['rparen', 'rbrace', 'semicolon'])
              break
            }
            args.push(arg)
            if (!match('comma')) break
            if (check('rparen')) break
          }
        }
        const rp = expect('rparen', `')' after call arguments to '${t.text}'`)
        return {
          kind: 'call',
          callee,
          args,
          span: spanOf(t.span.start, (rp ?? prev()).span.end),
        }
      }
      return { kind: 'ident', name: t.text, span: t.span }
    }
    if (t.kind === 'lparen') {
      advance()
      const inner = parseExpr()
      if (!inner) return null
      const close = expect('rparen', `')' to close parenthesized expression`)
      return close ? { ...inner, span: spanOf(t.span.start, close.span.end) } : inner
    }
    error(
      'E105',
      `expected expression, found ${t.kind === 'eof' ? 'end of file' : `'${t.text}'`}`,
      t.span,
    )
    return null
  }

  const parseSignedNumber = (): { readonly value: number; readonly span: Span } | null => {
    const neg = match('minus')
    const num = match('number')
    if (!num) {
      error('E106', `expected number in range bound, found '${peek().text || 'end of file'}'`, peek().span)
      return null
    }
    const v = Number(num.text) * (neg ? -1 : 1)
    return { value: v, span: spanOf((neg ?? num).span.start, num.span.end) }
  }

  // ── Block parsers ────────────────────────────────────────────────────────

  const parseInputBlock = (out: InputFieldAst[]): IdentNode | null => {
    let groupName: IdentNode | null = null
    if (check('ident')) {
      groupName = expectIdent('input group')
    }
    if (!expect('lbrace', `'{' to start input block`)) return groupName
    while (!atEof() && !check('rbrace')) {
      const name = expectIdent('input field')
      if (!name) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      if (!expect('colon', `':' after input '${name.name}'`)) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      const ty = parseType()
      if (!ty) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      out.push({ name, type: ty.type, typeSpan: ty.span, span: spanOf(name.span.start, ty.span.end) })
      skipOptionalSep()
    }
    expect('rbrace', `'}' to close input block`)
    return groupName
  }

  const parseParamBlock = (out: ParamFieldAst[]): void => {
    if (!expect('lbrace', `'{' to start param block`)) return
    while (!atEof() && !check('rbrace')) {
      const name = expectIdent('param')
      if (!name) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      if (!expect('colon', `':' after param '${name.name}'`)) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      const ty = parseType()
      if (!ty) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }

      let range: RangeBound | null = null
      const inTok = match('keyword', 'in')
      if (inTok) {
        const lo = parseSignedNumber()
        const dots = expect('dotdot', `'..' between range bounds`)
        const hi = parseSignedNumber()
        if (lo && dots && hi) {
          range = { min: lo.value, max: hi.value, span: spanOf(inTok.span.start, hi.span.end) }
        }
      }

      if (!expect('eq', `'=' and a default value for param '${name.name}'`)) {
        syncTo(['rbrace', 'semicolon'])
        skipOptionalSep()
        continue
      }
      const defaultExpr = parseExpr()
      if (!defaultExpr) {
        syncTo(['rbrace', 'semicolon'])
        skipOptionalSep()
        continue
      }
      out.push({
        name,
        type: ty.type,
        typeSpan: ty.span,
        range,
        defaultExpr,
        span: spanOf(name.span.start, defaultExpr.span.end),
      })
      skipOptionalSep()
    }
    expect('rbrace', `'}' to close param block`)
  }

  const parseOutputBlock = (out: OutputFieldAst[]): void => {
    if (!expect('lbrace', `'{' to start output block`)) return
    while (!atEof() && !check('rbrace')) {
      const name = expectIdent('output field')
      if (!name) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      if (!expect('colon', `':' after output '${name.name}'`)) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      const ty = parseType()
      if (!ty) { syncTo(['rbrace', 'semicolon']); skipOptionalSep(); continue }
      out.push({ name, type: ty.type, typeSpan: ty.span, span: spanOf(name.span.start, ty.span.end) })
      skipOptionalSep()
    }
    expect('rbrace', `'}' to close output block`)
  }

  const parseFnDecl = (kwTok: Token): FnDeclAst | null => {
    const firstCall = calls.length
    const name = expectIdent('function')
    if (!name) return null
    if (!expect('lparen', `'(' after function name '${name.name}'`)) return null
    const params: FnParamAst[] = []
    if (!check('rparen')) {
      while (true) {
        const pName = expectIdent('parameter')
        if (!pName) { syncTo(['rparen', 'rbrace']); break }
        if (!expect('colon', `':' after parameter '${pName.name}'`)) { syncTo(['rparen', 'rbrace']); break }
        const pTy = parseType()
        if (!pTy) { syncTo(['rparen', 'rbrace']); break }
        params.push({ name: pName, type: pTy.type, typeSpan: pTy.span, span: spanOf(pName.span.start, pTy.span.end) })
        if (!match('comma')) break
        if (check('rparen')) break
      }
    }
    expect('rparen', `')' after parameter list of '${name.name}'`)
    if (!expect('arrow', `'->' return type for function '${name.name}'`)) return null
    const retTy = parseType()
    if (!retTy) return null
    if (!expect('lbrace', `'{' to start body of function '${name.name}'`)) return null
    const body: FnStmtAst[] = []
    while (!atEof() && !check('rbrace')) {
      const letTok = match('keyword', 'let')
      if (letTok) {
        const vName = expectIdent('local variable')
        if (!vName) { syncTo(['rbrace', 'semicolon'], ['let', 'return']); skipOptionalSep(); continue }
        let vTy: { readonly type: ShaderType; readonly span: Span } | null = null
        if (match('colon')) vTy = parseType()
        if (!expect('eq', `'=' after 'let ${vName.name}'`)) { syncTo(['rbrace', 'semicolon'], ['let', 'return']); skipOptionalSep(); continue }
        const init = parseExpr()
        if (init) {
          body.push({
            kind: 'let',
            name: vName,
            type: vTy ? vTy.type : null,
            typeSpan: vTy ? vTy.span : null,
            init,
            span: spanOf(letTok.span.start, init.span.end),
          })
        }
        skipOptionalSep()
        continue
      }
      const retTok = match('keyword', 'return')
      if (retTok) {
        const val = parseExpr()
        if (val) {
          body.push({ kind: 'return', value: val, span: spanOf(retTok.span.start, val.span.end) })
        }
        skipOptionalSep()
        continue
      }
      error(
        'E107',
        `unexpected token '${peek().text}' inside pure function '${name.name}'`,
        peek().span,
        "Pure functions support only 'let' bindings and a final 'return' statement.",
      )
      advance()
      syncTo(['rbrace', 'semicolon'], ['let', 'return'])
      skipOptionalSep()
    }
    const rb = expect('rbrace', `'}' to close function '${name.name}'`)
    return {
      calls: calls.slice(firstCall),
      name,
      params,
      returnType: retTy.type,
      returnTypeSpan: retTy.span,
      body,
      span: spanOf(kwTok.span.start, (rb ?? prev()).span.end),
    }
  }

  const parseLayerStmts = (): LayerStmtAst[] => {
    const stmts: LayerStmtAst[] = []
    while (!atEof() && !check('rbrace')) {
      const letTok = match('keyword', 'let')
      if (letTok) {
        const vName = expectIdent('local variable')
        if (!vName) { syncTo(['rbrace', 'semicolon'], ['let', 'when']); skipOptionalSep(); continue }
        let vTy: { readonly type: ShaderType; readonly span: Span } | null = null
        if (match('colon')) vTy = parseType()
        if (!expect('eq', `'=' after 'let ${vName.name}'`)) { syncTo(['rbrace', 'semicolon'], ['let', 'when']); skipOptionalSep(); continue }
        const init = parseExpr()
        if (init) {
          stmts.push({
            kind: 'let',
            name: vName,
            type: vTy ? vTy.type : null,
            typeSpan: vTy ? vTy.span : null,
            init,
            span: spanOf(letTok.span.start, init.span.end),
          })
        }
        skipOptionalSep()
        continue
      }
      const whenTok = match('keyword', 'when')
      if (whenTok) {
        const cond = parseExpr()
        if (!cond) { syncTo(['lbrace', 'rbrace']); continue }
        if (!expect('lbrace', `'{' to start 'when' block`)) { syncTo(['rbrace']); continue }
        const inner = parseLayerStmts()
        const rb = expect('rbrace', `'}' to close 'when' block`)
        stmts.push({ kind: 'when', cond, body: inner, span: spanOf(whenTok.span.start, (rb ?? prev()).span.end) })
        skipOptionalSep()
        continue
      }
      if (check('ident')) {
        const target = expectIdent('assignment target')!
        if (!expect('eq', `'=' to assign to '${target.name}'`)) {
          syncTo(['rbrace', 'semicolon'], ['let', 'when'])
          skipOptionalSep()
          continue
        }
        const value = parseExpr()
        if (value) {
          stmts.push({ kind: 'assign', target, value, span: spanOf(target.span.start, value.span.end) })
        }
        skipOptionalSep()
        continue
      }
      error(
        'E108',
        `unexpected token '${peek().text}' inside layer`,
        peek().span,
        "Layers allow 'let' bindings, 'when' guard blocks, and output assignments ('channel = expr').",
      )
      advance()
      syncTo(['rbrace', 'semicolon'], ['let', 'when'])
      skipOptionalSep()
    }
    return stmts
  }

  const parseLayerDecl = (kwTok: Token): LayerDeclAst | null => {
    const firstCall = calls.length
    const name = expectIdent('layer')
    if (!name) return null
    let guard: ExprAst | null = null
    if (match('keyword', 'when')) {
      guard = parseExpr()
    }
    if (!expect('lbrace', `'{' to start layer '${name.name}'`)) return null
    const body = parseLayerStmts()
    const rb = expect('rbrace', `'}' to close layer '${name.name}'`)
    return {
      calls: calls.slice(firstCall),
      name,
      guard,
      body,
      span: spanOf(kwTok.span.start, (rb ?? prev()).span.end),
    }
  }

  // ── Top-level shader block ───────────────────────────────────────────────

  if (atEof()) {
    error('E100', 'empty shader source', peek().span, 'Start with `shader <name> { ... }`.')
    return { ast: null, diagnostics }
  }

  const first = peek()
  if (first.kind === 'ident' && RAW_WGSL_TOP_LEVEL.has(first.text)) {
    error(
      'E109',
      `raw WGSL declaration '${first.text}' is not accepted as shader language input`,
      first.span,
      'Write a `shader <name> { input { ... } param { ... } output { ... } layer <name> { ... } }` program instead.',
    )
    return { ast: null, diagnostics }
  }

  const kind = module ? 'module' : 'shader'
  const shaderTok = expect(module ? 'ident' : 'keyword', `'${kind}' declaration`, kind)
  if (!shaderTok) return { ast: null, diagnostics }

  const name = expectIdent(kind)
  if (!name) return { ast: null, diagnostics }

  if (!expect('lbrace', `'{' to open ${kind} '${name.name}'`)) return { ast: null, diagnostics }

  let inputGroupName: IdentNode | null = null
  const imports: FunctionImport[] = []
  const inputs: InputFieldAst[] = []
  const textures: TextureAst[] = []
  const params: ParamFieldAst[] = []
  const outputs: OutputFieldAst[] = []
  const functions: FnDeclAst[] = []
  const layers: LayerDeclAst[] = []

  while (!atEof() && !check('rbrace')) {
    const t = peek()
    if (match('ident', 'import')) {
      if (!file) error('E113', 'imports require a declared shader bundle', t.span)
      const imported = expectIdent('imported function')
      if (!imported || !expect('ident', "'from'", 'from')) break
      const path = expect('path', 'a double-quoted relative module path')
      if (!path) break
      skipOptionalSep()
      imports.push({ name: imported, path: path.text, pathSpan: path.span, span: spanOf(t.span.start, prev().span.end) })
      continue
    }
    if (module && !check('keyword', 'fn')) {
      error('E114', 'modules allow only imports and pure functions', t.span)
      return { ast: null, diagnostics }
    }
    if (match('ident', 'texture')) {
      const field = expectIdent('texture')
      if (!field || !expect('colon', "':' after texture name")) break
      const type = expectIdent('texture result type')
      const filter = expectIdent('texture filter')
      if (!type || !filter) break
      if (type.name !== 'color' && type.name !== 'unit') {
        error('E112', "texture type must be 'color' (sRGB) or 'unit' (linear mask)", type.span)
      } else if (filter.name !== 'nearest' && filter.name !== 'linear') {
        error('E112', "texture filter must be 'nearest' or 'linear'", filter.span)
      } else {
        textures.push({ name: field, type: type.name, filter: filter.name, span: spanOf(t.span.start, filter.span.end) })
      }
      skipOptionalSep()
      continue
    }
    if (t.kind === 'keyword' && t.text === 'input') {
      advance()
      const grp = parseInputBlock(inputs)
      if (grp && !inputGroupName) inputGroupName = grp
      continue
    }
    if (t.kind === 'keyword' && t.text === 'param') {
      advance()
      parseParamBlock(params)
      continue
    }
    if (t.kind === 'keyword' && t.text === 'output') {
      advance()
      parseOutputBlock(outputs)
      continue
    }
    if (t.kind === 'keyword' && t.text === 'fn') {
      const kw = advance()
      const fn = parseFnDecl(kw)
      if (fn) functions.push(fn)
      continue
    }
    if (t.kind === 'keyword' && t.text === 'layer') {
      const kw = advance()
      const layer = parseLayerDecl(kw)
      if (layer) layers.push(layer)
      continue
    }
    if (t.kind === 'ident' && RAW_WGSL_TOP_LEVEL.has(t.text)) {
      error(
        'E109',
        `raw WGSL declaration '${t.text}' is not allowed inside a shader`,
        t.span,
        "Use 'input', 'texture', 'param', 'output', 'fn', or 'layer' blocks.",
      )
      advance()
      syncTo(['rbrace'], ['input', 'param', 'output', 'fn', 'layer'])
      continue
    }
    error(
      'E110',
      `unexpected token '${t.text}' at shader top level`,
      t.span,
      "Expected 'input', 'texture', 'param', 'output', 'fn', or 'layer'.",
    )
    advance()
    syncTo(['rbrace'], ['input', 'param', 'output', 'fn', 'layer'])
  }

  const endTok = expect('rbrace', `'}' to close ${kind} '${name.name}'`)
  if (!atEof()) {
    error('E111', `unexpected trailing token '${peek().text}' after ${kind} '${name.name}'`, peek().span)
  }

  return {
    ast: {
      name,
      imports,
      inputGroupName,
      textures,
      inputs,
      params,
      outputs,
      functions,
      layers,
      span: spanOf(shaderTok.span.start, (endTok ?? prev()).span.end),
    },
    diagnostics,
  }
}
