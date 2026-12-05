#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SKILLS_DIR = join(ROOT, '.agents', 'skills')
const BINDINGS_PATH = join(ROOT, 'guide', 'bindings.json')

const HELP = `Usage: node scripts/skills.mjs check | for <path>...
  check  Validate the on-demand reference library.
  for    Show references covering the supplied repository paths.
`

/**
 * Domain references relevant to a component beyond the declarations covered by their documentation bindings.
 * @type {Array<[RegExp, string[]]>}
 */
export const AREA_RULES = [
  [/^engine\/core\//, ['rust-wasm-core', 'cell-engine', 'code-craft', 'performance', 'simulation-numerics', 'debugging']],
  [/^engine\/core\/src\/(bodies|solver|joints|broadphase|support|ragdoll|ballistics)/, ['rigid-bodies']],
  [/^engine\/core\/src\/bodies\/living\.rs$/, ['vehicle-dynamics']],
  [/^engine\/core\/src\/(nav\/|rvo\.rs$)/, ['npc-ai']],
  [/^engine\/core\/src\/(bay|hash|kinds)\.rs$/, ['game-math']],
  [/^engine\/page\/(march|gi|far|water|restir|gtao|taa|dynamic-shadows|sky-lut|volumetric-clouds|fog|sun|lights|glow|puffs|crumbs|smoke-grid|billows)/, ['raw-webgpu', 'cell-engine', 'rendering']],
  [/^engine\/page\/sound\//, ['game-sound', 'google-ai-audio', 'sound-judge', 'streaming-music']],
  [/^engine\/page\/(almanac|modes|weather)\.ts$/, ['sf-sky']],
  [/^engine\/page\/(input|gamepad|keys|hud|play-hud|phone|connect|models|making|maker|ask|delivery-ui|realm-ui|door|first|workshop|drive-touch|social)/, ['game-hud', 'game-ux', 'ui-craft']],
  [/^engine\/page\//, ['code-craft', 'performance', 'debugging', 'raw-webgpu', 'cell-engine']],
  [/^engine\/(kit|blocks)\//, ['ui-craft', 'raw-webgpu', 'site-craft', 'developer-experience']],
  [/^engine\/probe\//, ['raw-webgpu', 'debugging', 'performance']],
  [/^engine\/bay\//, ['bay-sources', 'facade-evidence']],
  [/^engine\/studio\//, ['game-studio', 'developer-experience', 'debugging']],
  [/^engine\/test\//, ['developer-experience', 'debugging']],
  [/^engine\/make\//, ['claude-code-headless', 'fal-model-api', 'game-design', 'developer-experience']],
  [/^engine\/(rules\/|world\.mjs$|plugins(\.mjs|\/))/, ['game-mechanics', 'game-design', 'code-craft', 'developer-experience']],
  [/^engine\/sound\//, ['google-ai-audio', 'game-sound', 'sound-judge']],
  [/^deploy\/(?:world-)?worker(?:\.test)?\.mjs$/, ['sf-sky', 'developer-experience', 'lobby-transport']],
  [/^site\//, ['site-craft', 'developer-experience']],
  [/^master\//, ['master-server', 'lobby-transport']],
  [/^scripts\/|^\.github\/workflows\//, ['developer-experience', 'documentation-maintenance', 'agentic-development']],
  [/^\.claude\/|^\.agents\/skills\/|^AGENTS\.md$/, ['agentic-development', 'lead-orchestration', 'documentation-maintenance']],
  [/^guide\//, ['mintlify-docs', 'documentation-maintenance']],
]

function cmdCheck() {
  const errors = []
  const entries = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter(entry => entry.isDirectory())
  for (const { name } of entries) {
    const file = join(SKILLS_DIR, name, 'reference.md')
    if (!existsSync(file) || !/^# .+/m.test(readFileSync(file, 'utf8'))) errors.push(file)
  }
  if (!entries.length || errors.length) throw Error('Missing or empty reference pages: ' + errors.join(', '))
  console.log(`skills: ${entries.length} on-demand references`)
}

function normalizeQuery(raw) {
  const trailingSlash = raw.endsWith('/') || raw.endsWith('\\')
  let rel = relative(ROOT, resolve(process.cwd(), raw)).replaceAll('\\', '/')
  if (rel.startsWith('..')) {
    rel = raw.replaceAll('\\', '/').replace(/^\.\//, '')
  }
  rel = rel.replace(/\/+$/, '') || '.'
  const abs = resolve(ROOT, rel)
  const isDir = trailingSlash || rel === '.' || (existsSync(abs) && statSync(abs).isDirectory())
  return { path: rel, isDir }
}

function boundCovers(bound, query) {
  const b = bound.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return query.path === '.' || b === query.path || b.startsWith(`${query.path}/`)
}

function cmdFor(rawPaths) {
  if (!rawPaths.length) {
    console.error('Usage: node scripts/skills.mjs for <path>...')
    process.exit(2)
  }
  const queries = rawPaths.map(normalizeQuery)
  const bindings = JSON.parse(readFileSync(BINDINGS_PATH, 'utf8'))
  const matched = new Map()
  const addSkill = (name) => {
    if (matched.has(name)) return
    const page = `.agents/skills/${name}/reference.md`
    const skillMd = join(ROOT, page)
    if (!existsSync(skillMd)) return
    matched.set(name, page)
  }

  for (const [page, sources] of Object.entries(bindings)) {
    const m = page.match(/^\.agents\/skills\/([^/]+)\/reference\.md$/)
    if (!m) continue
    const name = m[1]
    const boundFiles = Object.keys(sources)
    if (boundFiles.some((b) => queries.some((q) => boundCovers(b, q)))) {
      addSkill(name)
    }
  }

  for (const q of queries) {
    const probe = q.isDir && q.path !== '.' ? `${q.path}/` : q.path
    for (const [pattern, names] of AREA_RULES) {
      if (q.path === '.' || pattern.test(probe)) {
        for (const name of names) addSkill(name)
      }
    }
  }

  if (!matched.size) {
    console.log(`No skills cover: ${queries.map((q) => q.path).join(', ')}`)
    return
  }

  for (const name of [...matched.keys()].sort()) {
    const page = matched.get(name)
    console.log(`${name}  (${page})`)
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP)
    process.exit(0)
  }
  if (cmd === 'check') cmdCheck()
  else if (cmd === 'for') cmdFor(rest)
  else {
    console.error(`Unknown command: ${cmd}\n`)
    process.stderr.write(HELP)
    process.exit(2)
  }
}
