// Single-source Rust -> TypeScript Wasm ABI generator (#1499).
//
// Parses every `#[unsafe(no_mangle)] pub [unsafe] extern "C" fn` export across `engine/core/src/**/*.rs`,
// preserves Cargo feature gates (`offline-tools`, `test-ffi`), and emits `engine/page/core-abi.d.ts` as the
// single authoritative TypeScript contract for `core.wasm` exports and `told` binary streams.
//
// Usage:
//   node engine/core/gen-abi.ts           (regenerates engine/page/core-abi.d.ts)
//   node engine/core/gen-abi.ts --check   (exits 1 if engine/page/core-abi.d.ts is out of sync)
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const engineDir = new URL('..', import.meta.url).pathname
const srcDir = join(engineDir, 'core', 'src')
const outFile = join(engineDir, 'page', 'core-abi.d.ts')

const RESERVED_TS = new Set([
  'in', 'for', 'let', 'var', 'new', 'do', 'if', 'else', 'this', 'with', 'case',
  'default', 'class', 'export', 'import', 'return', 'typeof', 'void', 'delete',
  'switch', 'try', 'catch', 'finally', 'throw', 'break', 'continue', 'function',
])

function walkRs(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'tests') continue
      walkRs(full, acc)
    } else if (entry.name.endsWith('.rs')) {
      acc.push(full)
    }
  }
  return acc.sort()
}

function rustTypeToTs(rustType: string) {
  const t = rustType.trim()
  if (!t || t === '()') return 'void'
  if (t === 'i64' || t === 'u64') return 'bigint'
  if (
    t === 'i32' || t === 'u32' || t === 'isize' || t === 'usize' ||
    t === 'f32' || t === 'f64' || t === 'i16' || t === 'u16' || t === 'i8' || t === 'u8' ||
    t === 'bool' || t.startsWith('*const ') || t.startsWith('*mut ')
  ) {
    return 'number'
  }
  throw new Error(`gen-abi: unsupported Rust FFI type "${t}"`)
}

function sanitizeParamName(name: string) {
  let clean = name.trim().replace(/^mut\s+/, '').replace(/^_+/, '')
  if (!clean) clean = 'arg'
  if (RESERVED_TS.has(clean)) clean = `${clean}_`
  return clean
}

/**
 * Finds the index immediately after the matching `}` for an opening `{` at `openIdx`,
 * skipping Rust line comments, nested block comments, strings, raw strings, and char literals.
 */
function findMatchingBraceEnd(text: string, openIdx: number) {
  let depth = 0
  let i = openIdx
  const n = text.length
  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    if (ch === '/' && next === '/') {
      const nl = text.indexOf('\n', i + 2)
      i = nl === -1 ? n : nl + 1
      continue
    }
    if (ch === '/' && next === '*') {
      let cdepth = 1
      i += 2
      while (i < n && cdepth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') { cdepth++; i += 2 }
        else if (text[i] === '*' && text[i + 1] === '/') { cdepth--; i += 2 }
        else i++
      }
      continue
    }
    // Raw string literals: r"...", r#"..."#, br#"..."#
    if ((ch === 'r' || (ch === 'b' && next === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]))) {
      let j = ch === 'b' ? i + 2 : i + 1
      let hashes = 0
      while (j < n && text[j] === '#') { hashes++; j++ }
      if (j < n && text[j] === '"') {
        const endDelim = `"${'#'.repeat(hashes)}`
        const close = text.indexOf(endDelim, j + 1)
        i = close === -1 ? n : close + endDelim.length
        continue
      }
    }
    if (ch === '"') {
      i++
      while (i < n) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === '"') { i++; break }
        i++
      }
      continue
    }
    if (ch === '\'') {
      // Distinguish char literal ('a', '\n', '\x7f', '\u{1234}') from lifetime ('a, 'static)
      if (text[i + 1] === '\\') {
        i += 2
        while (i < n && text[i] !== '\'' && text[i] !== '\n') i++
        if (i < n && text[i] === '\'') i++
        continue
      }
      if (i + 2 < n && text[i + 2] === '\'') {
        i += 3
        continue
      }
      i++
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  throw new Error('gen-abi: unmatched `{` while stripping #[cfg(test)] block')
}

/**
 * Strips every `#[cfg(test)] mod <name> { ... }` block and `#[cfg(test)] mod <name>;`
 * declaration without truncating subsequent items in the file.
 */
function stripCfgTest(text: string) {
  let out = ''
  let pos = 0
  const re = /^[ \t]*#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z0-9_]+\s*([;{])/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    out += text.slice(pos, m.index)
    if (m[1] === ';') {
      pos = re.lastIndex
    } else {
      const openIdx = re.lastIndex - 1
      pos = findMatchingBraceEnd(text, openIdx)
      re.lastIndex = pos
    }
  }
  out += text.slice(pos)
  return out
}

