// The lazy GPU passes under every async race (#1684): creation is held open by hand, the setting is changed, switched
// off, destroyed or failed while it is pending, and only the latest request may end up installed, with every stale
// resource destroyed. No GPU: the pass modules are stand-ins that count what they build and destroy.
//
//   node games/voxels-world/test/lazy-passes.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { environmentLimits, qualityFeaturesOf, qualityProfileFor, qualitySpecFor } from '../../../engine/page/perf-mode.ts'
import {
  getPipelineRegistrySnapshot,
  initPipelineRegistry,
  markLoaderDismissed,
} from '../../../engine/page/pipeline-registry.ts'
import { createLazyOwner } from '../places/sf/main/lazy-owner.ts'
import { buildWithLatestOptions, createLazyPasses, PASS_MODULES, warmSpanOverlays } from '../places/sf/main/lazy-passes.ts'

console.warn = () => {}

const turn = () => new Promise((r) => setImmediate(r))

/** A pipelines controller's worth of state and the lazy passes on it; every creation waits until the test settles it. */
function rig({ tier = 'high', phone = false, query = new URLSearchParams(), hasCompute = true } = {}) {
  const made = []
  const creation = (kind, args, extra) => {
    let resolve, reject
    const promise = new Promise((res, rej) => { resolve = res; reject = rej })
    const resource = { kind, args, destroyed: 0, destroy() { this.destroyed++; events.push(['destroy', kind, args]) }, reset() {}, warm: async () => {}, ...extra }
    made.push({ kind, args, resource, resolve: async () => { resolve(resource); await turn() }, reject: async () => { reject(new Error(`${kind} failed`)); await turn() } })
    return promise
  }
  const make = (kind, pick, extra) => (...a) => creation(kind, pick ? pick(...a) : undefined, extra?.(...a))
  const names = {
    space: { space: make('planet') },
    eggSky: { eggSky: make('skyEggs') },
    catenary: { createCatenaryWires: make('catenaryWires') },
    groundTrails: { createGroundTrails: make('groundTrails', (_d, o) => o.dim, (_d, o) => ({ dim: o.dim })) },
    brickSurface: { createBrickSurface: make('brickSurface', (_d, o) => o.preset, (_d, o) => ({ preset: o.preset, notifySectorReady() {} })) },
    windField: { createWindField: make('windField') },
    clothBanners: { createClothBanners: make('clothBanners') },
    ambientAir: { createAmbientAir: make('ambientAir') },
    drivingVfx: { createDrivingVfx: make('drivingVfx') },
    racingRibbon: { createRacingRibbon: make('racingRibbon') },
    spanGlow: { spanGlow: make('spanGlow') },
    spanFog: { spanFog: make('spanFog') },
    particles: { createGpuParticles: make('particles', (_d, o) => o.capacity) },
    water: { createShallowWaterWakes: make('shallowWaterWakes') },
    smokeGrid: { createGpuSmokeGrid: make('gpuSmokeGrid') },
    sdfSculpt: { createGpuSdfSculpt: make('gpuSdfSculpt') },
    skyLut: { createSkyLut: make('skyLut') },
    taa: { createTaa: make('taa', (_d, _s, o) => o.depthHistory, (_d, _s, o) => ({ stats: () => ({ depthHistory: o.depthHistory }) })) },
    dynShadows: { createDynamicShadows: make('dynShadows', (_d, size) => size) },
    gi: { createVoxelGI: make('gi') },
    froxelFog: { createFroxelFog: make('froxelFog', (_d, dims) => dims.join('x'), (_d, dims) => ({ dims })) },
    volClouds: { createVolumetricClouds: make('volClouds', (_d, size) => size.join('x')) },
    restir: { createRestirDI: make('restir') },
  }
  assert.deepEqual(Object.keys(names).sort(), Object.keys(PASS_MODULES).sort(), 'the stand-ins cover every pass module')
  const modules = Object.fromEntries(Object.entries(names).map(([k, v]) => [k, async () => v]))

  const state = { tier, fastShade: false, gi: true, mode: 'off', lost: false, destroyed: false, clustered: false }
  const events = []
  const wired = []
  const ready = []
  const ctrl = {
    dynShadows: null, dynShadowsSize: 0, dynShadowsEnabled: true,
    froxelFog: null, froxelFogEnabled: true, froxelFogNeedsReset: false,
    volClouds: null, volCloudsEnabled: true, volCloudsMax: [1000, 500], volCloudsNeedsReset: false,
    skyLut: null, skyLutEnabled: true, clusterLightsEnabled: true,
    taaPass: null, taaEnabled: false, upscaleMode: 'off', pendingUpscaleMode: 'off',
    giPass: null, giOverride: null, restirPass: null, restirOverride: null,
    catenaryWires: null, catenaryEnabled: true, groundTrails: null, brickSurface: null, windField: null, clothBanners: null,
    ambientAir: null, drivingVfx: null, racingRibbon: null, spanGlow: null, spanFog: null, roosterParticles: null, shallowWaterWakes: null,
    debrisParticles: null, gpuSmokeGrid: null, gpuSdfSculpt: null, planet: null, skyEggs: null,
  }
  const march = {
    setExternalPasses: (p) => { wired.push(p); events.push(['wire', p]) },
    localLights: { get clustered() { return state.clustered }, initClustered: () => creation('clusterLights').then(() => { state.clustered = true }) },
  }
  const passes = createLazyPasses({
    deps: {
      gpu: { device: {}, sceneFormat: 'rgba16float' }, phone, query, world: {},
      canvas: { width: 800, height: 400 }, hasCompute, budgetTier: phone ? 'phone' : 'desktop', giParam: null, restirParam: query.get('restir'),
      stageWorkbench: false, initMax: [1280, 720], renderMax: [1000, 500],
      getActiveTier: () => state.tier, getActiveFeatures: () => ({ fastShade: state.fastShade, gi: state.gi }), getScale: () => 1,
      getActiveSpec: () => qualityProfileFor(state.tier, { ...qualityFeaturesOf(state.tier), fastShade: state.fastShade, gi: state.gi }, { phone, hasCompute, query }),
      getLost: () => state.lost, getUpscaleMode: () => state.mode,
      onUpscaleReady: (mode, enabled) => ready.push([mode, enabled]),
    },
    march, ctrl: () => ctrl, destroyed: () => state.destroyed, modules,
    wanted: environmentLimits(query, phone, hasCompute, false),
    wires: true, taaPrepared: false, isWebKitUa: false, dynShadowOptions: undefined,
    giOptions: () => ({}), restirOptions: () => ({}), currentHalfSize: () => [400, 200],
    resetTaa: () => {}, resetGi: () => {}, resetRestir: () => {},
  })
  const of = (kind) => made.filter((m) => m.kind === kind)
  /** Every resource that was built is either the installed one or was destroyed exactly once: nothing leaks. */
  const noLeaks = (kind, installed) => {
    for (const m of of(kind)) assert.equal(m.resource.destroyed, m.resource === installed ? 0 : 1, `${kind} ${m.args}: ${m.resource === installed ? 'installed yet destroyed' : 'stale and not destroyed once'}`)
  }
  return { passes, ctrl, state, made, of, wired, events, ready, noLeaks }
}

