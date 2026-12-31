// The checks `npm run check` runs, and what is known about running them together.
//
// Fields
//   name      what you pass to --only
//   cwd       '.' or 'engine'
//   run       argv. Any {name} other than {scratch} becomes a free port the runner picked (the same
//             port for the same name within a check), {scratch} a private empty folder.
//   serial    true = runs alone, after the others: it fails under load (measured: four at once on a 10-core Mac).
//   local     a reason string = never runs in CI (npm run check --ci); runs on a developer machine.
//   needsFile a path (from the repo root) that must exist, else the check is skipped; for generated assets.
//   skip      a reason string = cannot run at all from a clean clone; shown as skip.
//   seconds   rough wall time on the M-series dev Mac, used only to start the slow ones first.
//   profiles  ['fast', ...] = the check belongs to those `--profile=<name>` runs (see PROFILES below).
//   profileOnly true = never part of a plain `npm run check`; runs only under its `--profile` (or by name with --only).
export interface Check {
  name: string; cwd: '.' | 'engine'; run: string[]; seconds: number
  serial?: boolean; local?: string; needsFile?: string; skip?: string; profiles?: string[]; profileOnly?: boolean
}
export const CHECKS: Check[] = [
  // Static
  { name: 'skills', cwd: '.', run: ['node', 'scripts/skills.ts', 'check'], profiles: ['fast'], seconds: 1 },
  { name: 'docs', cwd: '.', run: ['node', 'scripts/docs.ts'], profiles: ['fast'], seconds: 4 },
  { name: 'docs-mentions', cwd: '.', run: ['node', '--test', 'scripts/doc-mentions.test.mjs', 'scripts/doc-coverage.test.mjs', 'scripts/skills.test.mjs', 'scripts/checks.test.mjs', 'scripts/worktree-link.test.mjs', 'scripts/json-merge.test.mjs', 'scripts/devblog-harvest.test.mjs', 'scripts/report-triage.test.mjs', 'scripts/gameplay-lab.test.ts', 'scripts/gameplay-impact.test.ts'], profiles: ['fast'], seconds: 3 },
  { name: 'docs-coverage', cwd: '.', run: ['node', 'scripts/doc-coverage.ts'], profiles: ['fast'], seconds: 2 },
  { name: 'docs-site', cwd: '.', run: ['node', 'scripts/mint.ts'], seconds: 30 },
  { name: 'hygiene', cwd: '.', run: ['node', '--test', 'scripts/hygiene.test.mjs'], profiles: ['fast'], seconds: 5 },
  { name: 'arch-lint', cwd: '.', run: ['node', '--test', 'scripts/arch-lint.test.mjs'], profiles: ['fast'], seconds: 4 },
  { name: 'pipeline-registry-lint', cwd: '.', run: ['node', '--test', 'scripts/pipeline-registry-lint.test.mjs'], profiles: ['fast'], seconds: 1 },
  { name: 'typescript-tools', cwd: '.', run: ['node', '--test', 'scripts/typescript/*.test.ts'], profiles: ['fast'], seconds: 5 },
  { name: 'js-count', cwd: '.', run: ['node', 'scripts/typescript/js-count.ts'], seconds: 1 },
  { name: 'same-code', cwd: '.', run: ['node', 'scripts/typescript/same-code.ts'], seconds: 2 },
  { name: 'typescript', cwd: '.', run: ['node', 'scripts/typescript/check.ts'], seconds: 5 },
  { name: 'trailer-rig', cwd: '.', run: ['node', '--test', '.agents/skills/trailer/rig/edit.test.mjs'], profiles: ['fast'], seconds: 1 },
  { name: 'antigravity-mcp', cwd: '.', run: ['node', '--test', 'scripts/antigravity-mcp.test.mjs'], profiles: ['fast'], seconds: 1 },

  // Built SF release checks (local only, require engine/dist-sf)
  { name: 'sf-carriageway', cwd: 'engine', run: ['node', 'sf/check-carriageway.ts'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 90 },
  // Run explicitly until the SF pin includes the tagged pedestrian graphs and recut tiles.
  { name: 'sf-highway-grades', cwd: 'engine', run: ['node', 'sf/check-highway-grades.ts'], needsFile: 'engine/dist-sf/sf/current.json', local: 'requires a tagged SF rebake and the offline core', profileOnly: true, seconds: 3 },
  { name: 'sf-streets', cwd: 'engine', run: ['node', 'sf/check-streets.ts'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 60 },
  { name: 'sf-steps', cwd: 'engine', run: ['node', 'sf/check-steps.ts'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 5 },
  { name: 'sf-mission-bay', cwd: 'engine', run: ['node', 'sf/check-mission-bay.ts', '--dist', 'dist-sf'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 1 },
  { name: 'sf-spots', cwd: 'engine', run: ['node', 'sf/check-spots.ts'], needsFile: 'engine/dist-sf/sf/current.json', local: 'reads the built SF release (engine/dist-sf, 6 GB, not in git) through engine/page/core.wasm (npm --prefix engine run core)', seconds: 15 },
]

// Scoped profiles (`npm run check -- --profile=<name>`): a named slice of the checks for a worktree that touches one
// area, so a change to page/main.ts or page/living.ts need not wake the world-GPU checks.
//
// `fast` is the root's static checks (about 3 s, no GPU, no engine build). The others run the engine's own runner,
// `engine/test/all.mjs --only <names>`, so its core build, GPU turn lease and job limits stay its own: this file only
// names which of its checks belong to an area. The lists are data; `profileProblems` fails a name that all.mjs no longer
// has, and any of HEAVY_WORLD_GPU, so a rename or a creeping list is caught at once instead of after a 600 s timeout.
// Not covered here: the SF realm (`npm --prefix engine run sf`), which needs dist-sf (scripts/worktree-link.ts).
/** The world-GPU checks no profile may include: each streams or breaks a whole city and is what times out on an iGPU. */
export const HEAVY_WORLD_GPU = ['city', 'blast', 'falls']

/** The engine checks each profile runs through all.mjs, by the names in its `checks` list. */
export const ENGINE_PROFILES = {
  car: {
    about: 'driving, cars and their input: no GPU',
    checks: ['drive-touch', 'drive-cam', 'riding', 'fleet-handling', 'drive-lab', 'turns', 'car-detail', 'car-cabin', 'sculpt-cars', 'seated-rider', 'keys', 'gamepad', 'feature-registry'],
    seconds: 40,
  },
  render: {
    about: 'shaders, post effects and lighting, one GPU turn each; shadows, glass and effects-clock (each over a minute and starved on a shared iGPU) and effects-reset-flash are left to engine/test/all.mjs or check-remote',
    checks: ['wgsl-dawn-check', 'split-shade', 'postfx-themes', 'retrowave-road', 'main-lighting', 'effects-compositing', 'froxel-seam', 'night-racing-shade'],
    seconds: 180,
  },
  ai: {
    about: 'residents, traffic and crowds, minds and their wiring: no GPU',
    checks: ['ai-statetree', 'eqs-perception', 'living-city-hybrid', 'nav-rvo', 'sf-residents', 'social-ui', 'witness-dispatch', 'world-living-city', 'traffic-ai', 'traffic-dead-end', 'traffic-junctions', 'crowd-wiring', 'ped-stuck-sunk', 'able'],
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
export function profileProblems(allNames: readonly string[], profiles: Partial<typeof ENGINE_PROFILES> = ENGINE_PROFILES): string[] {
  const known = new Set(allNames)
  const problems: string[] = []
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
export function engineCheckNames(allSource: string): string[] {
  return [...allSource.matchAll(/^\s*\['([a-z0-9][a-z0-9.-]*)',\s*'(?:node|cargo|npx)'/gm)].map((m) => m[1])
}

const FAIL_LINE = /^\s*(FAIL\b|not ok\b|✖|✗|AssertionError\b|(?:[A-Z]\w*)?Error:)|\berror TS\d+:/

/**
 * Excerpt a failed check's output for the terminal/CI log: always include the tail, and prepend
 * the first failing lines when they fell above the tail (e.g. a check that prints many PASS lines
 * after one FAIL).
 */
export function failureExcerpt(output: string, { tail = 15, fails = 10 }: { tail?: number; fails?: number } = {}): string {
  const lines = output.trimEnd().split('\n')
  const tailStart = Math.max(0, lines.length - tail)
  const tailLines = lines.slice(tailStart)
  const earlierFails = lines.slice(0, tailStart).filter((l) => FAIL_LINE.test(l))
  if (!earlierFails.length) return tailLines.join('\n')
  const shown = earlierFails.slice(0, fails)
  const more = earlierFails.length - shown.length
  return [...shown, ...(more ? [`... (${more} more failing line${more === 1 ? '' : 's'})`] : []), '--- tail ---', ...tailLines].join('\n')
}
