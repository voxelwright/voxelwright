// Sources and selectors are repository-relative. The gate reads the working tree.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import type { Passes } from '../engine/page/plugins.ts'
import { ts, options } from './doc-options.ts'
import { mentions, REPO } from './doc-mentions.ts'
import { pageProblems, site } from './doc-site.ts'
import { format } from './json-merge.mjs'
import { fileURLToPath } from 'node:url'

process.chdir(fileURLToPath(new URL('..', import.meta.url)))

/** What a page is held to in one source: 'file', 'options', 'checks', 'types', 'types:A,B', 'lines:<pattern>', or the paths of some JSON fields. */
type Selector = string | (string[] & { startsWith?: undefined })
/** A page's sources, each with its selector. */
type Binding = Record<string, Selector>
/** The commit a page was last read against, and a digest of what each selector gave then. `checkPage` refuses a malformed one. */
interface Stamp { readonly verified?: string; readonly sources?: Record<string, string> }
/** What `project` reads of scripts/checks.mjs `CHECKS`. */
interface Check { name: string; skip?: string; local?: string; needsFile?: string }
/** The objects of a JSON file along the path to a field. */
interface Fields { [key: string]: Fields | undefined }
type Node = import('typescript').Node
type Statement = import('typescript').Statement
type TypeStatement = import('typescript').InterfaceDeclaration | import('typescript').TypeAliasDeclaration

