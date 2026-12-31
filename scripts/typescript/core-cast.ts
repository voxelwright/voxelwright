// Gives a file that loads page/core.wasm the core's own types: WebAssembly's `exports` says nothing about what is in it.
import { existsSync } from 'node:fs'
import { dirname, join, posix, relative } from 'node:path'
import type { Change } from './from-use.ts'
import { ts } from './repo.ts'

type Node = import('typescript').Node

const ABI = 'engine/page/core-abi.d.ts'

const isExports = (node: Node, checker: import('typescript').TypeChecker): node is import('typescript').PropertyAccessExpression =>
  ts.isPropertyAccessExpression(node) && node.name.text === 'exports' && ['WebAssembly.Instance', 'Instance'].includes(checker.typeToString(checker.getTypeAtLocation(node.expression)))

/**
 * A cast to `CoreExports` for each `exports` of an instance made from `core.wasm`. Nothing for a file that names another
 * `.wasm` file, or where what is instantiated comes from outside: then the module could be another one.
 */
export function castsToCore(root: string, tree: import('typescript').SourceFile, checker: import('typescript').TypeChecker): Change[] {
  const abi = join(root, ABI)
  if (!tree.text.includes('core.wasm') || !tree.text.includes('.exports') || !existsSync(abi)) return []
  const modules = new Set<string>(), found: Change[] = []
  const names = (node: Node): void => {
    if (ts.isStringLiteralLike(node) || node.kind === ts.SyntaxKind.TemplateTail) { const { text } = node as import('typescript').StringLiteralLike; if (/\.wasm$/.test(text)) modules.add(posix.basename(text)) }
    ts.forEachChild(node, names)
  }
  names(tree)
  if (modules.size !== 1 || !modules.has('core.wasm')) return []

  /** Whether everything `from` is made of is in this file, and `core.wasm` is part of it. */
  const loadsCore = (from: Node): boolean => {
    const seen = new Set<Node>()
    let core = false, outside = false
    const follow = (node: Node): void => {
      if (seen.has(node)) return
      seen.add(node)
      if (ts.isStringLiteralLike(node) && posix.basename(node.text) === 'core.wasm') core = true
      if (ts.isIdentifier(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        for (const declared of checker.getSymbolAtLocation(node)?.declarations ?? []) {
          if (declared.getSourceFile() !== tree || ts.isImportSpecifier(declared) || ts.isImportClause(declared) || ts.isNamespaceImport(declared)) continue
          const top = ts.isBindingElement(declared) ? ts.walkUpBindingElementsAndPatterns(declared) : declared
          if (ts.isVariableDeclaration(top)) { if (top.initializer) follow(top.initializer); else outside = true }
          else if (ts.isParameter(top)) {
            // `load().then((made) => made.exports)`: what `made` is stands before the `then`.
            const call = top.parent.parent
            if (ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === 'then') follow(call.expression.expression)
            else outside = true
          }
        }
      }
      ts.forEachChild(node, follow)
    }
    follow(from)
    return core && !outside
  }
  const near = relative(dirname(tree.fileName), abi), type = `import('${near.startsWith('.') ? near : `./${near}`}').CoreExports`
  const visit = (node: Node): void => {
    if (isExports(node, checker) && !ts.isAsExpression(node.parent) && loadsCore(node.expression)) {
      const cast = ` as unknown as ${type} /* what core.wasm exports, from the generated core-abi.d.ts */`
      const inside = ts.isPropertyAccessExpression(node.parent) || ts.isElementAccessExpression(node.parent) || ts.isCallExpression(node.parent) && node.parent.expression === node
      found.push(inside ? { at: node.getStart(tree), length: node.getWidth(tree), add: `(${node.getText(tree)}${cast})` } : { at: node.end, length: 0, add: cast })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}
