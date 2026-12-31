// Turns JavaScript files into TypeScript (#2877), one folder at a time.
//
//   node scripts/typescript/convert.ts <paths...> [--dry-run] [--with <file>]... [--suffix] [--no-types | --unchecked]
//
// 1. Renames each .mjs, .js, .cjs or .jsx file with `git mv`, and refuses, before touching anything, when a TypeScript
//    name is taken. Files that js-files.json says stay JavaScript are left out.
// 2. Rewrites every reference to them in every tracked text file, and lists the ones it could not settle (references.ts)
//    and the places that read, copy or load a renamed file as it is: a browser cannot run its types.
// 3. Adds the types a program can find: JSDoc's, what the callers pass and the code puts in (from-use.ts), and
//    TypeScript's own "infer from usage" fixes. A type that would hold `any` is never written; its place is listed
//    instead. The given files, what they import and the files that import them are loaded; a test that imports them is not.
//
//   --with <file>   also reads this file for how the converted functions are called (repeatable); it is not changed
//   --suffix        also rewrites a reference with a folder in it that matches the end of exactly one tracked path
//   --no-types      stops after step 2
//   --unchecked     puts `// @ts-nocheck` into each converted file that still has type errors, and lists those files
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { addTypes, uncheck } from './add-types.ts'
import { callersOf } from './callers.ts'
import { isJavaScript, readJsFiles, staysBecause } from './js-count.ts'
import { lineAt, ReferenceFinder } from './references.ts'
import { git, packageRoot, Refusal, ROOT, run, trackedFiles } from './repo.ts'

const NEW_EXTENSION: Record<string, string> = { '.mjs': '.ts', '.js': '.ts', '.cjs': '.cts', '.jsx': '.tsx' }

/** Old path to new path for the JavaScript under `paths`, or a Refusal that names everything in the way. */
export function planRenames(root: string, paths: string[], files: ReadonlySet<string>): { renames: Map<string, string>; kept: string[] } {
  const record = readJsFiles(root), renames = new Map<string, string>(), kept: string[] = [], problems: string[] = []
  for (const asked of paths) {
    const path = relative(root, resolve(root, asked)).replaceAll('\\', '/')
    const found = path === '' ? [...files] : files.has(path) ? [path] : [...files].filter((f) => f.startsWith(`${path}/`))
    const scripts = found.filter(isJavaScript)
    if (!scripts.length) problems.push(`${asked}: no tracked JavaScript there`)
    for (const script of scripts) {
      const why = staysBecause(record, script)
      if (why && files.has(path)) problems.push(`${script} stays JavaScript: ${why}`)
      else if (why) kept.push(`${script}: ${why}`)
      else renames.set(script, script.slice(0, -posix.extname(script).length) + NEW_EXTENSION[posix.extname(script)]!)
    }
  }
  const taken = new Map<string, string>()
  for (const [from, to] of renames) {
    const other = taken.get(to)
    if (other) problems.push(`${from} and ${other} would both become ${to}`)
    else if (files.has(to) || existsSync(join(root, to))) problems.push(`${from}: ${to} is taken`)
    taken.set(to, from)
    const declaration = from.replace(/\.(m|c)?jsx?$/, '.d.$1ts')
    if (files.has(declaration)) problems.push(`${from}: move the types of ${declaration} into it and delete that file first`)
    const home = packageRoot(files, from), manifest = home ? `${home}/package.json` : 'package.json'
    if (from.endsWith('js') && !from.endsWith('.cjs') && files.has(manifest) && JSON.parse(readFileSync(join(root, manifest), 'utf8')).type !== 'module') {
      problems.push(`${from}: ${manifest} does not say "type": "module", so Node would read ${to} as CommonJS`)
    }
  }
  if (problems.length) throw new Refusal(problems.join('\n'))
  return { renames, kept }
}

