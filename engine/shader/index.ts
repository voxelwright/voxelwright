// Public entrypoint for Voxelwright's bespoke shader language compiler (#1527).

import { computeStructLayout, toGraph } from './check.ts'
import { emitComputeHarness, emitWgsl, formatWgslFloat, packInputs, packParams, unpackOutputs } from './emit-wgsl.ts'
import type { Diagnostic } from './types.ts'

export * from './types.ts'
export { compileShader } from './compile.ts'
export * from './bundle.ts'
export * from './edit.ts'
export * from './textures.ts'
export { computeStructLayout, toGraph, emitWgsl, emitComputeHarness, formatWgslFloat, packParams, packInputs, unpackOutputs }

/** Formats a diagnostic with file-like line:col location, source line, caret underline, and optional hint. */
export function formatDiagnostic(
  sources: string | ReadonlyMap<string, string>, diag: Diagnostic, label = diag.span.file ?? '<shader>',
): string {
  const source = typeof sources === 'string' ? sources : sources.get(diag.span.file ?? '') ?? ''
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
