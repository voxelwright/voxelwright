#!/usr/bin/env node
// Static WebGPU pipeline registry & deterministic WGSL linter (#1610).
//
// Enforces three invariants across all non-test JS/TS modules in `engine/`, `kits/`, and `games/` in < 1 s:
//   1. `no-raw-pipeline-create`: Bans raw `device.createRenderPipeline*` / `device.createComputePipeline*`
//      outside `engine/page/pipeline-registry.ts`.
//   2. `require-warm-phase`: Requires every registry pipeline creation call (including Shader Studio shaders)
//      to declare `warmPhase: 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio'`.
//   3. `deterministic-wgsl`: Verifies deterministic WGSL strings (zero runtime-interpolated numbers,
//      randomness, timestamps, or URL/viewport reads that bust Safari/WebKit's on-disk Metal pipeline cache).
//
// Usage:
//   node scripts/pipeline-registry-lint.ts [--root <dir>]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const REGISTRY_REL = 'engine/page/pipeline-registry.ts'

type Node = import('typescript').Node
type Expression = import('typescript').Expression
type CallExpression = import('typescript').CallExpression
type TemplateExpression = import('typescript').TemplateExpression
type Parameter = import('typescript').ParameterDeclaration
/** The initializers of a file's consts, by name. */
type Initializers = ReadonlyMap<string, Expression>
/** For each file, the names it exports whose values change from run to run. */
type NonDetExports = ReadonlyMap<string, ReadonlySet<string>>

/** A place that breaks one of the three rules, what it does, and how to fix it. */
export interface Violation { file: string; line: number; rule: string; detail: string; help: string }

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'])
const SKIP_DIRS = new Set(['node_modules', 'target', '.git', '.check', 'dist', 'dist-sf'])
const PIPELINE_FNS = new Set([
  'createRenderPipeline',
  'createRenderPipelineAsync',
  'createComputePipeline',
  'createComputePipelineAsync',
])
export const VALID_WARM_PHASES = new Set(['boot', 'first5m', 'upgrade', 'idle', 'lazy', 'studio'])

const PIPELINE_CALL_RE = /create(?:Render|Compute)Pipeline/
// A backslash can hide a name from PIPELINE_CALL_RE: `createRender\u0050ipeline` is the same name to TypeScript, and so
// is 'createRender\Pipeline' or one split over two lines. A file with a backslash and a `${}` is checked for calls too
// if it mentions the registry or WGSL.
const REGISTRY_OR_WGSL_RE = /pipeline-registry|\/\*\s*wgsl\s*\*\/|@(?:vertex|fragment|compute|workgroup_size)|var<(?:uniform|storage)/i
const WGSL_TAG_RE = /\/\*\s*wgsl\s*\*\//i
const WGSL_TEMPLATE_RE = /@(?:vertex|fragment|compute|workgroup_size)\b|\bvar<(?:uniform>|storage)\b/
const NONDET_EXPR_RE = /\b(?:Math\.random|Date\.now|performance\.now|crypto\b|URLSearchParams|innerWidth|innerHeight|devicePixelRatio)\b|\bnew\s+Date\b|\b(?:window|globalThis|self)\.location\b|\blocation\.search\b/
const ALWAYS_NONDET_RE = /\b(?:Math\.random|Date\.now|performance\.now|crypto\b|innerWidth|innerHeight|devicePixelRatio)\b|\bnew\s+Date\b/
const WGSL_SLOT_ATTR_RE = /@(?:group|binding|location|workgroup_size)\s*\([^)]*$/
const WGSL_ARRAY_LEN_RE = /\barray\s*<[^<>]*,\s*[^<>]*$/
const WGSL_NUM_BEFORE_RE = /(?:(?:<=|>=|<|>|\+|-|\*|\/)\s*|\b(?:smoothstep|clamp|mix)\s*\([^)]*)$/
const WGSL_NUM_AFTER_RE = /^(?:[uif]\b|\s*(?:<=|>=|<|>|\+|-|\*|\/))/
const STATIC_STRUCT_PROPS = new Set(['length', 'LIT_LETTERS', 'EDITS', 'LEVELS', 'MAX_LIGHTS', 'MAX_LEVELS', 'SHADOW_CASCADES', 'SUN_SIDE', 'PANE_LIGHT', 'stride'])

