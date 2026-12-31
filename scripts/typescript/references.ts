// Finds the text that names a renamed file, in code, documents, configuration and escaped regular expressions.
//
// A reference is sure only when it resolves to a renamed file from the referring file's folder, the repository root or
// that package's root. Everything else that looks like a renamed file is returned with the reason it was left alone.
import { posix } from 'node:path'
import { packageRoot, ts } from './repo.ts'

/** Old path to new path. */
export type Renames = ReadonlyMap<string, string>

export type Reference = {
  /** Where the extension starts in the text, and the extension now there. */
  at: number
  ext: string
  /** The path as written. */
  text: string
} & (
  | { kind: 'sure'; to: string }
  /** `why` says what a person has to settle; `only` is the one tracked file whose path ends this way, when there is one. */
  | { kind: 'unsure'; why: string; only?: string }
)

const EXTENSION = 'mjs|cjs|jsx|js|mts|cts|tsx|ts'
const DOT_EXTENSION = new RegExp(String.raw`\\{0,2}\.(${EXTENSION})(?![\w-]|\.\w)`, 'g')
/** The path before that extension. Slashes, dots and dashes may be escaped, once (a regex) or twice (a regex in a string). */
const PATH_BEFORE = /(?:[\w@.*~/-]|\\{1,2}[/.-]|\$\{[^{}\n]*\})+$/
/** Longer than any path here; it keeps a megabyte of base64 on one line from being searched from every letter. */
const LONGEST = 300
const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/

export interface PathToken { start: number; at: number; text: string; ext: string }

export function* pathTokens(source: string): Generator<PathToken> {
  for (const m of source.matchAll(DOT_EXTENSION)) {
    const ext = m[1]!, before = PATH_BEFORE.exec(source.slice(Math.max(0, m.index - LONGEST), m.index))
    if (!before) continue
    let start = m.index - before[0].length
    // `\bdoor\.mjs`: the b belongs to the escape.
    if (source[start - 1] === '\\' && /^[a-z]/.test(before[0])) start++
    const at = m.index + m[0].length - ext.length
    if (start < m.index) yield { start, at, text: source.slice(start, at + ext.length), ext }
  }
}

