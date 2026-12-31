// The types that inference leaves out, read from what the program does (#2877): what the callers pass to a parameter, and
// what the code later puts into something that starts empty (`[]`, `null`, `{}`, `new Map()`, `new Set()`,
// `new Promise(...)`). Every part of a type is the checker's own type of an expression in the program. When one of those
// expressions is `any`, nothing is returned for that place: the program does not decide it.
import { existsSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { dirname, relative } from 'node:path'
import { ts } from './repo.ts'

type Node = import('typescript').Node
type Type = import('typescript').Type
type Expression = import('typescript').Expression
type Checker = import('typescript').TypeChecker
type FunctionLike = import('typescript').SignatureDeclaration

export interface Change { at: number; length: number; add: string }
export interface FileTypes { changes: Change[]; undecided: number[] }

const NOTHING = ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void
const PRINT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseSingleQuotesForStringLiteralType
const CONTAINERS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Promise'])

/** What the program puts into one variable, field or property. */
interface Puts {
  /** `x = value` */
  whole: Expression[]
  /** `x.push(value)`, `x[0] = value` on a list */
  items: Expression[]
  /** `x.push(...values)` */
  lists: Expression[]
  /** `x[key] = value` */
  keyed: { key: Expression; value: Expression }[]
  /** `x.name = value` */
  named: { name: string; value: Expression }[]
  /** `x.set(key, value)`, `x.add(value)` */
  entries: Expression[][]
  /** Something else the code does to it that this file does not follow. */
  unclear: boolean
}

/** A type whose text is known, or null: the program does not decide it. */
type Text = string | null

const bare = (node: Expression): Expression => (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ? bare(node.expression) : node)
const isEmptyList = (node: Node | undefined): boolean => !!node && ts.isArrayLiteralExpression(node) && !node.elements.length
const isEmptyObject = (node: Node | undefined): boolean => !!node && ts.isObjectLiteralExpression(node) && !node.properties.length
const isNull = (node: Node | undefined): boolean => node?.kind === ts.SyntaxKind.NullKeyword
const PROPERTY = /^[A-Za-z_$][\w$]*$/

class FromUse {
  readonly #checker: Checker
  readonly #calls = new Map<Node, (import('typescript').CallExpression | import('typescript').NewExpression)[]>()
  /** By where the thing is declared: an object literal's fields get new symbols each time its type is widened. */
  readonly #puts = new Map<Node | import('typescript').Symbol, Puts>()

  constructor(program: import('typescript').Program, paths: readonly string[]) {
    this.#checker = program.getTypeChecker()
    for (const path of paths) { const tree = program.getSourceFile(path); if (tree) this.#read(tree) }
  }

  #symbolOf(node: Expression): import('typescript').Symbol | undefined {
    const at = bare(node)
    if (ts.isIdentifier(at)) return this.#checker.getSymbolAtLocation(at)
    return ts.isPropertyAccessExpression(at) ? this.#checker.getSymbolAtLocation(at.name) : undefined
  }

  #putsOf(node: Expression): Puts | undefined {
    const symbol = this.#symbolOf(node)
    return symbol && this.#putsInto(symbol)
  }

  #putsInto(symbol: import('typescript').Symbol): Puts {
    const key = symbol.valueDeclaration ?? symbol
    let puts = this.#puts.get(key)
    if (!puts) this.#puts.set(key, puts = { whole: [], items: [], lists: [], keyed: [], named: [], entries: [], unclear: false })
    return puts
  }

  #read(tree: Node): void {
    const visit = (node: Node): void => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const to = this.#checker.getResolvedSignature(node)?.declaration
        if (to) { const known = this.#calls.get(to); if (known) known.push(node); else this.#calls.set(to, [node]) }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { expression: owner, name: { text: method } } = node.expression, args = [...node.arguments]
        if (method === 'push' || method === 'unshift') for (const arg of args) {
          const puts = this.#putsOf(owner)
          if (ts.isSpreadElement(arg)) puts?.lists.push(arg.expression); else puts?.items.push(arg)
        } else if (method === 'splice') for (const arg of args.slice(2)) {
          const puts = this.#putsOf(owner)
          if (ts.isSpreadElement(arg)) puts?.lists.push(arg.expression); else puts?.items.push(arg)
        } else if ((method === 'set' && args.length === 2) || (method === 'add' && args.length === 1)) this.#putsOf(owner)?.entries.push(args)
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) this.#assignment(node)
      ts.forEachChild(node, visit)
    }
    visit(tree)
  }

  #assignment(node: import('typescript').BinaryExpression): void {
    const kind = node.operatorToken.kind, to = bare(node.left)
    const plain = kind === ts.SyntaxKind.EqualsToken || kind === ts.SyntaxKind.QuestionQuestionEqualsToken || kind === ts.SyntaxKind.BarBarEqualsToken || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
    if (ts.isArrayLiteralExpression(to) || ts.isObjectLiteralExpression(to)) {
      // `[a, b] = f()` writes each name inside.
      const names = (inner: Node): void => {
        // In `({ a } = b)` the name stands for both a field of `b` and the variable, which is the one written.
        const short = ts.isShorthandPropertyAssignment(inner) ? this.#checker.getShorthandAssignmentValueSymbol(inner) : undefined
        if (short) this.#putsInto(short).unclear = true
        else if (ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner)) { const puts = this.#putsOf(inner); if (puts) puts.unclear = true } else ts.forEachChild(inner, names)
      }
      names(to)
      return
    }
    // `x += 1` puts a number or a string there, which is what the whole expression is.
    const value = plain ? node.right : node
    this.#putsOf(to)?.whole.push(value)
    if (ts.isElementAccessExpression(to)) this.#putsOf(to.expression)?.keyed.push({ key: to.argumentExpression, value })
    if (ts.isPropertyAccessExpression(to)) this.#putsOf(to.expression)?.named.push({ name: to.name.text, value })
  }

  /** The checker's type as text that is right in `at`'s file, or null when it holds `any` or says nothing. */
  #print(type: Type, at: Node): Text {
    const home = dirname(at.getSourceFile().fileName)
    const text = this.#checker.typeToString(type, at, PRINT).replace(/import\("([^"]+)"\)/g, (_, path: string) => {
      if (!path.startsWith('/')) return `import('${builtinModules.includes(path) ? `node:${path}` : path}')`
      const file = ['', '.ts', '.tsx', '.mjs', '.js', '.d.ts', '.d.mts'].map((ext) => path + ext).find((p) => /\.[a-z]+$/.test(p) && existsSync(p)) ?? path
      const near = relative(home, file)
      return `import('${near.startsWith('.') ? near : `./${near}`}')`
    })
    return saysNothing(text) || text.includes('<unknown>') ? null : text
  }

  #typeOf(node: Expression): Type {
    return this.#checker.getWidenedType(this.#checker.getBaseTypeOfLiteralType(this.#checker.getTypeAtLocation(node)))
  }

  #isShape(type: Type): boolean {
    const literal = ts.SymbolFlags.ObjectLiteral | ts.SymbolFlags.TypeLiteral
    return !!(type.flags & ts.TypeFlags.Object) && !!type.symbol && !!(type.symbol.flags & literal) && !type.aliasSymbol
      && !type.getCallSignatures().length && !type.getConstructSignatures().length && !this.#checker.getIndexInfosOfType(type).length
  }

  /**
   * One type that takes every one of `types`. Object literals become one shape, whose fields are optional where one of
   * them has none. `also` adds what a destructured parameter names; `loose` makes every field optional, for a `{}` default.
   */
  #join(types: readonly Type[], at: Node, loose = false, also: ReadonlyMap<string, Type | null> = new Map()): Text {
    const parts = types.flatMap((type) => (type.isUnion() && !(type.flags & ts.TypeFlags.Boolean) && !type.aliasSymbol ? type.types : [type]))
      .map((type) => this.#checker.getBaseTypeOfLiteralType(type))
    const empty = new Set<string>(), others = new Set<string>(), shapes: Type[] = []
    for (const part of parts) {
      if (part.flags & (ts.TypeFlags.Any | ts.TypeFlags.Never)) return null
      if (part.flags & NOTHING) empty.add(part.flags & ts.TypeFlags.Null ? 'null' : 'undefined')
      else if (this.#isShape(part)) { if (!shapes.includes(part)) shapes.push(part) }
      else {
        const text = this.#print(part, at)
        if (text === null) return null
        others.add(/=>/.test(text) && part.getCallSignatures().length ? `(${text})` : text)
      }
    }
    if (loose && others.size) return null
    if (shapes.length) {
      const fields = new Map<string, Type[]>(), missing = new Set<string>()
      for (const name of new Set([...shapes.flatMap((shape) => shape.getProperties().map((p) => p.name)), ...also.keys()])) {
        const found: Type[] = []
        for (const shape of shapes) {
          const property = shape.getProperty(name)
          if (!property || property.flags & ts.SymbolFlags.Optional) missing.add(name)
          if (property) found.push(this.#checker.getWidenedType(this.#checker.getTypeOfSymbolAtLocation(property, at)))
        }
        const standing = also.get(name)
        // A default decides a field that no caller decides, as TypeScript has it for a variable.
        if (standing && (!found.length || found.some((type) => type.flags & ts.TypeFlags.Any))) found.splice(0, found.length, standing)
        else if (standing) found.push(standing)
        if (standing) missing.add(name)
        fields.set(name, found)
      }
      const written: string[] = []
      for (const [name, found] of fields) {
        const optional = loose || missing.has(name), text = this.#join(found, at)
        if (text === null || name.startsWith('__')) return null
        const plain = optional ? text.split(' | ').filter((part) => part !== 'undefined').join(' | ') || 'undefined' : text
        written.push(`${PROPERTY.test(name) ? name : JSON.stringify(name).replaceAll('"', "'")}${optional ? '?' : ''}: ${plain}`)
      }
      if (!written.length) return null
      others.add(`{ ${written.join('; ')} }`)
    }
    // Only `null` was ever seen: that is no type to give a place that something else must reach.
    if (!others.size) return null
    const all = [...others, ...empty]
    return all.length === 1 ? all[0]!.replace(/^\((.*=>.*)\)$/s, '$1') : all.join(' | ')
  }

  /** The type of parameter `i` of `owner`, with the `?` it needs, as the callers have it. */
  #parameter(owner: FunctionLike, i: number): Text {
    const parameter = owner.parameters[i]!, passed: Type[] = [], { initializer } = parameter
    let absent = false
    for (const call of this.#calls.get(owner) ?? []) {
      const args = call.arguments ?? []
      if (args.slice(0, i + 1).some((arg) => ts.isSpreadElement(arg))) return null
      const arg = args[i]
      if (!arg) { absent = true; continue }
      const type = this.#typeOf(arg)
      // A function that calls itself with what it was given says nothing new.
      if (type.flags & ts.TypeFlags.Any && ts.findAncestor(call, (node) => node === owner)) continue
      passed.push(type)
    }
    if (!passed.length) return null
    const also = new Map<string, Type | null>()
    if (ts.isObjectBindingPattern(parameter.name)) for (const element of parameter.name.elements) {
      if (element.dotDotDotToken) return null
      const name = element.propertyName ?? element.name
      if (!ts.isIdentifier(name)) return null
      const { initializer: standing } = element
      also.set(name.text, standing && !isNull(standing) && !isEmptyList(standing) && !isEmptyObject(standing) ? this.#typeOf(standing) : null)
    }
    if (isNull(initializer)) passed.push(this.#checker.getNullType())
    const text = this.#join(passed, parameter, isEmptyObject(initializer), also)
    if (text === null) return null
    // Taking `undefined` apart would throw, so a destructured parameter is always passed.
    const optional = absent && !initializer && ts.isIdentifier(parameter.name)
    if (optional && owner.parameters.slice(i + 1).every((p) => p.initializer ?? p.questionToken ?? p.dotDotDotToken)) return `?: ${text}`
    if (!optional || /\bundefined$/.test(text)) return `: ${text}`
    return /=>/.test(text) && !/^[({]/.test(text) ? `: (${text}) | undefined` : `: ${text} | undefined`
  }

  /** The type of something that starts as `start` and is filled later. */
  #filled(symbol: import('typescript').Symbol, start: Expression | undefined, at: Node): Text {
    const puts = this.#puts.get(symbol.valueDeclaration ?? symbol)
    if (!puts || puts.unclear) return null
    const whole = puts.whole.filter((node) => !isEmptyList(node) && !isEmptyObject(node) && !isNull(node)).map((node) => this.#typeOf(node))
    if (!start || isNull(start)) {
      if (puts.whole.some((node) => isEmptyList(node) || isEmptyObject(node))) return null
      if (start || puts.whole.some(isNull)) whole.push(this.#checker.getNullType())
      return this.#join(whole, at)
    }
    if (isEmptyList(start)) {
      const items = [...puts.items, ...puts.keyed.map(({ value }) => value)].map((node) => this.#typeOf(node))
      for (const list of [...puts.lists.map((node) => this.#typeOf(node)), ...whole]) {
        if (!this.#checker.isArrayType(list)) return null
        items.push(...this.#checker.getTypeArguments(list as import('typescript').TypeReference))
      }
      const item = this.#join(items, at)
      return item === null ? null : /[|&]|=>/.test(item) && !/^\{[^{}]*\}$/.test(item) ? `(${item})[]` : `${item}[]`
    }
    if (whole.length || puts.whole.some((node) => !isEmptyObject(node))) return null
    if (puts.keyed.length) {
      if (puts.named.length || puts.keyed.some(({ key }) => !(this.#typeOf(key).flags & ts.TypeFlags.StringLike))) return null
      const value = this.#join(puts.keyed.map((put) => this.#typeOf(put.value)), at)
      return value === null ? null : `Record<string, ${value}>`
    }
    const fields: string[] = []
    for (const name of new Set(puts.named.map((put) => put.name))) {
      const value = this.#join(puts.named.filter((put) => put.name === name).map((put) => this.#typeOf(put.value)), at)
      if (value === null) return null
      fields.push(`${name}?: ${value}`)
    }
    return fields.length ? `{ ${fields.join('; ')} }` : null
  }

  /** What stands between `<` and `>` for a `new Map()` and its like. */
  #contents(made: import('typescript').NewExpression, name: string): Text {
    if (name === 'Promise') {
      const run = made.arguments?.[0]
      if (!run || !(ts.isArrowFunction(run) || ts.isFunctionExpression(run)) || !run.parameters[0] || !ts.isIdentifier(run.parameters[0].name)) return null
      const resolve = this.#checker.getSymbolAtLocation(run.parameters[0].name), values: Type[] = []
      let calls = 0, bareCalls = 0, passedOn = false
      const visit = (node: Node): void => {
        if (ts.isIdentifier(node) && node.parent !== run.parameters[0] && this.#checker.getSymbolAtLocation(node) === resolve) {
          if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
            calls++
            const [value] = node.parent.arguments
            if (value) values.push(this.#checker.getAwaitedType(this.#typeOf(value)) ?? this.#typeOf(value)); else bareCalls++
          } else passedOn = true
        }
        ts.forEachChild(node, visit)
      }
      visit(run.body)
      if (passedOn || !calls) return null
      return bareCalls === calls ? 'void' : bareCalls ? null : this.#join(values, made)
    }
    let holder: Node = made.parent
    while (ts.isParenthesizedExpression(holder)) holder = holder.parent
    const symbol = (ts.isVariableDeclaration(holder) || ts.isPropertyDeclaration(holder) || ts.isPropertyAssignment(holder)) && (ts.isIdentifier(holder.name) || ts.isPrivateIdentifier(holder.name))
      ? this.#checker.getSymbolAtLocation(holder.name)
      : ts.isBinaryExpression(holder) && holder.right === made ? this.#symbolOf(holder.left) : undefined
    const entries = symbol && this.#puts.get(symbol.valueDeclaration ?? symbol)?.entries
    if (!entries?.length) return null
    const parts = (name.endsWith('Map') ? [0, 1] : [0]).map((i) => entries.some((args) => !args[i]) ? null : this.#join(entries.map((args) => this.#typeOf(args[i]!)), made))
    return parts.includes(null) ? null : parts.join(', ')
  }

  #isAny(node: Node): boolean { return !!(this.#checker.getTypeAtLocation(node).flags & ts.TypeFlags.Any) }

  /** Whether TypeScript already knows a parameter's type from where its function is given. */
  #isGiven(owner: FunctionLike, i: number): boolean {
    if (!ts.isArrowFunction(owner) && !ts.isFunctionExpression(owner)) return false
    const [signature] = this.#checker.getContextualType(owner)?.getCallSignatures() ?? [], given = signature?.parameters[i]
    return !!given && !(this.#checker.getTypeOfSymbolAtLocation(given, owner).flags & ts.TypeFlags.Any)
  }

  /** What to write into `tree`, and where the things start that the program fills with something it does not decide. */
  changes(tree: import('typescript').SourceFile): FileTypes {
    const found: Change[] = [], undecided: number[] = [], insert = (at: number, add: string | null) => { if (add !== null) found.push({ at, length: 0, add }) }
    const typed = (type: Text) => (type === null ? null : `: ${type}`)
    const visit = (node: Node): void => {
      if (ts.isFunctionLike(node)) node.parameters.forEach((parameter, i) => {
        if (parameter.type || parameter.dotDotDotToken || this.#isGiven(node, i)) return
        const open = ts.isIdentifier(parameter.name) ? this.#isAny(parameter.name) || isEmptyObject(parameter.initializer) || isEmptyList(parameter.initializer)
          : ts.isObjectBindingPattern(parameter.name) && (parameter.name.elements.some((e) => this.#isAny(e.name)) || isEmptyObject(parameter.initializer) || !parameter.initializer)
        if (!open) return
        const type = this.#parameter(node, i)
        // `x => x` has no parentheses to write a type in.
        const alone = ts.isArrowFunction(node) && node.parameters.length === 1 && !node.getChildren(tree).some((child) => child.kind === ts.SyntaxKind.OpenParenToken)
        if (type !== null && alone) found.push({ at: parameter.getStart(tree), length: parameter.getWidth(tree), add: `(${parameter.getText(tree)}${type})` })
        else insert(parameter.name.end, type)
      })
      else if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && !node.type && (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))) {
        const start = node.initializer, loop = ts.isVariableDeclarationList(node.parent) && (ts.isForInStatement(node.parent.parent) || ts.isForOfStatement(node.parent.parent))
        const symbol = this.#checker.getSymbolAtLocation(node.name)
        if (symbol && !loop && !ts.isCatchClause(node.parent) && (!start || isNull(start) || isEmptyList(start) || isEmptyObject(start))) insert(node.name.end, typed(this.#filled(symbol, start, node)))
      } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && (isNull(node.initializer) || isEmptyList(node.initializer) || isEmptyObject(node.initializer))) {
        const symbol = this.#checker.getSymbolAtLocation(node.name), given = this.#checker.getContextualType(node.initializer)
        const type = symbol && !given ? this.#filled(symbol, node.initializer, node) : null
        if (type !== null) insert(node.initializer.end, ` as ${type}`)
        else if (symbol && !given) undecided.push(node.name.end)
      } else if (ts.isNewExpression(node) && !node.typeArguments && ts.isIdentifier(node.expression) && CONTAINERS.has(node.expression.text)) {
        const name = node.expression.text
        if ((name === 'Promise' || !node.arguments?.length) && !this.#checker.getContextualType(node)) {
          const contents = this.#contents(node, name)
          if (contents !== null) insert(node.expression.end, `<${contents}>`)
          else undecided.push(node.expression.end)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    return { changes: found, undecided }
  }
}

/** Whether a type's text holds one of these words as a type: read as code, so a field or a comment with that name does not count. */
function holds(text: string, words: readonly import('typescript').SyntaxKind[]): boolean {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (!words.includes(token)) continue
    const next = scanner.lookAhead(() => scanner.scan())
    if (next !== ts.SyntaxKind.ColonToken && next !== ts.SyntaxKind.QuestionToken) return true
  }
  return false
}

export const holdsAny = (text: string): boolean => /\bany\b/.test(text) && holds(text, [ts.SyntaxKind.AnyKeyword])

/**
 * A type that holds `any`, or that fits no use of the value: `object` and `{}` have no fields to read, `never` takes
 * nothing, and a field only ever seen as `null` or `undefined` would refuse the value it is waiting for.
 */
export function saysNothing(text: string): boolean {
  return holds(text, [ts.SyntaxKind.AnyKeyword, ts.SyntaxKind.ObjectKeyword, ts.SyntaxKind.NeverKeyword])
    || /^\s*(?:\??:)?\s*(?:Object|\{\s*\}|unknown|null|undefined)\s*$/.test(text)
    || /[\w$'"]\??: (?:null|undefined)(?: \| (?:null|undefined))*\s*(?=[;,})]|$)/.test(text)
}

/** For each of `paths`, the types its code and its callers decide. `read` are the files whose calls and writes count. */
export function typesFromUse(program: import('typescript').Program, paths: readonly string[], read: readonly string[]): Map<string, FileTypes> {
  const use = new FromUse(program, read), found = new Map<string, FileTypes>()
  for (const path of paths) { const tree = program.getSourceFile(path); if (tree) found.set(path, use.changes(tree)) }
  return found
}
