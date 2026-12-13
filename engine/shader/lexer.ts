// Lexer for Voxelwright's shader language (#1527).
// Produces deterministic tokens with exact line/column/offset source spans.

import type { Diagnostic, SourcePos, Span } from './types.ts'

export type TokenKind =
  | 'ident'
  | 'path'
  | 'number'
  | 'keyword'
  | 'lparen' | 'rparen'
  | 'lbrace' | 'rbrace'
  | 'comma' | 'colon' | 'dot' | 'dotdot' | 'arrow' | 'semicolon'
  | 'plus' | 'minus' | 'star' | 'slash' | 'bang'
  | 'eq' | 'eqeq' | 'bangeq' | 'lt' | 'lteq' | 'gt' | 'gteq'
  | 'ampamp' | 'pipepipe'
  | 'eof'

export interface Token {
  readonly kind: TokenKind
  readonly text: string
  readonly span: Span
}

export const KEYWORDS = new Set([
  'shader',
  'input',
  'param',
  'output',
  'layer',
  'when',
  'fn',
  'let',
  'return',
  'if',
  'then',
  'else',
  'in',
  'true',
  'false',
])

export interface LexResult {
  readonly tokens: readonly Token[]
  readonly diagnostics: readonly Diagnostic[]
}

const isIdentStart = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 // A-Z a-z _

const isIdentPart = (c: number): boolean =>
  isIdentStart(c) || (c >= 48 && c <= 57) // + 0-9

const isDigit = (c: number): boolean => c >= 48 && c <= 57

export function spans(file?: string) {
  return (start: SourcePos, end: SourcePos): Span => file === undefined ? { start, end } : { file, start, end }
}

