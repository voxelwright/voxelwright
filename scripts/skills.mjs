#!/usr/bin/env node
// Manage and query Voxelwright's agent skills.
// Single source of truth: .agents/skills/<name>/SKILL.md (read natively by Codex and Antigravity).
// Claude Code reads .claude/skills/<name>/SKILL.md via relative symlinks created by `link`.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SKILLS_DIR = join(ROOT, '.agents', 'skills')
const CLAUDE_SKILLS_DIR = join(ROOT, '.claude', 'skills')
const BINDINGS_PATH = join(ROOT, 'guide', 'bindings.json')

const HELP = `Usage:
  node scripts/skills.mjs link             Sync relative symlinks in .claude/skills/ from .agents/skills/
  node scripts/skills.mjs check            Verify SKILL.md frontmatter and .claude/skills/ symlinks
  node scripts/skills.mjs for <path>...    List skills covering one or more repo paths

Tool discovery:
  .agents/skills/<name>/SKILL.md           Single source (read natively by Codex and Antigravity)
  .claude/skills/<name>                    Relative symlink to ../../.agents/skills/<name> (for Claude Code)

Area lookup rule (for <path>...):
  Combines explicit area rules (matching each skill's "Load before ..." scope) with skill
  bindings from guide/bindings.json. A skill covers a query path when an area rule matches it,
  or when any of its bound files is that path, lies under it, or sits in the same directory.
`

