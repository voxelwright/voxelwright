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

// ── #2603: SF bridge-deck fast-travel surface wiring & regression checks ──

function makeEntryDom() {
  const appended = []
  const makeEl = (tag = 'div') => {
    const classes = new Set()
    const attrs = new Map()
    const el = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      hidden: false,
      width: 1,
      height: 1,
      style: {},
      dataset: {},
      classList: {
        add(...cs) { for (const c of cs) classes.add(c) },
        remove(...cs) { for (const c of cs) classes.delete(c) },
        toggle(c, force) { if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c) } else if (force) classes.add(c); else classes.delete(c) },
        contains: (c) => classes.has(c),
      },
      setAttribute(k, v) { attrs.set(k, String(v)) },
      getAttribute: (k) => attrs.get(k) ?? null,
      hasAttribute: (k) => attrs.has(k),
      append(...nodes) { for (const n of nodes) appended.push(n) },
      prepend(...nodes) { for (const n of nodes) appended.unshift(n) },
      before() {},
      remove() { const i = appended.indexOf(el); if (i >= 0) appended.splice(i, 1) },
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => makeEl('div'),
      getContext: () => ({ drawImage() {} }),
      blur() {},
    }
    return el
  }
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    matchMedia: globalThis.matchMedia,
    addEventListener: globalThis.addEventListener,
    removeEventListener: globalThis.removeEventListener,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
  }
  const realTimeout = globalThis.setTimeout
  Object.assign(globalThis, {
    document: {
      createElement: makeEl,
      addEventListener() {},
      removeEventListener() {},
      getElementById: (id) => appended.find((n) => n.id === id) ?? null,
      querySelector: () => null,
      head: makeEl('head'),
      body: makeEl('body'),
      documentElement: makeEl('html'),
      activeElement: null,
    },
    window: { setTimeout: realTimeout, clearTimeout: globalThis.clearTimeout, addEventListener() {}, removeEventListener() {} },
    matchMedia: () => ({ matches: true }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (f) => realTimeout(f, 0),
    innerWidth: 1280,
    innerHeight: 720,
  })
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  }
}

