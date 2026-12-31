// Writes the types a program can find into converted files: JSDoc's, then what the callers pass and the code puts in
// (from-use.ts), then TypeScript's "infer from usage" fixes, until a round adds nothing. A type that would hold `any` is
// not written: it is returned, for a person to look at.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { castsToCore } from './core-cast.ts'
import { type Change, holdsAny, saysNothing, typesFromUse } from './from-use.ts'
import { lineAt } from './references.ts'
import { isTestFile, ROOT, ts } from './repo.ts'

export interface Place { file: string; line: number; text: string }
/** Error code to how many. */
export type ErrorCounts = ReadonlyMap<number, number>
export interface Typed {
  written: number
  rounds: number
  before: ErrorCounts
  after: ErrorCounts
  /** Where inference gave only `any`, `object` or `null`: nothing was written. A test's parameters are left out: they need no type. */
  onlyAny: Place[]
  /** What starts empty (`{ list: [] }`, `new Map()`) and is filled with something the program does not decide. */
  undecided: Place[]
  /** Where the type found is too long to read in place: not written. */
  needsName: Place[]
  /** JSDoc types that name nothing TypeScript can find, such as `@returns {close}`: not written either. */
  unknownNames: Place[]
  /** Errors that TypeScript itself fails to fix, so nothing was written. */
  unfixed: Place[]
  /** How many errors each converted file still has; a file with none is not in it. */
  left: ReadonlyMap<string, number>
}

/** TypeScript's own names for the fixes, in the order they are asked for: what an author wrote comes before what is inferred. */
const WRITTEN = ['convertTypedefToType', 'annotateWithTypeFromJSDoc']
const INFERRED = 'inferFromUsage'
/** Inference settles in three or four rounds; a file still changing after this many is left as it is. */
const ROUNDS_MOST = 8
/** A longer type is one call's literal arguments spelled out. It needs a name, which only a person can give. */
const TYPE_MOST = 160
/** "Cannot find name", "refers to a value", "cannot find namespace", "is not generic", "module has no exported member". */
const NO_SUCH_TYPE = new Set([2304, 2552, 2749, 2503, 2315, 2694, 2307])

function compilerOptions(): import('typescript').CompilerOptions {
  const path = join(ROOT, 'tsconfig.base.json'), read = ts.readConfigFile(path, ts.sys.readFile)
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'))
  // Both kinds of globals: a test holds functions that run in the page. The file's own config decides what it may use.
  Object.assign(read.config.compilerOptions, { lib: ['ES2023', 'DOM', 'DOM.Iterable'], types: ['node', '@webgpu/types'] })
  return ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT, undefined, path).options
}

/** Where each parameter's name ends, which is where its type would go. */
function parameterEnds(tree: import('typescript').SourceFile | undefined): Set<number> {
  const ends = new Set<number>()
  const visit = (node: import('typescript').Node): void => {
    if (ts.isParameter(node)) ends.add((node.questionToken ?? node.name).end)
    ts.forEachChild(node, visit)
  }
  if (tree) visit(tree)
  return ends
}

/** Whether `at` is inside a block, where `export` is not allowed. */
function isInside(tree: import('typescript').SourceFile | undefined, at: number): boolean {
  const visit = (node: import('typescript').Node): boolean => (ts.isBlock(node) && node.getStart(tree) < at && at < node.end) || !!ts.forEachChild(node, visit)
  return !!tree && visit(tree)
}

const IMPORTED_TYPES = /^(?:,?\s*type [\w$]+)+,?\s*$/
/** What a fix puts after a default import that has no list yet: `, { type Env }`. */
const NEW_LIST = /^, \{ (type [\w$]+(?:, type [\w$]+)*) \}$/

