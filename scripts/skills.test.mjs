import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))

test('skills.mjs for returns core skills for engine/page, engine/core, engine/kit, and deploy', async () => {
  const skillsFor = (path) => {
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'skills.mjs'), 'for', path], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stdout + res.stderr)
    return res.stdout.split('\n').map((l) => /^([a-z0-9-]+)\s+\(/.exec(l)?.[1]).filter(Boolean)
  }

  const march = skillsFor('engine/page/march.ts')
  assert.ok(march.includes('raw-webgpu'), `march.ts should include raw-webgpu (got: ${march.join(', ')})`)
  assert.ok(march.includes('cell-engine'), `march.ts should include cell-engine (got: ${march.join(', ')})`)

  const tree = skillsFor('engine/core/src/tree.rs')
  assert.ok(tree.includes('rust-wasm-core'), `tree.rs should include rust-wasm-core (got: ${tree.join(', ')})`)

  const kit = skillsFor('engine/kit/src/index.js')
  assert.ok(kit.includes('ui-craft') && kit.includes('developer-experience'), `engine/kit should include ui-craft & developer-experience (got: ${kit.join(', ')})`)

  assert.deepEqual(skillsFor('deploy/release.mjs'), [])
  assert.deepEqual(skillsFor('deploy/release.test.mjs'), [])

  const worker = skillsFor('deploy/worker.mjs')
  assert.ok(worker.includes('sf-sky') && worker.includes('developer-experience'), `deploy/worker.mjs should include sf-sky & developer-experience (got: ${worker.join(', ')})`)

  const { AREA_RULES } = await import('./skills.mjs')
  const existing = new Set(readdirSync(join(REPO_ROOT, '.agents', 'skills')).filter((d) => !d.startsWith('.')))
  const unknown = AREA_RULES.flatMap(([, names]) => names).filter((n) => !existing.has(n))
  assert.deepEqual(unknown, [], `AREA_RULES references missing skills: ${unknown.join(', ')}`)
})

test('default agent context has no repository skill catalogue', () => {
  const result = spawnSync('git', ['ls-files', '--', '.agents/skills/**/SKILL.md', '.claude/skills/*'], { cwd: REPO_ROOT, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
})