test('fast-travel to elevated bridge over land lands on bridge deck instead of ground beneath (#2603)', async () => {
  const localUiSrc = read(join(mainDir, 'local-ui.ts'))
  assert.match(localUiSrc, /\bcreateBridgeSurface\b/, 'local-ui.ts must wire createEntry through createBridgeSurface')
  const { createBridgeSurface } = await import('../places/sf/main/bridge-surface.ts')
  const { createEntry } = await import('../../../engine/page/entry.ts')

  const restore = makeEntryDom()
  try {
    // Golden Gate Bridge south approach over Presidio grass (report fb-20261224-061035Z-ad1d7078):
    // bridge runs north-south along x in [460550..460800] with deck at y = 580 and grass terrain at y = 466 below.
    const BRIDGE_Y = 580
    const GRASS_Y = 466
    const onDeck = (x, z) => x >= 460550 && x <= 460800 && z >= 652000 && z <= 654500
    const mockCore = {
      ground_at: () => GRASS_Y - 1,
      feet_at: () => GRASS_Y,
      bay_bridge_y: (x, z, layer) => (onDeck(x, z) && layer >= 1 ? BRIDGE_Y : -2147483648),
      world_kind: (x, y, z) => {
        if (onDeck(x, z) && y >= BRIDGE_Y - 14 && y < BRIDGE_Y) return 6
        return y < GRASS_Y ? 2 : 0
      },
    }
    const surface = createBridgeSurface(mockCore, () => true)
    const pose = { x: 52000, y: 50, z: 66000, yaw: 0, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const entry = createEntry({
      first: { engaged: true, engage() {}, back() {} },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 58,
      setFov() {},
      me,
      feet: surface.feet,
      near: async () => true,
      hold: async () => true,
      focus() {},
      whole: () => true,
      shot() {},
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: null,
      ensureMap: async () => false,
      leaveFar() {},
      ground: surface.ground,
      terrainAt: surface.terrainAt,
      day: () => 1,
    })

    await entry.visit(46067.5, 65320.1, 'Golden Gate Bridge')
    assert.equal(me.on, true, 'player is placed on foot')
    assert.ok(Math.abs(pose.y - (BRIDGE_Y + 18.5) / 10) < 0.5, `expected bridge deck landing (~${((BRIDGE_Y + 18.5) / 10).toFixed(2)} m), got ${pose.y.toFixed(2)} m`)
    assert.equal(surface.terrainAt(460675, 653201), BRIDGE_Y, 'dive camera terrainAt resolves elevated bridge deck height')

    // Also exercise the primary 3D Map `visit(..., cam)` -> `runArrival` path with a ready map.
    let activeShot = null
    let spawnY = null
    const mapPose = { x: 52000, y: 50, z: 66000, yaw: 0, pitch: 0 }
    const mapMe = { on: false, walk(on) { mapMe.on = on; if (on) spawnY = mapPose.y }, view: 'behind', standOff: 0, feet: null }
    const mapData = { x0: 45000, z0: 64000, spanX: 3000, spanZ: 3000, rw: 2, rh: 2, raster: new Uint8Array([0, 51, 0, 51, 0, 51, 0, 51]) }
    const mapEntry = createEntry({
      first: { engaged: true, engage() {}, back() {} },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose: mapPose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 58,
      setFov() {},
      me: mapMe,
      feet: surface.feet,
      near: async () => true,
      hold: async () => true,
      focus() {},
      whole: () => true,
      shot(s) { activeShot = s },
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: { ready: true, data: mapData, setDive() {} },
      ensureMap: async () => true,
      leaveFar() {},
      ground: surface.ground,
      terrainAt: surface.terrainAt,
      day: () => 1,
    })
    const visitP = mapEntry.visit(46067.5, 65320.1, 'Golden Gate Bridge', { cx: 46067.5, cz: 65320.1, yaw: 0, tilt: 0.9, span: 400, extrude: 1 })
    const t0 = performance.now()
    while (!mapMe.on && performance.now() - t0 < 5000) {
      activeShot?.after?.()
      await new Promise((r) => setTimeout(r, 25))
    }
    await visitP
    assert.equal(mapMe.on, true, '3D Map runArrival path lands player on foot')
    assert.ok(spawnY !== null && Math.abs(spawnY - (BRIDGE_Y + 18.5) / 10) < 0.5, `3D Map runArrival spawn must be on bridge deck (~${((BRIDGE_Y + 18.5) / 10).toFixed(2)} m), got ${spawnY}`)
    assert.ok(mapPose.y > BRIDGE_Y / 10 && mapPose.y < BRIDGE_Y / 10 + 5, `3D Map runArrival final camera stays over bridge deck, got ${mapPose.y.toFixed(2)} m`)
  } finally {
    restore()
  }
})

test('fast-travel to elevated bridge over water lands on upper deck and rejects unloaded deck or open water (#2603)', async () => {
  const { createBridgeSurface } = await import('../places/sf/main/bridge-surface.ts')
  const { footing } = await import('../../../engine/page/arrival.ts')
  const { createEntry } = await import('../../../engine/page/entry.ts')

  const restore = makeEntryDom()
  try {
    const UPPER_Y = 670
    const LOWER_Y = 594
    const onSpan = (x, z) => x >= 548000 && x <= 551000 && z >= 663800 && z <= 664200
    let bridgeVoxelsLoaded = false
    const mockCore = {
      ground_at: () => -30,
      feet_at: () => -29,
      bay_bridge_y: (x, z, layer) => {
        if (!onSpan(x, z)) return -2147483648
        if (layer >= 2) return UPPER_Y
        if (layer === 1) return LOWER_Y
        return -2147483648
      },
      world_kind: (x, y, z) => {
        if (bridgeVoxelsLoaded && onSpan(x, z)) {
          if (y >= UPPER_Y - 10 && y < UPPER_Y) return 6
          if (y >= LOWER_Y - 10 && y < LOWER_Y) return 6
        }
        return y <= 0 ? 5 : 0
      },
    }
    const surface = createBridgeSurface(mockCore, () => false)

    assert.equal(footing(surface.ground, 540000, 660000), null, 'open water without bridge has no footing')
    assert.equal(footing(surface.ground, 549500, 664000), null, 'unloaded bridge deck has no footing until voxels arrive')

    bridgeVoxelsLoaded = true
    const pose = { x: 52000, y: 50, z: 66000, yaw: 0, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const entry = createEntry({
      first: { engaged: true, engage() {}, back() {} },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 58,
      setFov() {},
      me,
      feet: surface.feet,
      near: async () => true,
      hold: async () => true,
      focus() {},
      whole: () => true,
      shot() {},
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [51646, 86, 66402], yaw: 2.1, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: null,
      ensureMap: async () => false,
      leaveFar() {},
      ground: surface.ground,
      terrainAt: surface.terrainAt,
      day: () => 1,
    })

    await entry.visit(54950.0, 66400.0, 'Bay Bridge')
    assert.equal(me.on, true, 'player is placed on foot on bridge over water')
    assert.ok(Math.abs(pose.y - (UPPER_Y + 18.5) / 10) < 0.5, `expected upper bridge deck landing (~${((UPPER_Y + 18.5) / 10).toFixed(2)} m), got ${pose.y.toFixed(2)} m`)
  } finally {
    restore()
  }
})

test('normal street arrival, street beside overpass, and classicVisit bridge floor remain accurate (#2603)', async () => {
  const mapNavSrc = read(join(mainDir, 'map-nav.ts'))
  assert.match(mapNavSrc, /\bsurfaceHeightAt\b/, 'map-nav.ts classicVisit must use surfaceHeightAt for elevated bridges')
  const { createBridgeSurface, surfaceHeightAt } = await import('../places/sf/main/bridge-surface.ts')
  const { createEntry } = await import('../../../engine/page/entry.ts')

  const bridgeY = (x, z, layer) => (x === 460675 && z === 653201 && layer === 1 ? 580 : x === 549500 && z === 664000 && layer === 2 ? 670 : -2147483648)
  assert.equal(surfaceHeightAt(466, bridgeY, 460675, 653201), 580, 'classicVisit bridge over land uses bridge deck')
  assert.equal(surfaceHeightAt(-29, bridgeY, 549500, 664000), 670, 'classicVisit bridge over water uses bridge deck')
  assert.equal(surfaceHeightAt(100, bridgeY, 521250, 663400), 100, 'classicVisit normal street unchanged')

  const restore = makeEntryDom()
  try {
    const STREET_Y = 100
    const VIADUCT_Y = 240
    const onViaduct = (x, z) => x >= 2000 && x <= 2200 && z >= 0 && z <= 4000
    const mockCore = {
      ground_at: () => STREET_Y - 1,
      feet_at: () => STREET_Y,
      bay_bridge_y: (x, z, layer) => (onViaduct(x, z) && layer >= 1 ? VIADUCT_Y : -2147483648),
      world_kind: (x, y, z) => {
        if (onViaduct(x, z) && y >= VIADUCT_Y - 12 && y < VIADUCT_Y) return 6
        return y < STREET_Y ? 7 : 0
      },
    }
    const surface = createBridgeSurface(mockCore, () => true)
    const pose = { x: 0, y: 20, z: 0, yaw: 0, pitch: 0 }
    const me = { on: false, walk(on) { me.on = on }, view: 'behind', standOff: 0, feet: null }
    const entry = createEntry({
      first: { engaged: true, engage() {}, back() {} },
      input: { always() {}, push: () => () => {}, held: () => false },
      canvas: { clientWidth: 1280, clientHeight: 720, width: 1280, height: 720, addEventListener() {} },
      pose,
      view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }),
      fov: () => 58,
      setFov() {},
      me,
      feet: surface.feet,
      near: async () => true,
      hold: async () => true,
      focus() {},
      whole: () => true,
      shot() {},
      hush() {},
      watch: () => () => {},
      ui: null,
      home: () => ({ at: [0, 20, 0], yaw: 0, pitch: 0, fov: 25 }),
      alight() {},
      jumped() {},
      map: null,
      ensureMap: async () => false,
      leaveFar() {},
      ground: surface.ground,
      terrainAt: surface.terrainAt,
      day: () => 1,
    })
    await entry.visit(190.0, 200.0, 'Beside Viaduct')
    assert.ok(Math.abs(pose.y - (STREET_Y + 18.5) / 10) < 0.5, `street beside viaduct must stay on ground (~${((STREET_Y + 18.5) / 10).toFixed(2)} m), got ${pose.y.toFixed(2)} m`)
    await entry.visit(500.0, 200.0, 'Plain Street')
    assert.ok(Math.abs(pose.y - (STREET_Y + 18.5) / 10) < 0.5, `plain street arrival stays unchanged (~${((STREET_Y + 18.5) / 10).toFixed(2)} m), got ${pose.y.toFixed(2)} m`)
  } finally {
    restore()
  }
})