/** Whether a module loader resolves this string, which it does only from the file's own folder. */
function isModulePath(source: string, start: number, end: number): boolean {
  const before = source.slice(Math.max(0, start - 40), start)
  if (/(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*["'`]$/.test(before)) return true
  return /\bnew\s+URL\s*\(\s*["'`]$/.test(before) && /^["'`]\s*,\s*import\.meta\.url/.test(source.slice(end, end + 40))
}

/** `join(here, 'mind', 'door.mjs')`: the quoted folders just before a quoted name, nearest last. */
function foldersBefore(source: string, start: number): string[] {
  const chain = /((?:(["'])[\w./-]+\2\s*,\s*)+)["']$/.exec(source.slice(Math.max(0, start - 200), start))
  return chain ? [...chain[1]!.matchAll(/(["'])([\w./-]+)\1/g)].map((m) => m[2]!) : []
}

const escapeRegex = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&')

export class ReferenceFinder {
  readonly files: ReadonlySet<string>
  readonly renames: Renames
  readonly #byName = new Map<string, string[]>()

  /** @param files the tracked files as they were before the renames */
  constructor(files: ReadonlySet<string>, renames: Renames) {
    this.files = files
    this.renames = renames
    for (const path of files) {
      const name = posix.basename(path)
      const same = this.#byName.get(name)
      if (same) same.push(path); else this.#byName.set(name, [path])
    }
  }

  /** What `token`, found in `source` (the text of `file`), refers to; null when it is not about a renamed file. */
  classify(file: string, source: string, token: PathToken): Reference | null {
    const found = { at: token.at, ext: token.ext, text: token.text }
    let path = token.text.replaceAll('\\', '')
    const end = token.at + token.ext.length
    // A page of this repository on GitHub, and `${root}/engine/x.mjs`: what follows is a path in the repository.
    path = path.replace(/^.*\/(?:blob|tree)\/[\w.-]+\//, '').replace(/^(?:\$\{[^}]*\}\/)+/, '')
    if (/\*|\$\{/.test(path)) return this.#pattern(file, path, found)

    const folder = posix.dirname(file)
    const starts = CODE.test(file) && isModulePath(source, token.start, end)
      ? [folder]
      : [...new Set([folder, '', packageRoot(this.files, file)])]
    const spelled = [path]
    if (starts.length > 1 || !path.includes('/')) {
      const folders = foldersBefore(source, token.start)
      for (let i = 0; i < folders.length; i++) spelled.push(posix.join(...folders.slice(i), path))
    }
    const hits = new Set<string>()
    if (!path.startsWith('/')) for (const start of starts) for (const s of spelled) {
      const full = posix.join(start, s)
      if (this.files.has(full)) hits.add(full)
    }
    const moved = [...hits].filter((hit) => this.renames.has(hit)), stay = [...hits].filter((hit) => !this.renames.has(hit))
    if (moved.length && !stay.length) {
      const ends = new Set(moved.map((hit) => posix.extname(this.renames.get(hit)!)))
      if (ends.size === 1) return { ...found, kind: 'sure', to: this.renames.get(moved[0]!)! }
    }
    if (moved.length) return { ...found, kind: 'unsure', why: `could be ${[...moved, ...stay].join(' or ')}` }
    if (stay.length) return null

    const tail = path.replace(/^(?:\.{0,2}\/)+/, '')
    const alike = (this.#byName.get(posix.basename(tail)) ?? []).filter((p) => p === tail || p.endsWith(`/${tail}`))
    const renamed = alike.filter((p) => this.renames.has(p))
    if (!renamed.length) return null
    const only = alike.length === 1 && tail.includes('/') ? alike[0] : undefined
    return { ...found, kind: 'unsure', why: `does not resolve from here; ${renamed.slice(0, 3).join(', ')} ends this way`, ...(only ? { only } : {}) }
  }

  #pattern(file: string, path: string, found: Pick<Reference, 'at' | 'ext' | 'text'>): Reference | null {
    const pattern = path.split(/(\*\*\/?|\*|\$\{[^}]*\})/).map((part, i) => (i % 2 ? (part.startsWith('*') && !part.startsWith('**') ? '[^/]*' : '.*') : escapeRegex(part))).join('')
    // `*.mjs` with no folder says nothing about which files it means.
    if (!/[\w]/.test(path.replace(/\$\{[^}]*\}/g, '').replace(/\.\w+$/, ''))) return null
    for (const start of new Set([posix.dirname(file), '', packageRoot(this.files, file)])) {
      const whole = new RegExp(`^${start && start !== '.' ? `${escapeRegex(start)}/` : ''}${pattern.replace(/^(?:\\\.)?\//, '')}$`)
      for (const old of this.renames.keys()) if (whole.test(old)) return { ...found, kind: 'unsure', why: `a pattern that matches ${old}` }
    }
    return null
  }

  *references(file: string, source: string): Generator<Reference> {
    for (const token of pathTokens(source)) {
      const reference = this.classify(file, source, token)
      if (reference) yield reference
    }
  }

  /** `source` with every sure reference renamed. `suffix` also takes a reference with a folder that ends exactly one tracked file's path. */
  rewrite(file: string, source: string, suffix = false): { text: string; rewritten: number; unsure: Extract<Reference, { kind: 'unsure' }>[] } {
    let text = '', from = 0, rewritten = 0
    const unsure: Extract<Reference, { kind: 'unsure' }>[] = []
    for (const r of this.references(file, source)) {
      const to = r.kind === 'sure' ? r.to : suffix && r.only ? this.renames.get(r.only) : undefined
      if (to === undefined) { if (r.kind === 'unsure') unsure.push(r); continue }
      text += source.slice(from, r.at) + posix.extname(to).slice(1)
      from = r.at + r.ext.length
      rewritten++
    }
    return { text: text + source.slice(from), rewritten, unsure }
  }

  /**
   * Regular expressions and extension strings in a code file that took a renamed file by its old name and refuse the
   * new one, such as `/\.mjs$/` in a folder walk: no path is written there, so no rewrite can find them.
   */
  extensionTests(file: string, source: string): { at: number; text: string; why: string }[] {
    if (!CODE.test(file) || !/js\b/.test(source)) return []
    const found: { at: number; text: string; why: string }[] = []
    const home = packageRoot(this.files, file)
    const near = [...this.renames].filter(([old]) => !home || old.startsWith(`${home}/`))
    const visit = (node: import('typescript').Node): void => {
      if (ts.isRegularExpressionLiteral(node) && node.text.includes('js')) {
        const close = node.text.lastIndexOf('/')
        const regex = new RegExp(node.text.slice(1, close), node.text.slice(close + 1).replace(/[gy]/g, ''))
        const lost = near.find(([old, to]) => [(p: string) => p, (p: string) => (home ? p.slice(home.length + 1) : p), posix.basename]
          .some((as) => regex.test(as(old)) && !regex.test(as(to))))
        if (lost) found.push({ at: node.getStart(tree), text: node.text, why: `matches ${lost[0]} but not ${lost[1]}` })
      } else if (ts.isStringLiteralLike(node) && /^\.(?:mjs|cjs|jsx?)$/.test(node.text) && near.some(([old]) => old.endsWith(node.text))) {
        found.push({ at: node.getStart(tree), text: node.getText(tree), why: 'an extension on its own' })
      }
      ts.forEachChild(node, visit)
    }
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false)
    visit(tree)
    return found
  }
}

export const lineAt = (source: string, at: number): number => source.slice(0, at).split('\n').length
