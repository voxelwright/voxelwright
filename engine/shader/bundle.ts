// Link only calls reachable from material layers. The caller owns all asset IO.
import { BUILTIN_NAMES } from './check.ts'
import { compileAst } from './compile.ts'
import { tokenize } from './lexer.ts'
import { parse } from './parser.ts'
import type { CompileResult, Diagnostic, FnDeclAst, FunctionImport, IdentNode, ShaderAst, ShaderStage, Span } from './types.ts'

type Files = ReadonlyMap<string, string>
type Build = { readonly dependencies: readonly string[] } & (
  | (Extract<CompileResult, { ok: true }> & { readonly standalone: string })
  | (Extract<CompileResult, { ok: false }> & { readonly standalone: null })
)

interface Unit {
  readonly file: string
  readonly ast: ShaderAst
  readonly used: Set<string>
  readonly functions: Map<string, FnDeclAst>
  readonly imports: Map<string, FunctionImport & { file: string }>
}

// Virtual POSIX paths only. Never interpret URLs, escapes or host path syntax.
function resolve(owner: string, path: string): string | null {
  if (/(^|\/)\.{1,2}$/.test(path)) return null
  const parts = owner.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.pop()) return null
    } else if (/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part)) {
      parts.push(part)
    } else return null
  }
  return parts.join('/') || null
}

function link(files: Files, entry: string, stage: ShaderStage): Build {
  const diagnostics: Diagnostic[] = []
  const units = new Map<string, Unit>()
  const selected = new Map<string, FnDeclAst>()
  const visiting = new Set<FnDeclAst>()
  const error = (code: string, message: string, span: Span) => {
    diagnostics.push({ severity: 'error', code, message, span })
  }

  function load(file: string, site: Span): Unit | undefined {
    const existing = units.get(file)
    if (existing) return existing
    const source = files.get(file)
    if (source === undefined) {
      error('E402', `missing shader file '${file}' in this bundle`, site)
      return
    }
    const lexed = tokenize(source, undefined, file)
    diagnostics.push(...lexed.diagnostics)
    if (diagnostics.length) return
    const { ast, diagnostics: issues } = parse(lexed.tokens, file !== entry)
    diagnostics.push(...issues)
    if (!ast || diagnostics.length) return
    const unit: Unit = { file, ast, used: new Set(), functions: new Map(), imports: new Map() }
    for (const { name } of [...ast.functions, ...ast.imports]) {
      if (BUILTIN_NAMES.has(name.name)) error('E225', `cannot shadow built-in '${name.name}'`, name.span)
    }
    for (const fn of ast.functions) {
      const { name, span } = fn.name
      if (unit.functions.has(name)) error('E201', `duplicate function '${name}'`, span)
      unit.functions.set(name, fn)
    }
    for (const imp of ast.imports) {
      const { name, span } = imp.name
      if (unit.functions.has(name) || unit.imports.has(name)) error('E201', `duplicate function '${name}'`, span)
      const path = resolve(file, imp.path)
      if (!path) error('E403', `expected a relative path inside the bundle, got '${imp.path}'`, imp.pathSpan)
      else unit.imports.set(name, { ...imp, file: path })
    }
    units.set(file, unit)
    return unit
  }

  // Calls in separate branches can close a module cycle without any recursive function.
  function connects(from: string, to: string): boolean {
    const pending = new Set([from])
    for (const file of pending) {
      if (file === to) return true
      for (const dependency of units.get(file)?.used ?? []) pending.add(dependency)
    }
    return false
  }

  function visit(owner: Unit, call: IdentNode) {
    const { name } = call
    if (diagnostics.length || BUILTIN_NAMES.has(name)) return
    const imp = owner.imports.get(name)
    if (imp && !owner.used.has(imp.file)) {
      if (connects(imp.file, owner.file)) {
        error('E404', `cyclic import: '${imp.file}' depends on '${owner.file}'`, imp.pathSpan)
        return
      }
      owner.used.add(imp.file)
    }
    const unit = imp ? load(imp.file, imp.pathSpan) : owner
    if (!unit || diagnostics.length) return
    // A module cannot capture a function from the caller or re-export another import.
    const fn = unit.functions.get(name)
    if (!fn) {
      if (imp) error('E405', `'${unit.file}' does not define '${name}'`, imp.name.span)
      else error('E219', `unknown function '${name}' in '${owner.file}'`, call.span)
      return
    }
    const previous = selected.get(name)
    if (previous && previous !== fn) {
      error('E201', `function '${name}' conflicts with '${previous.span.file}'`, fn.name.span)
      return
    }
    if (visiting.has(fn)) error('E404', `recursive call to '${name}'`, call.span)
    if (previous) return
    selected.set(name, fn)
    visiting.add(fn)
    for (const nested of fn.calls) visit(unit, nested)
    visiting.delete(fn)
  }

  const start = { line: 1, col: 1, offset: 0 }
  const site = { file: entry, start, end: start }
  if (resolve('', entry) !== entry) error('E403', 'expected a canonical bundle entry path', site)
  const root = diagnostics.length ? undefined : load(entry, site)
  if (root) {
    for (const layer of root.ast.layers) {
      for (const call of layer.calls) visit(root, call)
    }
  }
  const dependencies = [...units.keys()]
  if (!root || diagnostics.length) {
    return { ok: false, diagnostics, dependencies, graph: null, ir: null, wgsl: null, standalone: null }
  }
  const local = root.ast.functions.filter(fn => selected.get(fn.name.name) === fn)
  const imported = [...selected.values()].filter(fn => fn.span.file !== entry)
  const functions = [...local, ...imported]
  const result = compileAst({ ...root.ast, functions }, stage, diagnostics)
  if (!result.ok) return { ...result, dependencies, standalone: null }

  // Single-document tools can save an offline snapshot after checking module boundaries.
  let standalone = files.get(entry)!
  if (imported.length) {
    const body = imported.map(({ span }) => files.get(span.file!)!.slice(span.start.offset, span.end.offset)).join('\n  ')
    const end = root.ast.span.end.offset - 1
    standalone = standalone.slice(0, end) + '\n  ' + body + '\n' + standalone.slice(end)
  }
  const unused = root.ast.functions.filter(fn => selected.get(fn.name.name) !== fn)
  const remove = [...root.ast.imports, ...unused].sort((a, b) => b.span.start.offset - a.span.start.offset)
  for (const { span } of remove) {
    standalone = standalone.slice(0, span.start.offset) + ' ' + standalone.slice(span.end.offset)
  }
  return { ...result, dependencies, standalone }
}

/** Keep just the latest successful build per entry and stage. Compare exact source
 * strings so even a comment can move graph locations without perturbing WGSL. */
export function shaderBundle(files: Files) {
  const cache = new Map<string, { sources: Map<string, string>; result: Build }>()
  return {
    compile(entry: string, stage: ShaderStage = 'fragment'): Build {
      const key = stage + ':' + entry
      const cached = cache.get(key)
      if (cached && cached.result.dependencies.every(file => files.get(file) === cached.sources.get(file))) {
        return cached.result
      }
      const result = link(files, entry, stage)
      if (result.ok) {
        const sources = new Map(result.dependencies.map(file => [file, files.get(file)!]))
        cache.set(key, { sources, result })
      }
      return result
    },
  }
}
