import { checkShader } from './check.ts'
import { emitWgsl } from './emit-wgsl.ts'
import { tokenize } from './lexer.ts'
import { parse } from './parser.ts'
import type { CompileResult, Diagnostic, ShaderAst, ShaderStage } from './types.ts'

/** Compiles shader language source into a typed IR, dataflow graph, and deterministic WGSL. */
export function compileShader(source: string, stage: ShaderStage = 'fragment'): CompileResult {
  const lexed = tokenize(source)
  if (lexed.diagnostics.some((d) => d.severity === 'error')) {
    return { ok: false, ir: null, wgsl: null, graph: null, diagnostics: lexed.diagnostics }
  }

  const parsed = parse(lexed.tokens)
  const parseDiags = [...lexed.diagnostics, ...parsed.diagnostics]
  if (!parsed.ast || parseDiags.some((d) => d.severity === 'error')) {
    return { ok: false, ir: null, wgsl: null, graph: null, diagnostics: parseDiags }
  }

  return compileAst(parsed.ast, stage, parseDiags)
}

export function compileAst(ast: ShaderAst, stage: ShaderStage, parseDiags: readonly Diagnostic[]): CompileResult {
  const checked = checkShader(ast, stage)
  const allDiags = [...parseDiags, ...checked.diagnostics]
  if (!checked.ir || !checked.graph || allDiags.some((d) => d.severity === 'error')) {
    return { ok: false, ir: null, wgsl: null, graph: null, diagnostics: allDiags }
  }

  const wgsl = emitWgsl(checked.ir)
  return {
    ok: true,
    ir: checked.ir,
    wgsl,
    graph: checked.graph,
    diagnostics: allDiags,
  }
}
