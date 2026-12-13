// One source of truth for text, graph and parameter edits. A revision is also
// the handle for selections made against it, including across undo and forks.
import { compileShader } from './compile.ts'
import { tokenize } from './lexer.ts'
import type { CompileResult, Diagnostic, ShaderIr, Span, TypedLayerStmt } from './types.ts'

export type ShaderRevision = Extract<CompileResult, { ok: true }> & { readonly source: string }

export type ShaderTarget =
  | { readonly kind: 'param'; readonly name: string }
  | { readonly kind: 'layer'; readonly name: string }
  | { readonly kind: 'expression'; readonly layer: string; readonly name: string }
  | { readonly kind: 'guard'; readonly layer: string }

export interface ShaderEdit {
  readonly base: ShaderRevision
  readonly target: ShaderTarget
  readonly replacement: string
}

type Failure = { readonly ok: false; readonly diagnostics: readonly Diagnostic[] }
type EditResult = { readonly ok: true; readonly revision: ShaderRevision } | Failure

export interface ShaderEditor {
  readonly ok: true
  readonly current: ShaderRevision
  apply(edit: ShaderEdit): EditResult
  undo(base: ShaderRevision): EditResult
}

function reject(code: string, message: string, span: Span): Failure {
  return { ok: false, diagnostics: [{ severity: 'error', code, message, span }] }
}

function resolve(ir: ShaderIr, target: ShaderTarget): Span | Failure {
  if (target.kind === 'param') {
    return ir.params.find(p => p.name === target.name)?.defaultExpr.span
      ?? reject('E301', `No parameter named '${target.name}'.`, ir.span)
  }
  const name = target.kind === 'layer' ? target.name : target.layer
  const layer = ir.layers.find(l => l.name === name)
  if (!layer) return reject('E301', `No layer named '${name}'.`, ir.span)
  if (target.kind === 'layer') return layer.span
  if (target.kind === 'guard') {
    return layer.guard?.span ?? reject('E301', `Layer '${name}' has no guard.`, layer.span)
  }
  const expression = target.name
  const matches: Span[] = []
  function visit(body: readonly TypedLayerStmt[]) {
    for (const stmt of body) {
      if (stmt.kind === 'when') visit(stmt.body)
      else if (stmt.kind === 'let') {
        if (stmt.name === expression) matches.push(stmt.init.span)
      } else if (stmt.target === expression) matches.push(stmt.value.span)
    }
  }
  visit(layer.body)
  if (matches.length > 1) return reject('E302', `Multiple expressions named '${target.name}' in '${name}'. Edit the layer instead.`, matches[1])
  return matches[0] ?? reject('E301', `No expression named '${target.name}' in '${name}'.`, layer.span)
}

// Keep comments even inside a whole-layer replacement. Use the language lexer
// so comment delimiters inside another comment don't count twice.
function commentsIn(text: string): string[] {
  const comments: string[] = []
  tokenize(text.replaceAll('\r\n', '\n'), comments)
  return comments
}

// Diagnostics about the replacement select the original target. Errors at
// later uses (e.g. a changed inferred type) still point at those uses.
function originalSpan(source: string, target: Span, length: number, span: Span): Span {
  if (span.end.offset <= target.start.offset) return span
  const after = target.start.offset + length
  if (span.start.offset < after) return target
  function position(offset: number) {
    const original = offset - after + target.end.offset
    const prefix = source.slice(0, original)
    return { offset: original, line: prefix.split('\n').length, col: original - prefix.lastIndexOf('\n') }
  }
  return { start: position(span.start.offset), end: position(span.end.offset) }
}

/** Lock named source regions for the session. Each edit replaces one complete
 * expression or one same-named layer, without rewriting its surroundings. */
export function openShaderEditor(source: string, protectedTargets: readonly ShaderTarget[] = []): ShaderEditor | Failure {
  const compiled = compileShader(source)
  if (!compiled.ok) return compiled
  const locks = protectedTargets.map(target => ({ ...target }))
  for (const target of locks) {
    const span = resolve(compiled.ir, target)
    if ('ok' in span) return span
  }
  let current: ShaderRevision = { ...compiled, source }
  const history: ShaderRevision[] = []
  const stale = () => reject('E300', 'The shader has changed. Select the target again.', current.ir.span)

  return {
    ok: true,
    get current() { return current },
    apply({ base, target, replacement }) {
      if (base !== current) return stale()
      const span = resolve(base.ir, target)
      if ('ok' in span) return span
      const start = span.start.offset
      const end = span.end.offset
      for (const lock of locks) {
        const region = resolve(base.ir, lock)
        if ('ok' in region) return region
        if (start < region.end.offset && region.start.offset < end) {
          return reject('E303', 'This edit overlaps a protected region.', region)
        }
      }

      const source = base.source.slice(0, start) + replacement + base.source.slice(end)
      const result = compileShader(source)
      if (!result.ok) {
        return { ok: false, diagnostics: result.diagnostics.map(d => ({
          ...d, span: originalSpan(base.source, span, replacement.length, d.span),
        })) }
      }
      // Compilation alone would accept extra assignments or a line comment
      // hiding a neighbour. The new node must consume exactly the splice.
      const next = resolve(result.ir, target)
      if ('ok' in next || next.start.offset !== start || next.end.offset !== start + replacement.length) {
        return reject('E304', 'Replace only the selected expression or named layer.', span)
      }
      const comments = commentsIn(replacement)
      let index = 0
      for (const comment of commentsIn(base.source.slice(start, end))) {
        index = comments.indexOf(comment, index)
        if (index < 0) return reject('E305', 'Keep the original comments in this edit.', span)
        index++
      }
      history.push(base)
      current = { ...result, source }
      return { ok: true, revision: current }
    },
    undo(base) {
      if (base !== current) return stale()
      const previous = history.pop()
      if (!previous) return reject('E306', 'There is no shader edit to undo.', current.ir.span)
      current = previous
      return { ok: true, revision: current }
    },
  }
}
