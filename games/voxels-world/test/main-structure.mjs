// Structural & wiring guard for the `games/voxels-world/places/sf/main.ts` decomposition:
// keeps `main.ts` a thin Tier 1 composition root, keeps `games/voxels-world/places/sf/main/*.ts` acyclic and erasable,
// prevents static Tier 1 -> Tier 2 bundle leaks (#840) and Studio `NAMED` leaks, and catches the
// composition-root wiring faults surfaced while splitting `main.ts` (`clock: null`, `nearLevels = world.levels`,
// and eager object-literal getters passed directly to destructuring factories).
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const pageDir = fileURLToPath(new URL('../places/sf', import.meta.url))
const mainFile = join(pageDir, 'main.ts')
const mainDir = join(pageDir, 'main')
const subFiles = readdirSync(mainDir).filter((f) => f.endsWith('.ts')).sort()

const MAX_MAIN_LINES = 600
const MAX_SUBMODULE_LINES = 1600
const NAMED = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*|new URL\(\s*)(['"`])(\.{1,2}\/[^'"`?$]+?)\.(ts|mjs)\b/g
const TIER2_ONLY = new Set([
  'tier2.ts', 'physics-bridge.ts', 'smoother.ts', 'living-wiring.ts', 'map-nav.ts',
  'realms-making.ts', 'combat-spells.ts', 'tools-api.ts', 'street-kept.ts',
  'local-ui.ts', 'play-features.ts', 'telemetry.ts', 'racing-boot.ts', 'stage-boot.ts',
  // Split out of Tier 2 modules (#1674, #1883), so they are Tier 2 too.
  'combat-optics-feed.ts', 'combat-knockback.ts', 'combat-vehicle-hits.ts', 'person-shadow.ts',
  'physics-bridge-contract.ts', 'physics-sbv-bridge.ts', 'physics-mover-effects.ts',
  'tier2-boot-gate.ts', 'tier2-husk-residency.ts', 'tier2-recovery.ts',
  'car-turns.ts', 'combat-shared.ts', 'shooter-api.ts',
])

const read = (p) => readFileSync(p, 'utf8')

test('main.ts stays a thin composition root and every main/*.ts stays bounded & erasable', () => {
  const mainSrc = read(mainFile)
  assert.doesNotThrow(() => stripTypeScriptTypes(mainSrc), 'page/main.ts strips cleanly')

  assert.ok(subFiles.length >= 10, `expected page/main/*.ts submodules, found ${subFiles.length}`)
  // Every file over its cap at once, so one run says all that is left to split.
  const over = []
  const mainLines = mainSrc.split('\n').length
  if (mainLines > MAX_MAIN_LINES) over.push(`page/main.ts has ${mainLines} lines (cap ${MAX_MAIN_LINES})`)
  for (const f of subFiles) {
    const src = read(join(mainDir, f))
    const n = src.split('\n').length
    if (n > MAX_SUBMODULE_LINES) over.push(`page/main/${f} has ${n} lines (cap ${MAX_SUBMODULE_LINES})`)
    assert.doesNotThrow(() => stripTypeScriptTypes(src), `page/main/${f} strips cleanly`)
  }
  assert.deepEqual(over, [])
})

test('games/voxels-world/places/sf/main/*.ts runtime import graph is acyclic and has no broken relative edges', () => {
  const graph = new Map()
  for (const f of subFiles) {
    const full = join(mainDir, f)
    const stripped = stripTypeScriptTypes(read(full))
    const deps = []
    for (const m of stripped.matchAll(/\bfrom\s*['"](\.{1,2}\/[^'"]+\.(?:ts|js|mjs))['"]/g)) {
      const target = resolve(dirname(full), m[1])
      assert.ok(existsSync(target), `page/main/${f}: missing static import ${m[1]}`)
      if (m[1].startsWith('./')) deps.push(m[1].slice(2))
    }
    for (const m of stripped.matchAll(/\bimport\(\s*['"`](\.{1,2}\/[^'"`?$]+\.(?:ts|js|mjs))['"`]\s*\)/g)) {
      const target = resolve(dirname(full), m[1])
      assert.ok(existsSync(target), `page/main/${f}: missing dynamic import ${m[1]}`)
    }
    graph.set(f, deps)
  }

  const visiting = new Set()
  const visited = new Set()
  const dfs = (u, stack) => {
    visiting.add(u)
    for (const v of graph.get(u) ?? []) {
      assert.ok(!visiting.has(v), `runtime import cycle: ${[...stack.slice(stack.indexOf(v)), v].join(' -> ')}`)
      if (!visited.has(v)) dfs(v, [...stack, v])
    }
    visiting.delete(u)
    visited.add(u)
  }
  for (const f of graph.keys()) if (!visited.has(f)) dfs(f, [f])
})

test('Tier 1 (main.ts) has zero static runtime imports of Tier 2 modules and zero studio NAMED leaks', () => {
  const mainStripped = stripTypeScriptTypes(read(mainFile))
  const staticTier1 = [...mainStripped.matchAll(/\bfrom\s*['"]\.\/main\/([^'"]+)['"]/g)].map((m) => m[1])
  for (const dep of staticTier1) {
    assert.ok(!TIER2_ONLY.has(dep), `page/main.ts must not statically import Tier 2 module ./main/${dep}`)
  }
  assert.match(mainStripped, /import\(\s*['"]\.\/main\/tier2\.ts['"]\s*\)/, 'page/main.ts dynamically imports ./main/tier2.ts')

  const files = [['../games/voxels-world/places/sf/main.ts', mainFile], ...subFiles.map((f) => [`page/main/${f}`, join(mainDir, f)])]
  for (const [label, full] of files) {
    const stripped = stripTypeScriptTypes(read(full))
    for (const m of stripped.matchAll(NAMED)) {
      assert.ok(!m[3].includes('studio'), `${label} leaks Studio path to sf/build.mjs NAMED walker: ${m[3]}.${m[4]}`)
    }
  }
})

test('composition roots keep live GPU clock, pipelines.nearLevels, and no eager factory deps getters', () => {
  const mainSrc = read(mainFile)
  assert.match(mainSrc, /createSceneRenderer\(\{[\s\S]*?\bclock:\s*frameLoop\.clock\b/, 'sceneRenderer receives live frameLoop.clock (never null)')
  assert.doesNotMatch(mainSrc, /\bconst nearLevels\s*=\s*world\.levels\b/, 'nearLevels must come from pipelines (not all world.levels)')
  assert.match(mainSrc, /nearLevels:\s*pipelines\.nearLevels\b/, 'main.ts takes nearLevels from pipelines')

  const tier2Src = read(join(mainDir, 'tier2.ts'))
  // The factories main.ts wired itself until #1674 moved their wiring out: the same rule follows them.
  const wiringSrc = [
    'frame-loop-wiring.ts', 'overlay-wiring.ts', 'graphics-wiring.ts',
    'tier2-boot-gate.ts', 'tier2-husk-residency.ts', 'tier2-recovery.ts',
  'car-turns.ts', 'combat-shared.ts', 'shooter-api.ts',
  ].map((f) => read(join(mainDir, f))).join('\n')
  const factoryCalls = [...`${mainSrc}\n${tier2Src}\n${wiringSrc}`.matchAll(/\bcreate[A-Z]\w*\(\{([\s\S]*?)\n\s*\}\)/g)]
  for (const m of factoryCalls) {
    assert.doesNotMatch(
      m[1],
      /^\s*get\s+[a-zA-Z0-9_]+\s*\(\s*\)\s*\{/m,
      `factory deps object must use explicit () => T callbacks instead of object-literal getters that fire during destructuring:\n${m[0].slice(0, 200)}`,
    )
  }
})

// A hook nobody calls is how every mark on the world was gone from December to #2590: the game's own files ask for them.
test('shots, rockets, blasts, tyres and a reset mark the world directly', () => {
  for (const [file, calls] of [['combat-spells.ts', ['bullet', 'rocket', 'blast', 'laser', 'warm']], ['physics-bridge.ts', ['blast']], ['racing-boot.ts', ['rubber']], ['tier2.ts', ['clear']]]) {
    const text = read(join(mainDir, file))
    for (const c of calls) assert.ok(text.includes(`worldMarks(march).${c}(`), `${file} must call worldMarks(march).${c}(...)`)
  }
})

// #2612: local-ui.ts's own fold lines, run against a stand-in panel (the module itself needs a page to load).
test('an ?at= or ?ll= link arrives with the settings panel folded, a plain visit keeps the first-view rule', () => {
  const src = stripTypeScriptTypes(read(join(mainDir, 'local-ui.ts')))
  const block = src.match(/const landing = \(\) =>[\s\S]*?\brealmUi\.fold\(true\)\n(?=\s*entryCtrl\?\.syncUi)/)?.[0]
  assert.ok(block, 'local-ui.ts still folds the panel on arrival just before entryCtrl?.syncUi()')
  const run = new Function('query', 'realmUi', 'first', 'entryCtrl', 'joined', 'directLL', 'deliveryAsked', 'introAsked', block)

  /** Whether the panel is open: on arrival, and after the first view (when there is one) ends. */
  const visit = (search, { firstView = false, directLL = false } = {}) => {
    let open = true
    let engage = () => {}
    const realmUi = { fold: (folded) => { open = !folded }, rest: () => { open = true } }
    const first = firstView ? { during: (start) => { engage = start() } } : null
    run(new URLSearchParams(search), realmUi, first, null, null, directLL, false, false)
    const arrived = open
    engage()
    return { arrived, engaged: open }
  }

  assert.deepEqual(visit('at=52125,18,66340'), { arrived: false, engaged: false })
  assert.deepEqual(visit('at=52125,18,66340', { firstView: true }), { arrived: false, engaged: false })
  assert.deepEqual(visit('ll=37.79,-122.41', { directLL: true }), { arrived: false, engaged: false })
  assert.deepEqual(visit(''), { arrived: true, engaged: true })
  assert.deepEqual(visit('at='), { arrived: true, engaged: true })
  assert.deepEqual(visit('', { firstView: true }), { arrived: false, engaged: true })
})
