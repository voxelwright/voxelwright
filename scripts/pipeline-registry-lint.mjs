#!/usr/bin/env node
// Static WebGPU pipeline registry & deterministic WGSL linter (#1610).
//
// Enforces three invariants across all non-test JS/TS modules in `engine/`, `kits/`, and `games/` in < 1 s:
//   1. `no-raw-pipeline-create`: Bans raw `device.createRenderPipeline*` / `device.createComputePipeline*`
//      outside `engine/page/pipeline-registry.ts`.
//   2. `require-warm-phase`: Requires every registry pipeline creation call (including Shader Studio shaders)
//      to declare `warmPhase: 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio'`.
//   3. `deterministic-wgsl`: Verifies deterministic WGSL strings (zero runtime-interpolated numbers,
//      randomness, timestamps, or URL/viewport reads that bust Safari/WebKit's on-disk Metal pipeline cache).
//
// Usage:
//   node scripts/pipeline-registry-lint.mjs [--root <dir>]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const REGISTRY_REL = 'engine/page/pipeline-registry.ts'

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', 'target', '.git', '.check', 'dist', 'dist-sf'])
const PIPELINE_FNS = new Set([
  'createRenderPipeline',
  'createRenderPipelineAsync',
  'createComputePipeline',
  'createComputePipelineAsync',
])
export const VALID_WARM_PHASES = new Set(['boot', 'first5m', 'idle', 'lazy', 'studio'])

const PREFILTER_RE = /create(?:Render|Compute)Pipeline|pipeline-registry|\/\*\s*wgsl\s*\*\/|@(?:vertex|fragment|compute|workgroup_size)|var<(?:uniform|storage)/
const WGSL_TEMPLATE_RE = /\b(?:@vertex|@fragment|@compute|@workgroup_size|var<uniform>|var<storage)\b|@(?:vertex|fragment|compute|workgroup_size)\b/
const NONDET_EXPR_RE = /\b(?:Math\.random|Date\.now|performance\.now|crypto\b|URLSearchParams|innerWidth|innerHeight|devicePixelRatio)\b|\bnew\s+Date\b|\b(?:window|globalThis|self)\.location\b|\blocation\.search\b/
const ALWAYS_NONDET_RE = /\b(?:Math\.random|Date\.now|performance\.now|crypto\b|innerWidth|innerHeight|devicePixelRatio)\b|\bnew\s+Date\b/
const WGSL_SLOT_ATTR_RE = /@(?:group|binding|location|workgroup_size)\s*\([^)]*$/

function loadTypeScript() {
  for (const candidate of [
    join(REPO_ROOT, 'engine', 'package.json'),
    join(REPO_ROOT, 'home', 'package.json'),
  ]) {
    if (!existsSync(candidate)) continue
    try {
      const req = createRequire(candidate)
      return req('typescript')
    } catch {
      // Try next workspace package.
    }
  }
  throw new Error(
    'pipeline-registry-lint: could not load "typescript" from engine/node_modules or home/node_modules.',
  )
}

const ts = loadTypeScript()

function toPosix(p) {
  return p.split(sep).join('/')
}

function isTestPath(relPath) {
  return (
    relPath.startsWith('engine/test/') ||
    relPath.includes('/test/') ||
    /\.test\.[cm]?[jt]sx?$/.test(relPath)
  )
}

function walkSources(rootDir, relDir, out = []) {
  const absDir = join(rootDir, relDir)
  if (!existsSync(absDir)) return out
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const childRel = toPosix(join(relDir, entry.name))
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('dist-')) continue
      if (childRel === 'engine/test' || childRel.startsWith('engine/test/')) continue
      walkSources(rootDir, childRel, out)
    } else if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name))) {
      if (!isTestPath(childRel)) out.push(childRel)
    }
  }
  return out
}

function scriptKindFor(filePath) {
  const ext = extname(filePath)
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

function unwrapExpr(expr) {
  let cur = expr
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression
  }
  return cur
}