/** Which rules a file can break, read from its text so that most files are never parsed. */
interface SourceFacts {
  /** It names a pipeline creation function, or may hide one behind a backslash: rules 1 and 2. */
  hasPipelineCall: boolean
  /** It has a template with a `${}` and something that marks WGSL: rule 3. */
  hasWgslCandidate: boolean
}

/** What a file's text allows, or null when it can break no rule. */
function sourceFacts(sourceText: string): SourceFacts | null {
  const hasInterpolation = sourceText.includes('${')
  const hasPipelineCall =
    PIPELINE_CALL_RE.test(sourceText) ||
    (hasInterpolation && sourceText.includes('\\') && REGISTRY_OR_WGSL_RE.test(sourceText))
  // Rule 3 reads only templates with a `${}` that carry a /* wgsl */ tag or match WGSL_TEMPLATE_RE.
  const hasWgslCandidate =
    hasInterpolation &&
    sourceText.includes('`') &&
    (WGSL_TAG_RE.test(sourceText) || WGSL_TEMPLATE_RE.test(sourceText))
  return hasPipelineCall || hasWgslCandidate ? { hasPipelineCall, hasWgslCandidate } : null
}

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
    'pipeline-registry-lint: could not load "typescript" from engine/node_modules.',
  )
}

const ts = loadTypeScript()

function toPosix(p: string) {
  return p.split(sep).join('/')
}

function isTestPath(relPath: string) {
  return (
    relPath.startsWith('engine/test/') ||
    relPath.includes('/test/') ||
    /\.test\.[cm]?[jt]sx?$/.test(relPath)
  )
}