/** The fixes add an import once for each place that needs it: one is enough, and none for a name in `not`. */
function importOnce<C extends { at: number; length: number; add: string }>(changes: C[], not: ReadonlySet<string>): C[] {
  const seen = new Set<string>()
  return changes.map((c) => {
    if (IMPORTED_TYPES.test(c.add)) {
      const names = [...c.add.matchAll(/type ([\w$]+)/g)].map((m) => m[1]!)
      const kept = names.filter((name) => !not.has(name) && !seen.has(`${c.at} ${name}`) && seen.add(`${c.at} ${name}`))
      if (kept.length === names.length) return c
      const list = kept.map((name) => `type ${name}`).join(', ')
      return { ...c, add: list && (/^,/.test(c.add) ? `, ${list}` : `${list}${/,\s*$/.test(c.add) ? ', ' : ''}`) }
    }
    const whole = /^(\s*)import type \{ ([\w$, ]+) \} from (.*)$/s.exec(c.add)
    if (!whole) return c
    const kept = whole[2]!.split(/,\s*/).filter((name) => !not.has(name))
    return { ...c, add: kept.length ? `${whole[1]}import type { ${kept.join(', ')} } from ${whole[3]}` : '' }
  }).filter((c) => c.add !== '' || c.length > 0)
}

/**
 * Types beside a default import as a line of their own. `import a, { type B }` leaves `import a, {}` once the types are
 * gone, which is not the code there was. The fixes also ask once for each use: a name imported elsewhere is left out.
 */
export function apartFromDefault(source: string, changes: readonly Change[]): Change[] {
  const lists = new Map<number, Set<string>>(), rest = changes.filter((c) => !NEW_LIST.test(c.add))
  const imported = [source, ...rest.map((c) => c.add)].flatMap((text) => [...text.matchAll(/\bimport (?:type )?\{([^}]*)\}/g)].flatMap((m) => m[1]!.split(',').map((name) => name.trim().replace(/^type /, ''))))
  for (const { at, add } of changes) for (const type of NEW_LIST.exec(add)?.[1]?.split(', ') ?? []) lists.set(at, (lists.get(at) ?? new Set()).add(type.slice(5)))
  for (const [at, names] of lists) {
    const from = /^\s*from\s*(["'][^"']+["'])/.exec(source.slice(at))?.[1], wanted = [...names].filter((name) => !imported.includes(name))
    if (from && wanted.length) rest.push({ at: source.lastIndexOf('\n', at - 1) + 1, length: 0, add: `import type { ${wanted.join(', ')} } from ${from}\n` })
  }
  return rest
}

/** A fix that adds a type to an import list ending in a comma may leave two commas, which is a syntax error. */
export const oneComma = (source: string): string => source.replace(/^(import (?:type )?\{[^}]*?,)(?:\s*,)+/gm, '$1')

/** Each type once: a setter's parameter is asked for by the setter and again by each place that sets it. Of the commas that part a list's names, each is needed. */
export const onceEach = (changes: readonly Change[]): Change[] => changes.filter((c, i) => !c.add.startsWith(':') || i === changes.findIndex((o) => o.at === c.at && o.add === c.add))

/** Turns the checker off for a whole file: the comment counts only above the first statement, and `#!` only on line one. */
export function uncheck(root: string, file: string): void {
  const path = join(root, file), source = readFileSync(path, 'utf8'), [first = ''] = /^#!.*(?:\n|$)/.exec(source) ?? []
  writeFileSync(path, `${first}${first && !first.endsWith('\n') ? '\n' : ''}// @ts-nocheck\n${source.slice(first.length)}`)
}

