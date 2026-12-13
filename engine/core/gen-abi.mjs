// Single-source Rust -> TypeScript Wasm ABI generator (#1499).
//
// Parses every `#[unsafe(no_mangle)] pub [unsafe] extern "C" fn` export across `engine/core/src/**/*.rs`,
// preserves Cargo feature gates (`offline-tools`, `test-ffi`), and emits `engine/page/core-abi.d.ts` as the
// single authoritative TypeScript contract for `core.wasm` exports and `told` binary streams.
//
// Usage:
//   node engine/core/gen-abi.mjs           (regenerates engine/page/core-abi.d.ts)
//   node engine/core/gen-abi.mjs --check   (exits 1 if engine/page/core-abi.d.ts is out of sync)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const engineDir = new URL('..', import.meta.url).pathname
const srcDir = join(engineDir, 'core', 'src')
const outFile = join(engineDir, 'page', 'core-abi.d.ts')

/** Files whose entire module is gated by a Cargo feature in `lib.rs` or `ffi/mod.rs`. */
const MODULE_FEATURE_GATES = new Map([
  ['abi_check.rs', 'test-ffi'],
  ['water_ffi.rs', 'test-ffi'],
  ['ffi/bake.rs', 'offline-tools'],
  ['bake.rs', 'offline-tools'],
  ['hero_topology.rs', 'offline-tools'],
  ['hero_preqem.rs', 'offline-tools'],
  ['hero_qem.rs', 'offline-tools'],
  ['hero_surface.rs', 'offline-tools'],
  ['hero_format.rs', 'offline-tools'],
  ['hero_cut.rs', 'offline-tools'],
  ['source_gate.rs', 'offline-tools'],
])

const RESERVED_TS = new Set([
  'in', 'for', 'let', 'var', 'new', 'do', 'if', 'else', 'this', 'with', 'case',
  'default', 'class', 'export', 'import', 'return', 'typeof', 'void', 'delete',
  'switch', 'try', 'catch', 'finally', 'throw', 'break', 'continue', 'function',
])

function walkRs(dir, acc = []) {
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

function rustTypeToTs(rustType) {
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

function sanitizeParamName(name) {
  let clean = name.trim().replace(/^mut\s+/, '').replace(/^_+/, '')
  if (!clean) clean = 'arg'
  if (RESERVED_TS.has(clean)) clean = `${clean}_`
  return clean
}

/** Strips `#[cfg(test)]` trailing modules so test-only items are never treated as exports. */
function stripCfgTest(text) {
  const idx = text.search(/^#\[cfg\(test\)\]\s*\n\s*mod\s+/m)
  return idx === -1 ? text : text.slice(0, idx)
}

/** Extracts all `extern "C"` exports from `engine/core/src/**`. */
export function scanRustExports() {
  const exportsList = []
  const seenNames = new Map()
  const files = walkRs(srcDir)

  for (const file of files) {
    const rel = relative(srcDir, file).replace(/\\/g, '/')
    const modGate = MODULE_FEATURE_GATES.get(rel) ?? null
    const raw = stripCfgTest(readFileSync(file, 'utf8'))

    // Match attributes block leading up to `pub [unsafe] extern "C" fn name(params) [-> ret] {`
    const re = /((?:^[ \t]*#\[[^\n]*\]\s*\n)+)[ \t]*pub\s+(?:unsafe\s+)?extern\s+"C"\s+fn\s+([a-zA-Z0-9_]+)\s*\(([\s\S]*?)\)\s*(?:->\s*([^{]+?))?\s*\{/gm
    let m
    while ((m = re.exec(raw)) !== null) {
      const attrs = m[1]
      if (!/no_mangle/.test(attrs)) continue
      const name = m[2]
      if (seenNames.has(name)) {
        throw new Error(`gen-abi: duplicate extern "C" export "${name}" in ${rel} and ${seenNames.get(name)}`)
      }
      seenNames.set(name, rel)

      // Determine Cargo feature gate (item-level overrides/combines with module-level)
      let feature = modGate
      const cfgMatch = attrs.match(/#\[cfg\(feature\s*=\s*"([^"]+)"\)\]/)
      if (cfgMatch) feature = cfgMatch[1]
      if (/#\[cfg\(test\)\]/.test(attrs)) continue

      // Parse parameter list (ignoring line comments inside multi-line param lists)
      const paramsRaw = m[3].replace(/\/\/[^\n]*/g, '').trim()
      const params = []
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
      const usedNames = new Set()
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

function formatSignature(exp) {
  const args = exp.params.map((p) => `${p.name}: ${p.type}`).join(', ')
  return `  ${exp.name}(${args}): ${exp.ret}`
}

function renderGroup(items) {
  const byFile = new Map()
  for (const item of items) {
    if (!byFile.has(item.file)) byFile.set(item.file, [])
    byFile.get(item.file).push(item)
  }
  const lines = []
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

  return `// GENERATED FILE — DO NOT EDIT BY HAND.
// Single-source Rust -> TypeScript Wasm ABI contract (#1499).
// Regenerate with: node engine/core/gen-abi.mjs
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

export interface ToldStreamLayout {
  readonly tag: ToldStreamTag
  readonly least: number
  readonly stride: number
  readonly offsets: Readonly<Record<string, number>>
}
`
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const checkOnly = process.argv.includes('--check')
  const generated = generateCoreAbiDts()
  if (checkOnly) {
    let existing = ''
    try { existing = readFileSync(outFile, 'utf8') } catch { existing = '' }
    if (existing !== generated) {
      console.error('gen-abi: engine/page/core-abi.d.ts is out of sync with engine/core/src/**. Run: node engine/core/gen-abi.mjs')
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
