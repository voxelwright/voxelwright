// Deterministic sculptor prompt renderer (#2234).
// Fills the static templates in templates/*.txt mechanically with reference paths,
// exact official manufacturer measurements (or nothing), optional shared Blender helpers,
// and output paths. Never lets an LLM rewrite or expand the sculptor prompts.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '../../..')
const TEMPLATES_DIR = join(HERE, 'templates')
const DEFAULT_SHARED_DIR = join(REPO_ROOT, 'tools/sculpted-cars/shared')
const DEFAULT_BLENDER_ENV = 'Blender 4.2 LTS (`blender`) with GPU rendering (Cycles with OptiX / GPU).'

const REF_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.svg'])

export const EFFORT_TIERS = Object.freeze({
  exterior: 'persistent',
  wheels: 'high',
  interior: 'xhigh',
  variant: 'xhigh',
})

const FRAME_LINE = '- Units: metres. +X forward (nose), +Y left, +Z up, ground plane at Z = 0.'

function fail(message) {
  throw new Error(message)
}

function filled(v) {
  return typeof v === 'string' && v.trim().length > 0
}

export function discoverReferences(refsDir) {
  if (!existsSync(refsDir) || !statSync(refsDir).isDirectory()) {
    fail(`Missing references directory: ${refsDir}`)
  }
  const found = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && REF_EXTS.has(extname(entry.name).toLowerCase())) {
        found.push(resolve(full))
      }
    }
  }
  walk(refsDir)
  if (found.length === 0) {
    fail(`No reference images found in ${refsDir}`)
  }
  return found
}

export function loadOfficialDimensions(runDir, { noDimensions = false } = {}) {
  if (noDimensions) return null

  const bookPath = join(runDir, 'book.json')
  if (existsSync(bookPath)) {
    const book = JSON.parse(readFileSync(bookPath, 'utf8'))
    if (!Array.isArray(book.dimensions)) {
      fail(`${bookPath}: missing dimensions list (use [] if no official manufacturer figures exist)`)
    }
    const lines = []
    for (const row of book.dimensions) {
      if (!row || !filled(row.name) || typeof row.value !== 'number' || !Number.isFinite(row.value) || !filled(row.unit)) {
        fail(`${bookPath}: invalid dimension entry (${JSON.stringify(row)})`)
      }
      if (row.provenance !== 'published' || !filled(row.source)) {
        fail(`${bookPath}: dimension "${row.name}" must be an official published manufacturer figure with a source`)
      }
      lines.push(`- ${row.name}: ${row.value} ${row.unit}`)
    }
    return lines.length > 0 ? lines : null
  }

  const dimsPath = join(runDir, 'refs', 'dimensions.md')
  if (!existsSync(dimsPath)) return null

  const raw = readFileSync(dimsPath, 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#'))
  if (raw.length === 0) return null

  return [`- Exact official manufacturer figures: ${resolve(dimsPath)}`, ...raw.map(l => (l.startsWith('- ') ? l : `- ${l}`))]
}

export function formatDimensionsBlock(dimLines) {
  if (!dimLines || dimLines.length === 0) {
    return `${FRAME_LINE}\n- No official manufacturer measurements are provided; take all proportions directly from the references.`
  }
  return [FRAME_LINE, ...dimLines].join('\n')
}

export function formatSharedHelpersBlock(sharedDir = DEFAULT_SHARED_DIR) {
  if (!sharedDir || !existsSync(sharedDir) || !statSync(sharedDir).isDirectory()) return ''
  const pyFiles = readdirSync(sharedDir)
    .filter(name => name.endsWith('.py') && !name.startsWith('.'))
    .sort()
  if (pyFiles.length === 0) return ''
  return `\n\nOptional shared Blender helpers (read-only):\n- ${resolve(sharedDir)} (${pyFiles.join(', ')})`
}

export function fillTemplate(templateName, vars) {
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

export function renderCarPrompts(runDirInput, options = {}) {
  const runDir = resolve(runDirInput)
  const refsDir = resolve(options.refsDir || join(runDir, 'refs'))
  const references = discoverReferences(refsDir)
  const refBlock = references.map(p => `- ${p}`).join('\n')
  const dimLines = loadOfficialDimensions(runDir, { noDimensions: Boolean(options.noDimensions) })
  const dimensionsBlock = formatDimensionsBlock(dimLines)
  const sharedDir = options.sharedDir === undefined ? DEFAULT_SHARED_DIR : options.sharedDir
  const sharedHelpersBlock = formatSharedHelpersBlock(sharedDir)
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

export function writeRenderedPrompts(result) {
  const outDir = join(result.runDir, 'prompts')
  mkdirSync(outDir, { recursive: true })
  const written = []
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

function parseArgs(argv) {
  const opts = {}
  const positional = []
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
      'Usage: node engine/factory/sculpt/render-prompts.mjs <run-dir> [--no-dimensions] [--variant <name> --base <car.blend> --refs <dir> --effort high|xhigh]'
    )
    process.exit(opts.help ? 0 : 2)
  }
  const res = renderCarPrompts(positional[0], opts)
  const files = writeRenderedPrompts(res)
  console.log(`Rendered ${res.mode} prompts (${res.references.length} refs, dimensions=${res.hasDimensions}):`)
  for (const f of files) console.log(`  ${f}`)
}
