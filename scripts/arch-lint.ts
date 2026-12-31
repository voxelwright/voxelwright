#!/usr/bin/env node
// One-way 3-layer architectural import linter (#1508, #1509).
//
// Enforces the strict monorepo dependency DAG across all JS/TS modules in `engine/`, `kits/`, and `games/`:
//   1. `engine/` MUST NOT import from `kits/` or `games/`
//   2. `kits/` MUST NOT import from `games/`
//   3. `games/voxels-world/src/` MUST NOT import from `games/voxels-world/places/*`
//   4. `games/sandbox/` MUST NOT import from `games/voxels-world/` or `kits/open-world/`
//
// Parses candidate source files with the real TypeScript compiler AST (`ts.createSourceFile`) so static
// `import`/`export ... from`, dynamic `import(...)`, `require(...)`, and `new URL(..., import.meta.url)`
// are caught accurately with zero false positives in comments or string literals.
//
// Usage:
//   node scripts/arch-lint.ts [--root <dir>]
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

type Node = import('typescript').Node

/** What a module names in one place: the specifier, its line, and how it is named ('import', 'require', 'new-url'...). */
export interface Specifier { specifier: string; line: number; kind: string }
/** An import that crosses a boundary: the rule it breaks, the path it leads to, and what to do. */
export interface Violation extends Specifier { file: string; rule: string; target: string; help: string }

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', 'target', '.git', '.check', 'dist', 'dist-sf'])

function loadTypeScript(): typeof import('typescript') {
  const candidate = join(REPO_ROOT, 'engine', 'package.json')
  if (existsSync(candidate)) {
    try {
      const req = createRequire(candidate)
      return req('typescript')
    } catch {
      // Fall through to error message.
    }
  }
  throw new Error(
    'arch-lint: could not load "typescript" from engine/node_modules. Run `node scripts/worktree-link.ts`.',
  )
}

const ts = loadTypeScript()

function toPosix(p: string) {
  return p.split(sep).join('/')
}

function walkSources(rootDir: string, relDir: string, out: string[] = []) {
  const absDir = join(rootDir, relDir)
  if (!existsSync(absDir)) return out
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('dist-')) continue
      walkSources(rootDir, join(relDir, entry.name), out)
    } else if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name))) {
      out.push(toPosix(join(relDir, entry.name)))
    }
  }
  return out
}

function scriptKindFor(filePath: string) {
  const ext = extname(filePath)
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

/**
 * Extracts all static/dynamic module and asset-URL specifiers from a JS/TS file using TypeScript's AST.
 * @param {string} relPath
 * @param {string} sourceText
 * @returns {Array<{ specifier: string, line: number, kind: string }>}
 */
export function extractSpecifiers(relPath: string, sourceText: string): Specifier[] {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, false, scriptKindFor(relPath))
  const found: Specifier[] = []

  const record = (node: Node, specifier: string, kind: string) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    found.push({ specifier, line: pos.line + 1, kind })
  }

  const isImportMetaProp = (expr: Node, propName: string) =>
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === propName &&
    ts.isMetaProperty(expr.expression) &&
    expr.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    expr.expression.name.text === 'meta'

  const visit = (node: Node): void => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier, node.moduleSpecifier.text, 'import')
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier, node.moduleSpecifier.text, 'export-from')
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      record(node.moduleReference.expression, node.moduleReference.expression.text, 'import-equals')
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      record(node.argument.literal, node.argument.literal.text, 'import-type')
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]
        if (ts.isStringLiteralLike(arg0)) record(arg0, arg0.text, 'dynamic-import')
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]
        if (ts.isStringLiteralLike(arg0)) record(arg0, arg0.text, 'require')
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'require' &&
        node.expression.name.text === 'resolve' &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        record(node.arguments[0], node.arguments[0].text, 'require-resolve')
      } else if (
        isImportMetaProp(node.expression, 'resolve') &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        record(node.arguments[0], node.arguments[0].text, 'import-meta-resolve')
      }
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments &&
      node.arguments.length >= 2 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      isImportMetaProp(node.arguments[1], 'url')
    ) {
      record(node.arguments[0], node.arguments[0].text, 'new-url')
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return found
}

/**
 * Resolves a module specifier imported by `importerRel` (repo-relative POSIX path) to a
 * repo-relative POSIX target path, or `null` for external packages / `node:*` / URLs.
 */
