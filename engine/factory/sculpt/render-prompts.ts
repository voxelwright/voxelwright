// Deterministic sculptor prompt renderer (#2234, #2236).
// Fills the static templates in templates/*.txt mechanically with reference paths,
// exact official manufacturer measurements (or nothing), optional explicit shared
// Blender helpers, and output paths. Never lets an LLM rewrite sculptor prompts.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Dimension } from './refs.ts'

/** What a render may be asked for. Without `variant` it is the whole car. */
export interface CarPromptOptions {
  noDimensions?: boolean
  /** Shared Blender helpers to name in the prompts. */
  sharedDir?: string
  variant?: string
  /** The car a variant starts from; `car.blend` of the run without it. */
  baseBlend?: string
  effort?: string
  /** `refs/` of the run without it. */
  refsDir?: string
  blenderEnv?: string
}
/** One artist's job. */
interface DispatchTask { part: string; effort: string; promptFile: string; outputs: string[] }
/** Who gets which prompt, in what order: `prompts/dispatch.json`. */
interface Dispatch {
  provider: string
  model: string
  reviews: boolean
  fixPasses: boolean
  stages: { stage: number; parallel: boolean; dependsOnStage?: number; tasks: DispatchTask[] }[]
}
export interface RenderedPrompts {
  mode: 'variant' | 'car'
  runDir: string
  references: string[]
  hasDimensions: boolean
  /** By part, or by the variant's name. */
  prompts: Record<string, string>
  dispatch: Dispatch
}

const HERE = fileURLToPath(new URL('.', import.meta.url))
const TEMPLATES_DIR = join(HERE, 'templates')
const DEFAULT_BLENDER_ENV = 'Blender 4.2 LTS (`blender`) with GPU rendering (Cycles with OptiX / GPU).'

const REF_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg'])

export const EFFORT_TIERS = Object.freeze({
  exterior: 'persistent',
  wheels: 'high',
  interior: 'xhigh',
  variant: 'xhigh',
})

const FRAME_LINE = '- Units: metres. +X forward (nose), +Y left, +Z up, ground plane at Z = 0.'

function fail(message: string): never {
  throw new Error(message)
}

function filled(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function walkImages(dir: string) {
  const found: string[] = []
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      const full = join(cur, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && REF_EXTS.has(extname(entry.name).toLowerCase())) found.push(resolve(full))
    }
  }
  walk(dir)
  return found
}

