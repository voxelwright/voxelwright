// Where the rooftop boards and the banner the plane tows are drawn (#1043, page/boards-gate.ts), checked without a GPU:
// only on zahynailo.dev's landing, never in the game on voxels.world, and `?boards=` wins anywhere.
// The page's side of it (a plain game page asks for no board code and draws none, `?boards=1` draws them) is
// test/sf-boards-gate.mjs's, which needs a built folder.
//
//   node test/boards-gate.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boardsShown, LANDING_HOSTS } from '../page/boards-gate.ts'
import { here } from './kit.mjs'

const failures = []
const check = (name, fn) => { try { fn(); console.log(`  ok   ${name}`) } catch (e) { failures.push(name); console.log(`  FAIL ${name}: ${e.message}`) } }
const shown = (search, landing, host) => boardsShown(new URLSearchParams(search), landing, host)
const GAME = ['voxels.world', 'dev.voxels.world', 'www.voxels.world', '127.0.0.1', 'localhost', 'zahynailo.workers.dev', 'evilzahynailo.dev', 'zahynailo.dev.evil.example']

console.log('the game draws no boards')
check('on every host of the game and on localhost, with nothing asked', () => { for (const h of GAME) assert.equal(shown('', false, h), false, h) })
check('and with other queries in the address', () => { for (const h of GAME) assert.equal(shown('?arrival=0&first=1&hud=context', false, h), false, h) })
check('a `boards` that says nothing the page knows (`?boards=` or `?boards=yes`) is the host\'s answer', () => { assert.equal(shown('?boards=', false, 'voxels.world'), false); assert.equal(shown('?boards=yes', false, 'voxels.world'), false); assert.equal(shown('?boards=yes', true, 'zahynailo.dev'), true) })

console.log('the landing draws them')
check('the landing bundle, on any host (a build served from a folder)', () => { for (const h of [...GAME, 'zahynailo.dev']) assert.equal(shown('', true, h), true, h) })
check('a page on zahynailo.dev itself, even if its bundle is not the landing\'s', () => { for (const h of LANDING_HOSTS) assert.equal(shown('', false, h), true, h); assert.equal(shown('', false, 'ZAHYNAILO.dev'), true) })

console.log('?boards= wins')
check('`?boards=1` shows them in the game, `?boards=edit` too', () => { for (const h of GAME) { assert.equal(shown('?boards=1', false, h), true, h); assert.equal(shown('?boards=edit', false, h), true, h) } })
check('`?boards=0` hides them on the landing, whichever way it is known', () => { assert.equal(shown('?boards=0', true, 'zahynailo.dev'), false); assert.equal(shown('?boards=0', false, 'zahynailo.dev'), false); assert.equal(shown('?boards=0', true, '127.0.0.1'), false) })

console.log('the loader asks it, and nothing else')
const read = (rel) => readFileSync(join(here, rel), 'utf8')
check('street-kept.ts loads the planes by `planesHere` and hands the rooftop boards only where `boardsHere` says (this fails on the page before #1043)', () => {
  const src = read('../games/voxels-world/places/sf/main/street-kept.ts')
  assert.match(src, /import \{ boardsHere, planesHere \} from '\.\.\/boards-gate\.ts'/)
  assert.match(src, /const boardsWanted = Boolean\(LOCAL\?\.signs && !far && planesHere\(query\)\)/)
  assert.match(src, /const roofBoards = boardsHere\(query\)/)
  assert.match(src, /file: roofBoards \? LOCAL!\.signs! : \{ \.\.\.LOCAL!\.signs!, boards: \[\] \}/)
  assert.doesNotMatch(src, /query\.get\('boards'\) !== '0'/)
})
check('the gate reads the landing flag spelled in full, so the bundles can fold it (sf/bundle.mjs: false in the game, true in the landing)', () => {
  assert.match(read('page/boards-gate.ts'), /globalThis\.VW_LANDING === true/)
  const bundle = read('sf/bundle.mjs')
  assert.match(bundle, /define: \{ 'globalThis\.VW_LANDING': 'false', 'globalThis\.VW_SPORTS': 'false' \}/)
  assert.match(bundle, /define: \{ 'globalThis\.VW_LANDING': 'true', 'globalThis\.VW_SPORTS': 'false' \}/)
})
check('no other page module reads `?boards=` to show or hide them (only `edit`, which turns the first view off)', () => {
  const hits = []
  for (const rel of ['../games/voxels-world/places/sf/main.ts', '../games/voxels-world/places/sf/main/camera.ts', '../games/voxels-world/places/sf/main/local-ui.ts', '../games/voxels-world/places/sf/main/tier2.ts', '../games/voxels-world/places/sf/main/street-kept.ts', '../games/voxels-world/places/sf/landing.ts', 'page/eggs.ts', 'page/boards.ts']) {
    for (const line of read(rel).split('\n')) if (/query\.get\('boards'\)/.test(line) && !/=== 'edit'|!== 'edit'/.test(line)) hits.push(`${rel}: ${line.trim().slice(0, 100)}`)
  }
  assert.deepEqual(hits, [])
})

console.log(failures.length ? `FAILED: ${failures.length}` : 'boards-gate: all passed')
process.exit(failures.length ? 1 : 0)