const ignores: Record<string, Record<string, string>> = JSON.parse(readFileSync('guide/mention-ignores.json', 'utf8'))
const usage = 'node scripts/docs.ts [mentions | verify PAGE [PAGE ...] | generate PAGE [PAGE ...]]'
const action = process.argv[2]
const targets = [...new Set(process.argv.slice(3))]
const read = (path: string) => readFileSync(path, 'utf8')
const git = (...args: string[]) => execFileSync('git', args, {encoding: 'utf8'}).trimEnd()
const bindingSource = read('guide/bindings.json')
const bindings: Record<string, Binding> = JSON.parse(bindingSource)
// JSON.parse silently discards earlier selectors for a repeated path. Check the original keys too.
const bindingTree = ts.parseJsonText('guide/bindings.json', bindingSource)
function checkBindingKeys(node: Node): void {
  if (ts.isObjectLiteralExpression(node)) {
    const keys = new Set<string>()
    for (const { name } of node.properties as Iterable<import('typescript').ObjectLiteralElementLike & { name: import('typescript').StringLiteral }>) { // JSON has no other keys
      if (keys.has(name.text)) {
        const line = bindingTree.getLineAndCharacterOfPosition(name.getStart(bindingTree)).line + 1
        throw new Error(`guide/bindings.json:${line} duplicate binding for ${name.text}`)
      }
      keys.add(name.text)
    }
  }
  ts.forEachChild(node, checkBindingKeys)
}
checkBindingKeys(bindingTree)
// One line per page. Git's line merge still conflicts on neighbouring lines, so scripts/json-merge.mjs merges this file key by key.
const STAMPS = 'guide/stamps.json'
const stamps: Record<string, Stamp> = existsSync(STAMPS) ? JSON.parse(read(STAMPS)) : {}
const saveStamps = () => writeFileSync(STAMPS, format(Object.keys(stamps).sort().map(page => [page, stamps[page]])))
const front = (title: string, description: string) => ['---', `title: ${title}`, `description: ${description}`, '---', '']
// A literal default prints as code. A computed one is explained in the option's purpose.
const literal = (value: string) => /^['"]?[\w.-]*['"]?$/.test(value) ? `\`${value}\`` : 'computed'
function cli(title: string, description: string, command: string, fields: string[], row: (...values: string[]) => string[]) {
  return (rows: string[][]) => [
    ...front(title, description), `Run \`${command}\` with the following options.`, '',
    `| Option | ${fields.join(' | ')} |`, `| --- | ${fields.map(() => '---').join(' | ')} |`,
    ...rows.map(([name, ...values]) => `| \`--${name}\` | ${row(...values).join(' | ')} |`),
  ]
}
/** What prints each generated page from what its one source's selector gives. */
const generators: Record<string, ((value: never) => string[]) | undefined> = {
  'guide/check-cli.md': cli('Check runner', 'Every option of the root check runner, generated from scripts/check.ts.',
    'npm run check --', ['Type', 'Default', 'Purpose'], (purpose, type, value) => [type, literal(value), purpose]),
  'guide/checks.md': (rows: string[][]) => [
    ...front('Repository checks', 'Every check the root runner knows, whether CI runs it, and what it needs.'),
    'Use a name with `npm run check -- --only NAME`. The default CI run excludes local and skipped checks. A file prerequisite must exist even for a named run.', '',
    '| Name | Default run | Required file |', '| --- | --- | --- |',
    ...rows.map(([name, mode, file]) => `| \`${name}\` | ${mode} | ${file ? '\`' + file + '\`' : ''} |`),
  ],
  'guide/plugin-types.md': (declarations: string[]) => [
    ...front('Page plugin types', 'The TypeScript contract a page plugin implements, printed from engine/page/plugins.ts.'),
    `Local type declarations exported by the [page plugin registry](${REPO}/blob/main/engine/page/plugins.ts). See [Drawing from a page plugin](/render-passes) for a render pass example.`, '',
    '```ts', declarations.join('\n\n'), '```',
  ],
}

async function project(file: string, selector: Selector): Promise<unknown> {
  if (selector === 'file') return readFileSync(file)
  if (selector === 'options') return options(file, read(file))
  if (selector === 'checks') {
    const { CHECKS }: { CHECKS: readonly Check[] } = await import(new URL('../' + file, import.meta.url) as unknown as string /* import() makes text of a URL itself */)
    return CHECKS.map((c) => [c.name, c.skip ? 'skip' : c.local ? 'local' : 'ci', c.needsFile ?? ''])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  }
  const source = read(file)
  if (selector === 'types' || selector.startsWith?.('types:')) {
    return declarations(file, source, selector === 'types' ? null : selector.slice(6).split(','))
  }
  if (Array.isArray(selector)) {
    const json: Fields | undefined = JSON.parse(source)
    return selector.map(path => {
      const value = path.split('.').reduce((obj, key) => obj?.[key], json)
      if (value === undefined) throw Error(`missing JSON field ${path}`)
      return value
    })
  }
  if (!selector.startsWith('lines:')) throw Error(`unknown selector ${selector}`)
  const pattern = new RegExp(selector.slice('lines:'.length))
  const lines = source.split('\n').map(line => line.trim()).filter(line => pattern.test(line))
  if (!lines.length) throw Error(`no lines match ${pattern}`)
  return lines
}

function declarations(file: string, source: string, names: string[] | null) {
  // The parser keeps what it could not read here, which the public types leave out.
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true) as import('typescript').SourceFile & { parseDiagnostics: readonly unknown[] }
  if (tree.parseDiagnostics.length) throw Error('TypeScript parse failed')
  const printer = ts.createPrinter({removeComments: true})
  const found = (tree.statements.filter((s: Statement & Pick<TypeStatement, 'modifiers'>) => s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    && (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s))) as TypeStatement[])
    .filter((s) => !names || names.includes(s.name.text))
  if (names && found.length !== names.length) throw Error(`missing named type in ${file}: ${names.join(',')}`)
  return found.map((s) => printer.printNode(ts.EmitHint.Unspecified, s, tree))
}

// A hand-written page shows a schema as the source declares it: the ts fence after
// `{/* schema PATH Name,Name */}` is printed from those exported declarations. The
// marker is an MDX comment, so Mintlify renders nothing for it.
const schema = /^\{\/\* schema (\S+) ([\w,]+) \*\/\}\n```ts\n[\s\S]*?^```$/gm
const schemas = (body: string) => body.replace(schema, (_, file, names) =>
  `{/* schema ${file} ${names} */}\n\`\`\`ts\n${declarations(file, read(file), names.split(',')).join('\n\n')}\n\`\`\``)

