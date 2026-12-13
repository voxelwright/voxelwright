// Public entrypoint for Voxelwright's bespoke shader language compiler (#1527).

import { checkShader, computeStructLayout, toGraph } from './check.ts'
import { emitComputeHarness, emitWgsl, formatWgslFloat, packInputs, packParams, unpackOutputs } from './emit-wgsl.ts'
import { tokenize } from './lexer.ts'
import { parse } from './parser.ts'
import type { CompileResult, Diagnostic } from './types.ts'

export * from './types.ts'
export { computeStructLayout, toGraph, emitWgsl, emitComputeHarness, formatWgslFloat, packParams, packInputs, unpackOutputs }

/** Compiles shader language source into a typed IR, dataflow graph, and deterministic WGSL. */
export function compileShader(source: string): CompileResult {
  const lexed = tokenize(source)
  if (lexed.diagnostics.some((d) => d.severity === 'error')) {
    return { ok: false, ir: null, wgsl: null, graph: null, diagnostics: lexed.diagnostics }
  }

  const parsed = parse(lexed.tokens)
  const parseDiags = [...lexed.diagnostics, ...parsed.diagnostics]
  if (!parsed.ast || parseDiags.some((d) => d.severity === 'error')) {
    return { ok: false, ir: null, wgsl: null, graph: null, diagnostics: parseDiags }
  }

  const checked = checkShader(parsed.ast)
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

/** Formats a diagnostic with file-like line:col location, source line, caret underline, and optional hint. */
export function formatDiagnostic(source: string, diag: Diagnostic, label = '<shader>'): string {
  const lines = source.split('\n')
  const lineIdx = Math.max(0, Math.min(lines.length - 1, diag.span.start.line - 1))
  const lineText = lines[lineIdx] ?? ''
  const col = Math.max(1, diag.span.start.col)
  const endCol = diag.span.end.line === diag.span.start.line
    ? Math.max(col + 1, diag.span.end.col)
    : Math.max(col + 1, lineText.length + 1)
  const caretLen = Math.max(1, endCol - col)
  const gutter = String(diag.span.start.line)
  const pad = ' '.repeat(gutter.length)

  const parts = [
    `${diag.severity}[${diag.code}] ${label}:${diag.span.start.line}:${diag.span.start.col}: ${diag.message}`,
    `${pad} |`,
    `${gutter} | ${lineText}`,
    `${pad} | ${' '.repeat(col - 1)}${'^'.repeat(caretLen)}`,
  ]
  if (diag.hint) {
    parts.push(`${pad} = hint: ${diag.hint}`)
  }
  return parts.join('\n')
}