/**
 * Area-to-skill rules mirroring each skill's "Load before ..." scope, so `skills.mjs for <path>`
 * reliably returns core area skills even when a skill's doc-staleness binding in guide/bindings.json
 * points to a single representative file in another directory.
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
  [/^(kits\/open-world\/almanac|engine\/page\/(modes|weather))\.ts$/, ['sf-sky']],
  [/^engine\/page\/(input|gamepad|keys|hud|play-hud|phone|connect|models|making|maker|ask|delivery-ui|realm-ui|door|first|workshop|drive-touch|social)/, ['game-hud', 'game-ux', 'ui-craft']],
  [/^(engine\/(sf\/character-|page\/character-)|kits\/characters\/)/, ['character-animation']],
  [/^engine\/(sf\/(ship-cars|factory-car|vlod-read|valet-podium|valet-fleet)\.mjs|podium\/|page\/podium(-ui)?\.ts)$/, ['vehicle-sculpt-workflow', 'developer-experience']],
  [/^tools\/animation-colab\//, ['character-animation']],
  [/^engine\/page\//, ['code-craft', 'performance', 'debugging', 'raw-webgpu', 'cell-engine']],
  [/^engine\/(kit|blocks)\//, ['ui-craft', 'raw-webgpu', 'site-craft', 'developer-experience']],
  [/^engine\/probe\//, ['raw-webgpu', 'debugging', 'performance']],
  [/^engine\/bay\//, ['bay-sources', 'facade-evidence']],
  [/^engine\/studio\//, ['game-studio', 'developer-experience', 'debugging']],
  [/^engine\/test\//, ['developer-experience', 'debugging']],
  [/^engine\/make\//, ['claude-code-headless', 'fal-model-api', 'game-design', 'developer-experience']],
  [/^engine\/(rules\/|world\.mjs$|plugins(\.mjs|\/))/, ['game-mechanics', 'game-design', 'code-craft', 'developer-experience']],
  [/^engine\/sound\//, ['google-ai-audio', 'game-sound', 'sound-judge']],
  [/^deploy\//, ['sf-sky', 'developer-experience', 'lobby-transport']],
  [/^services\/site\/posts\//, ['dev-blog', 'site-craft']],
  [/^scripts\/devblog-(media|harvest)(\.test)?\.mjs$/, ['dev-blog', 'developer-experience']],
  [/^site\//, ['site-craft', 'developer-experience']],
  [/^master\//, ['master-server', 'lobby-transport']],
  [/^scripts\/|^\.github\/workflows\//, ['developer-experience', 'documentation-maintenance', 'agentic-development']],
  [/^\.claude\/|^\.agents\/skills\/|^AGENTS\.md$/, ['agentic-development', 'lead-orchestration', 'documentation-maintenance']],
  [/^guide\//, ['mintlify-docs', 'documentation-maintenance']],
]

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!m) return null
  const fields = {}
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!match) continue
    const [, key, raw] = match
    let value = raw.trim()
    if (/^[>|][+-]?$/.test(value)) {
      const block = []
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        i++
        block.push(lines[i].trim())
      }
      value = block.filter(Boolean).join(' ').trim()
    } else if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1).trim()
    } else {
      const parts = value ? [value] : []
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i++
        parts.push(lines[i].trim())
      }
      value = parts.join(' ').trim()
    }
    fields[key] = value
  }
  return fields
}

function listSkillDirs() {
  if (!existsSync(SKILLS_DIR)) return []
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()
}

function expectedTarget(name) {
  return posix.join('..', '..', '.agents', 'skills', name)
}

function cmdLink() {
  mkdirSync(CLAUDE_SKILLS_DIR, { recursive: true })
  const skills = listSkillDirs()
  const skillSet = new Set(skills)
  let linked = 0
  let removed = 0

  for (const entry of readdirSync(CLAUDE_SKILLS_DIR)) {
    if (entry.startsWith('.')) continue
    const linkPath = join(CLAUDE_SKILLS_DIR, entry)
    const st = lstatSync(linkPath)
    if (st.isSymbolicLink() && (!existsSync(linkPath) || !skillSet.has(entry))) {
      unlinkSync(linkPath)
      removed++
    }
  }

  for (const name of skills) {
    const linkPath = join(CLAUDE_SKILLS_DIR, name)
    const target = expectedTarget(name)
    let st = null
    try {
      st = lstatSync(linkPath)
    } catch {
      // missing
    }
    if (st) {
      if (st.isSymbolicLink()) {
        if (readlinkSync(linkPath) === target) continue
        unlinkSync(linkPath)
      } else {
        console.error(`.claude/skills/${name}: non-symlink exists; remove it manually before linking`)
        process.exit(1)
      }
    }
    symlinkSync(target, linkPath)
    linked++
  }

  console.log(`skills: linked ${linked}, removed ${removed}, ${skills.length} total`)
}

function frontmatterProblems(text, skillPath) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!m) return [`${skillPath}: missing YAML frontmatter`]
  const errors = []
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!match) continue
    const [, key, raw] = match
    const value = raw.trim()
    if (/^[>|][+-]?$/.test(value)) {
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1].trim() === '')) i++
      continue
    }
    if (value.startsWith('"')) {
      if (value.length < 2 || !value.endsWith('"')) {
        errors.push(`${skillPath}: frontmatter ${key} has an unclosed double quote`)
      } else {
        const inner = value.slice(1, -1)
        let escaped = false
        for (const ch of inner) {
          if (escaped) { escaped = false; continue }
          if (ch === '\\') { escaped = true; continue }
          if (ch === '"') {
            errors.push(`${skillPath}: frontmatter ${key} contains an unescaped double quote; escape it as \\"`)
            break
          }
        }
      }
      continue
    }
    if (value.startsWith("'")) {
      if (value.length < 2 || !value.endsWith("'")) {
        errors.push(`${skillPath}: frontmatter ${key} has an unclosed single quote`)
      } else if (value.slice(1, -1).replaceAll("''", '').includes("'")) {
        errors.push(`${skillPath}: frontmatter ${key} contains an unescaped single quote; double it as '' or use double quotes`)
      }
      continue
    }
    const parts = value ? [value] : []
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
      i++
      parts.push(lines[i].trim())
    }
    const plain = parts.join(' ').trim()
    const hasColon = /:(?:\s|$)/.test(plain)
    const hasHash = /(?:^|\s)#/.test(plain)
    if (hasColon || hasHash) {
      const what = hasColon && hasHash ? '": " and " #"' : hasColon ? '": "' : '" #"'
      errors.push(`${skillPath}: frontmatter ${key} contains unquoted ${what} (YAML rejects or truncates it); wrap the value in double quotes`)
    }
  }
  return errors
}

function cmdCheck() {
  const skills = listSkillDirs()
  const skillSet = new Set(skills)
  const errors = []

  for (const name of skills) {
    const skillMd = join(SKILLS_DIR, name, 'SKILL.md')
    if (!existsSync(skillMd)) {
      errors.push(`.agents/skills/${name}: missing SKILL.md`)
    } else {
      const content = readFileSync(skillMd, 'utf8')
      const relPath = `.agents/skills/${name}/SKILL.md`
      const fmErrors = frontmatterProblems(content, relPath)
      errors.push(...fmErrors)
      const meta = parseFrontmatter(content)
      if (meta) {
        if (!meta.name) errors.push(`${relPath}: missing frontmatter name`)
        else if (meta.name !== name) errors.push(`${relPath}: frontmatter name "${meta.name}" differs from directory "${name}"`)
        if (!meta.description) errors.push(`${relPath}: missing frontmatter description`)
      }
    }

    const linkPath = join(CLAUDE_SKILLS_DIR, name)
    const target = expectedTarget(name)
    let st = null
    try {
      st = lstatSync(linkPath)
    } catch {
      // missing
    }
    if (!st) {
      errors.push(`.claude/skills/${name}: missing symlink (run: node scripts/skills.mjs link)`)
    } else if (!st.isSymbolicLink()) {
      errors.push(`.claude/skills/${name}: expected symlink to ${target}, found non-symlink`)
    } else {
      const actual = readlinkSync(linkPath)
      if (actual !== target) errors.push(`.claude/skills/${name}: expected symlink to ${target}, found ${actual}`)
    }
  }

  if (existsSync(CLAUDE_SKILLS_DIR)) {
    for (const entry of readdirSync(CLAUDE_SKILLS_DIR).sort()) {
      if (entry.startsWith('.')) continue
      const linkPath = join(CLAUDE_SKILLS_DIR, entry)
      const st = lstatSync(linkPath)
      if (st.isSymbolicLink()) {
        if (!existsSync(linkPath)) {
          errors.push(`.claude/skills/${entry}: dangling symlink -> ${readlinkSync(linkPath)}`)
        } else if (!skillSet.has(entry)) {
          errors.push(`.claude/skills/${entry}: symlink target is not a skill in .agents/skills`)
        }
      } else if (!skillSet.has(entry)) {
        errors.push(`.claude/skills/${entry}: unexpected entry (skills belong in .agents/skills)`)
      }
    }
  }

  if (errors.length) {
    for (const err of errors) console.error(err)
    console.error(`skills: ${errors.length} problem(s)`)
    process.exit(1)
  }
  console.log(`skills: ${skills.length} skills ok (.agents/skills -> .claude/skills)`)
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
  if (query.path === '.') return true
  if (b === query.path) return true
  if (b.startsWith(`${query.path}/`)) return true
  if (!query.isDir && posix.dirname(b) === posix.dirname(query.path)) return true
  return false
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
    const page = `.agents/skills/${name}/SKILL.md`
    const skillMd = join(ROOT, page)
    if (!existsSync(skillMd)) return
    const meta = parseFrontmatter(readFileSync(skillMd, 'utf8'))
    matched.set(name, { page, description: meta?.description ?? '(no description)' })
  }

  for (const [page, sources] of Object.entries(bindings)) {
    const m = page.match(/^\.agents\/skills\/([^/]+)\/SKILL\.md$/)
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
    const { page, description } = matched.get(name)
    console.log(`${name}  (${page})`)
    console.log(`  ${description}`)
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP)
    process.exit(0)
  }
  if (cmd === 'link') cmdLink()
  else if (cmd === 'check') cmdCheck()
  else if (cmd === 'for') cmdFor(rest)
  else {
    console.error(`Unknown command: ${cmd}\n`)
    process.stderr.write(HELP)
    process.exit(2)
  }
}