function inventory() {
  const paths = git('ls-files', '--cached', '--others', '--exclude-standard', '--', '*README.md', '.agents/skills/*/SKILL.md', ':(glob)guide/*.md', ':(glob)guide/*.mdx',
    'AGENTS.md', 'CONTRIBUTING.md', 'DESIGN.md', 'CREDITS.md', 'DATA-LICENSES.md', 'engine/kit/*.md', 'engine/sf/*.md').split('\n').filter(Boolean)
  const errors = paths.filter(page => !Object.hasOwn(bindings, page)).map(page => `${page} needs a source in guide/bindings.json`)
  errors.push(...Object.keys(stamps).filter(page => !Object.hasOwn(bindings, page))
    .map(page => `${STAMPS} has a stamp for ${page}, which has no binding: delete the line`))
  errors.push(...site(paths, read('guide/docs.json')))
  if (errors.length) {
    console.error(errors.join('\n'))
    process.exit(1)
  }
}

// Keep the runnable specimen in reviewed code. Compare its body with the visible
// fence before running it so a Markdown edit cannot introduce a CI command.
function renderPassExample(passes: () => Pick<Passes, 'add' | 'remove'> & { draw(): void }) {
  const draws = passes()
  const calls: string[] = []
  draws.add('trail', () => calls.push('old'))
  draws.add('trail', () => calls.push('new'))
  draws.draw()
  assert.deepEqual(calls, ['new'])
  draws.remove('trail')
  draws.draw()
  assert.deepEqual(calls, ['new'])
}

async function example(page: string, content: string) {
  if (page !== 'guide/render-passes.md') return
  const code = content.match(/^```js\n([\s\S]+?)\n```$/m)?.[1]
  // Node runs this file with its types blanked out by spaces: `const calls          = []`.
  const specimen = renderPassExample.toString().split('\n').slice(1, -1).map(line => line.slice(2).replace(/ {2,}/g, ' ')).join('\n')
  assert.ok(code === specimen, 'copy the runnable example from renderPassExample in scripts/docs.ts')
  const { passes } = await import('../engine/page/plugins.ts')
  renderPassExample(passes as unknown as Parameters<typeof renderPassExample>[0] /* the example's passes read no encoder, so it hands `draw` none */)
}

function report(page: string, changed: string[], reasons: string[], sources: string[], base: string | undefined) {
  // A stamp travels with its page's line in guide/stamps.json through merges and
  // squash merges. Look up the commit that last wrote that line only on failure.
  const shallow = git('rev-parse', '--is-shallow-repository') === 'true'
  const line = '^  ' + JSON.stringify(page).replaceAll('.', '\\.') + ':'
  const start = shallow ? '' : git('log', '-1', '--format=%H', '-G', line, '--', STAMPS)
  const covered = [...new Set([...sources, ...changed])]
  const paths = [...new Set([...covered, page, 'guide/bindings.json', 'scripts/docs.ts'])]
  if (start && covered.length) {
    const edited = git('diff', '--name-only', start, '--', ...covered).split('\n').filter(Boolean)
    reasons.push('Covered files edited since verification: ' + (edited.join(', ') || 'none'))
  }
  console.error(`STALE ${page}\n  ${reasons.join('\n  ')}\n  Changed covered surfaces: ${changed.join(', ') || 'none'}`)
  if (!start && !base) console.error('  No local verification commit. Read the bound sources and page in full.')
  if (shallow) {
    console.error('  Shallow history: deepen this checkout to recover the full verification range.')
  }
  const range = start || base || 'HEAD'
  console.error(`  Read verification through working tree: git diff ${range} -- ${paths.join(' ')}`)
  console.error(`  After review: node scripts/docs.ts ${generators[page] ? 'generate' : 'verify'} ${page}`)
  process.exitCode = 1
}