function resolveWarmPhaseValues(expr, constInits, depth = 0) {
  if (!expr || depth > 4) return null
  const node = unwrapExpr(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text]
  }
  if (ts.isConditionalExpression(node)) {
    const a = resolveWarmPhaseValues(node.whenTrue, constInits, depth + 1)
    const b = resolveWarmPhaseValues(node.whenFalse, constInits, depth + 1)
    if (!a || !b) return null
    return [...a, ...b]
  }
  if (ts.isIdentifier(node) && constInits.has(node.text)) {
    return resolveWarmPhaseValues(constInits.get(node.text), constInits, depth + 1)
  }
  return null
}

function extractWarmPhaseFromMetaArg(arg, constInits, depth = 0) {
  if (!arg || depth > 4) return { found: false, values: null }
  const node = unwrapExpr(arg)
  if (ts.isIdentifier(node) && constInits.has(node.text)) {
    return extractWarmPhaseFromMetaArg(constInits.get(node.text), constInits, depth + 1)
  }
  if (!ts.isObjectLiteralExpression(node)) return { found: false, values: null }

  let warmValues = null
  let found = false
  for (const prop of node.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
      if (name === 'warmPhase') {
        found = true
        warmValues = resolveWarmPhaseValues(prop.initializer, constInits)
      }
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'warmPhase') {
      found = true
      warmValues = resolveWarmPhaseValues(prop.name, constInits)
    } else if (ts.isSpreadAssignment(prop)) {
      const nested = extractWarmPhaseFromMetaArg(prop.expression, constInits, depth + 1)
      if (nested.found) {
        found = true
        warmValues = nested.values
      }
    }
  }
  return { found, values: warmValues }
}

function hasWgslCommentBefore(sourceText, nodeStart) {
  const before = sourceText.slice(Math.max(0, nodeStart - 32), nodeStart)
  return /\/\*\s*wgsl\s*\*\/\s*$/i.test(before)
}

function isNumericParam(param) {
  if (!ts.isIdentifier(param.name)) return false
  if (param.type) {
    if (param.type.kind === ts.SyntaxKind.NumberKeyword) return true
    if (ts.isUnionTypeNode(param.type)) {
      return param.type.types.some((t) => t.kind === ts.SyntaxKind.NumberKeyword)
    }
    return false
  }
  if (param.initializer && ts.isNumericLiteral(unwrapExpr(param.initializer))) return true
  return false
}

/**
 * Lints a single source file for pipeline registry compliance and WGSL determinism.
 * @param {string} relFile
 * @param {string} sourceText
 */
