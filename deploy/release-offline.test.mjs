import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

test('offline release discovery preserves the exact Git tag spelling', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'release-calendar-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '-q')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'fixture')
  git('tag', 'v2000.02.29.99\u00a0')
  mkdirSync(join(cwd, 'deploy'))
  copyFileSync(new URL('./release.mjs', import.meta.url), join(cwd, 'deploy/release.mjs'))
  const preview = execFileSync(process.execPath,
    ['deploy/release.mjs', '--dry-run', '--offline', '--date', '2000-02-29', '--sha', 'HEAD'],
    { cwd, encoding: 'utf8' })
  assert.match(preview, /^Tag:\s+v2000\.02\.29\.1$/m)
})
