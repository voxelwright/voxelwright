// Where the rooftop boards and the banner the plane tows are drawn (#1043, page/boards-gate.ts), checked without a GPU:
// the boards never in the game unless `?boards=1` or `edit` asks, the planes everywhere unless `?boards=0` grounds them.
// The page's side of it (a plain game page asks for no board code and draws none, `?boards=1` draws them) is
// test/sf-boards-gate.mjs's, which needs a built folder.
//
//   node test/boards-gate.mjs
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boardsShown } from '../page/boards-gate.ts'
import { here } from './kit.mjs'

const failures = []
const check = (name, fn) => { try { fn(); console.log(`  ok   ${name}`) } catch (e) { failures.push(name); console.log(`  FAIL ${name}: ${e.message}`) } }
const shown = (search) => boardsShown(new URLSearchParams(search))

console.log('the game draws no boards unless asked')
check('with nothing asked, or other queries in the address', () => { assert.equal(shown(''), false); assert.equal(shown('?arrival=0&first=1&hud=context'), false) })
check('nor for a `boards` that says nothing the page knows', () => { assert.equal(shown('?boards='), false); assert.equal(shown('?boards=yes'), false); assert.equal(shown('?boards=0'), false) })
check('`?boards=1` and `?boards=edit` show them', () => { assert.equal(shown('?boards=1'), true); assert.equal(shown('?boards=edit'), true) })

console.log('the loader asks it, and nothing else')
const read = (rel) => readFileSync(join(here, rel), 'utf8')
check('street-kept.ts loads the planes by `planesHere` and hands the rooftop boards only where `boardsHere` says (this fails on the page before #1043)', () => {
  const src = read('../games/voxels-world/places/sf/main/street-kept.ts')
  assert.match(src, /import \{ boardsHere, planesHere \} from '[^']*\/boards-gate\.ts'/)
  assert.match(src, /const boardsWanted = Boolean\(LOCAL\?\.signs && !far && planesHere\(query\)\)/)
  assert.match(src, /const roofBoards = boardsHere\(query\)/)
  assert.match(src, /file: roofBoards \? LOCAL!\.signs! : \{ \.\.\.LOCAL!\.signs!, boards: \[\] \}/)
  assert.doesNotMatch(src, /query\.get\('boards'\) !== '0'/)
})
check('no page or bundle is told it is the landing: the front page is a module of its own (#2288)', () => {
  const named = globSync(['page/**/*.ts', 'sf/*.{mjs,ts}', '../games/voxels-world/places/**/*.ts'], { cwd: here }).filter((rel) => read(rel).includes('VW_LANDING'))
  assert.deepEqual(named, [])
})
check('no other page module reads `?boards=` to show or hide them (only `edit`, which turns the first view off)', () => {
  const hits = []
  for (const rel of ['../games/voxels-world/places/sf/main.ts', '../games/voxels-world/places/sf/main/camera.ts', '../games/voxels-world/places/sf/main/local-ui.ts', '../games/voxels-world/places/sf/main/tier2.ts', '../games/voxels-world/places/sf/main/street-kept.ts', '../games/voxels-world/places/sf/landing/view.ts', 'page/eggs.ts', 'page/boards.ts']) {
    for (const line of read(rel).split('\n')) if (/query\.get\('boards'\)/.test(line) && !/=== 'edit'|!== 'edit'/.test(line)) hits.push(`${rel}: ${line.trim().slice(0, 100)}`)
  }
  assert.deepEqual(hits, [])
})

console.log(failures.length ? `FAILED: ${failures.length}` : 'boards-gate: all passed')
process.exit(failures.length ? 1 : 0)