function walkSources(rootDir: string, relDir: string, out: string[] = []) {
  const absDir = join(rootDir, relDir)
  if (!existsSync(absDir)) return out
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const childRel = toPosix(join(relDir, entry.name))
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('dist-')) continue
      // Generated by engine/kit/browser.mjs, including a copy of the registry itself.
      if (childRel === 'engine/kit/browser') continue
      if (childRel === 'engine/test' || childRel.startsWith('engine/test/')) continue
      walkSources(rootDir, childRel, out)
    } else if (entry.isFile() && SOURCE_EXTS.has(extname(entry.name))) {
      if (!isTestPath(childRel)) out.push(childRel)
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

function unwrapExpr(expr: Expression): Expression {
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

/** The strings a warmPhase can be, or null where the code does not say. */
function resolveWarmPhaseValues(expr: Expression | undefined, constInits: Initializers, depth = 0): string[] | null {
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

function extractWarmPhaseFromMetaArg(arg: Expression | undefined, constInits: Initializers, depth = 0): { found: boolean; values: string[] | null } {
  if (!arg || depth > 4) return { found: false, values: null }
  const node = unwrapExpr(arg)
  if (ts.isIdentifier(node) && constInits.has(node.text)) {
    return extractWarmPhaseFromMetaArg(constInits.get(node.text), constInits, depth + 1)
  }
  if (!ts.isObjectLiteralExpression(node)) return { found: false, values: null }

  let warmValues: string[] | null = null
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

function hasWgslCommentBefore(sourceText: string, nodeStart: number) {
  const before = sourceText.slice(Math.max(0, nodeStart - 32), nodeStart)
  return /\/\*\s*wgsl\s*\*\/\s*$/i.test(before)
}

function isNumericParam(param: Parameter): param is Parameter & { name: import('typescript').Identifier } {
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

function isStaticNumericExpr(node: Expression, staticNums: ReadonlySet<string>): boolean {
  const u = unwrapExpr(node)
  if (!u) return false
  if (ts.isNumericLiteral(u)) return true
  if (ts.isPrefixUnaryExpression(u)) return isStaticNumericExpr(u.operand, staticNums)
  if (ts.isIdentifier(u)) return staticNums.has(u.text)
  if (ts.isBinaryExpression(u)) {
    return isStaticNumericExpr(u.left, staticNums) && isStaticNumericExpr(u.right, staticNums)
  }
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression) && u.expression.expression.text === 'Math') {
    return u.arguments.every((a) => isStaticNumericExpr(a, staticNums))
  }
  return false
}

function isRuntimeNumericInit(node: Expression, runtimeNames: ReadonlySet<string>, staticNums: ReadonlySet<string>): boolean {
  const u = unwrapExpr(node)
  if (!u) return false
  if (ts.isBinaryExpression(u)) {
    const op = u.operatorToken.kind
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) {
      if (isStaticNumericExpr(u.right, staticNums) && !isStaticNumericExpr(u.left, staticNums)) {
        return true
      }
    }
    if (
      op === ts.SyntaxKind.PlusToken ||
      op === ts.SyntaxKind.MinusToken ||
      op === ts.SyntaxKind.AsteriskToken ||
      op === ts.SyntaxKind.SlashToken ||
      op === ts.SyntaxKind.PercentToken
    ) {
      return isRuntimeNumericInit(u.left, runtimeNames, staticNums) || isRuntimeNumericInit(u.right, runtimeNames, staticNums)
    }
  }
  if (ts.isCallExpression(u)) {
    if (ts.isIdentifier(u.expression) && (u.expression.text === 'Number' || u.expression.text === 'parseInt' || u.expression.text === 'parseFloat')) {
      return !u.arguments.every((a) => isStaticNumericExpr(a, staticNums))
    }
    if (ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression) && u.expression.expression.text === 'Math') {
      const m = u.expression.name.text
      if (['max', 'min', 'floor', 'ceil', 'round', 'trunc', 'abs', 'pow', 'sqrt'].includes(m)) {
        return !u.arguments.every((a) => isStaticNumericExpr(a, staticNums))
      }
    }
    if (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === 'toFixed') {
      return !isStaticNumericExpr(u.expression.expression, staticNums)
    }
  }
  if (ts.isIdentifier(u) && runtimeNames.has(u.text)) return true
  if (ts.isConditionalExpression(u)) {
    if (isStaticNumericExpr(u.whenTrue, staticNums) && isStaticNumericExpr(u.whenFalse, staticNums)) {
      return !isStaticNumericExpr(u.condition, staticNums)
    }
  }
  return false
}

function collectExportedNonDetConsts(sourceText: string) {
  const out = new Set<string>()
  // A line scan for exported non-deterministic non-boolean constants. It runs on every file, so it finds the
  // exports first and tests only their values: NONDET_EXPR_RE over every whole file costs several times as much.
  // The line-start test follows the word, so the scan looks for "export" instead of trying every line.
  const re = /export(?<=^\s*export)\s+(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([^\n;]+)/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(sourceText)) !== null) {
    const [, name, rhs] = m
    if (!NONDET_EXPR_RE.test(rhs)) continue
    if (ALWAYS_NONDET_RE.test(rhs)) {
      out.add(name)
      continue
    }
    // Exclude pure boolean feature toggles (`=== '1'`, `!== '0'`, `.has(...)`) while catching numeric URL reads.
    const isBoolToggle = /(?:===|!==)\s*['"][^'"]*['"]/.test(rhs) || /\.has\s*\(/.test(rhs)
    if (!isBoolToggle) out.add(name)
  }
  return out
}

function resolveImportTarget(fromRelFile: string, specifier: string) {
  if (!specifier.startsWith('.')) return null
  const base = toPosix(join(dirname(fromRelFile), specifier))
  return base
}

/**
 * Lints a single source file for pipeline registry compliance and WGSL determinism.
 * @param {string} relFile
 * @param {string} sourceText
 * @param {{ externalNonDetExports?: Map<string, Set<string>> }} [opts]
 */
export function lintSource(relFile: string, sourceText: string, opts: { externalNonDetExports?: NonDetExports } = {}): Violation[] {
  const facts = sourceFacts(sourceText)
  return facts ? lintParsed(relFile, sourceText, facts, opts.externalNonDetExports ?? null) : []
}

/** Parses a file and checks it against the rules its facts allow. */
function lintParsed(relFile: string, sourceText: string, facts: SourceFacts, externalNonDetExports: NonDetExports | null): Violation[] {
  const violations: Violation[] = []
  // No parent pointers: setting them costs a second walk of the whole tree, so the walks below pass the parent along.
  const sf = ts.createSourceFile(relFile, sourceText, ts.ScriptTarget.Latest, false, scriptKindFor(relFile))
  const checkCalls = facts.hasPipelineCall && relFile !== REGISTRY_REL
  const checkWgsl = facts.hasWgslCandidate
  // An initializer or interpolation can only match where the whole file does.
  const fileHasNonDet = checkWgsl && NONDET_EXPR_RE.test(sourceText)

  // Collect imported names from pipeline-registry.ts and const initializers for static analysis.
  const registryImports = new Set<string>()
  const constInits = new Map<string, Expression>()
  const nonDetConsts = new Set<string>()
  const urlBoolConsts = new Set<string>()
  const staticNumericConsts = new Set<string>()
  const runtimeNumericConsts = new Set<string>()
  const allVarDecls: { name: string; initializer: Expression }[] = []

  // Calls and templates in source order, checked once every declaration in the file is known.
  const candidates: ({ call: CallExpression } | { template: TemplateExpression; numericParams: ReadonlySet<string> })[] = []

  const collectImport = (node: import('typescript').ImportDeclaration): void => {
    const bindings = node.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings) || !ts.isStringLiteral(node.moduleSpecifier)) return
    const spec = node.moduleSpecifier.text
    if (checkCalls && (spec.endsWith('pipeline-registry.ts') || spec.endsWith('pipeline-registry'))) {
      for (const el of bindings.elements) {
        const orig = el.propertyName ? el.propertyName.text : el.name.text
        if (PIPELINE_FNS.has(orig)) registryImports.add(el.name.text)
      }
    }
    if (checkWgsl && externalNonDetExports) {
      const target = resolveImportTarget(relFile, spec)
      const exported = target
        ? (externalNonDetExports.get(target) ?? externalNonDetExports.get(`${target}.ts`) ?? externalNonDetExports.get(`${target}.mjs`))
        : null
      if (!exported) return
      for (const el of bindings.elements) {
        const orig = el.propertyName ? el.propertyName.text : el.name.text
        if (exported.has(orig)) nonDetConsts.add(el.name.text)
      }
    }
  }

  const collectVariable = (name: string, initializer: Expression, parent: Node): void => {
    const isConst = ts.isVariableDeclarationList(parent) && Boolean(parent.flags & ts.NodeFlags.Const)
    // Only rule 2 reads constInits.
    if (checkCalls && isConst && !constInits.has(name)) constInits.set(name, initializer)
    if (!checkWgsl) return
    allVarDecls.push({ name, initializer })
    if (!isConst) return
    // getText starts at the first token, so a comment in front of the initializer is not read as code.
    const initText = fileHasNonDet ? initializer.getText(sf) : ''
    if (fileHasNonDet && ALWAYS_NONDET_RE.test(initText)) {
      nonDetConsts.add(name)
    } else if (fileHasNonDet && NONDET_EXPR_RE.test(initText)) {
      const unwrapped = unwrapExpr(initializer)
      const isBoolCheck =
        ts.isBinaryExpression(unwrapped) &&
        (unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          unwrapped.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken)
      if (isBoolCheck) urlBoolConsts.add(name)
      else nonDetConsts.add(name)
    } else if (isStaticNumericExpr(initializer, staticNumericConsts)) {
      staticNumericConsts.add(name)
    }
  }

  const collect = (node: Node, parent: Node, numericParams: ReadonlySet<string>): void => {
    let nextNumericParams = numericParams
    if (ts.isImportDeclaration(node)) {
      collectImport(node)
    } else if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name) && node.initializer) collectVariable(node.name.text, node.initializer, parent)
    } else if (ts.isCallExpression(node)) {
      if (checkCalls) candidates.push({ call: node })
    } else if (checkWgsl && ts.isTemplateExpression(node)) {
      candidates.push({ template: node, numericParams })
    } else if (checkWgsl && ts.isFunctionLike(node)) {
      const added = node.parameters.filter(isNumericParam)
      if (added.length > 0) nextNumericParams = new Set([...numericParams, ...added.map((p) => p.name.text)])
    }
    ts.forEachChild(node, (child) => collect(child, node, nextNumericParams))
  }
  collect(sf, sf, new Set())

  // Two-pass fixpoint to catch option/runtime-derived numeric consts (`const maxSteps = options.maxSteps ?? 768`).
  for (let pass = 0; pass < 2; pass++) {
    for (const { name, initializer } of allVarDecls) {
      if (nonDetConsts.has(name) || urlBoolConsts.has(name) || staticNumericConsts.has(name)) continue
      if (isStaticNumericExpr(initializer, staticNumericConsts)) {
        staticNumericConsts.add(name)
      } else if (isRuntimeNumericInit(initializer, runtimeNumericConsts, staticNumericConsts)) {
        runtimeNumericConsts.add(name)
      }
    }
  }

  const record = (node: Node, rule: string, detail: string, help: string) => {
    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    violations.push({
      file: relFile,
      line: pos.line + 1,
      rule,
      detail,
      help,
    })
  }

  // Rules 1 and 2: no raw pipeline creation, and a warmPhase on every registry call.
  const checkCall = (node: CallExpression): void => {
    // Dynamic import of pipeline-registry inside inline script (e.g. engine/shader/character/check.mjs).
    if (
      ts.isPropertyAccessExpression(node.expression) &&
      PIPELINE_FNS.has(node.expression.name.text)
    ) {
      record(
        node,
        'no-raw-pipeline-create',
        `Raw ${node.expression.getText(sf)}(...) call outside ${REGISTRY_REL}`,
        `Import ${node.expression.name.text} from '${REGISTRY_REL}' and declare { warmPhase: 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio' }.`,
      )
    } else if (
      ts.isElementAccessExpression(node.expression) &&
      node.expression.argumentExpression &&
      ts.isStringLiteral(node.expression.argumentExpression) &&
      PIPELINE_FNS.has(node.expression.argumentExpression.text)
    ) {
      record(
        node,
        'no-raw-pipeline-create',
        `Raw ${node.expression.getText(sf)}(...) call outside ${REGISTRY_REL}`,
        `Import ${node.expression.argumentExpression.text} from '${REGISTRY_REL}' and declare { warmPhase: 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio' }.`,
      )
    } else if (
      ts.isIdentifier(node.expression) &&
      (registryImports.has(node.expression.text) || PIPELINE_FNS.has(node.expression.text))
    ) {
      const fnName = node.expression.text
      if (node.arguments.length < 3) {
        record(
          node,
          'require-warm-phase',
          `${fnName}(...) is missing its 3rd argument with warmPhase`,
          `Pass { warmPhase: 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio' } as the 3rd argument.`,
        )
      } else {
        const { found, values } = extractWarmPhaseFromMetaArg(node.arguments[2], constInits)
        if (!found) {
          record(
            node.arguments[2],
            'require-warm-phase',
            `${fnName}(...) metadata argument does not declare warmPhase`,
            `Declare warmPhase: 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio' on the 3rd argument.`,
          )
        } else if (!values || values.length === 0 || values.some((v) => !VALID_WARM_PHASES.has(v))) {
          record(
            node.arguments[2],
            'require-warm-phase',
            `${fnName}(...) has non-literal or invalid warmPhase (${values ? values.join('|') : 'dynamic'})`,
            `Use one of the literal warmPhase values: 'boot' | 'first5m' | 'upgrade' | 'idle' | 'lazy' | 'studio'.`,
          )
        }
      }
    }
  }

  // Rule 3: Deterministic WGSL string check (no runtime-interpolated numbers / randomness / URL / clock).
  const checkTemplate = (node: TemplateExpression, numericParams: ReadonlySet<string>): void => {
    const start = node.getStart(sf)
    if (!hasWgslCommentBefore(sourceText, start) && !WGSL_TEMPLATE_RE.test(sourceText.slice(start, node.end))) return
    let prevText = node.head.rawText ?? node.head.text
    for (const span of node.templateSpans) {
      const expr = span.expression
      const exprText = expr.getText(sf)
      const tailPrev = prevText.slice(-64)
      const nextText = span.literal.rawText ?? span.literal.text
      const inWgslSlotAttr = WGSL_SLOT_ATTR_RE.test(tailPrev)
      const inWgslArrayLen = WGSL_ARRAY_LEN_RE.test(tailPrev)
      const inNumericContext = !inWgslSlotAttr && !inWgslArrayLen && (WGSL_NUM_AFTER_RE.test(nextText) || WGSL_NUM_BEFORE_RE.test(tailPrev))
      prevText = nextText
      if (fileHasNonDet && NONDET_EXPR_RE.test(exprText)) {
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
      const isStaticCond = (c: Expression): boolean => {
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

      // Check property reads in numeric WGSL contexts (e.g. `${deps.THROUGH}`, `${opts.maxSteps}u`, `${cfg.val.toFixed(2)}`).
      if (inNumericContext && !isStaticNumericExpr(unwrappedExpr, staticNumericConsts)) {
        const propTarget = ts.isCallExpression(unwrappedExpr) && ts.isPropertyAccessExpression(unwrappedExpr.expression) && unwrappedExpr.expression.name.text === 'toFixed'
          ? unwrapExpr(unwrappedExpr.expression.expression)
          : unwrappedExpr
        if (ts.isPropertyAccessExpression(propTarget) && !STATIC_STRUCT_PROPS.has(propTarget.name.text)) {
          const rootName = ts.isIdentifier(propTarget.expression) ? propTarget.expression.text : ''
          const isStaticConstObj = /^[A-Z0-9_]+$/.test(rootName) && !nonDetConsts.has(rootName)
          if (!isStaticConstObj) {
            record(
              expr,
              'deterministic-wgsl',
              `Runtime property "\${${exprText}}" interpolated into numeric WGSL context`,
              `Replace "\${${exprText}}" with a WGSL override constant or uniform buffer so Safari/WebKit's Metal pipeline cache stays deterministic.`,
            )
            continue
          }
        }
      }

      // Check identifiers referencing non-deterministic consts, option-derived runtime numbers, or numeric function parameters.
      let flagged = false
      const scanExpr = (sub: Node, parent: Node, shadowed: ReadonlySet<string>): void => {
        if (flagged) return
        // Nested template expressions are checked with their own slot-attribute context by the outer visitor.
        if (sub !== expr && ts.isTemplateExpression(sub)) return
        let nextShadowed = shadowed
        if (ts.isFunctionLike(sub)) {
          const names = new Set(shadowed)
          for (const p of sub.parameters) {
            if (ts.isIdentifier(p.name)) names.add(p.name.text)
          }
          nextShadowed = names
        }
        if (ts.isIdentifier(sub)) {
          // Ignore property names (e.g. `obj.prop`), parameter declarations, and shadowed local arrow params.
          if (
            (ts.isPropertyAccessExpression(parent) && parent.name === sub) ||
            (ts.isPropertyAssignment(parent) && parent.name === sub) ||
            ts.isParameter(parent) ||
            nextShadowed.has(sub.text)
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
          if (!inWgslSlotAttr && !inWgslArrayLen && runtimeNumericConsts.has(sub.text)) {
            flagged = true
            record(
              expr,
              'deterministic-wgsl',
              `Runtime-derived numeric constant "${sub.text}" interpolated into WGSL ("\${${exprText}}")`,
              `Replace numeric WGSL interpolation with a WGSL override constant or uniform buffer so Safari/WebKit's Metal pipeline cache stays deterministic.`,
            )
            return
          }
          if (!inWgslSlotAttr && numericParams.has(sub.text)) {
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
        ts.forEachChild(sub, (c) => scanExpr(c, sub, nextShadowed))
      }
      scanExpr(expr, span, new Set())
    }
  }

  for (const c of candidates) {
    if ('call' in c) checkCall(c.call)
    else checkTemplate(c.template, c.numericParams)
  }
  return violations
}

/**
 * Lints all non-test JS/TS files under `engine/`, `kits/`, and `games/` inside `rootDir`.
 */
export function lintWorkspace(rootDir = REPO_ROOT): { scannedFiles: number; parsedFiles: number; violations: Violation[] } {
  const absRoot = resolve(rootDir)
  const files = [
    ...walkSources(absRoot, 'engine'),
    ...walkSources(absRoot, 'kits'),
    ...walkSources(absRoot, 'games'),
  ].sort()

  const toParse: { relFile: string; sourceText: string; facts: SourceFacts }[] = []
  const externalNonDetExports = new Map<string, Set<string>>()
  for (const relFile of files) {
    const sourceText = readFileSync(join(absRoot, relFile), 'utf8')
    const exported = collectExportedNonDetConsts(sourceText)
    if (exported.size > 0) externalNonDetExports.set(relFile, exported)
    const facts = sourceFacts(sourceText)
    if (facts) toParse.push({ relFile, sourceText, facts })
  }

  const violations: Violation[] = []
  for (const { relFile, sourceText, facts } of toParse) {
    for (const v of lintParsed(relFile, sourceText, facts, externalNonDetExports)) violations.push(v)
  }

  return { scannedFiles: files.length, parsedFiles: toParse.length, violations }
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