function resolveTarget(importerRel: string, specifier: string) {
  if (!specifier || specifier.startsWith('node:') || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null
  const clean = specifier.split(/[?#]/)[0]
  if (!clean) return null
  if (clean.startsWith('.')) {
    const joined = toPosix(normalize(join(dirname(importerRel), clean)))
    if (joined.startsWith('../') || joined === '..') return null
    return joined
  }
  if (clean.startsWith('/')) {
    return clean.replace(/^\/+/, '')
  }
  // Treat bare layer prefixes (`kits/...`, `games/...`, `engine/...`) as repo-layer paths too.
  if (/^(?:engine|kits|games|services)(?:\/|$)/.test(clean)) {
    return clean
  }
  return null
}

// Forbidden path segments cannot come from the importer's directory. A token
// missing from the raw text must contain an escaped character or span a line
// continuation. Control escapes such as \t cannot produce their letter.
export function prefilterForTokens(tokens: readonly string[]): RegExp {
  const literals = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const identity = [...new Set(tokens.join(''))].join('').replace(/[bfnrtv]/g, '').replace(/[-\\\]^]/g, '\\$&')
  const escapes = String.raw`\\[ux0-7\r\n\u2028\u2029${identity}]`
  return new RegExp([...literals, escapes].join('|'))
}

const RULES = [
  {
    id: 'engine-no-kits-or-games',
    requiredTokens: ['kits', 'games'],
    matchesImporter: (file: string) => file.startsWith('engine/'),
    isForbiddenTarget: (target: string) =>
      target === 'kits' || target.startsWith('kits/') || target === 'games' || target.startsWith('games/'),
    help: 'Layer 1 (`engine/`) must remain reusable and game-agnostic; move shared gameplay into `kits/` or invert control via `createEngine` / `engine.use(...)`.',
  },
  {
    id: 'kits-no-games',
    requiredTokens: ['games'],
    matchesImporter: (file: string) => file.startsWith('kits/'),
    isForbiddenTarget: (target: string) => target === 'games' || target.startsWith('games/'),
    help: 'Layer 2 (`kits/`) may import only from `engine/` or sibling `kits/`; pass game-specific data/hooks through plugin options or `PlaceManifest`.',
  },
  {
    id: 'voxels-world-src-no-places',
    requiredTokens: ['places'],
    matchesImporter: (file: string) => file.startsWith('games/voxels-world/src/'),
    isForbiddenTarget: (target: string) =>
      target === 'games/voxels-world/places' ||
      target.startsWith('games/voxels-world/places/') ||
      target === 'places' ||
      target.startsWith('places/'),
    help: '`games/voxels-world/src/` must stay Place-agnostic; load any Place manifest dynamically via `loadPlaceManifest(...)` instead of importing from `places/*`.',
  },
  {
    id: 'sandbox-decoupled',
    requiredTokens: ['voxels-world', 'open-world'],
    matchesImporter: (file: string) => file.startsWith('games/sandbox/'),
    isForbiddenTarget: (target: string) =>
      target === 'games/voxels-world' ||
      target.startsWith('games/voxels-world/') ||
      target === 'kits/open-world' ||
      target.startsWith('kits/open-world/'),
    help: '`games/sandbox/` is the Layer-1 + `kits/vehicles/` decoupling canary; it must never import from `games/voxels-world/` or `kits/open-world/`.',
  },
].map((rule) => ({ ...rule, prefilter: prefilterForTokens(rule.requiredTokens) }))

/**
 * Lints all JS/TS files under `engine/`, `kits/`, and `games/` inside `rootDir`.
 * @param {string} rootDir
 * @returns {{ scannedFiles: number, violations: Array<{ file: string, line: number, rule: string, kind: string, specifier: string, target: string, help: string }> }}
 */
export function lintWorkspace(rootDir: string = REPO_ROOT): { scannedFiles: number; violations: Violation[] } {
  const absRoot = resolve(rootDir)
  const files = [
    ...walkSources(absRoot, 'engine'),
    ...walkSources(absRoot, 'kits'),
    ...walkSources(absRoot, 'games'),
  ].sort()

  const violations: Violation[] = []
  for (const relFile of files) {
    const activeRules = RULES.filter((r) => r.matchesImporter(relFile))
    if (activeRules.length === 0) continue
    const sourceText = readFileSync(join(absRoot, relFile), 'utf8')
    if (activeRules.every((rule) => !rule.prefilter.test(sourceText))) continue
    const specs = extractSpecifiers(relFile, sourceText)
    for (const item of specs) {
      const target = resolveTarget(relFile, item.specifier)
      if (!target) continue
      for (const rule of activeRules) {
        if (rule.isForbiddenTarget(target)) {
          violations.push({
            file: relFile,
            line: item.line,
            rule: rule.id,
            kind: item.kind,
            specifier: item.specifier,
            target,
            help: rule.help,
          })
        }
      }
    }
  }

  return { scannedFiles: files.length, violations }
}

function isMain() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMain()) {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node scripts/arch-lint.ts [--root <dir>]')
    process.exit(0)
  }
  const rootIdx = args.indexOf('--root')
  const targetRoot = rootIdx >= 0 && args[rootIdx + 1] ? resolve(args[rootIdx + 1]) : REPO_ROOT
  const { scannedFiles, violations } = lintWorkspace(targetRoot)
  if (scannedFiles === 0) {
    console.error(`arch-lint FAILED: scanned 0 source files under ${relative(REPO_ROOT, targetRoot) || targetRoot} (an empty scan is never a pass).`)
    process.exit(1)
  }
  if (violations.length > 0) {
    console.error(`arch-lint FAILED: ${violations.length} architectural boundary violation(s) across ${scannedFiles} scanned files:`)
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line}: [${v.rule}] forbidden ${v.kind} "${v.specifier}" -> "${v.target}"`)
      console.error(`    help: ${v.help}`)
    }
    process.exit(1)
  }
  console.log(`arch-lint ok: scanned ${scannedFiles} files across engine/, kits/, games/ (0 violations)`)
}
