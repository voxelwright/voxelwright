// `npm run sf` (#450): the SF realm from static files (test/sf.mjs, which builds it), then its look
// (test/sf-look.mjs), its hills in the sun (test/sf-terraces.mjs), the Style C day sky against the artbook (test/style-c-sky.mjs), its memory on a phone (test/stress-memory.mjs --guard), its footprint in WebKit as an iPhone
// counts it (test/webkit-footprint.mjs --guard, skipped off macOS), downtown driving/pile-up soak
// (test/drive-soak.mjs --guard), the junction graph races use (test/junction-release.mjs), every course's grid on the
// carriageway (test/racing-grid.mjs), the Golden Gate driven end to end and closed at both ends (test/golden-gate.mjs),
// the way out over Anthropic's pier and what the shore there keeps (test/anthropic-hq.mjs), the bench on Tank Hill and
// the view from it (../games/voxels-world/test/sf-saved-seat.mjs),
// seeded chaos soak (test/chaos-soak.mjs --guard --seeds 3 --minutes 4),
// downtown preset scenarios (test/scenarios.mjs --all), the realm played and judged as a player would (test/play-gate.mjs),
// and its loader (../games/voxels-world/test/sf-loader.mjs).
// Arguments go to test/sf.mjs. The other steps share the selected build folder.
// `--only a,b` selects specific steps. `--changed` runs only what covers the branch's change against origin/main,
// uncommitted files too (test/changed.mjs says which and why; `--list` only says), and names the closer checks of the
// realm's parts it concerns (test/sf-boards.mjs and its kind), which this does not run. For iterating: run everything
// once on the head you report.
//
//   npm run sf [-- --changed [--base <ref>] [--list]] [-- --only sf-drive,sf-chaos,sf-webkit,sf-scenarios,sf-play,sf-style-c] [-- <test/sf.mjs's own flags>]
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { arg, has, here, parseOnly } from './kit.mjs'
import { pick } from './changed.mjs'

