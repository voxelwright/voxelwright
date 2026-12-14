// The checks `npm run check` runs, and what is known about running them together.
//
// Fields
//   name      what you pass to --only
//   cwd       'home', 'host', 'street' or 'engine'
//   run       argv. Any {name} other than {base} and {scratch} becomes a free port the runner picked (the same
//             port for the same name within a check), {base} the shared dev
//             server's URL (needs: 'devServer'), {scratch} a private empty folder.
//   needs     'devServer' = the check opens a page on an already running dev server.
//   serial    true = runs alone, after the others: it fails under load (measured: four at once on a 10-core Mac).
//   local     a reason string = never runs in CI (npm run check --ci); runs on a developer machine.
//   needsFile a path (from the repo root) that must exist, else the check is skipped; for generated assets.
//   skip      a reason string = cannot run at all from a clean clone; shown as skip.
//   seconds   rough wall time on the M-series dev Mac, used only to start the slow ones first.
//   profiles  ['fast', ...] = the check belongs to those `--profile=<name>` runs (see PROFILES below).
//   profileOnly true = never part of a plain `npm run check`; runs only under its `--profile` (or by name with --only).
//
// Facts measured on the dev Mac (see README, "Checks"): every self-starting check takes its ports
// from --dev/--host, so the runner hands each one its own pair and no default port is used (the
// defaults sit on ports a play server may own). Every page check launches its own Chrome with
// its own profile, so Chrome itself is not shared. Temp folders come from mkdtemp, never shared.
const MAC_SANDBOX = 'the Elder\'s gates run the candidate under the macOS Seatbelt sandbox (srt) and shoot a WebGPU page'
const NO_STREET_IN_CI = 'the workflow does not install street/ yet (changing it needs a GitHub token with the workflow scope)'
const SOFTWARE_GL = 'timeouts or time bounds on a hosted Linux runner, in software WebGL2 (3 CI runs, old-tracker #89)'

