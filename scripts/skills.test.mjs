import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

function runSkillsCheckOnFixture(name, skillMd, agentsMd = '# Agents\n') {
  const scratch = mkdtempSync(join(tmpdir(), 'vw-skills-'))
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true })
    mkdirSync(join(scratch, '.agents', 'skills', name), { recursive: true })
    mkdirSync(join(scratch, '.claude', 'skills'), { recursive: true })
    copyFileSync(join(REPO_ROOT, 'scripts', 'skills.mjs'), join(scratch, 'scripts', 'skills.mjs'))
    writeFileSync(join(scratch, 'AGENTS.md'), agentsMd)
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
  assert.equal(res.status, 1)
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
  assert.equal(res.status, 1)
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
  assert.equal(res.status, 1)
  assert.match(res.stderr, /demo-inner-quote/)
})

test('skills.mjs check enforces description length, SKILL.md line cap, and AGENTS.md byte budget', () => {
  const longDesc = runSkillsCheckOnFixture('demo-long-desc', [
    '---',
    'name: demo-long-desc',
    `description: "${'x'.repeat(200)}"`,
    '---',
    '# Demo',
  ].join('\n'))
  assert.equal(longDesc.status, 1)
  assert.match(longDesc.stderr, /cap 180/)

  const longBody = runSkillsCheckOnFixture('demo-long-body', [
    '---',
    'name: demo-long-body',
    'description: "Short description."',
    '---',
    ...Array.from({ length: 360 }, () => 'line'),
  ].join('\n'))
  assert.equal(longBody.status, 1)
  assert.match(longBody.stderr, /350-line cap/)

  const hugeAgents = runSkillsCheckOnFixture(
    'demo-ok',
    '---\nname: demo-ok\ndescription: "Short."\n---\n# Demo\n',
    'a'.repeat(11_000)
  )
  assert.equal(hugeAgents.status, 1)
  assert.match(hugeAgents.stderr, /AGENTS\.md:.*exceeds/)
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
  assert.equal(res.status, 0, res.stdout + res.stderr)
})