function readJson(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function parseDimensionEntry(row: Dimension, origin: string): string {
  if (!row || !filled(row.name)) {
    fail(`${origin}: invalid dimension entry (${JSON.stringify(row)})`)
  }
  // refs.ts canonical schema: { name, mm, basis: 'published', source? }
  if (typeof row.mm === 'number' && Number.isFinite(row.mm)) {
    if (row.basis !== 'published') {
      fail(`${origin}: dimension "${row.name}" must have basis "published"`)
    }
    // book.json requires source; handoff brief.json omits source after refs.ts validated it
    if (origin.endsWith('book.json') && !filled(row.source)) {
      fail(`${origin}: dimension "${row.name}" must include an official published source`)
    }
    return `- ${row.name}: ${row.mm} mm`
  }
  fail(`${origin}: dimension "${row.name}" must use refs.ts schema { name, mm, basis: "published" }`)
}

export function discoverReferences(refsDir: string, { runDir }: { runDir?: string } = {}): string[] {
  if (!existsSync(refsDir) || !statSync(refsDir).isDirectory()) {
    fail(`Missing references directory: ${refsDir}`)
  }

  // If a refs.ts handoff brief.json exists inside refsDir (or runDir), use only its approved studies + brand artwork
  const briefPath = existsSync(join(refsDir, 'brief.json'))
    ? join(refsDir, 'brief.json')
    : (runDir && existsSync(join(runDir, 'brief.json')) ? join(runDir, 'brief.json') : null)

  if (briefPath) {
    const brief: { studies?: { file: string }[] } = readJson(briefPath)
    if (Array.isArray(brief.studies) && brief.studies.length > 0) {
      const base = resolve(briefPath, '..')
      const files = brief.studies.map((s) => {
        if (!s || !filled(s.file)) fail(`${briefPath}: invalid study entry`)
        const full = resolve(base, s.file)
        if (!existsSync(full)) fail(`${briefPath}: missing approved study file ${full}`)
        return full
      })
      const brandDir = join(refsDir, 'brand')
      if (existsSync(brandDir) && statSync(brandDir).isDirectory()) {
        for (const f of walkImages(brandDir)) if (!files.includes(f)) files.push(f)
      }
      return files.sort()
    }
  }

  const found = walkImages(refsDir)
  if (found.length === 0) {
    fail(`No reference images found in ${refsDir}`)
  }
  return found
}

export function loadOfficialDimensions(runDir: string, { refsDir, noDimensions = false }: { refsDir?: string; noDimensions?: boolean } = {}): string[] | null {
  if (noDimensions) return null

  const candidates = [
    join(runDir, 'book.json'),
    join(refsDir || join(runDir, 'refs'), 'brief.json'),
    join(runDir, 'brief.json'),
  ]

  for (const path of candidates) {
    if (!existsSync(path)) continue
    const doc: { dimensions?: Dimension[] } = readJson(path)
    if (!Array.isArray(doc.dimensions)) {
      fail(`${path}: missing dimensions list (use [] if no official manufacturer figures exist)`)
    }
    const lines = doc.dimensions.map((row) => parseDimensionEntry(row, path))
    return lines.length > 0 ? lines : null
  }

  // Never inject unrestricted Markdown prose as official dimensions.
  return null
}

export function formatDimensionsBlock(dimLines: string[] | null) {
  if (!dimLines || dimLines.length === 0) {
    return `${FRAME_LINE}\n- No official manufacturer measurements are provided; take all proportions directly from the references.`
  }
  return [FRAME_LINE, ...dimLines].join('\n')
}

export function formatSharedHelpersBlock(sharedDir: string | null = null) {
  if (!sharedDir || !existsSync(sharedDir) || !statSync(sharedDir).isDirectory()) return ''
  const pyFiles = readdirSync(sharedDir)
    .filter(name => name.endsWith('.py') && !name.startsWith('.'))
    .sort()
  if (pyFiles.length === 0) return ''
  return `\n\nOptional shared Blender helpers (read-only):\n- ${resolve(sharedDir)} (${pyFiles.join(', ')})`
}

export function fillTemplate(templateName: string, vars: Record<string, string>) {
  const path = join(TEMPLATES_DIR, `${templateName}.txt`)
  if (!existsSync(path)) fail(`Unknown prompt template: ${templateName}`)
  let text = readFileSync(path, 'utf8')
  for (const [key, value] of Object.entries(vars)) {
    text = text.replaceAll(`{{${key}}}`, value)
  }
  const leftover = text.match(/\{\{[A-Z0-9_]+\}\}/g)
  if (leftover) {
    fail(`Template ${templateName} has unfilled placeholders: ${[...new Set(leftover)].join(', ')}`)
  }
  return text
}

export function renderCarPrompts(runDirInput: string, options: CarPromptOptions = {}): RenderedPrompts {
  const runDir = resolve(runDirInput)
  const refsDir = resolve(options.refsDir || join(runDir, 'refs'))
  const references = discoverReferences(refsDir, { runDir })
  const refBlock = references.map((p) => `- ${p}`).join('\n')
  const dimLines = loadOfficialDimensions(runDir, { refsDir, noDimensions: Boolean(options.noDimensions) })
  const dimensionsBlock = formatDimensionsBlock(dimLines)
  // Opt-in only: never automatically change future artist prompts when helper files are added.
  const sharedHelpersBlock = formatSharedHelpersBlock(options.sharedDir || null)
  const blenderEnv = options.blenderEnv || DEFAULT_BLENDER_ENV

  if (options.variant) {
    const variantName = String(options.variant).trim()
    if (!/^[A-Za-z0-9_-]+$/.test(variantName)) {
      fail(`Invalid variant name: ${variantName}`)
    }
    const baseBlend = resolve(options.baseBlend || join(runDir, 'car.blend'))
    if (!existsSync(baseBlend)) {
      fail(`Base car blend not found for variant: ${baseBlend}`)
    }
    const collection = `Mod_${variantName}`
    const outBlend = join(runDir, `car-${variantName}.blend`)
    const outGlb = join(runDir, `car-${variantName}.glb`)
    const effort = options.effort || EFFORT_TIERS.variant
    const prompt = fillTemplate('variant', {
      BASE_BLEND: baseBlend,
      VARIANT_COLLECTION: collection,
      REFERENCES: refBlock,
      SHARED_HELPERS_BLOCK: sharedHelpersBlock,
      BLENDER_ENV: blenderEnv,
      OUTPUT_BLEND: outBlend,
      OUTPUT_GLB: outGlb,
    })
    return {
      mode: 'variant',
      runDir,
      references,
      hasDimensions: Boolean(dimLines && dimLines.length > 0),
      prompts: { [variantName]: prompt },
      dispatch: {
        provider: 'codex2',
        model: 'gpt-6.3-astra',
        reviews: false,
        fixPasses: false,
        stages: [
          {
            stage: 1,
            parallel: false,
            tasks: [
              {
                part: `variant-${variantName}`,
                effort,
                promptFile: join(runDir, 'prompts', `variant-${variantName}.prompt.txt`),
                outputs: [outBlend, outGlb],
              },
            ],
          },
        ],
      },
    }
  }

  const extBlend = join(runDir, 'exterior.blend')
  const extGlb = join(runDir, 'exterior.glb')
  const wheelUnitBlend = join(runDir, 'wheel_unit.blend')
  const wheelUnitGlb = join(runDir, 'wheel_unit.glb')
  const intBlend = join(runDir, 'interior.blend')
  const carBlend = join(runDir, 'car.blend')
  const carGlb = join(runDir, 'car.glb')

  const exterior = fillTemplate('exterior', {
    REFERENCES: refBlock,
    DIMENSIONS_BLOCK: dimensionsBlock,
    SHARED_HELPERS_BLOCK: sharedHelpersBlock,
    BLENDER_ENV: blenderEnv,
    OUTPUT_BLEND: extBlend,
    OUTPUT_GLB: extGlb,
  })

  const wheels = fillTemplate('wheels', {
    REFERENCES: refBlock,
    DIMENSIONS_BLOCK: dimensionsBlock,
    SHARED_HELPERS_BLOCK: sharedHelpersBlock,
    BLENDER_ENV: blenderEnv,
    OUTPUT_BLEND: wheelUnitBlend,
    OUTPUT_GLB: wheelUnitGlb,
  })

  const interior = fillTemplate('interior', {
    EXTERIOR_BLEND: extBlend,
    WHEEL_UNIT_BLEND: wheelUnitBlend,
    REFERENCES: refBlock,
    DIMENSIONS_BLOCK: dimensionsBlock,
    SHARED_HELPERS_BLOCK: sharedHelpersBlock,
    BLENDER_ENV: blenderEnv,
    OUTPUT_INTERIOR_BLEND: intBlend,
    OUTPUT_CAR_BLEND: carBlend,
    OUTPUT_CAR_GLB: carGlb,
  })

  return {
    mode: 'car',
    runDir,
    references,
    hasDimensions: Boolean(dimLines && dimLines.length > 0),
    prompts: { exterior, wheels, interior },
    dispatch: {
      provider: 'codex2',
      model: 'gpt-6.3-astra',
      reviews: false,
      fixPasses: false,
      stages: [
        {
          stage: 1,
          parallel: true,
          tasks: [
            {
              part: 'exterior',
              effort: EFFORT_TIERS.exterior,
              promptFile: join(runDir, 'prompts', 'exterior.prompt.txt'),
              outputs: [extBlend, extGlb],
            },
            {
              part: 'wheels',
              effort: EFFORT_TIERS.wheels,
              promptFile: join(runDir, 'prompts', 'wheels.prompt.txt'),
              outputs: [wheelUnitBlend, wheelUnitGlb],
            },
          ],
        },
        {
          stage: 2,
          parallel: false,
          dependsOnStage: 1,
          tasks: [
            {
              part: 'interior',
              effort: EFFORT_TIERS.interior,
              promptFile: join(runDir, 'prompts', 'interior.prompt.txt'),
              outputs: [intBlend, carBlend, carGlb],
            },
          ],
        },
      ],
    },
  }
}

export function writeRenderedPrompts(result: RenderedPrompts) {
  const outDir = join(result.runDir, 'prompts')
  mkdirSync(outDir, { recursive: true })
  const written: string[] = []
  for (const [name, content] of Object.entries(result.prompts)) {
    const file = result.mode === 'variant' ? `variant-${name}.prompt.txt` : `${name}.prompt.txt`
    const full = join(outDir, file)
    writeFileSync(full, content, 'utf8')
    written.push(full)
  }
  const dispatchFile = join(outDir, 'dispatch.json')
  writeFileSync(dispatchFile, JSON.stringify(result.dispatch, null, 2) + '\n', 'utf8')
  written.push(dispatchFile)
  return written
}

function parseArgs(argv: string[]) {
  const opts: CarPromptOptions & { help?: boolean } = {}
  const positional: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--no-dimensions') opts.noDimensions = true
    else if (arg === '--variant') opts.variant = argv[++i]
    else if (arg === '--base') opts.baseBlend = argv[++i]
    else if (arg === '--refs') opts.refsDir = argv[++i]
    else if (arg === '--effort') opts.effort = argv[++i]
    else if (arg === '--blender') opts.blenderEnv = argv[++i]
    else if (arg === '--shared-dir') opts.sharedDir = argv[++i]
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg.startsWith('-')) fail(`Unknown flag: ${arg}`)
    else positional.push(arg)
  }
  return { opts, positional }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { opts, positional } = parseArgs(process.argv.slice(2))
  if (opts.help || positional.length !== 1) {
    console.log(
      'Usage: node engine/factory/sculpt/render-prompts.ts <run-dir> [--no-dimensions] [--shared-dir <dir>] [--variant <name> --base <car.blend> --refs <dir> --effort high|xhigh]'
    )
    process.exit(opts.help ? 0 : 2)
  }
  const res = renderCarPrompts(positional[0], opts)
  const files = writeRenderedPrompts(res)
  console.log(`Rendered ${res.mode} prompts (${res.references.length} refs, dimensions=${res.hasDimensions}):`)
  for (const f of files) console.log(`  ${f}`)
}
