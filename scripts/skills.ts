#!/usr/bin/env node
// Sync .claude/skills/ symlinks from .agents/skills/ and enforce skill & AGENTS.md budgets.
// Single source of truth: .agents/skills/<name>/SKILL.md (read natively by Codex and Antigravity).
// Claude Code reads .claude/skills/<name>/SKILL.md via relative symlinks created by `link`.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SKILLS_DIR = join(ROOT, '.agents', 'skills')
const CLAUDE_SKILLS_DIR = join(ROOT, '.claude', 'skills')
const AGENTS_MD = join(ROOT, 'AGENTS.md')

// Hard contamination budgets enforced in CI (#2236).
export const LIMITS = Object.freeze({
  agentsMdBytes: 10_000,
  skillLines: 350,
  descChars: 180,
  totalDescChars: 6_500,
})

const HELP = `Usage:
  node scripts/skills.ts link    Sync relative symlinks in .claude/skills/ from .agents/skills/
  node scripts/skills.ts check   Verify frontmatter, symlinks, and context-size budgets
`

function parseFrontmatter(text: string) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!m) return null
  const fields: Record<string, string> = {}
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!match) continue
    const [, key, raw] = match
    let value = raw.trim()
    if (/^[>|][+-]?$/.test(value)) {
      const block: string[] = []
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

function frontmatterProblems(text: string, relPath: string) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!m) return [`${relPath}: missing YAML frontmatter`]
  const errors: string[] = []
  const lines = m[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!match) continue
    const [, key, raw] = match
    const val = raw.trim()
    if (!val || /^[>|][+-]?$/.test(val)) continue
    if (val.startsWith('"')) {
      if (!val.endsWith('"') || val.length < 2) {
        errors.push(`${relPath}: unterminated double-quoted ${key}`)
      } else {
        const inner = val.slice(1, -1)
        if (/(^|[^\\])"/.test(inner)) {
          errors.push(`${relPath}: unescaped double quote inside double-quoted ${key}`)
        }
      }
    } else if (val.startsWith("'")) {
      if (!val.endsWith("'") || val.length < 2) {
        errors.push(`${relPath}: unterminated single-quoted ${key}`)
      }
    } else {
      if (/\s#/.test(val)) errors.push(`${relPath}: ${key} contains unquoted " #" (quote the YAML string)`)
      if (/:\s/.test(val)) errors.push(`${relPath}: ${key} contains unquoted ": " (quote the YAML string)`)
    }
  }
  return errors
}

function listSkillDirs() {
  if (!existsSync(SKILLS_DIR)) return []
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()
}

function expectedTarget(name: string) {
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
    if (!skillSet.has(entry)) {
      const full = join(CLAUDE_SKILLS_DIR, entry)
      if (lstatSync(full).isSymbolicLink()) {
        unlinkSync(full)
        removed++
      }
    }
  }

  for (const name of skills) {
    const linkPath = join(CLAUDE_SKILLS_DIR, name)
    const target = expectedTarget(name)
    if (existsSync(linkPath) || (() => { try { lstatSync(linkPath); return true } catch { return false } })()) {
      const st = lstatSync(linkPath)
      if (st.isSymbolicLink() && readlinkSync(linkPath) === target) continue
      if (st.isSymbolicLink()) unlinkSync(linkPath)
      else throw new Error(`.claude/skills/${name} exists and is not a symlink`)
    }
    symlinkSync(target, linkPath)
    linked++
  }

  console.log(`skills: linked ${linked}, removed ${removed}, ${skills.length} total`)
}

function cmdCheck() {
  const skills = listSkillDirs()
  const skillSet = new Set(skills)
  const errors: string[] = []
  let totalDescChars = 0

  if (existsSync(AGENTS_MD)) {
    const bytes = statSync(AGENTS_MD).size
    if (bytes > LIMITS.agentsMdBytes) {
      errors.push(`AGENTS.md: ${bytes} bytes exceeds ${LIMITS.agentsMdBytes}-byte contamination budget`)
    }
  }

  for (const name of skills) {
    const skillMd = join(SKILLS_DIR, name, 'SKILL.md')
    if (!existsSync(skillMd)) {
      errors.push(`.agents/skills/${name}: missing SKILL.md`)
    } else {
      const content = readFileSync(skillMd, 'utf8')
      const relPath = `.agents/skills/${name}/SKILL.md`
      errors.push(...frontmatterProblems(content, relPath))
      const lineCount = content.split(/\r?\n/).length
      if (lineCount > LIMITS.skillLines) {
        errors.push(`${relPath}: ${lineCount} lines exceeds ${LIMITS.skillLines}-line cap`)
      }
      const meta = parseFrontmatter(content)
      if (meta) {
        if (!meta.name) errors.push(`${relPath}: missing frontmatter name`)
        else if (meta.name !== name) errors.push(`${relPath}: frontmatter name "${meta.name}" differs from directory "${name}"`)
        if (!meta.description) errors.push(`${relPath}: missing frontmatter description`)
        else {
          totalDescChars += meta.description.length
          if (meta.description.length > LIMITS.descChars) {
            errors.push(`${relPath}: description is ${meta.description.length} chars (cap ${LIMITS.descChars})`)
          }
        }
      }
    }

    const linkPath = join(CLAUDE_SKILLS_DIR, name)
    const target = expectedTarget(name)
    let st: import('node:fs').Stats | null = null
    try { st = lstatSync(linkPath) } catch { /* missing */ }
    if (!st) errors.push(`.claude/skills/${name}: missing symlink (run: node scripts/skills.ts link)`)
    else if (!st.isSymbolicLink()) errors.push(`.claude/skills/${name}: expected symlink to ${target}, found non-symlink`)
    else if (readlinkSync(linkPath) !== target) errors.push(`.claude/skills/${name}: expected symlink to ${target}, found ${readlinkSync(linkPath)}`)
  }

  if (totalDescChars > LIMITS.totalDescChars) {
    errors.push(`.agents/skills: total description length ${totalDescChars} chars exceeds ${LIMITS.totalDescChars}-char budget`)
  }

  if (existsSync(CLAUDE_SKILLS_DIR)) {
    for (const entry of readdirSync(CLAUDE_SKILLS_DIR).sort()) {
      if (entry.startsWith('.')) continue
      const linkPath = join(CLAUDE_SKILLS_DIR, entry)
      const st = lstatSync(linkPath)
      if (st.isSymbolicLink()) {
        if (!existsSync(linkPath)) errors.push(`.claude/skills/${entry}: dangling symlink -> ${readlinkSync(linkPath)}`)
        else if (!skillSet.has(entry)) errors.push(`.claude/skills/${entry}: symlink target is not a skill in .agents/skills`)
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
  console.log(`skills: ${skills.length} skills ok, ${totalDescChars} desc chars (.agents/skills -> .claude/skills)`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const [cmd] = process.argv.slice(2)
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP)
    process.exit(0)
  }
  if (cmd === 'link') cmdLink()
  else if (cmd === 'check') cmdCheck()
  else {
    console.error(`Unknown command: ${cmd}\n`)
    process.stderr.write(HELP)
    process.exit(2)
  }
}