/**
 * Parses `#[cfg(...)]` attributes from an attribute block. Returns:
 * - `'test'` if `#[cfg(test)]` is present
 * - feature name string if `#[cfg(feature = "...")]` is present
 * - `null` if unconditional
 * Throws on unsupported compound `#[cfg(...)]` attributes so nothing is silently misclassified.
 */
function parseCfgFeature(attrs: string, context: string) {
  const cfgs = [...attrs.matchAll(/#\[cfg\(([^)]+)\)\]/g)].map((m) => m[1].trim())
  if (cfgs.length === 0) return null
  if (cfgs.some((c) => c === 'test')) return 'test'
  const features = new Set<string>()
  for (const cfg of cfgs) {
    const fm = /^feature\s*=\s*"([^"]+)"$/.exec(cfg)
    if (!fm) {
      throw new Error(`gen-abi: unsupported #[cfg(${cfg})] on ${context}; extend parseCfgFeature explicitly`)
    }
    features.add(fm[1])
  }
  if (features.size > 1) {
    throw new Error(`gen-abi: multiple distinct feature gates (${[...features].join(', ')}) on ${context}`)
  }
  return [...features][0]
}

/**
 * Dynamically discovers module-level Cargo feature gates by walking `mod <name>;` declarations
 * starting from `engine/core/src/lib.rs`, eliminating hardcoded module-gate tables that can drift.
 */