test('only live settings can build environment passes, even across a pending downgrade (#1664)', async () => {
  const open = (r) => Promise.all([r.passes.ensureGroundTrails(), r.passes.ensureBrickSurface(),
    r.passes.ensureWindField(), r.passes.ensureClothBanners(), r.passes.ensureAmbientAir(), r.passes.ensureRestirPass()])
  for (const phone of [true, false]) {
    const r = rig({ phone, tier: 'med' })
    r.state.gi = false
    const done = open(r)
    await turn()
    assert.deepEqual(r.made.map(m => [m.kind, m.args]), phone ? [] : [['groundTrails', 1024]])
    r.state.tier = 'high'
    if (!phone) {
      await r.made[0].resolve()
      assert.equal(r.made[1].args, 2048)
      await r.made[1].resolve()
      r.noLeaks('groundTrails', r.ctrl.groundTrails)
    }
    await done
  }
  const query = new URLSearchParams('wind=1&trails=1&bricksurf=1&banners=1&ambient_air=1&restir=1')
  const forced = rig({ phone: true, query })
  forced.ctrl.restirOverride = true
  const pending = open(forced)
  await turn()
  assert.deepEqual(forced.made.map(m => m.kind), ['groundTrails', 'brickSurface', 'windField', 'ambientAir', 'restir'])
  assert.equal(forced.made[0].args, 1024)
  assert.equal(forced.made[1].args, 'low')
  forced.state.fastShade = true
  for (const m of forced.made) await m.resolve()
  await pending
  for (const m of forced.made) {
    assert.equal(m.resource.destroyed, 1)
    assert.equal(forced.passes.trace().find(t => t.name === m.kind).requested, null)
  }
  const blocked = rig({ query: new URLSearchParams('wind=0&trails=0&bricksurf=0&banners=1&ambient_air=0&restir=0') })
  blocked.ctrl.restirOverride = true
  await open(blocked)
  assert.deepEqual(blocked.made, [])
})

const size = (tier) => qualitySpecFor(tier, false).dynShadowSize
const dims = (tier) => qualitySpecFor(tier, false).froxelDims