export function tokenize(source: string, comments?: string[], file?: string): LexResult {
  const spanOf = spans(file)
  const tokens: Token[] = []
  const diagnostics: Diagnostic[] = []
  const len = source.length
  let offset = 0
  let line = 1
  let col = 1

  const pos = (): SourcePos => ({ offset, line, col })

  const advance = (): string => {
    const ch = source[offset] ?? ''
    offset++
    if (ch === '\n') {
      line++
      col = 1
    } else {
      col++
    }
    return ch
  }

  const peek = (ahead = 0): string => source[offset + ahead] ?? ''

  while (offset < len) {
    const ch = peek()
    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance()
      continue
    }
    // Line comment
    if (ch === '/' && peek(1) === '/') {
      const start = offset
      while (offset < len && peek() !== '\n') advance()
      comments?.push(source.slice(start, offset))
      continue
    }
    // Block comment
    if (ch === '/' && peek(1) === '*') {
      const start = pos()
      advance(); advance()
      let closed = false
      while (offset < len) {
        if (peek() === '*' && peek(1) === '/') {
          advance(); advance()
          closed = true
          break
        }
        advance()
      }
      comments?.push(source.slice(start.offset, offset))
      if (!closed) {
        diagnostics.push({
          severity: 'error',
          code: 'E001',
          message: 'unterminated block comment',
          span: spanOf(start, pos()),
          hint: 'Close the comment with `*/`.',
        })
      }
      continue
    }

    const start = pos()
    const code = ch.charCodeAt(0)

    if (ch === '"') {
      advance()
      while (offset < len && !['"', '\r', '\n'].includes(peek())) advance()
      const text = source.slice(start.offset + 1, offset)
      if (peek() !== '"') {
        diagnostics.push({ severity: 'error', code: 'E007', message: 'unterminated module path', span: spanOf(start, pos()) })
      } else {
        advance()
        tokens.push({ kind: 'path', text, span: spanOf(start, pos()) })
      }
      continue
    }

    // Identifier or keyword
    if (isIdentStart(code)) {
      let text = ''
      while (offset < len && isIdentPart(source.charCodeAt(offset))) {
        text += advance()
      }
      if (text.startsWith('__')) {
        diagnostics.push({
          severity: 'error',
          code: 'E006',
          message: `identifier '${text}' cannot start with '__' (reserved by WGSL)`,
          span: spanOf(start, pos()),
          hint: 'Rename the identifier without a leading double underscore.',
        })
        continue
      }
      const kind: TokenKind = KEYWORDS.has(text) ? 'keyword' : 'ident'
      tokens.push({ kind, text, span: spanOf(start, pos()) })
      continue
    }

    // Numeric literal (decimal float or integer, optional exponent; does not swallow `..` range operator)
    if (isDigit(code)) {
      let text = ''
      while (offset < len && isDigit(source.charCodeAt(offset))) {
        text += advance()
      }
      if (peek() === '.' && peek(1) !== '.' && isDigit(peek(1).charCodeAt(0))) {
        text += advance()
        while (offset < len && isDigit(source.charCodeAt(offset))) {
          text += advance()
        }
      }
      if (peek() === 'e' || peek() === 'E') {
        const expStart = pos()
        text += advance()
        if (peek() === '+' || peek() === '-') text += advance()
        if (!isDigit(peek().charCodeAt(0))) {
          diagnostics.push({
            severity: 'error',
            code: 'E002',
            message: `malformed exponent in numeric literal '${text}'`,
            span: spanOf(expStart, pos()),
            hint: 'Provide digits after `e`, e.g. `1e-3`.',
          })
          continue
        }
        while (offset < len && isDigit(source.charCodeAt(offset))) {
          text += advance()
        }
      }
      // Reject WGSL-style numeric suffixes like `1.0f` or `0u` explicitly with a helpful hint.
      if (offset < len && isIdentStart(source.charCodeAt(offset))) {
        let suffix = ''
        while (offset < len && isIdentPart(source.charCodeAt(offset))) {
          suffix += advance()
        }
        diagnostics.push({
          severity: 'error',
          code: 'E003',
          message: `unexpected suffix '${suffix}' on numeric literal '${text}${suffix}'`,
          span: spanOf(start, pos()),
          hint: `Remove the suffix and write '${text}' (types are declared on variables and parameters, not literal suffixes).`,
        })
        continue
      }
      tokens.push({ kind: 'number', text, span: spanOf(start, pos()) })
      continue
    }

    // Two-character operators
    const next = peek(1)
    if (ch === '.' && next === '.') { advance(); advance(); tokens.push({ kind: 'dotdot', text: '..', span: spanOf(start, pos()) }); continue }
    if (ch === '-' && next === '>') { advance(); advance(); tokens.push({ kind: 'arrow', text: '->', span: spanOf(start, pos()) }); continue }
    if (ch === '=' && next === '=') { advance(); advance(); tokens.push({ kind: 'eqeq', text: '==', span: spanOf(start, pos()) }); continue }
    if (ch === '!' && next === '=') { advance(); advance(); tokens.push({ kind: 'bangeq', text: '!=', span: spanOf(start, pos()) }); continue }
    if (ch === '<' && next === '=') { advance(); advance(); tokens.push({ kind: 'lteq', text: '<=', span: spanOf(start, pos()) }); continue }
    if (ch === '>' && next === '=') { advance(); advance(); tokens.push({ kind: 'gteq', text: '>=', span: spanOf(start, pos()) }); continue }
    if (ch === '&' && next === '&') { advance(); advance(); tokens.push({ kind: 'ampamp', text: '&&', span: spanOf(start, pos()) }); continue }
    if (ch === '|' && next === '|') { advance(); advance(); tokens.push({ kind: 'pipepipe', text: '||', span: spanOf(start, pos()) }); continue }

    // Single-character punctuation & operators
    const single: Record<string, TokenKind> = {
      '(': 'lparen',
      ')': 'rparen',
      '{': 'lbrace',
      '}': 'rbrace',
      ',': 'comma',
      ':': 'colon',
      '.': 'dot',
      ';': 'semicolon',
      '+': 'plus',
      '-': 'minus',
      '*': 'star',
      '/': 'slash',
      '!': 'bang',
      '=': 'eq',
      '<': 'lt',
      '>': 'gt',
    }
    const sk = single[ch]
    if (sk !== undefined) {
      advance()
      tokens.push({ kind: sk, text: ch, span: spanOf(start, pos()) })
      continue
    }

    // Reject raw WGSL attributes like `@group(0)` explicitly with a clear diagnostic.
    if (ch === '@') {
      let raw = advance()
      while (offset < len && isIdentPart(source.charCodeAt(offset))) raw += advance()
      diagnostics.push({
        severity: 'error',
        code: 'E004',
        message: `raw GPU attribute '${raw}' is not allowed in shader source`,
        span: spanOf(start, pos()),
        hint: 'Declare typed `input`, `param`, and `output` blocks; the compiler owns GPU resource bindings.',
      })
      continue
    }

    advance()
    diagnostics.push({
      severity: 'error',
      code: 'E005',
      message: `unexpected character '${ch}'`,
      span: spanOf(start, pos()),
      hint: 'Remove this character or check the expression syntax.',
    })
  }

  const endPos = pos()
  tokens.push({ kind: 'eof', text: '', span: spanOf(endPos, endPos) })
  return { tokens, diagnostics }
}
