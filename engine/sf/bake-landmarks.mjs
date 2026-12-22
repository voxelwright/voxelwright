// Bakes San Francisco's landmarks from their rules (sf/landmark-baker) into the files that ship: landmarks.bin.br, the
// Golden Gate's probe table and the far tiles of the landmarks that have their own (sf/far/own.mjs). About half a minute.
// Run `npm run core` first where engine/core changed: the far tiles are made by page/core.wasm.
//
//   node sf/bake-landmarks.mjs
//
// test/landmark-pack.mjs and test/far-own.mjs say where any of them is not what the rules make.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { here } from '../test/kit.mjs'
import { LANDMARKS_BR_PATH } from './landmarks.mjs'

const dir = mkdtempSync(join(tmpdir(), 'landmarks-'))
try {
  const made = join(dir, 'landmarks.bin')
  execFileSync('cargo', ['run', '--release', '--locked', '--manifest-path', join(here, 'sf/landmark-baker/Cargo.toml'), '--',
    '--out', made, '--gg-table', join(here, 'sf/landmarks/golden-gate-table.json')], { stdio: 'inherit' })
  const bytes = readFileSync(made)
  writeFileSync(LANDMARKS_BR_PATH, brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }))
  execFileSync(process.execPath, [join(here, 'sf/far/own.mjs')], { stdio: 'inherit' })
} finally { rmSync(dir, { recursive: true, force: true }) }
