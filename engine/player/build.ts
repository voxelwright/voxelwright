// The player as static files (#419): everything player/index.html needs, in one folder that any host of plain
// files can serve.
//
//   node player/build.ts [--out dist]
//
// The page server strips the types from each .ts as it is asked for (serve.ts). A host of plain files cannot, and
// would send .ts as a video: so the same stripper (Node's own) is run here once, over every module the player
// reaches, and each address that ends in .ts is written with .js. Nothing is bundled or made smaller: what runs is
// what is in page/, file for file. The folder keeps the engine's own layout (player/, page/, probe/), so that the
// addresses modules ask for beside themselves (a worker, the core) are right wherever the folder is put.
import { stripTypeScriptTypes } from 'node:module'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, gzipSync } from 'node:zlib'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name: string, fallback: string) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
/** An address beside the module that names it, ending in .ts: what is imported, and what a worker is started from. */
export const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.ts\b/g
const js = (text: string) => text.replace(NAMED, '$1$2$3.js')
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]))

export interface MissingImport {
  from: string
  specifier: string
  target: string
}

export interface WalkPlayerOptions {
  /** Override file reading for engine-root-relative paths (returning `undefined` falls back to disk). */
  read?: (relPath: string) => string | undefined
  /** Called for each emitted text file during a real build. */
  emit?: (relPath: string, body: string) => void
  /** Optional cache of stripped TypeScript text keyed by absolute file path (bypassed for `read` overrides). */
  cache?: Map<string, string>
}

export interface PlayerModuleGraph {
  modules: Set<string>
  missing: MissingImport[]
}

/**
 * Walks every module the static player reaches from `player/index.html`, `player/host.html`, `blocks/renderer.ts`,
 * and `kit/src/`, scanning stripped TypeScript with `NAMED` exactly as the CLI build does.
 */
export function walkPlayerModules(engineRoot = root, options: WalkPlayerOptions = {}): PlayerModuleGraph {
  const { read, emit, cache } = options
  const readRaw = (relPath: string): string | null => {
    const custom = read?.(relPath)
    if (custom !== undefined) return custom
    const full = resolve(engineRoot, relPath)
    return existsSync(full) ? readFileSync(full, 'utf8') : null
  }
  const readStripped = (relPath: string): string | null => {
    const custom = read?.(relPath)
    if (custom !== undefined) return stripTypeScriptTypes(custom)
    const key = resolve(engineRoot, relPath)
    const hit = cache?.get(key)
    if (hit !== undefined) return hit
    if (!existsSync(key)) return null
    const text = stripTypeScriptTypes(readFileSync(key, 'utf8'))
    cache?.set(key, text)
    return text
  }
  // Every module the player's page reaches, each stripped once. Imports of types alone are gone with the types, so they bring nothing in.
  const pages = ['player/index.html', 'player/host.html'], modules = new Set<string>(), todo: string[] = []
  const origin = new Map<string, { from: string; specifier: string }>(), missing: MissingImport[] = []
  const reach = (from: string, text: string) => {
    const fromDir = resolve(engineRoot, dirname(from))
    for (const [, , , path] of text.matchAll(NAMED)) {
      const to = relative(engineRoot, resolve(fromDir, `${path}.ts`))
      if (!modules.has(to)) {
        modules.add(to)
        origin.set(to, { from, specifier: `${path}.ts` })
        todo.push(to)
      }
    }
  }
  for (const page of pages) {
    const text = readRaw(page)
    if (text === null) { missing.push({ from: '<entry>', specifier: page, target: page }); continue }
    reach(page, text)
    emit?.(page, js(text))
  }
  // The Voxelmorphism kit's renderer (#430) is built beside them: a page that uses the kit imports blocks/renderer.js.
  modules.add('blocks/renderer.ts'); todo.push('blocks/renderer.ts')
  // The kit itself (#434) beside its renderer: its modules with their .ts addresses written .js (the renderer they import is
  // reached above), and its stylesheet and fonts as they are. Its showcase, tools and notes stay out.
  for (const file of files(join(engineRoot, 'kit/src')).map((f) => relative(engineRoot, f))) {
    // A module of the kit renamed to TypeScript (#2877) is stripped with the rest below, never copied as it is.
    if (file.endsWith('.ts') && !file.endsWith('.d.ts')) { if (!modules.has(file)) { modules.add(file); todo.push(file) } }
    else if (file.endsWith('.js')) {
      const text = readRaw(file)
      if (text === null) continue
      reach(file, text)
      emit?.(file, js(text))
    } else if (emit) {
      const text = readRaw(file)
      if (text !== null) emit(file, text)
    }
  }
  while (todo.length) {
    const path = todo.pop()
    if (path === undefined) break
    const text = readStripped(path)
    if (text === null) {
      const via = origin.get(path)
      missing.push({ from: via?.from ?? '<entry>', specifier: via?.specifier ?? path, target: path })
      continue
    }
    reach(path, text)
    emit?.(path.replace(/\.ts$/, '.js'), js(text))
  }
  return { modules, missing }
}

function main(): void {
  const out = resolve(root, arg('out', 'dist'))
  rmSync(out, { recursive: true, force: true })
  const put = (path: string, body: string) => { mkdirSync(dirname(join(out, path)), { recursive: true }); writeFileSync(join(out, path), body) }
  const { modules, missing } = walkPlayerModules(root, { emit: put })
  if (missing.length) {
    const first = missing[0]
    throw new Error(`Missing module ${first.target} referenced by ${first.from} (${first.specifier})`)
  }
  // Of the fonts only the files the stylesheet names, with Plex's OFL.txt beside its own.
  const sheet = readFileSync(join(root, 'kit/voxelmorphism.css'), 'utf8')
  put('kit/voxelmorphism.css', sheet)
  for (const [, font] of sheet.matchAll(/url\("?(fonts\/[^")]+)/g)) {
    cpSync(join(root, 'kit', font), join(out, 'kit', font))
    const licence = join('kit', dirname(font), 'OFL.txt')
    if (existsSync(join(root, licence))) cpSync(join(root, licence), join(out, licence))
  }
  cpSync(join(root, 'page/valet'), join(out, 'page/valet'), { recursive: true })
  if (!existsSync(join(root, 'page/core.wasm'))) { console.error('page/core.wasm is not built: npm run core'); process.exit(1) }
  cpSync(join(root, 'page/core.wasm'), join(out, 'page/core.wasm'))
  cpSync(join(root, 'player/scenes'), join(out, 'player/scenes'), { recursive: true })

  // What was written, and what it weighs as a host would send it.
  let raw = 0, gz = 0, br = 0
  for (const file of files(out)) { const body = readFileSync(file); raw += statSync(file).size; gz += gzipSync(body, { level: 9 }).length; br += brotliCompressSync(body).length }
  const kb = (n: number) => `${(n / 1024).toFixed(0)} KB`
  console.log(`${relative(process.cwd(), out) || '.'}: ${files(out).length} files, ${modules.size} modules (${[...modules].sort().join(' ')})`)
  console.log(`${kb(raw)} as written, ${kb(gz)} gzip, ${kb(br)} brotli. Open player/index.html from any host of plain files.`)
}

const isMain = () => {
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url) }
}
if (isMain()) main()