/** Types `files` and writes them. `alsoRead` are the files that call them: read, never changed. */
export function addTypes(root: string, files: string[], alsoRead: string[]): Typed {
  const paths = files.map((file) => join(root, file)), texts = new Map(paths.map((path) => [path, { text: readFileSync(path, 'utf8'), version: 0 }]))
  const strict = compilerOptions(), loose = { ...strict, noImplicitAny: false }
  let options = strict
  const snapshots = new Map<string, import('typescript').IScriptSnapshot>()
  const service = ts.createLanguageService({
    getCompilationSettings: () => options,
    getCurrentDirectory: () => root,
    getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
    getScriptFileNames: () => [...paths, ...alsoRead.map((file) => join(root, file))],
    getScriptVersion: (path) => String(texts.get(path)?.version ?? 0),
    getScriptSnapshot: (path) => {
      const own = texts.get(path)
      if (own) return ts.ScriptSnapshot.fromString(own.text)
      let kept = snapshots.get(path)
      if (!kept && existsSync(path)) snapshots.set(path, kept = ts.ScriptSnapshot.fromString(readFileSync(path, 'utf8')))
      return kept
    },
    fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories, ...(ts.sys.realpath ? { realpath: ts.sys.realpath } : {}),
  })
  const errors = () => {
    const counts = new Map<number, number>(), left = new Map<string, number>()
    for (const rules of [strict, loose]) {
      options = rules
      const mine = paths.filter((_, i) => isTestFile(files[i]!) === (rules === loose))
      for (const path of mine) for (const d of [...service.getSyntacticDiagnostics(path), ...service.getSemanticDiagnostics(path)]) {
        counts.set(d.code, (counts.get(d.code) ?? 0) + 1)
        left.set(relative(root, path), (left.get(relative(root, path)) ?? 0) + 1)
      }
    }
    options = strict
    return { counts, left }
  }
  const format = { ...ts.getDefaultFormatCodeSettings('\n'), indentSize: 2, semicolons: ts.SemicolonPreference.Remove }
  const preferences: import('typescript').UserPreferences = { quotePreference: 'single', importModuleSpecifierEnding: 'js', importModuleSpecifierPreference: 'relative', preferTypeOnlyAutoImports: true }

  const before = errors().counts
  let written = 0, rounds = 0, onlyAny: Place[] = [], needsName: Place[] = [], undecided: Place[] = []
  const unknownNames: Place[] = [], refused = new Set<string>(), unfixed = new Map<string, Place>()
  const place = (path: string, source: string, at: number, type: string): Place => {
    const name = /[\w$.]*[?)]?$/.exec(source.slice(0, at))?.[0] || source.slice(source.lastIndexOf('\n', at - 1) + 1).split('\n', 1)[0]!.trim().slice(0, 60)
    return { file: relative(root, path), line: lineAt(source, at), text: `${name}${type.trim().replace(/\s+/g, ' ').slice(0, 120)}` }
  }
  /** Writes the changes TypeScript can make sense of into the file's text, and says whether there were any. */
  const write = (path: string, changes: readonly Change[]): boolean => {
    const own = texts.get(path)!, source = own.text
    let known = importOnce(apartFromDefault(source, changes).filter((c) => !refused.has(`${path}\0${c.add}`)).sort((x, y) => x.at - y.at), new Set())
    const apply = () => {
      let text = '', from = 0
      const spans: { from: number; to: number; change: Change }[] = []
      for (const c of known) {
        text += source.slice(from, c.at)
        spans.push({ from: text.length, to: text.length + c.add.length, change: c })
        text += c.add; from = c.at + c.length
      }
      own.text = text + source.slice(from)
      own.version++ // even when back to the source: the service has seen the text between
      return spans
    }
    if (!known.length) return false
    let spans = apply()
    if (own.text === source) return false
    // `import { type URL }` hides the global URL that the code constructs. The type is the same without the import.
    const hidden = new Set(service.getSemanticDiagnostics(path).filter((d) => d.code === 1361)
      .map((d) => /'([\w$]+)'/.exec(ts.flattenDiagnosticMessageText(d.messageText, ' '))?.[1]).filter((name) => name !== undefined))
    if (hidden.size) { known = importOnce(known, hidden); spans = apply() }
    const lost = service.getSemanticDiagnostics(path).filter((d) => NO_SUCH_TYPE.has(d.code))
      .flatMap((d) => spans.filter((s) => d.start !== undefined && d.start >= s.from && d.start < s.to).map((s) => s.change))
    if (lost.length) {
      for (const c of new Set(lost)) { refused.add(`${path}\0${c.add}`); unknownNames.push(place(path, source, c.at, c.add)) }
      known = known.filter((c) => !lost.includes(c))
      apply()
    }
    own.text = oneComma(own.text)
    own.version++
    if (own.text === source) return false
    written += known.filter((c) => /\w/.test(c.add)).length
    return true
  }
  /** What a fix would change in a file. TypeScript's formatter fails on some types it makes itself (a record that JSDoc
   *  spreads over lines): each error is then fixed alone, and the ones it fails on are left to a person. */
  const changesOf = (path: string, name: string): readonly import('typescript').FileTextChanges[] => {
    try { return service.getCombinedCodeFix({ type: 'file', fileName: path }, name, format, preferences).changes } catch { /* one at a time, below */ }
    const all: import('typescript').FileTextChanges[] = [], taken = new Set<number>()
    for (const { start, length, code } of [...service.getSemanticDiagnostics(path), ...service.getSuggestionDiagnostics(path)]) {
      if (start === undefined || length === undefined) continue
      try {
        for (const { fixName, changes } of service.getCodeFixesAtPosition(path, start, start + length, [code], format, preferences)) {
          if (fixName !== name) continue
          // Two errors can ask for the same change: a parameter's type is one, wherever it is missed.
          const fresh = changes.map((file) => ({ ...file, textChanges: file.textChanges.filter((c) => !taken.has(c.span.start)) }))
          for (const file of fresh) for (const c of file.textChanges) if (file.fileName === path) taken.add(c.span.start)
          all.push(...fresh)
          break
        }
      } catch { const text = texts.get(path)!.text; unfixed.set(`${path}:${lineAt(text, start)}`, place(path, text, start, '')) }
    }
    return all
  }
  const fix = (path: string, name: string): boolean => {
    const source = texts.get(path)!.text, tree = service.getProgram()?.getSourceFile(path), changes = changesOf(path, name)
    // A fix may ask to change a file that is not being converted. That is not this tool's to do.
    const asked = changes.filter((c) => c.fileName === path).flatMap((c) => c.textChanges)
      // JSDoc exports every @typedef; TypeScript exports only what says so, and nothing inside a function.
      .map((c) => ({ at: c.span.start, length: c.span.length, add: name === 'convertTypedefToType' && !isInside(tree, c.span.start) ? c.newText.replace(/^(\s*)(interface|type)\b/, '$1export $2') : c.newText }))
      .filter((c) => !refused.has(`${path}\0${c.add}`))
    const test = isTestFile(relative(root, path)), parameters = test ? parameterEnds(tree) : null
    return write(path, onceEach(asked).filter((c) => {
      if (holdsAny(c.add) && name === INFERRED && parameters?.has(c.at)) return false
      if (holdsAny(c.add) || saysNothing(c.add)) onlyAny.push(place(path, source, c.at, c.add))
      else if (name === INFERRED && c.add.length > TYPE_MOST) needsName.push(place(path, source, c.at, c.add))
      else return true
      return false
    }))
  }
  const read = [...paths, ...alsoRead.map((file) => join(root, file))]
  const fromUse = (): boolean => {
    const program = service.getProgram()
    if (!program) return false
    let more = false
    const long: Place[] = [], open: Place[] = []
    for (const [path, { changes, undecided: starts }] of typesFromUse(program, paths, read)) {
      const source = texts.get(path)!.text
      open.push(...starts.map((at) => place(path, source, at, '')))
      if (write(path, changes.filter((c) => c.add.length <= TYPE_MOST || !long.push(place(path, source, c.at, c.add))))) more = true
    }
    needsName = long
    undecided = open
    return more
  }
  for (const path of paths) {
    const program = service.getProgram(), tree = program?.getSourceFile(path)
    if (program && tree) write(path, castsToCore(root, tree, program.getTypeChecker()))
  }
  for (let more = true; more && rounds < ROUNDS_MOST;) {
    more = false; rounds++; onlyAny = []
    for (const path of paths) for (const name of WRITTEN) if (fix(path, name)) more = true
    // One call's type becomes the next one's argument: what the program knows goes as far as it can before anything is inferred.
    for (let again = 0; again < ROUNDS_MOST && fromUse(); again++) more = true
    for (const path of paths) if (fix(path, INFERRED)) more = true
  }
  for (const [path, { text, version }] of texts) if (version && text !== readFileSync(path, 'utf8')) writeFileSync(path, text)
  const { counts: after, left } = errors()
  return { written, rounds, before, after, onlyAny, undecided, needsName, unknownNames, unfixed: [...unfixed.values()], left }
}