/** The two tiers-sized passes, for the cases they share. */
const SIZED = [
  { kind: 'dynShadows', ensure: 'ensureDynShadows', enabled: 'dynShadowsEnabled', a: 1024, b: 2048, installed: (c) => c.dynShadows, args: (v) => v },
  { kind: 'froxelFog', ensure: 'ensureFroxelFog', enabled: 'froxelFogEnabled', a: [80, 45, 64], b: [160, 90, 64], installed: (c) => c.froxelFog, args: (v) => v.join('x') },
]

for (const s of SIZED) {
  test(`${s.kind}: a newer size asked while pending is the only one installed, and the stale one is destroyed`, async () => {
    const r = rig()
    const first = r.passes[s.ensure](s.a)
    await turn()
    const second = r.passes[s.ensure](s.b)
    assert.equal(r.of(s.kind).length, 1, 'one creation at a time')
    await r.of(s.kind)[0].resolve()
    assert.equal(s.installed(r.ctrl), null, 'the older resource was not installed')
    assert.equal(r.of(s.kind)[0].resource.destroyed, 1, 'and was destroyed at once')
    assert.equal(r.of(s.kind)[1].args, s.args(s.b))
    await r.of(s.kind)[1].resolve()
    await Promise.all([first, second])
    assert.equal(s.installed(r.ctrl), r.of(s.kind)[1].resource)
    assert.equal(r.wired.length, 1, 'the marcher was wired once, with the latest')
    r.noLeaks(s.kind, s.installed(r.ctrl))
  })

  test(`${s.kind}: asking back for the pending size builds nothing twice; asking back for the installed one drops the pending`, async () => {
    const r = rig()
    void r.passes[s.ensure](s.a)
    await turn()
    void r.passes[s.ensure](s.b)
    void r.passes[s.ensure](s.a)
    await r.of(s.kind)[0].resolve()
    assert.equal(r.of(s.kind).length, 1)
    assert.equal(s.installed(r.ctrl), r.of(s.kind)[0].resource)
    void r.passes[s.ensure](s.b)
    await turn()
    const back = r.passes[s.ensure](s.a)
    await r.of(s.kind)[1].resolve()
    await back
    assert.equal(r.of(s.kind).length, 2, 'nothing rebuilt: the installed one already answers')
    r.noLeaks(s.kind, r.of(s.kind)[0].resource)
  })

  test(`${s.kind}: replacing an installed size destroys the old pass after the new one is wired`, async () => {
    const r = rig()
    void r.passes[s.ensure](s.a)
    await turn()
    await r.of(s.kind)[0].resolve()
    r.events.length = 0
    void r.passes[s.ensure](s.b)
    await turn()
    assert.equal(r.of(s.kind)[0].resource.destroyed, 0, 'the old pass draws while the new one is built')
    await r.of(s.kind)[1].resolve()
    const wireIdx = r.events.findIndex(([op, p]) => op === 'wire' && Object.values(p).includes(r.of(s.kind)[1].resource))
    const destroyIdx = r.events.findIndex(([op, kind, args]) => op === 'destroy' && kind === s.kind && args === s.args(s.a))
    assert.ok(wireIdx >= 0 && destroyIdx > wireIdx, `new pass must be wired before old pass is destroyed (${JSON.stringify(r.events)})`)
    r.noLeaks(s.kind, r.of(s.kind)[1].resource)
  })

  test(`${s.kind}: switched off while pending is destroyed, and switching on again builds afresh`, async () => {
    const r = rig()
    const p = r.passes[s.ensure](s.a)
    await turn()
    r.ctrl[s.enabled] = false
    await r.of(s.kind)[0].resolve()
    await p
    assert.equal(s.installed(r.ctrl), null)
    assert.equal(r.wired.length, 0)
    r.ctrl[s.enabled] = true
    void r.passes[s.ensure](s.a)
    await turn()
    await r.of(s.kind)[1].resolve()
    r.noLeaks(s.kind, s.installed(r.ctrl))
  })

  test(`${s.kind}: a failed build frees the slot, so asking again retries`, async () => {
    const r = rig()
    const p = r.passes[s.ensure](s.a)
    await turn()
    await r.of(s.kind)[0].reject()
    await p
    assert.equal(r.ctrl[s.enabled], false, 'the setting is switched off rather than retried every frame')
    assert.equal(r.passes.pendingOpenings().length, 0)
    r.ctrl[s.enabled] = true
    void r.passes[s.ensure](s.a)
    await turn()
    await r.of(s.kind)[1].resolve()
    assert.equal(s.installed(r.ctrl), r.of(s.kind)[1].resource)
  })

  test(`${s.kind}: a stale request's failure does not switch the newer one off`, async () => {
    const r = rig()
    void r.passes[s.ensure](s.a)
    await turn()
    void r.passes[s.ensure](s.b)
    await r.of(s.kind)[0].reject()
    assert.equal(r.ctrl[s.enabled], true)
    await r.of(s.kind)[1].resolve()
    assert.equal(s.installed(r.ctrl), r.of(s.kind)[1].resource)
  })
}

