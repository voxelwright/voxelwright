// node test/landmark-pack.mjs: the landmarks that ship (sf/landmarks/landmarks.bin.br and the Golden Gate's probe table) are
// what sf/landmark-baker makes today. A rule changed without a bake leaves the old landmark in the game and every test of
// the rule green; so would a baker whose bake is not the same twice.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { landmarksBin } from '../sf/landmarks.mjs'
import { here } from './kit.mjs'

const AGAIN = 'node engine/sf/bake-landmarks.mjs'
const dir = mkdtempSync(join(tmpdir(), 'landmark-pack-'))
try {
  execFileSync('cargo', ['run', '--release', '--locked', '--manifest-path', join(here, 'sf/landmark-baker/Cargo.toml'), '--',
    '--out', join(dir, 'landmarks.bin'), '--gg-table', join(dir, 'table.json')], { stdio: ['ignore', 'ignore', 'inherit'] })
  const made = readFileSync(join(dir, 'landmarks.bin')), ships = Buffer.from(landmarksBin())
  assert.ok(made.equals(ships), `landmarks.bin.br is not what the baker makes (${ships.length} bytes ship, ${made.length} made): ${AGAIN}`)
  assert.equal(readFileSync(join(dir, 'table.json'), 'utf8'), readFileSync(join(here, 'sf/landmarks/golden-gate-table.json'), 'utf8'), `golden-gate-table.json is not what the baker makes: ${AGAIN}`)
  console.log(`landmarks.bin (${made.length} bytes) and the Golden Gate's table are the baker's own: ok`)
} finally { rmSync(dir, { recursive: true, force: true }) }
