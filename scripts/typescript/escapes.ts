// Counts the ways out of the type checker in a file, so that a conversion shows how many it took (same-code.ts).
import { ts } from './repo.ts'

export const ESCAPES = ['any', 'as unknown as', '!', '@ts-expect-error', '@ts-ignore', '@ts-nocheck'] as const
export type Escape = (typeof ESCAPES)[number]
/** These hide every error they cover and say nothing when there is none: never allowed in. */
export const FORBIDDEN: readonly Escape[] = ['@ts-ignore', '@ts-nocheck']

/** Read from the syntax tree: the word "any" in a string, a comment or a name is not a type. */
export function countEscapes(path: string, source: string): Record<Escape, number> {
  const found: Record<Escape, number> = { any: 0, 'as unknown as': 0, '!': 0, '@ts-expect-error': 0, '@ts-ignore': 0, '@ts-nocheck': 0 }
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false)
  const bare = (node: import('typescript').Expression): import('typescript').Expression => (ts.isParenthesizedExpression(node) ? bare(node.expression) : node)
  const visit = (node: import('typescript').Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) found.any++
    else if (ts.isNonNullExpression(node)) found['!']++
    else if (ts.isAsExpression(node)) {
      const inner = bare(node.expression)
      if (ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) found['as unknown as']++
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  // The compiler's own list of the comments it obeys. It is not in the public types, so what comes back is checked.
  const directives: unknown = Reflect.get(tree, 'commentDirectives')
  for (const directive of Array.isArray(directives) ? directives : []) {
    const range: unknown = Reflect.get(Object(directive), 'range')
    const pos: unknown = Reflect.get(Object(range), 'pos'), end: unknown = Reflect.get(Object(range), 'end')
    if (typeof pos !== 'number' || typeof end !== 'number') throw new Error('TypeScript no longer says where its comment directives are')
    found[/@ts-ignore/.test(source.slice(pos, end)) ? '@ts-ignore' : '@ts-expect-error']++
  }
  const whole: unknown = Reflect.get(tree, 'checkJsDirective')
  if (typeof whole === 'object' && whole !== null && Reflect.get(whole, 'enabled') === false) found['@ts-nocheck']++
  return found
}