/** A tracked file's text; null for what no reference is kept in: a link, a binary, a lockfile, a file missing from disk. */
function textOf(root: string, path: string): string | null {
  const full = join(root, path)
  if (/(?:^|\/)package-lock\.json$|\.lock$/.test(path) || !existsSync(full) || !lstatSync(full).isFile()) return null
  const bytes = readFileSync(full)
  return bytes.includes(0) ? null : bytes.toString('utf8')
}

export interface Unsettled { file: string; line: number; text: string; why: string }

const READS = /\b(?:readFile|readFileSync|createReadStream|copyFile|copyFileSync|cp|cpSync)\s*\(/, LOADS = /<script\b[^>]*\bsrc=|\.(?:register|addModule)\s*\(/
/**
 * Lines that read or copy a renamed file as text, or give a browser its new name. No type check and no `same-code`
 * sees these: a browser that is sent types stops at the first one.
 */
export function rawUses(text: string, renames: ReadonlyMap<string, string>): { line: number; text: string }[] {
  const names = new Set([...renames.values()].map((to) => posix.basename(to)))
  return text.split('\n').flatMap((line, k) => {
    if (!(READS.test(line) && !line.includes('stripTypeScriptTypes')) && !LOADS.test(line)) return []
    return [...line.matchAll(/[\w.-]+\.c?tsx?\b/g)].filter((m) => names.has(m[0])).map((m) => ({ line: k + 1, text: m[0] }))
  })
}

/** Every tracked file whose text changes, by its old path, and what a person has to settle. */
export function planReferences(root: string, files: ReadonlySet<string>, renames: ReadonlyMap<string, string>, suffix: boolean) {
  const finder = new ReferenceFinder(files, renames), texts = new Map<string, string>(), unsettled: Unsettled[] = [], extensionTests: Unsettled[] = [], raw: Unsettled[] = []
  let rewritten = 0
  for (const file of files) {
    // These tools' own comments and tests name files as examples.
    if (file.startsWith('scripts/typescript/')) continue
    const source = textOf(root, file)
    if (source === null || !/\.(?:mjs|cjs|jsx?)/.test(source)) continue
    const done = finder.rewrite(file, source, suffix)
    rewritten += done.rewritten
    if (done.text !== source) texts.set(file, done.text)
    const at = renames.get(file) ?? file
    for (const r of done.unsure) unsettled.push({ file: at, line: lineAt(source, r.at), text: r.text, why: r.why })
    for (const r of finder.extensionTests(file, done.text)) extensionTests.push({ file: at, line: lineAt(done.text, r.at), text: r.text, why: r.why })
    if (done.text !== source) for (const r of rawUses(done.text, renames)) raw.push({ file: at, line: r.line, text: r.text, why: 'strip its types here if a browser or a vm runs it, and keep the address a page loads' })
  }
  return { texts, unsettled, extensionTests, raw, rewritten }
}

const tally = (counts: ReadonlyMap<number, number>) => [...counts].sort((a, b) => b[1] - a[1]).map(([code, n]) => `TS${code} ${n}`).join(', ') || 'none'
const total = (counts: ReadonlyMap<number, number>) => [...counts.values()].reduce((sum, n) => sum + n, 0)

function main(): number {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: 'string', default: ROOT }, 'dry-run': { type: 'boolean', default: false }, with: { type: 'string', multiple: true, default: [] },
      suffix: { type: 'boolean', default: false }, 'no-types': { type: 'boolean', default: false }, unchecked: { type: 'boolean', default: false },
    },
  })
  if (!positionals.length) throw new Refusal('usage: node scripts/typescript/convert.ts <paths...> [--dry-run] [--with <file>]... [--suffix] [--no-types | --unchecked]')
  if (values['no-types'] && values.unchecked) throw new Refusal('--unchecked needs the types: leave out --no-types')
  const root = resolve(values.root), files = trackedFiles(root), started = performance.now()
  for (const file of values.with) if (!existsSync(join(root, file)) || !statSync(join(root, file)).isFile()) throw new Refusal(`--with ${file}: no such file`)
  const { renames, kept } = planRenames(root, positionals, files)
  const { texts, unsettled, extensionTests, raw, rewritten } = planReferences(root, files, renames, values.suffix)

  for (const line of kept) console.log(`stays JavaScript: ${line}`)
  for (const [from, to] of renames) console.log(`${values['dry-run'] ? 'would rename' : 'renamed'} ${from} -> ${to}`)
  if (!values['dry-run']) {
    for (const [from, to] of renames) git(root, 'mv', '--', from, to)
    for (const [file, text] of texts) writeFileSync(join(root, renames.get(file) ?? file), text)
  }
  console.log(`\n${rewritten} references ${values['dry-run'] ? 'to rewrite' : 'rewritten'} in ${texts.size} files`)
  for (const file of texts.keys()) console.log(`  ${renames.get(file) ?? file}`)
  console.log(`\n${unsettled.length} places to settle by hand${unsettled.length ? ':' : ''}`)
  for (const u of unsettled) console.log(`  ${u.file}:${u.line} ${u.text}: ${u.why}`)
  console.log(`\n${extensionTests.length} places that test a file's extension and may now pass a renamed file by${extensionTests.length ? ':' : ''}`)
  for (const u of extensionTests) console.log(`  ${u.file}:${u.line} ${u.text}: ${u.why}`)
  console.log(`\n${raw.length} places that read, copy or load a renamed file as it is${raw.length ? ':' : ''}`)
  for (const u of raw) console.log(`  ${u.file}:${u.line} ${u.text}: ${u.why}`)

  if (!values['dry-run'] && !values['no-types']) {
    const converted = new Set(renames.values()), callers = callersOf(root, trackedFiles(root), converted)
    const typed = addTypes(root, [...converted], [...new Set([...values.with.map((file) => renames.get(file) ?? file), ...callers])])
    console.log(`\n${callers.length} other files that import them were read for how they are called`)
    console.log(`\n${typed.written} types added in ${typed.rounds} rounds. TypeScript errors in the converted files:`)
    console.log(`  after renaming:         ${total(typed.before)} (${tally(typed.before)})`)
    console.log(`  after automatic typing: ${total(typed.after)} (${tally(typed.after)})`)
    console.log(`\n${typed.onlyAny.length} places where inference gave only \`any\`, or a type that fits no use (\`object\`, \`null\`), so nothing was written${typed.onlyAny.length ? ':' : ''}`)
    for (const place of typed.onlyAny) console.log(`  ${place.file}:${place.line} ${place.text}`)
    if (typed.undecided.length) console.log(`\n${typed.undecided.length} places that start empty, filled with something the program does not decide:`)
    for (const place of typed.undecided) console.log(`  ${place.file}:${place.line} ${place.text}`)
    if (typed.needsName.length) console.log(`\n${typed.needsName.length} places whose type is too long to write in place, and needs a name:`)
    for (const place of typed.needsName) console.log(`  ${place.file}:${place.line} ${place.text}`)
    if (typed.unknownNames.length) console.log(`\n${typed.unknownNames.length} JSDoc types that name nothing TypeScript can find, so nothing was written:`)
    for (const place of typed.unknownNames) console.log(`  ${place.file}:${place.line} ${place.text}`)
    if (typed.unfixed.length) console.log(`\n${typed.unfixed.length} places where TypeScript's own fix fails, so nothing was written:`)
    for (const place of typed.unfixed) console.log(`  ${place.file}:${place.line} ${place.text}`)
    if (values.unchecked) {
      for (const file of typed.left.keys()) uncheck(root, file)
      console.log(`\n${typed.left.size} converted files still have errors and are not checked (// @ts-nocheck):`)
      for (const [file, n] of [...typed.left].sort((a, b) => b[1] - a[1])) console.log(`  ${file} ${n}`)
    }
  }
  console.log(`\n${((performance.now() - started) / 1000).toFixed(1)} s, ${Math.round(process.resourceUsage().maxRSS / 1024)} MB at most`)
  return 0
}

if (import.meta.main) await run(main)