function discoverModuleFeatureGates() {
  const gates = new Map<string, string>()
  const visitModFile = (filePath: string, inheritedFeature: string | null) => {
    if (!existsSync(filePath)) return
    const rel = relative(srcDir, filePath).replace(/\\/g, '/')
    if (inheritedFeature) gates.set(rel, inheritedFeature)

    const raw = stripCfgTest(readFileSync(filePath, 'utf8'))
    const baseDir = filePath.endsWith('lib.rs') || filePath.endsWith('mod.rs')
      ? dirname(filePath)
      : join(dirname(filePath), rel.replace(/\.rs$/, ''))

    // Match optional leading attributes followed by `[pub(...)] mod <ident>;`
    const modRe = /((?:^[ \t]*#\[[^\n]*\]\s*\n)*)[ \t]*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z0-9_]+)\s*;/gm
    let m: RegExpExecArray | null
    while ((m = modRe.exec(raw)) !== null) {
      const attrs = m[1]
      const modName = m[2]
      const cfg = attrs ? parseCfgFeature(attrs, `${rel}:mod ${modName}`) : null
      if (cfg === 'test') continue
      const feature = cfg ?? inheritedFeature
      if (cfg && inheritedFeature && cfg !== inheritedFeature) {
        throw new Error(`gen-abi: nested conflicting feature gates (${inheritedFeature} vs ${cfg}) on ${rel}:mod ${modName}`)
      }

      // Check for explicit `#[path = "..."]` override
      const pathMatch = attrs.match(/#\[path\s*=\s*"([^"]+)"\]/)
      if (pathMatch) {
        const target = join(dirname(filePath), pathMatch[1])
        visitModFile(target, feature)
        continue
      }

      const fileChild = join(baseDir, `${modName}.rs`)
      const dirChild = join(baseDir, modName, 'mod.rs')
      if (existsSync(fileChild)) visitModFile(fileChild, feature)
      else if (existsSync(dirChild)) visitModFile(dirChild, feature)
    }
  }
  visitModFile(join(srcDir, 'lib.rs'), null)
  return gates
}

/** One `extern "C"` export: `params` and `ret` in TypeScript's types, `feature` the Cargo feature it needs, or 'browser'. */
export interface RustExport { name: string; file: string; feature: string; params: { name: string; type: string }[]; ret: string }

/** Extracts all `extern "C"` exports from `engine/core/src/**`. */
export function scanRustExports(): RustExport[] {
  const exportsList: RustExport[] = []
  const seenNames = new Map<string, string>()
  const moduleGates = discoverModuleFeatureGates()
  const files = walkRs(srcDir)

  for (const file of files) {
    const rel = relative(srcDir, file).replace(/\\/g, '/')
    const modGate = moduleGates.get(rel) ?? null
    const raw = stripCfgTest(readFileSync(file, 'utf8'))

    // Match attributes block leading up to `pub [unsafe] extern "C" fn name(params) [-> ret] {`
    const re = /((?:^[ \t]*#\[[^\n]*\]\s*\n)+)[ \t]*pub\s+(?:unsafe\s+)?extern\s+"C"\s+fn\s+([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:->\s*([^{]+?))?\s*\{/gm
    let m: RegExpExecArray | null
    while ((m = re.exec(raw)) !== null) {
      const attrs = m[1]
      if (!/no_mangle/.test(attrs)) continue
      const name = m[2]
      if (seenNames.has(name)) {
        throw new Error(`gen-abi: duplicate extern "C" export "${name}" in ${rel} and ${seenNames.get(name)}`)
      }
      seenNames.set(name, rel)

      // Determine Cargo feature gate (item-level + module-level)
      const itemCfg = parseCfgFeature(attrs, `${rel}:${name}`)
      if (itemCfg === 'test') continue
      if (itemCfg && modGate && itemCfg !== modGate) {
        throw new Error(`gen-abi: conflicting module (${modGate}) and item (${itemCfg}) feature gates on ${rel}:${name}`)
      }
      const feature = itemCfg ?? modGate

      // Parse parameter list (ignoring line comments inside multi-line param lists)
      const paramsRaw = m[3].replace(/\/\/[^\n]*/g, '').trim()
      const params: RustExport['params'] = []
      if (paramsRaw.length > 0) {
        for (const piece of paramsRaw.split(',')) {
          const trimmed = piece.trim()
          if (!trimmed) continue
          const colon = trimmed.indexOf(':')
          if (colon === -1) throw new Error(`gen-abi: malformed param "${trimmed}" in ${rel}:${name}`)
          const pname = sanitizeParamName(trimmed.slice(0, colon))
          const ptype = rustTypeToTs(trimmed.slice(colon + 1))
          params.push({ name: pname, type: ptype })
        }
      }
      // Deduplicate param names if a Rust fn had multiple `_` parameters
      const usedNames = new Set<string>()
      for (const p of params) {
        let candidate = p.name
        let suffix = 1
        while (usedNames.has(candidate)) {
          candidate = `${p.name}${suffix++}`
        }
        p.name = candidate
        usedNames.add(candidate)
      }

      const ret = rustTypeToTs(m[4] ?? '')
      exportsList.push({
        name,
        file: rel,
        feature: feature ?? 'browser',
        params,
        ret,
      })
    }
  }

  return exportsList
}

function formatSignature(exp: RustExport) {
  const args = exp.params.map((p) => `${p.name}: ${p.type}`).join(', ')
  return `  ${exp.name}(${args}): ${exp.ret}`
}

function renderGroup(items: RustExport[]) {
  const byFile = new Map<string, RustExport[]>()
  for (const item of items) {
    if (!byFile.has(item.file)) byFile.set(item.file, [])
    byFile.get(item.file)!.push(item)
  }
  const lines: string[] = []
  for (const [file, list] of [...byFile.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`  // ${file}`)
    for (const exp of list) {
      lines.push(formatSignature(exp))
    }
  }
  return lines.join('\n')
}

export function generateCoreAbiDts() {
  const all = scanRustExports()
  const browser = all.filter((e) => e.feature === 'browser')
  const offline = all.filter((e) => e.feature === 'offline-tools')
  const testFfi = all.filter((e) => e.feature === 'test-ffi')
  const known = new Set(['browser', 'offline-tools', 'test-ffi'])
  const unknown = all.filter((e) => !known.has(e.feature))
  if (unknown.length) {
    throw new Error(`gen-abi: unhandled Cargo feature(s): ${[...new Set(unknown.map((e) => e.feature))].join(', ')}`)
  }

  return `// GENERATED FILE — DO NOT EDIT BY HAND.
// Single-source Rust -> TypeScript Wasm ABI contract (#1499).
// Regenerate with: node engine/core/gen-abi.ts
// Verified against compiled core.wasm and Rust sources by: node engine/test/ffi-abi.mjs

/**
 * Exports always present in every \`core.wasm\` build (including slim \`--no-default-features\`
 * browser builds).
 */
export interface CoreBrowserExports {
  readonly memory: WebAssembly.Memory
${renderGroup(browser)}
}

/**
 * Exports enabled by Cargo feature \`offline-tools\` (default local/Node builds, omitted from
 * \`--browser\` builds).
 */
export interface CoreOfflineExports {
${renderGroup(offline)}
}

/**
 * Exports enabled by Cargo feature \`test-ffi\` (default local/Node builds, omitted from
 * \`--browser\` builds).
 */
export interface CoreTestExports {
${renderGroup(testFfi)}
}

/**
 * Full \`core.wasm\` export surface with all default Cargo features (\`offline-tools\` + \`test-ffi\`).
 */
export type CoreFullExports = CoreBrowserExports & CoreOfflineExports & CoreTestExports

/**
 * Runtime \`core.wasm\` export surface safe for both slim browser builds and full builds:
 * browser exports are required; \`offline-tools\` and \`test-ffi\` exports are optional.
 */
export type CoreExports = CoreBrowserExports & Partial<CoreOfflineExports> & Partial<CoreTestExports>

/**
 * Helper for declaring a typed subset of \`core.wasm\` exports with required and optional methods,
 * keeping every caller pinned to the single generated ABI without duplicating signatures.
 */
export type CoreSubset<
  Required extends keyof CoreFullExports,
  Optional extends keyof CoreFullExports = never,
> = Pick<CoreFullExports, 'memory' | Required> & Partial<Pick<CoreFullExports, Optional>>

/**
 * Binary record tags emitted in the \`bodies.out\` / \`told.ts\` word stream
 * (locked against \`engine/core/src/bodies/mod.rs\` & \`abi_check.rs\` by \`engine/test/ffi-abi.mjs\`).
 */
export type ToldStreamTag =
  | 1  // EDIT
  | 2  // BORN
  | 3  // GONE
  | 4  // DUST
  | 5  // MOVES
  | 6  // BROKE
  | 7  // FIRE
  | 8  // FLOW
  | 9  // BURST
  | 10 // STRUCK
  | 11 // LIVE
  | 12 // FIGURE
  | 14 // POSE
  | 15 // EDIT_BOXES
  | 16 // SKIN_CLIP
  | 17 // DISPLAY_CUT
  | 18 // FELLED
  | 19 // PLOUGH
  | 20 // EDIT_SKIP
  | 21 // WHEELS
  | 22 // SCRAPE
  | 23 // DRAWN

export interface ToldStreamLayout {
  readonly tag: ToldStreamTag
  readonly least: number
  readonly stride: number
  readonly offsets: Readonly<Record<string, number>>
}
`
}

// Keep --check usable in a clean checkout without a Wasm build. Only accept
// the simple constant match arms in kinds.rs. ffi-abi tests the compiled values.
function blastRules() {
  const kinds = readFileSync(join(srcDir, 'kinds.rs'), 'utf8')
  const scratch = readFileSync(join(srcDir, 'scratch.rs'), 'utf8')
  const ids = new Map([...kinds.matchAll(/pub const (\w+): u8 = (\d+);/g)].map(([, k, v]) => [k, Number(v)]))
  function table(name: string) {
    const body = kinds.split(`pub const fn ${name}(material: u8) -> i32 {`)[1].split('match material {')[1].split('}')[0]
    const values: (number | undefined)[] = Array(ids.get('MATERIALS')).fill(undefined)
    for (const arm of body.split(',').map(s => s.trim()).filter(Boolean)) {
      const [, keys, value] = arm.match(/^([A-Z_ |]+) => (\d+)$/) ?? []
      if (!keys) throw new Error(`Unsupported ${name} arm: ${arm}`)
      for (const key of keys.split(' | ')) {
        if (key === '_') return values.map(v => v ?? Number(value))
        if (!ids.has(key)) throw new Error(`Unknown material ${key}`)
        values[ids.get(key)!] = Number(value)
      }
    }
    throw new Error(`No default in ${name}`)
  }
  const [, radius] = scratch.match(/pub const BLAST_I32_MAX_RADIUS: i32 = (\d+);/) ?? []
  if (!radius) throw new Error('Missing blast radius bound')
  return `// Generated by node engine/core/gen-abi.ts from kinds.rs and scratch.rs.
export const BLAST_I32_MAX_RADIUS = ${radius}
export const BLAST_GIVES = [${table('gives').join(', ')}] as const
export const BLAST_CRUMBLES = [${table('crumbles').join(', ')}] as const
export const BLAST_MAX_GIVE = Math.max(...BLAST_GIVES)
`
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const checkOnly = process.argv.includes('--check')
  const generated = generateCoreAbiDts()
  const rules = blastRules()
  const rulesFile = join(engineDir, 'page', 'blast-rules.ts')
  if (checkOnly && (!existsSync(rulesFile) || readFileSync(rulesFile, 'utf8') !== rules)) {
    throw new Error('blast-rules.ts is stale. Run node engine/core/gen-abi.ts')
  }
  if (!checkOnly) writeFileSync(rulesFile, rules)
  if (checkOnly) {
    let existing = ''
    try { existing = readFileSync(outFile, 'utf8') } catch { existing = '' }
    if (existing !== generated) {
      console.error('gen-abi: engine/page/core-abi.d.ts is out of sync with engine/core/src/**. Run: node engine/core/gen-abi.ts')
      process.exit(1)
    }
    const all = scanRustExports()
    console.log(`gen-abi: engine/page/core-abi.d.ts matches Rust sources (${all.length} exports)`)
  } else {
    writeFileSync(outFile, generated)
    const all = scanRustExports()
    const b = all.filter((e) => e.feature === 'browser').length
    const o = all.filter((e) => e.feature === 'offline-tools').length
    const t = all.filter((e) => e.feature === 'test-ffi').length
    console.log(`gen-abi: wrote engine/page/core-abi.d.ts (${all.length} exports: ${b} browser, ${o} offline-tools, ${t} test-ffi)`)
  }
}
