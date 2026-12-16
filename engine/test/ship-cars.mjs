// Regression checks for missing-release ergonomics across SF tooling (#1214):
// - ship-cars.mjs automatically fetches the pinned release when services/deploy/data.json matches it,
//   and otherwise gives an actionable error pointing at `node services/deploy/data.mjs fetch`.
// - sf/build.mjs and sf/intro/route.mjs also point to `node services/deploy/data.mjs fetch` when the
//   pinned release is not yet staged under ~/.village.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureStagedRelease } from '../sf/ship-cars.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = dirname(dirname(here))

test('ensureStagedRelease returns existing cars folder without fetching', () => {
  const pin = 'a'.repeat(64)
  let fetched = 0
  const from = ensureStagedRelease(pin, {
    paintDir: '/paint',
    repoDir: '/repo',
    exists: (p) => p === `/paint/releases/${pin}/cars`,
    fetchFn: () => { fetched++ },
  })
  assert.equal(from, `/paint/releases/${pin}/cars`)
  assert.equal(fetched, 0)
})

test('ensureStagedRelease auto-fetches when missing and services/deploy/data.json matches pin', () => {
  const pin = 'b'.repeat(64)
  let staged = false
  let fetched = 0
  const from = ensureStagedRelease(pin, {
    paintDir: '/paint',
    repoDir: '/repo',
    exists: (p) => p === '/repo/services/deploy/data.json' || (staged && p === `/paint/releases/${pin}/cars`),
    readFile: () => JSON.stringify({ pin }),
    fetchFn: () => { fetched++; staged = true },
  })
  assert.equal(fetched, 1)
  assert.equal(from, `/paint/releases/${pin}/cars`)
})

test('ensureStagedRelease refuses auto-fetch when disabled or pin differs, and tells caller to run services/deploy/data.mjs fetch', () => {
  const pin = 'c'.repeat(64)
  let fetched = 0
  assert.throws(
    () => ensureStagedRelease(pin, {
      paintDir: '/paint',
      repoDir: '/repo',
      autoFetch: false,
      exists: (p) => p === '/repo/services/deploy/data.json',
      readFile: () => JSON.stringify({ pin }),
      fetchFn: () => { fetched++ },
    }),
    /node services\/deploy\/data\.mjs fetch.*engine\/sf\/release\.md/,
  )
  assert.equal(fetched, 0)

  assert.throws(
    () => ensureStagedRelease(pin, {
      paintDir: '/paint',
      repoDir: '/repo',
      exists: (p) => p === '/repo/services/deploy/data.json',
      readFile: () => JSON.stringify({ pin: 'd'.repeat(64) }),
      fetchFn: () => { fetched++ },
    }),
    /node services\/deploy\/data\.mjs fetch.*engine\/sf\/release\.md/,
  )
  assert.equal(fetched, 0)
})

test('sf/build.mjs and sf/intro/route.mjs tell callers to run node services/deploy/data.mjs fetch when the pinned release is missing', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'vw-missing-release-'))
  const outDir = join(fakeHome, 'dist-out')
  try {
    const env = { ...process.env, HOME: fakeHome }
    const build = spawnSync(process.execPath, [join(repo, 'engine/sf/build.mjs'), '--fast', '--out', outDir], { cwd: repo, env, encoding: 'utf8' })
    assert.notEqual(build.status, 0)
    assert.match(build.stderr, /node services\/deploy\/data\.mjs fetch/)

    const route = spawnSync(process.execPath, [join(repo, 'engine/sf/intro/route.mjs'), '--check'], { cwd: repo, env, encoding: 'utf8' })
    assert.notEqual(route.status, 0)
    assert.match(route.stderr, /node services\/deploy\/data\.mjs fetch/)
  } finally {
    rmSync(fakeHome, { recursive: true, force: true })
  }
})