test('a tier change while pending is picked up without being asked again', async () => {
  const r = rig({ tier: 'med' })
  assert.notEqual(size('med'), size('ultra'))
  assert.notDeepEqual(dims('med'), dims('ultra'))
  const shadows = r.passes.ensureDynShadows()
  const fog = r.passes.ensureFroxelFog()
  await turn()
  r.state.tier = 'ultra'
  await r.of('dynShadows')[0].resolve()
  await r.of('froxelFog')[0].resolve()
  await r.of('dynShadows')[1].resolve()
  await r.of('froxelFog')[1].resolve()
  await Promise.all([shadows, fog])
  assert.equal(r.ctrl.dynShadowsSize, size('ultra'))
  assert.deepEqual(r.ctrl.froxelFog.dims, dims('ultra'))
  r.noLeaks('dynShadows', r.ctrl.dynShadows)
  r.noLeaks('froxelFog', r.ctrl.froxelFog)
})

test('the trace reports requested against installed, and pendingOpenings covers the newest request', async () => {
  const r = rig()
  const shadows = () => r.passes.trace().find((t) => t.name === 'dynShadows')
  void r.passes.ensureDynShadows(1024)
  await turn()
  void r.passes.ensureDynShadows(2048)
  assert.deepEqual({ ...shadows() }, { name: 'dynShadows', requested: 2048, installed: null, pending: true, generation: 1, discarded: 0 })
  const [opening] = r.passes.pendingOpenings()
  let settled = false
  void opening.then(() => { settled = true })
  await r.of('dynShadows')[0].resolve()
  assert.equal(settled, false, 'a settings change is not applied while only the stale pass has arrived')
  await r.of('dynShadows')[1].resolve()
  assert.equal(settled, true)
  assert.deepEqual({ ...shadows() }, { name: 'dynShadows', requested: 2048, installed: 2048, pending: false, generation: 2, discarded: 1 })
  assert.equal(r.passes.trace(), r.passes.trace(), 'one reused list')
})

test('taa: switched off while pending is destroyed and never turns the upscaler back on', async () => {
  const r = rig()
  r.state.mode = 'quality'
  const p = r.passes.ensureTaa('quality')
  await turn()
  r.state.mode = 'off' // (the graphics settings do not call ensureTaa again for `off`)
  await r.of('taa')[0].resolve()
  await p
  assert.equal(r.ctrl.taaPass, null)
  assert.deepEqual(r.ready, [])
  r.noLeaks('taa', null)
})

test('taa: the latest mode and depth history are what gets installed', async () => {
  const r = rig()
  r.state.mode = 'quality'
  void r.passes.ensureTaa('quality')
  await turn()
  r.state.mode = 'performance'
  r.state.fastShade = true
  await r.of('taa')[0].resolve()
  assert.equal(r.of('taa')[1].args, false, 'fast shade keeps no depth history')
  await r.of('taa')[1].resolve()
  assert.deepEqual(r.ready, [['performance', true]])
  assert.equal(r.ctrl.upscaleMode, 'performance')
  r.noLeaks('taa', r.ctrl.taaPass)
})

test('clouds: a larger size asked while pending replaces the smaller one; a failed growth is not retried each frame', async () => {
  const r = rig()
  void r.passes.ensureVolClouds()
  await turn()
  r.passes.ensureVolCloudsSize(2000, 900)
  await r.of('volClouds')[0].resolve()
  assert.equal(r.ctrl.volClouds, null)
  await r.of('volClouds')[1].resolve()
  assert.deepEqual(r.ctrl.volCloudsMax, [2000, 900])
  r.noLeaks('volClouds', r.ctrl.volClouds)

  r.passes.ensureVolCloudsSize(3000, 900)
  await turn()
  await r.of('volClouds')[2].reject()
  for (let frame = 0; frame < 3; frame++) r.passes.ensureVolCloudsSize(3000, 900)
  await turn()
  assert.equal(r.of('volClouds').length, 3, 'the refused size is left alone')
  assert.equal(r.ctrl.volCloudsEnabled, true, 'the smaller pass goes on drawing')
  r.passes.ensureVolCloudsSize(2500, 900)
  await turn()
  assert.equal(r.of('volClouds')[3].args, '2500x900', 'another size is tried, smaller ones too')
})

test('GI and ReSTIR: overridden off while pending are destroyed, not installed', async () => {
  const r = rig()
  void r.passes.ensureGiPass()
  void r.passes.ensureRestirPass()
  await turn()
  r.ctrl.giOverride = false
  r.ctrl.restirOverride = false
  await r.of('gi')[0].resolve()
  await r.of('restir')[0].resolve()
  assert.equal(r.ctrl.giPass, null)
  assert.equal(r.ctrl.restirPass, null)
  r.noLeaks('gi', null)
  r.noLeaks('restir', null)
})

