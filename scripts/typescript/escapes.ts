// Counts the ways out of the type checker in a file, so that a conversion shows how many it took (same-code.ts).
import { ts } from './repo.ts'

/** 'as' is a plain cast. `as const` is none, and the two halves of `as unknown as` count once, under that name. */
export const ESCAPES = ['any', 'as unknown as', '!', '@ts-expect-error', '@ts-ignore', '@ts-nocheck', 'as'] as const
export type Escape = (typeof ESCAPES)[number]
type Node = import('typescript').Node
type Expression = import('typescript').Expression

const parse = (path: string, source: string) => ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
const bare = (node: Expression): Expression => (ts.isParenthesizedExpression(node) ? bare(node.expression) : node)

/** `x as unknown`, which on its own is a safe widening and inside another cast is its first half. */
const isThroughUnknown = (node: Node): node is import('typescript').AsExpression =>
  ts.isAsExpression(node) && ((inner) => ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword)(bare(node.expression))

/** Where the compiler sees its comments. The list is not in the public types, so what comes back is checked. */
function directives(tree: import('typescript').SourceFile): { pos: number; text: string }[] {
  const found: unknown = Reflect.get(tree, 'commentDirectives')
  return (Array.isArray(found) ? found : []).map((directive: unknown) => {
    const range: unknown = Reflect.get(Object(directive), 'range')
    const pos: unknown = Reflect.get(Object(range), 'pos'), end: unknown = Reflect.get(Object(range), 'end')
    if (typeof pos !== 'number' || typeof end !== 'number') throw new Error('TypeScript no longer says where its comment directives are')
    return { pos, text: tree.text.slice(pos, end) }
  })
}

/** Read from the syntax tree: the word "any" in a string, a comment or a name is not a type. */
export function countEscapes(path: string, source: string): Record<Escape, number> {
  const found: Record<Escape, number> = { any: 0, 'as unknown as': 0, '!': 0, '@ts-expect-error': 0, '@ts-ignore': 0, '@ts-nocheck': 0, as: 0 }
  const tree = parse(path, source)
  const visit = (node: Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) found.any++
    else if (ts.isNonNullExpression(node)) found['!']++
    else if (isThroughUnknown(node)) found['as unknown as']++
    else if (ts.isAsExpression(node) && !ts.isConstTypeReference(node.type) && node.type.kind !== ts.SyntaxKind.UnknownKeyword) found.as++
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const { text } of directives(tree)) found[/@ts-ignore/.test(text) ? '@ts-ignore' : '@ts-expect-error']++
  const whole: unknown = Reflect.get(tree, 'checkJsDirective')
  if (typeof whole === 'object' && whole !== null && Reflect.get(whole, 'enabled') === false) found['@ts-nocheck']++
  return found
}

const HAS_COMMENT = /(?:^|[^:\w'"`])\/\/|\/\*|^\s*\*/

/** The casts through `unknown` with no comment on their lines or the line above, and the @ts-expect-error that give no reason. */
export function unexplained(path: string, source: string): { line: number; what: Escape }[] {
  const tree = parse(path, source), lines = source.split('\n'), found: { line: number; what: Escape }[] = []
  const lineOf = (at: number) => tree.getLineAndCharacterOfPosition(at).line
  const visit = (node: Node): void => {
    if (isThroughUnknown(node)) {
      const first = lineOf(node.getStart(tree)), asked = lineOf(node.type.getStart(tree))
      if (![first - 1, first, asked, lineOf(node.end)].some((n) => HAS_COMMENT.test(lines[n] ?? ''))) found.push({ line: asked + 1, what: 'as unknown as' })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const { pos, text } of directives(tree)) if (/@ts-expect-error[\s:*/-]*$/.test(text)) found.push({ line: lineOf(pos) + 1, what: '@ts-expect-error' })
  return found.sort((a, b) => a.line - b.line)
}
