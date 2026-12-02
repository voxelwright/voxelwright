// Unit and CLI regression tests for engine check runners (#374, #319).
// Run with: node --test engine/test/runners.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { EVERY, OUTSIDE_RUNNERS, covering, pick } from './changed.mjs'
import * as kit from './kit.mjs'
const { here } = kit

const runNode = (script, args, extraEnv = {}) =>
  spawnSync(process.execPath, [script, ...args], {
    cwd: here,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30_000,
  })

test('all.mjs rejects unknown --only names and empty --only with exit 2', () => {
  for (const args of [
    ['--only', 'blsat'],
    ['--only', 'types,blsat'],
    ['--only=blsat'],
    ['--only'],
    ['--only='],
    ['--only', '--list'],
  ]) {
    const r = runNode('test/all.mjs', args)
    assert.equal(r.status, 2, `expected exit 2 for ${args.join(' ')}, got ${r.status}\n${r.stdout}\n${r.stderr}`)
    assert.match(r.stderr, /unknown check|--only requires/i)
  }
})

test('all.mjs supports --only=value with --list without launching Chrome', () => {
  const r = runNode('test/all.mjs', ['--only=types,runners', '--list'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(r.stdout.trim(), 'all 2: types, runners')
})

test('all.mjs rejects unknown flags (such as --chnaged) with exit 2 and supports --help', () => {
  const bad = runNode('test/all.mjs', ['--only', 'types', '--chnaged', '--list'])
  assert.equal(bad.status, 2, `expected exit 2 on unknown flag, got ${bad.status}\n${bad.stdout}\n${bad.stderr}`)
  assert.match(bad.stderr, /unknown option: --chnaged/)

  const help = runNode('test/all.mjs', ['--help'])
  assert.equal(help.status, 0, help.stdout + help.stderr)
  assert.match(help.stdout, /Usage:/)
})

test('all.mjs exits non-zero when --changed selects 0 checks, and --list still exits 0', () => {
  const list = runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: 'README.md' })
  assert.equal(list.status, 0, list.stdout + list.stderr)
  assert.match(list.stdout, /\bnothing\b/)

  const run = runNode('test/all.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'README.md' })
  assert.equal(run.status, 1, `expected exit 1 on empty run, got ${run.status}\n${run.stdout}\n${run.stderr}`)
  assert.match(run.stderr, /nothing to run/i)
})

test('all.mjs --changed picks up formerly orphaned suites and flags standalone checks', () => {
  for (const name of ['server-security', 'feedback-anomalies', 'network-opt', 'ragdoll-live', 'almanac']) {
    const r = runNode('test/all.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: `engine/test/${name}.mjs` })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.ok(r.stdout.includes(name), `expected ${name} in:\n${r.stdout}`)
  }

  const standalone = runNode('test/all.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'engine/test/landing.mjs' })
  assert.equal(standalone.status, 1, `expected exit 1 when only standalone check changed\n${standalone.stdout}\n${standalone.stderr}`)
  assert.match(standalone.stdout, /node engine\/test\/landing\.mjs/)
})

test('all.mjs validates --timeout and kills a hanging check after --timeout seconds', () => {
  for (const bad of [['--timeout', '0'], ['--timeout', 'abc'], ['--timeout']]) {
    const r = runNode('test/all.mjs', [...bad, '--list'])
    assert.equal(r.status, 2, `expected exit 2 for ${bad.join(' ')}, got ${r.status}`)
    assert.match(r.stderr, /--timeout/i)
  }

  const bin = mkdtempSync(join(tmpdir(), 'all-timeout-'))
  try {
    const shim = join(bin, 'npx')
    writeFileSync(shim, '#!/bin/sh\nexec sleep 30\n')
    chmodSync(shim, 0o755)
    const began = Date.now()
    const r = runNode('test/all.mjs', ['--only', 'types', '--timeout', '1'], { PATH: `${bin}:${process.env.PATH ?? ''}` })
    const elapsed = (Date.now() - began) / 1000
    assert.equal(r.status, 1, `expected exit 1 on timeout\n${r.stdout}\n${r.stderr}`)
    assert.match(r.stdout, /timed out after 1 s/i)
    assert.ok(elapsed < 10, `timed-out check took too long (${elapsed.toFixed(1)} s)`)
  } finally {
    rmSync(bin, { recursive: true, force: true })
  }
})

test('sf-suite.mjs rejects unknown/empty --only, exits non-zero on empty --changed, and picks changed soaks', () => {
  for (const args of [['--only', 'bogus'], ['--only', 'sf-drive,bogus'], ['--only=bogus'], ['--only']]) {
    const r = runNode('test/sf-suite.mjs', args)
    assert.equal(r.status, 2, `expected exit 2 for sf-suite ${args.join(' ')}, got ${r.status}`)
    assert.match(r.stderr, /unknown check|--only requires/i)
  }

  const eq = runNode('test/sf-suite.mjs', ['--only=sf-drive', '--list'])
  assert.equal(eq.status, 0, eq.stdout + eq.stderr)
  assert.equal(eq.stdout.trim(), 'all: sf-drive')

  const empty = runNode('test/sf-suite.mjs', ['--changed'], { ENGINE_CHANGED_FILES: 'README.md' })
  assert.equal(empty.status, 1, `expected exit 1 on empty sf-suite run\n${empty.stdout}\n${empty.stderr}`)
  assert.match(empty.stderr, /nothing to run/i)

  const soaks = [
    ['engine/test/drive-soak.mjs', 'sf-drive'],
    ['engine/test/chaos-soak.mjs', 'sf-chaos'],
    ['engine/test/stress-memory.mjs', 'sf-memory'],
    ['engine/test/scenarios.mjs', 'sf-scenarios'],
    ['engine/test/webkit-footprint.mjs', 'sf-webkit'],
  ]
  for (const [file, step] of soaks) {
    const r = runNode('test/sf-suite.mjs', ['--changed', '--list'], { ENGINE_CHANGED_FILES: file })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    const listed = r.stdout.trim().split('\n').at(-1).split(',').map((s) => s.trim())
    assert.ok(listed.includes(step), `expected ${file} to include ${step}, got ${listed.join(', ')}\n${r.stdout}`)
  }
})

test('every engine/test/*.mjs file is in a runner or listed in OUTSIDE_RUNNERS with a reason', () => {
  const testDir = join(here, 'test')
  const files = readdirSync(testDir).filter((f) => f.endsWith('.mjs')).sort()
  const allSrc = readFileSync(join(testDir, 'all.mjs'), 'utf8')
  const sfSrc = readFileSync(join(testDir, 'sf-suite.mjs'), 'utf8')
  const lobbySrc = readFileSync(join(testDir, 'lobby-suite.mjs'), 'utf8')

  const referenced = new Set([
    ...[...allSrc.matchAll(/['"]test\/([a-z0-9.-]+\.mjs)['"]/g)].map((m) => m[1]),
    ...[...sfSrc.matchAll(/['"]test\/([a-z0-9.-]+\.mjs)['"]/g)].map((m) => m[1]),
    ...[...lobbySrc.matchAll(/['"]test\/([a-z0-9.-]+\.mjs)['"]/g)].map((m) => m[1]),
  ])

  const validKinds = new Set(['runner', 'helper', 'sf-closer', 'gpu-standalone', 'tool'])
  const missing = []
  for (const f of files) {
    if (referenced.has(f)) continue
    const entry = OUTSIDE_RUNNERS[f]
    if (!entry || !validKinds.has(entry.kind) || !entry.reason?.trim()) missing.push(f)
  }
  assert.deepEqual(missing, [], `orphan scripts in engine/test/ not in any runner or OUTSIDE_RUNNERS: ${missing.join(', ')}`)

  const stale = Object.keys(OUTSIDE_RUNNERS).filter((f) => !files.includes(f) || referenced.has(f))
  assert.deepEqual(stale, [], `stale or duplicate entries in OUTSIDE_RUNNERS: ${stale.join(', ')}`)
})

test('changed.mjs narrows server/rules/make files and covers car checks on engine/sf/cars.mjs', () => {
  const cars = covering(['engine/sf/cars.mjs'])
  for (const want of ['sculpt-cars', 'smooth-cars', 'made-cars', 'sf-life', 'street']) {
    assert.ok(cars.names.has(want), `engine/sf/cars.mjs should cover ${want}`)
  }

  for (const narrow of ['engine/world.mjs', 'engine/serve.mjs', 'engine/plugins.mjs', 'engine/rules/blows.mjs', 'engine/make/rules.mjs']) {
    const cov = covering([narrow])
    assert.ok(!cov.names.has(EVERY), `${narrow} should not expand to EVERY`)
    assert.ok(cov.names.size > 0, `${narrow} should select targeted checks`)
  }

  // Helper imports inside engine/test/ propagate regardless of quote style.
  const picked = pick([['sf-drive', 'drive-soak'], ['sf-chaos', 'chaos-soak']], 'origin/main', ['engine/test/phone-memory.mjs'])
  assert.ok(picked.run.includes('sf-drive') && picked.run.includes('sf-chaos'))
})

test('kit.mjs launches Chrome under a 120-char TMPDIR without mutating process.env.TMPDIR (#431)', () => {
  const longTmp = join('/tmp', `vw-long-tmp-${'a'.repeat(103)}`)
  assert.equal(Buffer.byteLength(longTmp, 'utf8'), 120)
  mkdirSync(longTmp, { recursive: true })
  try {
    // End-to-end launch first so old code fails on the real Chrome SingletonSocket SIGABRT.
    const r = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { browsers } from './test/kit.mjs'
const before = process.env.TMPDIR
const browser = await browsers.chrome()
try {
  const page = await browser.newPage()
  const ok = await page.evaluate(() => 2 + 2)
  console.log(JSON.stringify({ ok, sameTmp: process.env.TMPDIR === before }))
} finally {
  await browser.close()
}`,
      ],
      { cwd: here, env: { ...process.env, TMPDIR: longTmp }, encoding: 'utf8', timeout: 30_000 },
    )
    assert.equal(r.status, 0, `expected Chrome to start under 120-char TMPDIR:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
    const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
    assert.equal(out.ok, 4)
    assert.equal(out.sameTmp, true)

    // Unit check for chromeLaunchEnv: short TMPDIR stays untouched; long TMPDIR gets a short private dir cleaned up.
    assert.equal(typeof kit.chromeLaunchEnv, 'function', 'kit.mjs should export chromeLaunchEnv')
    const shortRes = kit.chromeLaunchEnv({ TMPDIR: '/tmp' })
    assert.equal(shortRes.dir, null)
    const beforeTmp = process.env.TMPDIR
    const longRes = kit.chromeLaunchEnv({ TMPDIR: longTmp })
    try {
      assert.ok(longRes.dir && Buffer.byteLength(longRes.dir, 'utf8') <= kit.MAX_CHROME_TMPDIR_BYTES, `expected short dir <= ${kit.MAX_CHROME_TMPDIR_BYTES} bytes, got ${longRes.dir}`)
      assert.equal(longRes.env.TMPDIR, longRes.dir)
      assert.equal(process.env.TMPDIR, beforeTmp, 'chromeLaunchEnv must not mutate process.env.TMPDIR')
      assert.ok(existsSync(longRes.dir))
    } finally {
      longRes.cleanup()
    }
    assert.ok(!existsSync(longRes.dir), 'cleanup() must remove the temporary Chrome dir')
  } finally {
    rmSync(longTmp, { recursive: true, force: true })
  }
})