export function lintSource(relFile, sourceText) {
  const violations = []
  if (!PREFILTER_RE.test(sourceText)) return violations

  const sf = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, true, scriptKindFor(relFile))
  const isRegistry = relFile === REGISTRY_REL

  // Collect imported names from pipeline-registry.ts and const initializers for static analysis.
  const registryImports = new Set()
  const constInits = new Map()
  const nonDetConsts = new Set()
  const urlBoolConsts = new Set()

  const collectDecls = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const spec = node.moduleSpecifier.text
      if (spec.endsWith('pipeline-registry.ts') || spec.endsWith('pipeline-registry')) {
        const bindings = node.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text
            if (PIPELINE_FNS.has(orig)) registryImports.add(el.name.text)
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const declList = node.parent
      const isConst = ts.isVariableDeclarationList(declList) && Boolean(declList.flags & ts.NodeFlags.Const)
      if (isConst) {
        if (!constInits.has(node.name.text)) constInits.set(node.name.text, node.initializer)
        const initText = node.initializer.getText(sf)
        if (ALWAYS_NONDET_RE.test(initText)) {
          nonDetConsts.add(node.name.text)
        } else if (NONDET_EXPR_RE.test(initText)) {
          const unwrapped = unwrapExpr(node.initializer)
          const isBoolCheck =
            ts.isBinaryExpression(unwrapped) &&
            (unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
              unwrapped.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
              unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
              unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken)
          if (isBoolCheck) urlBoolConsts.add(node.name.text)
          else nonDetConsts.add(node.name.text)
        }
      }
    }
    ts.forEachChild(node, collectDecls)
  }
  collectDecls(sf)

  const record = (node, rule, detail, help) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    violations.push({
      file: relFile,
      line: pos.line + 1,
      rule,
      detail,
      help,
    })
  }

  const visit = (node, numericParams = new Set()) => {
    let nextNumericParams = numericParams
    if (ts.isFunctionLike(node)) {
      nextNumericParams = new Set(numericParams)
      for (const param of node.parameters) {
        if (isNumericParam(param)) {
          nextNumericParams.add(param.name.text)
        }
      }
    }

    if (ts.isCallExpression(node)) {
      // Dynamic import of pipeline-registry inside inline script (e.g. engine/shader/character/check.mjs).
      if (
        !isRegistry &&
        ts.isPropertyAccessExpression(node.expression) &&
        PIPELINE_FNS.has(node.expression.name.text)
      ) {
        record(
          node,
          'no-raw-pipeline-create',
          `Raw ${node.expression.getText(sf)}(...) call outside ${REGISTRY_REL}`,
          `Import ${node.expression.name.text} from '${REGISTRY_REL}' and declare { warmPhase: 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio' }.`,
        )
      } else if (
        !isRegistry &&
        ts.isElementAccessExpression(node.expression) &&
        node.expression.argumentExpression &&
        ts.isStringLiteral(node.expression.argumentExpression) &&
        PIPELINE_FNS.has(node.expression.argumentExpression.text)
      ) {
        record(
          node,
          'no-raw-pipeline-create',
          `Raw ${node.expression.getText(sf)}(...) call outside ${REGISTRY_REL}`,
          `Import ${node.expression.argumentExpression.text} from '${REGISTRY_REL}' and declare { warmPhase: 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio' }.`,
        )
      } else if (
        !isRegistry &&
        ts.isIdentifier(node.expression) &&
        (registryImports.has(node.expression.text) || PIPELINE_FNS.has(node.expression.text))
      ) {
        const fnName = node.expression.text
        if (node.arguments.length < 3) {
          record(
            node,
            'require-warm-phase',
            `${fnName}(...) is missing its 3rd argument with warmPhase`,
            `Pass { warmPhase: 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio' } as the 3rd argument.`,
          )
        } else {
          const { found, values } = extractWarmPhaseFromMetaArg(node.arguments[2], constInits)
          if (!found) {
            record(
              node.arguments[2],
              'require-warm-phase',
              `${fnName}(...) metadata argument does not declare warmPhase`,
              `Declare warmPhase: 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio' on the 3rd argument.`,
            )
          } else if (!values || values.length === 0 || values.some((v) => !VALID_WARM_PHASES.has(v))) {
            record(
              node.arguments[2],
              'require-warm-phase',
              `${fnName}(...) has non-literal or invalid warmPhase (${values ? values.join('|') : 'dynamic'})`,
              `Use one of the literal warmPhase values: 'boot' | 'first5m' | 'idle' | 'lazy' | 'studio'.`,
            )
          }
        }
      }
    }

    // Rule 3: Deterministic WGSL string check (no runtime-interpolated numbers / randomness / URL / clock).
    if (ts.isTemplateExpression(node)) {
      const start = node.getStart(sf)
      const fullText = node.getText(sf)
      const isWgsl = hasWgslCommentBefore(sourceText, start) || WGSL_TEMPLATE_RE.test(fullText)
      if (isWgsl) {
        let prevText = node.head.rawText ?? node.head.text
        for (const span of node.templateSpans) {
          const expr = span.expression
          const exprText = expr.getText(sf)
          const inWgslSlotAttr = WGSL_SLOT_ATTR_RE.test(prevText.slice(-64))
          prevText = span.literal.rawText ?? span.literal.text
          if (NONDET_EXPR_RE.test(exprText)) {
            record(
              expr,
              'deterministic-wgsl',
              `Non-deterministic runtime expression "\${${exprText}}" interpolated into WGSL`,
              `Pass runtime values through WGSL override constants or uniform buffers instead of interpolating into WGSL strings (preserves Safari/WebKit Metal pipeline cache).`,
            )
            continue
          }
          // Static boolean ternary (`FLAG ? 'a' : 'b'` or `cond && FLAG ? 'a' : 'b'`) has at most 2 finite static strings.
          const unwrappedExpr = unwrapExpr(expr)
          const isStaticCond = (c) => {
            const u = unwrapExpr(c)
            if (ts.isIdentifier(u)) return urlBoolConsts.has(u.text) || !nonDetConsts.has(u.text)
            if (ts.isPrefixUnaryExpression(u)) return isStaticCond(u.operand)
            if (ts.isBinaryExpression(u)) return isStaticCond(u.left) && isStaticCond(u.right)
            if (ts.isPropertyAccessExpression(u)) return !nonDetConsts.has(u.expression.getText(sf))
            return false
          }
          const isFiniteBoolTernary =
            ts.isConditionalExpression(unwrappedExpr) &&
            isStaticCond(unwrappedExpr.condition) &&
            ts.isStringLiteralLike(unwrapExpr(unwrappedExpr.whenTrue)) &&
            ts.isStringLiteralLike(unwrapExpr(unwrappedExpr.whenFalse))
          if (isFiniteBoolTernary) continue

          // Check identifiers referencing non-deterministic consts or numeric function parameters.
          let flagged = false
          const scanExpr = (sub) => {
            if (flagged) return
            // Nested template expressions are checked with their own slot-attribute context by the outer visitor.
            if (sub !== expr && ts.isTemplateExpression(sub)) return
            if (ts.isIdentifier(sub)) {
              const parent = sub.parent
              // Ignore property names (e.g. `obj.prop`) and type references.
              if (
                (ts.isPropertyAccessExpression(parent) && parent.name === sub) ||
                (ts.isPropertyAssignment(parent) && parent.name === sub)
              ) {
                return
              }
              if (nonDetConsts.has(sub.text) || urlBoolConsts.has(sub.text)) {
                flagged = true
                record(
                  expr,
                  'deterministic-wgsl',
                  `Runtime/URL-derived constant "${sub.text}" interpolated into WGSL`,
                  `Replace "\${${exprText}}" with a WGSL override constant or uniform so the WGSL text stays byte-identical across runs.`,
                )
                return
              }
              if (!inWgslSlotAttr && nextNumericParams.has(sub.text)) {
                flagged = true
                record(
                  expr,
                  'deterministic-wgsl',
                  `Runtime numeric parameter "${sub.text}" interpolated into WGSL ("\${${exprText}}")`,
                  `Replace numeric WGSL interpolation with a WGSL override constant or uniform buffer so Safari/WebKit's Metal pipeline cache stays deterministic.`,
                )
                return
              }
            }
            ts.forEachChild(sub, scanExpr)
          }
          scanExpr(expr)
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextNumericParams))
  }

  visit(sf)
  return violations
}

