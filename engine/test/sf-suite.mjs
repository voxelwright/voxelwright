// `npm run sf` (#450): the SF realm from static files (test/sf.mjs, which builds it), then its look
// (test/sf-look.mjs), its memory on a phone (test/stress-memory.mjs --guard), its footprint in WebKit as an iPhone
// counts it (test/webkit-footprint.mjs --guard, skipped off macOS), downtown driving/pile-up soak
// (test/drive-soak.mjs --guard), seeded chaos soak (test/chaos-soak.mjs --guard --seeds 3 --minutes 4),
// downtown preset scenarios (test/scenarios.mjs --all), and its loader (test/sf-loader.mjs).
// Arguments go to test/sf.mjs; test/sf-look.mjs is given `--headed` alone (run it by itself for its own flags).
// `--only a,b` selects specific steps. `--changed` runs only what covers the branch's change against origin/main,
// uncommitted files too (test/changed.mjs says which and why; `--list` only says), and names the closer checks of the
// realm's parts it concerns (test/sf-boards.mjs and its kind), which this does not run. For iterating: run everything
// once on the head you report.
//
//   npm run sf [-- --changed [--base <ref>] [--list]] [-- --only sf-drive,sf-chaos,sf-webkit,sf-scenarios] [-- <test/sf.mjs's own flags>]
import { spawnSync } from 'node:child_process'
import { arg, has, here } from './kit.mjs'
import { pick } from './changed.mjs'

const passed = process.argv.slice(2).filter((a, i, all) => a !== '--changed' && a !== '--list' && a !== '--base' && all[i - 1] !== '--base' && a !== '--only' && all[i - 1] !== '--only')
let run = ['sf', 'sf-look', 'sf-memory', 'sf-webkit', 'sf-drive', 'sf-chaos', 'sf-scenarios', 'sf-loader']
const only = arg('only', '')
if (only) {
  const wanted = new Set(only.split(',').map((s) => s.trim()).filter(Boolean))
  run = run.filter((n) => wanted.has(n))
}
if (has('changed')) {
  const p = pick(run, arg('base', 'origin/main'))
  const closer = p.elsewhere.filter((n) => /^sf-/.test(n))
  if (closer.length) console.log(`--changed: it concerns ${closer.map((n) => `test/${n}.mjs`).join(', ')} too, which npm run sf does not run`)
  run = p.run
}
if (has('list')) { console.log(`${has('changed') ? '' : 'all: '}${run.join(', ') || 'nothing'}`); process.exit(0) }
if (!run.length) { console.log('nothing to run'); process.exit(0) }
const node = (script, args) => spawnSync(process.execPath, [script, ...args], { cwd: here, stdio: 'inherit' }).status ?? 1
const distArgs = passed.includes('--dist') ? ['--dist', passed[passed.indexOf('--dist') + 1]] : []
const headedArgs = passed.includes('--headed') ? ['--headed'] : []
if (run.includes('sf') && node('test/sf.mjs', passed) !== 0) process.exit(1)
// The look, on the folder test/sf.mjs has just built (dist-sf, the one sf-look reads); it builds its
// own where test/sf.mjs did not run or built another (`--dist`).
const built = (run.includes('sf') || passed.includes('--no-build')) && !passed.includes('--dist')
if (run.includes('sf-look') && node('test/sf-look.mjs', [...(built ? ['--no-build'] : []), '--only', 'look', ...headedArgs]) !== 0) process.exit(1)
// What it holds in memory while it is played hard on a phone (#255, test/stress-memory.mjs `--guard`), on the same folder.
if (run.includes('sf-memory') && node('test/stress-memory.mjs', ['--guard', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// What the phone's tab holds as jetsam counts it (#255, test/webkit-footprint.mjs `--guard`), in this Mac's WebKit, on the same folder.
if (run.includes('sf-webkit') && node('test/webkit-footprint.mjs', ['--guard', ...distArgs]) !== 0) process.exit(1)
// High-speed driving, pile-up, and rocket soak across SF districts (#255): fails when memory rises with distance or crosses the phone budget.
if (run.includes('sf-drive') && node('test/drive-soak.mjs', ['--guard', '--minutes', '5', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// Worst-case seeded chaos soak (#255): 3 seeds x 4 minutes, guard on the worst peak across seeds.
if (run.includes('sf-chaos') && node('test/chaos-soak.mjs', ['--guard', '--seeds', '3', '--minutes', '4', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// Pre-seeded downtown SF worst-case scenarios (#255): pile-ups, blasted high-rises, rain night, freeway chain, settings mid-chaos, streaming dash, tower collapse.
if (run.includes('sf-scenarios') && node('test/scenarios.mjs', ['--all', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
if (run.includes('sf-loader')) process.exit(node('test/sf-loader.mjs', [...(built || run.includes('sf-look') ? ['--no-build'] : []), ...headedArgs]))