/** Whether the page holds. With an action, a page that does is written and stamped. */
async function checkPage(page: string): Promise<boolean> {
  const sources = bindings[page]
  const content = existsSync(page) ? read(page) : ''
  const stamp = stamps[page]
  let previous: Record<string, string> = {}
  const reasons: string[] = []
  if (stamp) {
    const valid = stamp.sources && typeof stamp.sources === 'object' && !Array.isArray(stamp.sources)
      && (stamp.verified === undefined || /^[0-9a-f]{40}$/.test(stamp.verified))
    if (valid) previous = stamp.sources
    else reasons.push('invalid verification stamp')
  }
  const hashes: Record<string, string> = {}, values: unknown[] = [], invalid: string[] = []
  for (const [file, selector] of Object.entries(sources)) {
    try {
      const value = await project(file, selector)
      hashes[file] = createHash('sha256').update(JSON.stringify(selector)).update('\0')
        .update(Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex').slice(0, 32)
      values.push(value)
    } catch (e) { invalid.push(file); reasons.push(`${file}: ${(e as Error).message}`) }
  }
  if (!Object.keys(sources).length) reasons.push('empty binding')
  const changed = [...new Set([...Object.keys(previous), ...Object.keys(sources)])]
    .filter(file => previous[file] !== hashes[file] || invalid.includes(file))
  const generate = generators[page]
  let body = content
  if (generate && !reasons.length) {
    assert.equal(values.length, 1, 'a reference page has one source')
    body = generate(values[0] as never /* what the page's own selector gave */).join('\n') + '\n'
  } else if (!body.trim()) reasons.push('page missing or empty')
  else try {
    const printed = schemas(body)
    if (printed !== body && !action) reasons.push('a schema differs from its source declaration')
    body = printed
  } catch (e) { reasons.push(`schema: ${(e as Error).message}`) }
  if (/^guide\/[^/]+\.mdx?$/.test(page)) reasons.push(...pageProblems(page, body))
  reasons.push(...mentions(page, body, undefined, ignores[page]))
  try { await example(page, body) } catch (e) { reasons.push(`example failed: ${(e as Error).message}`) }
  const base = action && (!stamp?.verified || changed.length) ? git('rev-parse', 'HEAD') : stamp?.verified
  if (action && !reasons.length) {
    if (body !== content) writeFileSync(page, body)
    stamps[page] = {verified: base, sources: hashes}
    saveStamps()
    return true
  }
  if (!stamp?.verified) reasons.push('missing verification stamp')
  if (changed.length) reasons.push('binding differs from its verified surface')
  if (generate && body !== content) reasons.push('generated page differs from source')
  if (reasons.length) report(page, changed, reasons, Object.keys(sources), base)
  return !reasons.length
}

const HELP = `Usage: ${usage}

  (no arguments)             Check every bound page against its sources, mentions and Mintlify rules
  mentions                   Check paths, links, commands and flags mentioned in every bound page
  verify PAGE [PAGE ...]     Re-verify hand-written pages after reading their bound source changes
  generate PAGE [PAGE ...]   Regenerate generated reference pages from their sources
`

if (action === '--help' || action === '-h' || action === 'help') {
  process.stdout.write(HELP)
  process.exit(0)
}
if (action === 'mentions') {
  if (process.argv.length > 3) {
    console.error('"mentions" takes no arguments: run `node scripts/docs.ts mentions`.')
    process.exit(2)
  }
  inventory()
  const errors = Object.keys(bindings).flatMap(page => mentions(page, read(page), undefined, ignores[page]))
  if (errors.length) console.error(errors.join('\n'))
  else console.log(`Mentions current: ${Object.keys(bindings).length} pages.`)
  process.exit(errors.length ? 1 : 0)
}
if (process.argv.length > 2) {
  if (action !== 'verify' && action !== 'generate') {
    console.error(`Unknown action "${action}".\nUsage: ${usage}`)
    process.exit(2)
  }
  if (!targets.length) {
    console.error(`"${action}" needs at least one page path: run \`node scripts/docs.ts ${action} PAGE [PAGE ...]\`.`)
    process.exit(2)
  }
  // Every page is checked before the first is written: a mistyped second path must not leave the first one stamped.
  const refused = targets.flatMap(page => {
    if (!Object.hasOwn(bindings, page)) return [`"${page}" is not in guide/bindings.json: add a binding there before running "${action}".`]
    if (action === 'verify' && generators[page]) return [`"${page}" is a generated page: run \`node scripts/docs.ts generate ${page}\`.`]
    if (action === 'generate' && !generators[page]) return [`"${page}" is not a generated page: run \`node scripts/docs.ts verify ${page}\`.`]
    return []
  })
  if (refused.length) {
    console.error(refused.join('\n'))
    process.exit(2)
  }
}
inventory()
for (const page of action ? targets : Object.keys(bindings)) {
  if (await checkPage(page) && action) console.log(`Verified ${page}`)
}
if (!action && !process.exitCode) console.log(`Docs current: ${Object.keys(bindings).length} pages, ${Object.keys(generators).length} generated, 1 example passed.`)
