import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

function runSkillsCheckOnFixture(name, skillMd) {
  const scratch = mkdtempSync(join(tmpdir(), 'vw-skills-'))
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true })
    mkdirSync(join(scratch, '.agents', 'skills', name), { recursive: true })
    mkdirSync(join(scratch, '.claude', 'skills'), { recursive: true })
    copyFileSync(join(REPO_ROOT, 'scripts', 'skills.mjs'), join(scratch, 'scripts', 'skills.mjs'))
    writeFileSync(join(scratch, '.agents', 'skills', name, 'SKILL.md'), skillMd)
    symlinkSync(`../../.agents/skills/${name}`, join(scratch, '.claude', 'skills', name))
    return spawnSync(process.execPath, [join(scratch, 'scripts', 'skills.mjs'), 'check'], {
      cwd: scratch,
      encoding: 'utf8',
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

test('skills.mjs check rejects an unquoted " #" in frontmatter description', () => {
  const res = runSkillsCheckOnFixture('demo-hash', [
    '---',
    'name: demo-hash',
    'description: Something useful (issue #526). Load before changing foo.',
    '---',
    '',
    '# Demo',
  ].join('\n'))
  assert.equal(res.status, 1, `expected failure on unquoted " #"\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  assert.match(res.stderr, /demo-hash/)
  assert.match(res.stderr, /quote/i)
})

test('skills.mjs check rejects an unquoted ": " in frontmatter description', () => {
  const res = runSkillsCheckOnFixture('demo-colon', [
    '---',
    'name: demo-colon',
    'description: Facts and traps: how things work. Load before changing bar.',
    '---',
    '',
    '# Demo',
  ].join('\n'))
  assert.equal(res.status, 1, `expected failure on unquoted ": "\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  assert.match(res.stderr, /demo-colon/)
  assert.match(res.stderr, /quote/i)
})

test('skills.mjs check rejects unescaped double quotes inside a double-quoted description', () => {
  const res = runSkillsCheckOnFixture('demo-inner-quote', [
    '---',
    'name: demo-inner-quote',
    'description: "The realm\'s "SF now" (#524): sky details."',
    '---',
    '',
    '# Demo',
  ].join('\n'))
  assert.equal(res.status, 1, `expected failure on unescaped inner double quote\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  assert.match(res.stderr, /demo-inner-quote/)
})

test('skills.mjs check accepts quoted descriptions with ": ", " #" and escaped double quotes', () => {
  const res = runSkillsCheckOnFixture('demo-ok', [
    '---',
    'name: demo-ok',
    'description: "San Francisco\'s \\"SF now\\" (#524): weather and sky. Load before changing sky."',
    '---',
    '',
    '# Demo',
  ].join('\n'))
  assert.equal(res.status, 0, `expected quoted description to pass\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
})

test('every skill in .agents/skills quotes descriptions containing ": " or " #"', () => {
  const skillsDir = join(REPO_ROOT, '.agents', 'skills')
  const bad = []
  for (const entry of readdirSync(skillsDir, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('.'))) {
    const text = readFileSync(join(skillsDir, entry.name, 'SKILL.md'), 'utf8')
    const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? ''
    const line = fm.split(/\r?\n/).find(l => l.startsWith('description:')) ?? ''
    const value = line.slice('description:'.length).trim()
    const quoted = (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
      || /^[>|][+-]?$/.test(value)
    if (!quoted && (/:(?:\s|$)/.test(value) || /(?:^|\s)#/.test(value))) {
      bad.push(entry.name)
    }
  }
  assert.deepEqual(bad, [])
})