test('a GI opt-out stops inherited ReSTIR while an explicit request is independent (#1664)', async () => {
  const r = rig()
  r.ctrl.giOverride = false
  await r.passes.ensureRestirPass()
  assert.equal(r.made.length, 0)
  r.ctrl.restirOverride = true
  const pending = r.passes.ensureRestirPass()
  await turn()
  await r.of('restir')[0].resolve()
  await pending
  assert.equal(r.ctrl.restirPass, r.of('restir')[0].resource)
})

test('GI and ReSTIR: downgrading tier to min with null overrides cancels pending passes and reports null requested', async () => {
  const r = rig({ tier: 'high' })
  const pGi = r.passes.ensureGiPass()
  const pRestir = r.passes.ensureRestirPass()
  await turn()
  r.state.tier = 'min'
  r.state.fastShade = true
  r.state.gi = false
  assert.equal(r.passes.trace().find((t) => t.name === 'gi').requested, null)
  assert.equal(r.passes.trace().find((t) => t.name === 'restir').requested, null)
  await r.of('gi')[0].resolve()
  await r.of('restir')[0].resolve()
  await Promise.all([pGi, pRestir])
  assert.equal(r.ctrl.giPass, null)
  assert.equal(r.ctrl.restirPass, null)
  r.noLeaks('gi', null)
  r.noLeaks('restir', null)
})

test('lazy-owner: a new request queued from install() is never dropped in promise cleanup', async () => {
  let want = 1
  let installed = null
  const created = []
  const owner = createLazyOwner('reentrant', {
    wanted: () => want,
    installed: () => installed,
    create: async (c) => { created.push(c); return { c } },
    install: (res, c) => {
      installed = c
      if (c === 1) {
        want = 2
        void owner.ensure()
      }
    },
    dispose: () => {},
    failed: () => {},
  }, () => false)
  await owner.ensure()
  assert.deepEqual(created, [1, 2])
  assert.deepEqual({ ...owner.trace() }, { name: 'reentrant', requested: 2, installed: 2, pending: false, generation: 2, discarded: 0 })
})

/** Every lazy pass that owns a resource, asked for once. */
const ALL = [
  ['planet', 'ensurePlanet'], ['skyEggs', 'ensureSkyEggs'], ['catenaryWires', 'ensureCatenaryWires'], ['groundTrails', 'ensureGroundTrails'],
  ['brickSurface', 'ensureBrickSurface'], ['windField', 'ensureWindField'], ['clothBanners', 'ensureClothBanners'], ['ambientAir', 'ensureAmbientAir'],
  ['drivingVfx', 'ensureDrivingVfx'], ['racingRibbon', 'ensureRacingRibbon'], ['spanGlow', 'ensureSpanGlow'], ['spanFog', 'ensureSpanFog'], ['roosterParticles', 'ensureRoosterParticles', 'particles'],
  ['shallowWaterWakes', 'ensureShallowWaterWakes'], ['debrisParticles', 'ensureDebrisParticles', 'particles'], ['gpuSmokeGrid', 'ensureGpuSmokeGrid'],
  ['gpuSdfSculpt', 'ensureGpuSdfSculpt'], ['skyLut', 'ensureSkyLut'], ['taaPass', 'ensureTaa', 'taa'], ['dynShadows', 'ensureDynShadows'],
  ['froxelFog', 'ensureFroxelFog'], ['volClouds', 'ensureVolClouds'], ['giPass', 'ensureGiPass', 'gi'], ['restirPass', 'ensureRestirPass', 'restir'],
]
const ask = (r, ensure) => { r.state.mode = 'quality'; return r.passes[ensure](ensure === 'ensureTaa' ? 'quality' : undefined) }

test('device loss and recovery: what the destroyed pipelines were building is destroyed, and the new ones build their own', async () => {
  for (const [field, ensure, kind = field] of ALL) {
    const old = rig()
    const p = ask(old, ensure)
    await turn()
    old.state.destroyed = true
    await old.of(kind)[0].resolve()
    await p
    assert.ok(!old.ctrl[field], `${field} installed on destroyed pipelines`)
    assert.equal(old.of(kind)[0].resource.destroyed, 1, `${field} leaked`)
    assert.equal(old.wired.length + old.ready.length, 0, `${field} wired after destroy`)
    await ask(old, ensure)
    assert.equal(old.of(kind).length, 1, `${field} built again on destroyed pipelines`)

    const next = rig()
    void ask(next, ensure)
    await turn()
    await next.of(kind)[0].resolve()
    assert.equal(next.ctrl[field], next.of(kind)[0].resource, `${field} not installed on the new device`)
  }
})