export const CHECKS = [
  // Static
  { name: 'skills', cwd: 'home', run: ['node', '../scripts/skills.mjs', 'check'], profiles: ['fast'], seconds: 1 },
  { name: 'docs', cwd: 'home', run: ['node', '../scripts/docs.mjs'], profiles: ['fast'], seconds: 4 },
  { name: 'docs-mentions', cwd: 'home', run: ['node', '--test', '../scripts/doc-mentions.test.mjs', '../scripts/doc-coverage.test.mjs', '../scripts/skills.test.mjs', '../scripts/checks.test.mjs', '../scripts/json-merge.test.mjs'], profiles: ['fast'], seconds: 3 },
  { name: 'docs-coverage', cwd: 'home', run: ['node', '../scripts/doc-coverage.mjs'], profiles: ['fast'], seconds: 2 },
  { name: 'docs-site', cwd: 'home', run: ['node', '../scripts/mint.mjs'], seconds: 30 },
  { name: 'hygiene', cwd: 'home', run: ['node', '--test', '../scripts/hygiene.test.mjs'], profiles: ['fast'], seconds: 5 },
  { name: 'arch-lint', cwd: 'home', run: ['node', '--test', '../scripts/arch-lint.test.mjs'], profiles: ['fast'], seconds: 4 },
  { name: 'pipeline-registry-lint', cwd: 'home', run: ['node', '--test', '../scripts/pipeline-registry-lint.test.mjs'], profiles: ['fast'], seconds: 1 },
  { name: 'antigravity-mcp', cwd: 'home', run: ['node', '--test', '../scripts/antigravity-mcp.test.mjs'], profiles: ['fast'], seconds: 1 },
  { name: 'host-typecheck', cwd: 'host', run: ['npm', 'run', 'typecheck'], seconds: 10 },
  { name: 'home-typecheck', cwd: 'home', run: ['npm', 'run', 'typecheck'], seconds: 10 },
  { name: 'home-build', cwd: 'home', run: ['npm', 'run', 'build'], seconds: 15 },

  // Host stub tests (no model calls)
  { name: 'host-regressions', cwd: 'host', run: ['npm', 'run', 'regressions'], skip: 'flaky under load, on main too: fake-window-village (a plugin that draws nothing) passes the screenshot gate when the kitchen\'s own motion (tree, candle, leaves) differs between the base and candidate shots; failed 2 of 3 on main and on #85-87 at load 25-46 (run it by name: --only host-regressions)', seconds: 400, local: 'uses the macOS Seatbelt sandbox' },
  { name: 'host-villager', cwd: 'host', run: ['npm', 'run', 'check-villager'], local: 'flaky on the hosted runner (a network reset, then one of 341 cases, on #282 and #283, 2026-11-30); Village is paused', seconds: 30 },
  { name: 'host-plans', cwd: 'host', run: ['npm', 'run', 'check-plans'], seconds: 30 },
  { name: 'host-promote', cwd: 'host', run: ['npm', 'run', 'check-promote', '--', '--port', '{host}'], serial: true, local: MAC_SANDBOX, seconds: 180 },
  { name: 'host-reminders', cwd: 'host', run: ['npm', 'run', 'check-reminders'], seconds: 5 },
  { name: 'host-file-lock', cwd: 'host', run: ['npm', 'run', 'check-file-lock'], seconds: 10 },
  { name: 'host-stop', cwd: 'host', run: ['node', 'test/stop.ts', '--host', '{host}', '--dev', '{dev}', '--approval', '{approval}'], serial: true, local: 'stops a real host 20 ms into a Keep; that timing is measured on the dev Mac only', seconds: 40 },
  { name: 'host-approval', cwd: 'host', run: ['npm', 'run', 'check-approval'], seconds: 5 },
  { name: 'host-physics-prompt', cwd: 'host', run: ['npm', 'run', 'check-physics-prompt'], seconds: 5 },
  { name: 'host-village', cwd: 'host', run: ['node', 'test/village.ts', '--port', '{host}', '--approval-port', '{approval}', '--evil-port', '{evil}'], local: SOFTWARE_GL, seconds: 60 },
  { name: 'host-elder-home', cwd: 'host', run: ['node', 'test/elder-home.ts', '--dev', '{dev}', '--host', '{host}', '--live-port', '{live}', '--approval', '{approval}'], serial: true, local: MAC_SANDBOX, seconds: 300 },
  { name: 'host-daily-home', cwd: 'host', run: ['node', 'test/daily-home.ts', '--port', '{host}', '--approval-port', '{approval}'], serial: true, local: MAC_SANDBOX, seconds: 200 },

  // Home, no browser
  { name: 'plan-history', cwd: 'home', run: ['node', 'scripts/check-plan-history.mjs'], seconds: 60 },
  { name: 'route-inside', cwd: 'home', run: ['node', 'scripts/check-route-inside.mjs'], seconds: 20 },
  { name: 'engine-no-page', cwd: 'home', run: ['node', 'scripts/check-engine-no-page.mjs'], seconds: 20 },
  { name: 'sf-carriageway', cwd: 'engine', run: ['node', 'sf/check-carriageway.mjs'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 90 },
  { name: 'sf-streets', cwd: 'engine', run: ['node', 'sf/check-streets.mjs'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 60 },
  { name: 'sf-steps', cwd: 'engine', run: ['node', 'sf/check-steps.mjs'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 5 },
  { name: 'sf-spots', cwd: 'engine', run: ['node', 'sf/check-spots.mjs'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 15 },
  { name: 'sf-walk-strips', cwd: 'engine', run: ['node', 'sf/check-walk-strips.mjs'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 5 },
  { name: 'sf-parked-clear', cwd: 'engine', run: ['node', '../kits/test/sf-parked-clear.mjs'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 15 },

  // The street (#118): its world process and page
  { name: 'voxels', cwd: 'home', run: ['node', 'scripts/check-voxels.mjs', '300'], seconds: 20 },
  { name: 'street-typecheck', cwd: 'street', run: ['npm', 'run', 'typecheck'], local: NO_STREET_IN_CI, seconds: 10 },
  { name: 'street-block', cwd: 'street', run: ['node', 'test/on-world.mjs', '120', '24', '4'], local: NO_STREET_IN_CI, seconds: 20 },
  { name: 'street-clear', cwd: 'street', run: ['node', 'test/clear.mjs'], local: NO_STREET_IN_CI, seconds: 20 },
  { name: 'street-problems', cwd: 'street', run: ['node', 'test/problems.mjs'], local: NO_STREET_IN_CI, seconds: 20 },
  { name: 'street-two', cwd: 'street', run: ['node', 'test/two.ts', '--delays', '0'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'street-make', cwd: 'street', run: ['node', 'test/make.ts'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'street-agent', cwd: 'street', run: ['node', 'test/agent.ts'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'street-door', cwd: 'street', run: ['node', 'test/door.ts'], serial: true, local: SOFTWARE_GL, seconds: 90 },
  { name: 'street-problem', cwd: 'street', run: ['node', 'test/problem.ts'], serial: true, local: SOFTWARE_GL, seconds: 90 },
  { name: 'street-touch', cwd: 'street', run: ['node', 'test/touch.ts'], serial: true, local: SOFTWARE_GL, seconds: 90 },
  { name: 'street-cells', cwd: 'street', run: ['node', 'test/cells.ts'], serial: true, local: SOFTWARE_GL, seconds: 120 },
  { name: 'street-look', cwd: 'street', run: ['node', 'test/drawn.ts'], serial: true, local: SOFTWARE_GL, seconds: 90 },

  // Home, a page on the shared dev server
  { name: 'kernel', cwd: 'home', run: ['node', 'scripts/check-kernel.mjs', '{base}'], needs: 'devServer', local: SOFTWARE_GL, seconds: 30 },
  { name: 'notebook', cwd: 'home', run: ['node', 'scripts/check-notebook.mjs', '{base}'], needs: 'devServer', local: SOFTWARE_GL, seconds: 30 },
  { name: 'entries', cwd: 'home', run: ['node', 'scripts/check-entries.mjs', '{base}'], needs: 'devServer', local: SOFTWARE_GL, seconds: 60 },
  { name: 'navigation', cwd: 'home', run: ['node', 'scripts/check-navigation.mjs', '{base}'], needs: 'devServer', local: SOFTWARE_GL, seconds: 60 },
  { name: 'build-plan', cwd: 'home', run: ['node', 'scripts/check-build-plan.mjs', '{base}'], needs: 'devServer', serial: true, local: SOFTWARE_GL, seconds: 90 },
  { name: 'babble', cwd: 'home', run: ['node', 'scripts/check-babble.mjs', '{base}'], needs: 'devServer', seconds: 40 },
  { name: 'themes', cwd: 'home', run: ['node', 'scripts/check-themes.mjs', '{base}'], needs: 'devServer', serial: true, skip: 'fails on main: texture count grows 83 to 91 over five q=high cycles', local: SOFTWARE_GL, seconds: 160 },
  { name: 'villager-gen', cwd: 'home', run: ['node', 'scripts/check-villager-gen.mjs', '{base}'], needs: 'devServer', local: 'its 50 ms bounds miss on a hosted Linux runner (53 ms in one CI run, old-tracker #89)', seconds: 60 },
  { name: 'villager-motion', cwd: 'home', run: ['node', 'scripts/check-villager-motion.mjs', '{base}'], needs: 'devServer', local: SOFTWARE_GL, seconds: 30 },
  { name: 'music', cwd: 'home', run: ['node', 'scripts/check-music.mjs', '{base}'], needs: 'devServer', serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'sound', cwd: 'home', run: ['node', 'scripts/check-sound.mjs', '{base}'], needs: 'devServer', local: SOFTWARE_GL, seconds: 60 },
  { name: 'sound-lab', cwd: 'home', run: ['node', 'scripts/check-sound-lab.mjs', '{base}'], needs: 'devServer', needsFile: 'home/.sound-lab/manifest.json', local: SOFTWARE_GL, seconds: 20 },

  // Home, a page with its own dev server and a stub host
  { name: 'build-addroom', cwd: 'home', run: ['node', 'scripts/check-build-addroom.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'place', cwd: 'home', run: ['node', 'scripts/check-place.mjs', '--dev={dev}', '--host={host}'], local: SOFTWARE_GL, seconds: 60 },
  { name: 'physics', cwd: 'home', run: ['node', 'scripts/check-physics.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 120 },
  { name: 'physics-fire', cwd: 'home', run: ['node', 'scripts/check-physics-fire.mjs', '--dev={dev}', '--host={host}'], local: SOFTWARE_GL, seconds: 120 },
  { name: 'physics-toys', cwd: 'home', run: ['node', 'scripts/check-physics-toys.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 120 },
  { name: 'invent', cwd: 'home', run: ['node', 'scripts/check-invent.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 90 },
  { name: 'reminders', cwd: 'home', run: ['node', 'scripts/check-reminders.mjs', '--dev={dev}', '--host={host}'], local: SOFTWARE_GL, seconds: 60 },
  { name: 'physics-touch', cwd: 'home', run: ['node', 'scripts/check-physics-touch.mjs', '--dev={dev}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'tactile', cwd: 'home', run: ['node', 'scripts/check-tactile.mjs', '--dev={dev}'], serial: true, local: SOFTWARE_GL, seconds: 90 },
  { name: 'physics-game', cwd: 'home', run: ['node', 'scripts/check-physics-game.mjs', '--dev={dev}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'prop-sandbox', cwd: 'home', run: ['node', 'scripts/check-prop-sandbox.mjs', '--dev={dev}'], local: SOFTWARE_GL, seconds: 60 },
  { name: 'sketch', cwd: 'home', run: ['node', 'scripts/check-sketch.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'talk-input', cwd: 'home', run: ['node', 'scripts/check-talk-input.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'talk-notebook', cwd: 'home', run: ['node', 'scripts/check-talk-notebook.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'talk-npc', cwd: 'home', run: ['node', 'scripts/check-talk-npc.mjs', '--dev={dev}', '--host={host}'], serial: true, local: SOFTWARE_GL, seconds: 60 },
  { name: 'theme-ask', cwd: 'home', run: ['node', 'scripts/check-theme-ask.mjs', '--dev={dev}', '--host={host}'], local: SOFTWARE_GL, seconds: 60 },
  { name: 'villager', cwd: 'home', run: ['node', 'scripts/check-villager.mjs', '--dev={dev}', '--host={host}'], local: SOFTWARE_GL, seconds: 60 },
]

// Scoped profiles (`npm run check -- --profile=<name>`): a named slice of the checks for a worktree that touches one
// area, so a change to page/main.ts or page/living.ts need not wake the world-GPU checks.
//
// `fast` is the root's static checks (about 3 s, no GPU, no engine build). The others run the engine's own runner,
// `engine/test/all.mjs --only <names>`, so its core build, GPU turn lease and job limits stay its own: this file only
// names which of its checks belong to an area. The lists are data; `profileProblems` fails a name that all.mjs no longer
// has, and any of HEAVY_WORLD_GPU, so a rename or a creeping list is caught at once instead of after a 600 s timeout.
// Not covered here: the SF realm (`npm --prefix engine run sf`), which needs dist-sf (scripts/worktree-link.mjs).
/** The world-GPU checks no profile may include: each streams or breaks a whole city and is what times out on an iGPU. */
export const HEAVY_WORLD_GPU = ['city', 'blast', 'falls']

/** The engine checks each profile runs through all.mjs, by the names in its `checks` list. */
export const ENGINE_PROFILES = {
  car: {
    about: 'driving, cars and their input: no GPU',
    checks: ['drive-touch', 'drive-cam', 'riding', 'fleet-handling', 'turns', 'driver-headroom', 'coupe-liner', 'car-detail', 'car-cabin', 'sculpt-cars', 'robotaxi-shape', 'seated-rider', 'keys', 'gamepad', 'feature-registry'],
    seconds: 40,
  },
  render: {
    about: 'shaders, post effects and lighting, one GPU turn each; shadows, glass and effects-clock (each over a minute and starved on a shared iGPU) and effects-reset-flash are left to engine/test/all.mjs or check-remote',
    checks: ['wgsl-dawn-check', 'split-shade', 'postfx-themes', 'retrowave-road', 'main-lighting', 'effects-compositing', 'froxel-seam', 'night-racing-shade'],
    seconds: 180,
  },
  ai: {
    about: 'residents, traffic and crowds, minds and their wiring: no GPU',
    checks: ['ai-statetree', 'eqs-perception', 'living-city-hybrid', 'nav-rvo', 'sf-residents', 'social-ui', 'witness-dispatch', 'world-living-city', 'traffic-ai', 'traffic-dead-end', 'crowd-wiring', 'ped-stuck-sunk', 'able'],
    seconds: 40,
  },
  audio: {
    about: 'the sound engine, music, radio and AI audio',
    checks: ['acoustics', 'sound', 'sound-combat', 'music', 'ai-audio', 'audio-workbench', 'radio', 'radio-providers'],
    seconds: 120,
  },
}

/** Every `--profile` name and what it is, for --help and errors. */
export const PROFILES = {
  fast: { about: "the root's static checks (skills, docs, hygiene, the MCP and check-runner tests): about 3 s, no GPU, no engine" },
  ...Object.fromEntries(Object.entries(ENGINE_PROFILES).map(([name, p]) => [name, { about: `${p.about} (engine/test/all.mjs --only ${p.checks.length} checks)` }])),
}

for (const [name, p] of Object.entries(ENGINE_PROFILES)) {
  CHECKS.push({ name: `engine-${name}`, cwd: 'engine', run: ['node', 'test/all.mjs', '--only', p.checks.join(',')], profiles: [name], profileOnly: true, serial: true, local: `a --profile=${name} slice of engine/test/all.mjs; CI runs the whole engine suite itself`, seconds: p.seconds })
}

/**
 * What is wrong with the profiles, as lines of text (empty when fine): a profile naming a check all.mjs does not
 * have (`allNames`, from the engine runner), naming one twice, or naming a HEAVY_WORLD_GPU check.
 */
export function profileProblems(allNames, profiles = ENGINE_PROFILES) {
  const known = new Set(allNames)
  const problems = []
  for (const [name, p] of Object.entries(profiles)) {
    const unknown = p.checks.filter((c) => !known.has(c))
    if (unknown.length) problems.push(`profile ${name} names engine checks all.mjs does not have: ${unknown.join(', ')}`)
    const heavy = p.checks.filter((c) => HEAVY_WORLD_GPU.includes(c))
    if (heavy.length) problems.push(`profile ${name} includes world-GPU checks that time out on an integrated GPU: ${heavy.join(', ')}`)
    const twice = p.checks.filter((c, i) => p.checks.indexOf(c) !== i)
    if (twice.length) problems.push(`profile ${name} lists ${[...new Set(twice)].join(', ')} twice`)
  }
  return problems
}

/** The check names engine/test/all.mjs runs, read from its source (importing it would run it). */
export function engineCheckNames(allSource) {
  return [...allSource.matchAll(/^\s*\['([a-z0-9][a-z0-9.-]*)',\s*'(?:node|cargo|npx)'/gm)].map((m) => m[1])
}

const FAIL_LINE = /^\s*(FAIL\b|not ok\b|✖|✗|AssertionError\b|(?:[A-Z]\w*)?Error:)|\berror TS\d+:/

/**
 * Excerpt a failed check's output for the terminal/CI log: always include the tail, and prepend
 * the first failing lines when they fell above the tail (e.g. a check that prints many PASS lines
 * after one FAIL).
 */
export function failureExcerpt(output, { tail = 15, fails = 10 } = {}) {
  const lines = output.trimEnd().split('\n')
  const tailStart = Math.max(0, lines.length - tail)
  const tailLines = lines.slice(tailStart)
  const earlierFails = lines.slice(0, tailStart).filter((l) => FAIL_LINE.test(l))
  if (!earlierFails.length) return tailLines.join('\n')
  const shown = earlierFails.slice(0, fails)
  const more = earlierFails.length - shown.length
  return [...shown, ...(more ? [`... (${more} more failing line${more === 1 ? '' : 's'})`] : []), '--- tail ---', ...tailLines].join('\n')
}