const passed = process.argv.slice(2).filter((a, i, all) =>
  a !== '--changed' && a !== '--list' &&
  a !== '--base' && !a.startsWith('--base=') && all[i - 1] !== '--base' &&
  a !== '--only' && !a.startsWith('--only=') && all[i - 1] !== '--only'
)
/** [step name, test/<script>.mjs basename] pairs so `--changed` matches edits to soak/scenario scripts too. */
const STEPS = [
  ['sf', 'sf'],
  ['sf-junctions', 'junction-release'],
  ['sf-grid', 'racing-grid'],
  ['sf-golden-gate', 'golden-gate'],
  ['sf-anthropic-hq', 'anthropic-hq'],
  ['sf-saved-seat', 'sf-saved-seat'],
  ['sf-jetpack-find', 'sf-jetpack-find'],
  ['sf-jetpack-flight', 'jetpack-flight'],
  ['sf-recovery', 'sf-recovery'],
  ['sf-look', 'sf-look'],
  ['sf-terraces', 'sf-terraces'],
  ['sf-style-c', 'style-c-sky'],
  ['sf-storefronts', 'sf-storefronts'],
  ['sf-memory', 'stress-memory'],
  ['sf-phone-min-memory', 'phone-min-memory'],
  ['sf-webkit', 'webkit-footprint'],
  ['sbv-hit', 'sbv-hit'],
  ['sf-dive', 'sf-dive'],
  ['brickmap-paged', 'brickmap-paged'],
  ['sf-drive', 'drive-soak'],
  ['sf-chaos', 'chaos-soak'],
  ['sf-scenarios', 'scenarios'],
  ['sf-play', 'play-gate'],
  ['sf-tier', 'tier-repeat'],
  ['sf-loader', 'sf-loader'],
  ['second-place', 'second-place'],
]
let selected = [...STEPS]
const only = parseOnly(STEPS.map(([name]) => name), has('only'), arg('only', null))
if (only) {
  const wanted = new Set(only)
  selected = selected.filter(([name]) => wanted.has(name))
}
let run = selected.map(([name]) => name)
if (has('changed')) {
  const p = pick(selected, arg('base', 'origin/main'))
  const closer = p.elsewhere.filter((n) => /^sf-/.test(n))
  if (closer.length) console.log(`--changed: it concerns ${closer.map((n) => `test/${n}.mjs`).join(', ')} too, which npm run sf does not run`)
  run = p.run
}
if (has('list')) { console.log(`${has('changed') ? '' : 'all: '}${run.join(', ') || 'nothing'}`); process.exit(0) }
if (!run.length) {
  console.error('FAILED: nothing to run (0 SF steps selected; a run that ran nothing is not a pass). Use --list to inspect --changed or run steps by name with --only.')
  process.exit(1)
}
const node = (script, args) => spawnSync(process.execPath, [script, ...args], { cwd: here, stdio: 'inherit' }).status ?? 1
const distVal = arg('dist', null)
const distArgs = distVal ? ['--dist', distVal] : []
const headedArgs = has('headed') ? ['--headed'] : []
if (run.includes('sf') && node('test/sf.mjs', passed) !== 0) process.exit(1)
// The junction graph races route rivals and police on (#704): in the build, and reaching every course's gates.
if (run.includes('sf-junctions') && node('../kits/test/junction-release.mjs', distArgs) !== 0) process.exit(1)
// Every course's grid on the carriageway (#704): the street's grid judged by the city's own kerbs and parking.
if (run.includes('sf-grid') && node('../kits/test/racing-grid.mjs', distArgs) !== 0) process.exit(1)
// The Golden Gate in the world's cells (#1120): its lanes plaza to Marin and back, its rails, the closed Marin end and
// Toll Plaza mouths, the ground under its south approach.
if (run.includes('sf-golden-gate') && node('test/golden-gate.mjs', distArgs) !== 0) process.exit(1)
// The pier off Marina Green (#2356): walked from the grass to the Spark, with the harbour hut and the shore as they were.
if (run.includes('sf-anthropic-hq') && node('test/anthropic-hq.mjs', distArgs) !== 0) process.exit(1)
// The bench on Tank Hill (#2378): walked up to from three sides, its free place free and nothing before the view.
if (run.includes('sf-saved-seat') && node('../games/voxels-world/test/sf-saved-seat.mjs', distArgs) !== 0) process.exit(1)
// The jetpack (#2451): found on the Golden Gate's north tower and kept, and flown at speed over the city with its streets there in time.
if (run.includes('sf-jetpack-find') && node('../games/voxels-world/test/sf-jetpack-find.mjs', distArgs) !== 0) process.exit(1)
if (run.includes('sf-jetpack-flight') && node('test/jetpack-flight.mjs', distArgs) !== 0) process.exit(1)
let built = run.includes('sf') || has('no-build')
if (run.includes('sf-recovery')) {
  const dist = resolve(here, distVal ?? 'dist-sf')
  if (!built && node('sf/build.mjs', ['--out', dist, '--fresh-out']) !== 0) process.exit(1)
  if (node('../games/voxels-world/test/sf-recovery.mjs', distArgs) !== 0) process.exit(1)
  built = true
}
// The look, on the folder test/sf.mjs has just built (or `--dist`), rebuilding only when test/sf.mjs did not run.
if (run.includes('sf-storefronts') && node('../games/voxels-world/test/sf-storefronts.mjs', [...distArgs, ...(has('style-c') ? ['--style-c'] : [])]) !== 0) process.exit(1)
if (run.includes('sf-look') && node('test/sf-look.mjs', [...(built ? ['--no-build'] : []), ...distArgs, '--only', 'look', ...headedArgs]) !== 0) process.exit(1)
// A street on a hill in the afternoon sun is one slope, not a stair of dark lines (#704), on the same folder.
if (run.includes('sf-terraces') && node('test/sf-terraces.mjs', ['--no-build', ...distArgs]) !== 0) process.exit(1)
// The Style C day sky is cobalt over a light, off-white horizon, against bounds taken from the artbook's day plates (#1051).
if (run.includes('sf-style-c') && node('test/style-c-sky.mjs', [...distArgs, ...headedArgs]) !== 0) process.exit(1)
// What it holds in memory while it is played hard on a phone (#255, test/stress-memory.mjs `--guard`), on the same folder.
if (run.includes('sf-memory') && node('test/stress-memory.mjs', ['--guard', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
if (run.includes('sf-phone-min-memory') && node('test/phone-min-memory.mjs', [...distArgs, ...headedArgs, ...passed.filter(a => a === '--ledger' || a === '--med-start')]) !== 0) process.exit(1)
// Profile the source checkout against the pinned SF tiles, independent of the static build.
if (run.includes('sbv-hit') && node('test/sbv-hit.mjs', []) !== 0) process.exit(1)
if (run.includes('sf-dive') && node('test/sf-dive.mjs', []) !== 0) process.exit(1)
if (run.includes('brickmap-paged') && node('test/brickmap-paged.mjs', []) !== 0) process.exit(1)
// What the phone's tab holds as jetsam counts it (#255, test/webkit-footprint.mjs `--guard`), in this Mac's WebKit, on the same folder.
if (run.includes('sf-webkit') && node('test/webkit-footprint.mjs', ['--guard', ...distArgs]) !== 0) process.exit(1)
// High-speed driving, pile-up, and rocket soak across SF districts (#255): fails when memory rises with distance or crosses the phone budget.
if (run.includes('sf-drive') && node('test/drive-soak.mjs', ['--guard', '--minutes', '5', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// Worst-case seeded chaos soak (#255): 3 seeds x 4 minutes, guard on the worst peak across seeds.
if (run.includes('sf-chaos') && node('test/chaos-soak.mjs', ['--guard', '--seeds', '3', '--minutes', '4', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// Pre-seeded downtown SF worst-case scenarios (#255): pile-ups, blasted high-rises, rain night, freeway chain, settings mid-chaos, streaming dash, tower collapse.
if (run.includes('sf-scenarios') && node('test/scenarios.mjs', ['--all', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// The realm played as its players play it and judged as they would (#940, test/play-gate.mjs): a first visit in the
// owner's desktop window, then on a phone, each a night police chase, against bounds taken from the frame rate the
// page aims at. A fail here does not stop the loader's check below, and fails the suite at its end.
// play-gate.mjs exits 1 for a realm that was not smooth, 2 for a void run (another check drew beside it, or its own
// driver held the thread) and 3 when the page crashed or could not be played: each fails the suite under its own name.
const unsmooth = [], voided = [], broke = []
if (run.includes('sf-play')) {
  for (const profile of ['desktop-ultrawide', 'phone']) {
    const status = node('test/play-gate.mjs', ['--built', '--profile', profile, '--prefs', 'auto', ...distArgs, ...headedArgs])
    if (status === 2) voided.push(profile)
    else if (status === 3) broke.push(profile)
    else if (status !== 0) unsmooth.push(profile)
  }
}
// A first visit gets the same graphics tier every boot (#943, test/tier-repeat.mjs): 8 first-visit boots alone, 4 with a second page drawing beside.
if (run.includes('sf-tier') && node('test/tier-repeat.mjs', ['--boots', '8', '--beside', '4', ...distArgs, ...headedArgs]) !== 0) process.exit(1)
if (run.includes('sf-loader') && node('../games/voxels-world/test/sf-loader.mjs', [...(built || run.includes('sf-look') ? ['--no-build'] : []), ...distArgs, ...headedArgs]) !== 0) process.exit(1)
// Synthetic 2nd-Place decoupling canary (#1509): proves Voxels.World boots and simulates a non-SF Place beside SF.
if (run.includes('second-place') && node('--test', ['../games/voxels-world/second-place.test.mjs']) !== 0) process.exit(1)
if (unsmooth.length) console.error(`FAILED: sf-play (test/play-gate.mjs): the realm was not smooth (${unsmooth.join(', ')})`)
if (voided.length) console.error(`FAILED: sf-play (test/play-gate.mjs): void, nothing was judged (${voided.join(', ')}): run it again alone`)
if (broke.length) console.error(`FAILED: sf-play (test/play-gate.mjs): the page crashed or could not be played, nothing was judged (${broke.join(', ')})`)
if (unsmooth.length || voided.length || broke.length) process.exit(1)