test('a failure on a lost device switches no setting off', async () => {
  for (const [field, ensure, kind = field] of ALL) {
    const r = rig()
    const p = ask(r, ensure)
    await turn()
    r.state.lost = true
    await r.of(kind)[0].reject()
    await p
    r.state.lost = false
    void ask(r, ensure)
    await turn()
    assert.equal(r.of(kind).length, 2, `${field} stayed off after a lost device`)
  }
})

test('one-time passes latch or retry after a failure as before', async () => {
  const r = rig()
  const latched = [['windField', 'ensureWindField'], ['clothBanners', 'ensureClothBanners'], ['ambientAir', 'ensureAmbientAir'], ['drivingVfx', 'ensureDrivingVfx'], ['racingRibbon', 'ensureRacingRibbon'], ['spanGlow', 'ensureSpanGlow'], ['spanFog', 'ensureSpanFog'], ['particles', 'ensureRoosterParticles'], ['groundTrails', 'ensureGroundTrails'], ['brickSurface', 'ensureBrickSurface']]
  const retried = [['planet', 'ensurePlanet'], ['skyEggs', 'ensureSkyEggs'], ['shallowWaterWakes', 'ensureShallowWaterWakes'], ['gpuSmokeGrid', 'ensureGpuSmokeGrid'], ['gpuSdfSculpt', 'ensureGpuSdfSculpt'], ['gi', 'ensureGiPass'], ['restir', 'ensureRestirPass']]
  for (const [rows, builds] of [[latched, 1], [retried, 2]]) {
    for (const [kind, ensure] of rows) {
      const before = r.of(kind).length
      void r.passes[ensure]()
      await turn()
      await r.of(kind)[before].reject()
      void r.passes[ensure]()
      await turn()
      assert.equal(r.of(kind).length - before, builds, `${kind} after a failure`)
    }
  }
})

test('the car renderer is told of settings that changed while it was building and disposed if destroyed before return', async () => {
  for (const [changed, expected] of [[false, []], [true, [{ velocityMode: 'both', aux: false }]]]) {
    let aux = true
    const told = []
    const built = buildWithLatestOptions(() => ({ velocityMode: 'both', aux }), async () => {
      await turn()
      return { warmMode: (o) => told.push(o) }
    })
    if (changed) aux = false
    await built
    assert.deepEqual(told, expected)
  }

  let stopped = false
  let destroyed = 0
  let warmed = 0
  let finish
  const pending = buildWithLatestOptions(
    () => ({ aux: true }),
    () => new Promise((res) => { finish = res }),
    () => stopped,
  )
  const renderer = { warmMode: () => { warmed++ }, destroy: () => { destroyed++ } }
  finish(renderer)
  stopped = true
  await assert.rejects(pending, /pipeline controller destroyed/)
  assert.equal(destroyed, 1)
  assert.equal(warmed, 0)
})