/**
 * Lints all non-test JS/TS files under `engine/`, `kits/`, and `games/` inside `rootDir`.
 */
export function lintWorkspace(rootDir = REPO_ROOT) {
  const absRoot = resolve(rootDir)
  const files = [
    ...walkSources(absRoot, 'engine'),
    ...walkSources(absRoot, 'kits'),
    ...walkSources(absRoot, 'games'),
  ].sort()

  const violations = []
  let parsedFiles = 0
  for (const relFile of files) {
    const sourceText = readFileSync(join(absRoot, relFile), 'utf8')
    if (!PREFILTER_RE.test(sourceText)) continue
    parsedFiles++
    const fileViolations = lintSource(relFile, sourceText)
    for (const v of fileViolations) violations.push(v)
  }

  return { scannedFiles: files.length, parsedFiles, violations }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (invokedPath === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const rootFlag = args.indexOf('--root')
  const rootDir = rootFlag >= 0 && args[rootFlag + 1] ? args[rootFlag + 1] : REPO_ROOT
  const t0 = performance.now()
  const { scannedFiles, parsedFiles, violations } = lintWorkspace(rootDir)
  const ms = Math.round(performance.now() - t0)
  if (violations.length > 0) {
    console.error(`pipeline-registry-lint failed: ${violations.length} violation(s) (${ms} ms):\n`)
    for (const v of violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.detail}`)
      console.error(`    Fix: ${v.help}\n`)
    }
    process.exit(1)
  }
  console.log(`pipeline-registry-lint ok: scanned ${scannedFiles} files (${parsedFiles} parsed with AST) in ${ms} ms (0 violations)`)
}