test('the game builds its lazy passes through this owner and hands each caller\'s size on', () => {
  const main = (f) => readFileSync(new URL(`../places/sf/main/${f}`, import.meta.url), 'utf8')
  const pipelines = main('pipelines.ts')
  assert.match(pipelines, /createLazyPasses\(/)
  assert.doesNotMatch(pipelines, /\b(?!furniture)\w+(?:Opening|Growing)\b[^\n]*Promise/, 'no second pending slot beside the owner')
  assert.match(main('graphics-wiring.ts'), /ensureFroxelFog: \(dims\) => gpuSvc\.pipelines!\.ensureFroxelFog\(dims\)/)
  assert.match(pipelines, /const fittingsWanted = [^\n]*FITTINGS_ON\n[\s\S]{0,200}?'fittings',\s*\{\s*wanted: \(\) => \(fittingsWanted \? true : null\)/, 'fittings open through an owner, and only behind their switch')
  assert.doesNotMatch(pipelines, /^import (?!type)[^\n]*\/fittings(?:-view)?\.ts'/m, 'and cost the boot nothing')
  for (const f of ['pipeline-prewarm.ts', 'pipeline-warmup.ts']) {
    assert.doesNotMatch(main(f), /ensure(?:DynShadows|FroxelFog)\((?:bootSpec|qualitySpecFor)/, `${f}: a queued task asks for the tier's size when it runs, not when it was listed`)
  }
})

test('every first5m lazy pass module in PASS_MODULES is prewarmed behind the loader (#2646)', () => {
  const main = (f) => readFileSync(new URL(`../places/sf/main/${f}`, import.meta.url), 'utf8')
  const lazySrc = main('lazy-passes.ts')
  const pipelines = main('pipelines.ts')
  const prewarmSrc = [main('pipeline-prewarm.ts'), main('pipeline-warmup.ts')].join('\n')
  const spanWarmBlock = pipelines.match(/warmSpanOverlays\(\{[\s\S]*?\}\)/)?.[0] ?? ''
  // Extract every PASS_MODULES key -> module path and ensure every module registering `warmPhase: 'first5m'`
  // is actually called in boot/loader prewarm (never only destructured/exposed on ctrl and triggered mid-play).
  const block = lazySrc.match(/export const PASS_MODULES = \{([\s\S]*?)\n\}/)?.[1]
  assert.ok(block, 'PASS_MODULES block present')
  const missing = []
  for (const [, key, relPath] of block.matchAll(/(\w+):\s*\(\)\s*=>\s*import\('([^']+)'\)/g)) {
    const modSrc = readFileSync(new URL(relPath, new URL('../places/sf/main/lazy-passes.ts', import.meta.url)), 'utf8')
    if (!modSrc.includes("warmPhase: 'first5m'")) continue
    const expectedEnsure = {
      catenary: 'ensureCatenaryWires',
      drivingVfx: 'ensureDrivingVfx',
      spanGlow: 'ensureSpanGlow',
      spanFog: 'ensureSpanFog',
      particles: 'ensureDebrisParticles',
      water: 'ensureShallowWaterWakes',
      smokeGrid: 'ensureGpuSmokeGrid',
      skyLut: 'ensureSkyLut',
      taa: 'ensureTaa',
      dynShadows: 'ensureDynShadows',
      gi: 'ensureGiPass',
      froxelFog: 'ensureFroxelFog',
      volClouds: 'ensureVolClouds',
      restir: 'ensureRestirPass',
    }[key]
    assert.ok(expectedEnsure, `update expectedEnsure map for new first5m PASS_MODULES key "${key}"`)
    const inPrewarm = prewarmSrc.includes(`${expectedEnsure}(`)
    const inSpanWarm = new RegExp(`\\b${expectedEnsure}\\b`).test(spanWarmBlock)
    if (!inPrewarm && !inSpanWarm) {
      missing.push(`${key} (${expectedEnsure})`)
    }
  }
  assert.deepEqual(missing, [], `first5m PASS_MODULES missing from prewarm/warmup: ${missing.join(', ')}`)

  assert.match(pipelines, /registerWarmupProvider\(\{\s*id:\s*'span-overlays',\s*phases:\s*\['first5m'\],/, 'pipelines.ts registers span-overlays as a first5m warmup provider awaited before loader dismiss')
  assert.match(pipelines, /warmSpanOverlays\(/, 'pipelines.ts delegates span overlay prewarm to warmSpanOverlays')
  assert.match(pipelines, /pendingOpenings\(\)[\s\S]*?ensureSpanFog\(\)/, 'min -> med+ settings upgrade settles spanFog')
})

test('warmSpanOverlays compiles span-glow & span-fog before loader dismiss with zero post-dismiss compiles (#2646)', async () => {

  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

  const compiled = []
  const device = {
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createRenderPipelineAsync: async (desc) => {
      compiled.push(desc.label)
      return { label: desc.label, getBindGroupLayout: () => ({}) }
    },
    createComputePipelineAsync: async (desc) => {
      compiled.push(desc.label)
      return { label: desc.label, getBindGroupLayout: () => ({}) }
    },
    createBuffer: () => ({ destroy() {} }),
    createTexture: () => ({ createView: () => ({}), destroy() {} }),
    createSampler: () => ({}),
    createBindGroup: () => ({}),
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
      finish: () => ({}),
    }),
    queue: { submit() {}, writeBuffer() {} },
  }
  initPipelineRegistry(device)

  const ctrl = { spanGlow: null, spanFog: null }
  const passes = createLazyPasses({
    deps: {
      gpu: { device, sceneFormat: 'rgba16float' },
      phone: false,
      query: new URLSearchParams(),
      world: {},
      canvas: { width: 1280, height: 720 },
      hasCompute: true,
      budgetTier: 'desktop',
      giParam: null,
      restirParam: null,
      stageWorkbench: false,
      initMax: [1280, 720],
      renderMax: [1280, 720],
      getActiveTier: () => 'high',
      getActiveFeatures: () => ({ fastShade: false, gi: true }),
      getScale: () => 1,
      getActiveSpec: () => qualityProfileFor('high', qualityFeaturesOf('high'), { phone: false, hasCompute: true }),
      getLost: () => false,
    },
    march: { setExternalPasses() {}, localLights: { clustered: false, initClustered: async () => {} } },
    ctrl: () => ctrl,
    destroyed: () => false,
    wanted: environmentLimits(new URLSearchParams(), false, true, false),
    wires: true,
    taaPrepared: false,
    isWebKitUa: false,
    dynShadowOptions: undefined,
    giOptions: () => ({}),
    restirOptions: () => ({}),
    currentHalfSize: () => [640, 360],
    resetTaa: () => {},
    resetGi: () => {},
    resetRestir: () => {},
  })

  // Behind the loader: warmSpanOverlays compiles both spanGlow and spanFog before dismissal.
  await warmSpanOverlays({
    bayOn: true,
    stageWorkbench: false,
    podiumActive: false,
    hasCompute: true,
    phone: false,
    tier: 'high',
    shaderWarmEnabled: true,
    ensureSpanGlow: passes.ensureSpanGlow,
    ensureSpanFog: passes.ensureSpanFog,
  })
  assert.ok(ctrl.spanGlow, 'spanGlow installed before loader dismiss')
  assert.ok(ctrl.spanFog, 'spanFog installed before loader dismiss')
  assert.ok(compiled.includes('span-glow') && compiled.includes('span-glow-vel'), `span-glow pipelines compiled: ${compiled.join(', ')}`)
  assert.ok(compiled.includes('span-fog-noise') && compiled.includes('span-fog') && compiled.includes('span-fog-lay'), `span-fog pipelines compiled: ${compiled.join(', ')}`)

  markLoaderDismissed(device)
  // Simulate dusk/night crossing `march.lights > 0.02` and Gate fog crossing `bankAmount > 0` during play.
  await Promise.all([passes.ensureSpanGlow(), passes.ensureSpanFog()])
  const snap = getPipelineRegistrySnapshot(device)
  assert.equal(snap.playCompilesStarted, 0, `expected 0 post-dismiss play compiles, got ${snap.playCompilesStarted} (${snap.playCompileLabels.join(', ')})`)
  assert.equal(snap.latePipelineCompiles, 0, `expected 0 late compiles, got ${snap.latePipelineCompiles} (${snap.lateCompiles.map((c) => c.label).join(', ')})`)

  ctrl.spanGlow.destroy()
  ctrl.spanFog.destroy()
})

test('warmSpanOverlays and ensureSpanFog respect tier, phone, podium, workbench, bay, and shader_warm gates (#2646)', async () => {

  // Desktop min tier: warms spanGlow, skips spanFog until upgraded to med+.
  const minRig = rig({ tier: 'min', phone: false, hasCompute: true })
  const minWarm = warmSpanOverlays({
    bayOn: true,
    stageWorkbench: false,
    podiumActive: false,
    hasCompute: true,
    phone: false,
    tier: 'min',
    shaderWarmEnabled: true,
    ensureSpanGlow: minRig.passes.ensureSpanGlow,
    ensureSpanFog: minRig.passes.ensureSpanFog,
  })
  await turn()
  assert.deepEqual(minRig.made.map((m) => m.kind), ['spanGlow'])
  await minRig.of('spanGlow')[0].resolve()
  await minWarm
  assert.ok(minRig.ctrl.spanGlow)
  assert.equal(minRig.ctrl.spanFog, null)
  // Direct call to ensureSpanFog while still on min also stays skipped.
  await minRig.passes.ensureSpanFog()
  assert.equal(minRig.of('spanFog').length, 0)
  // Upgrading tier to med enables ensureSpanFog and tracks it in pendingOpenings().
  minRig.state.tier = 'med'
  const fogUp = minRig.passes.ensureSpanFog()
  await turn()
  assert.equal(minRig.of('spanFog').length, 1)
  assert.equal(minRig.passes.pendingOpenings().length, 1, 'spanFog settles on live tier upgrade')
  await minRig.of('spanFog')[0].resolve()
  await fogUp
  assert.ok(minRig.ctrl.spanFog)

  // Phone: warms spanGlow (lit bridge works on phones), skips spanFog.
  const phoneRig = rig({ tier: 'med', phone: true, hasCompute: true })
  const phoneWarm = warmSpanOverlays({
    bayOn: true,
    stageWorkbench: false,
    podiumActive: false,
    hasCompute: true,
    phone: true,
    tier: 'med',
    shaderWarmEnabled: true,
    ensureSpanGlow: phoneRig.passes.ensureSpanGlow,
    ensureSpanFog: phoneRig.passes.ensureSpanFog,
  })
  await turn()
  assert.deepEqual(phoneRig.made.map((m) => m.kind), ['spanGlow'])
  await phoneRig.of('spanGlow')[0].resolve()
  await phoneWarm

  // Non-Bay, podium, workbench, or ?shader_warm=0: warms neither pass.
  for (const overrides of [
    { bayOn: false },
    { podiumActive: true },
    { stageWorkbench: true },
    { shaderWarmEnabled: false },
  ]) {
    const skipped = rig({ tier: 'high', phone: false, hasCompute: true })
    await warmSpanOverlays({
      bayOn: true,
      stageWorkbench: false,
      podiumActive: false,
      hasCompute: true,
      phone: false,
      tier: 'high',
      shaderWarmEnabled: true,
      ensureSpanGlow: skipped.passes.ensureSpanGlow,
      ensureSpanFog: skipped.passes.ensureSpanFog,
      ...overrides,
    })
    assert.deepEqual(skipped.made, [], `expected 0 builds for ${JSON.stringify(overrides)}`)
  }
})
