// Unit regression test for live per-frame Halton ndcJitter hand-off in `frame-scene.ts`:
//   - When TAA is active, `farModel.draw` receives this frame's `ndcJitter` matching `out.jitter` and advancing across
//     Halton phases, while `waterRef.draw` stays unjittered (4 args: encoder, to, v, airSeconds).
//   - When TAA is off, `farModel.draw` receives `[0, 0]` and `null` velocity.
//
// Run with: node --test games/voxels-world/test/unit/far-jitter-handoff.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'

globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
  INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

const { SHADOWS } = await import('../../../../engine/page/march/config.ts')
const { createSceneRenderer } = await import('../../places/sf/main/frame-scene.ts')

const makeMockEncoder = () => ({
  beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
  beginRenderPass: () => ({ setPipeline() {}, setBindGroup() {}, setViewport() {}, setScissorRect() {}, draw() {}, end() {} }),
  copyBufferToBuffer() {},
  copyTextureToTexture() {},
})

test('frame-scene.ts forwards current-frame ndcJitter to farModel.draw and keeps water unjittered', () => {
  const farCalls = []
  const waterCalls = []
  let taaOn = true
  const fakeVel = { kind: 'vel' }
  const renderer = createSceneRenderer({
    query: new URLSearchParams(''),
    gpu: { sceneFormat: 'rgba16float' },
    canvas: { width: 1280 },
    world: { levels: [{ grid: [16, 16, 16] }] },
    march: {
      sun: { s: [0, 1, 0] },
      day: 1,
      rain: 0,
      cloud: 0,
      fog: 0,
      under: false,
      air: { clouds: 0, haze: 1 },
      tubeLights: { darkBackdrop: 0 },
      localLights: { clustered: null, clusterCount: 0 },
      giRan: false,
      legacyGiRan: false,
      gtaoRan: false,
      restirRan: false,
      velocityView: fakeVel,
      draw() {},
    },
    farModel: {
      draw(_enc, _to, _v, vel, ndcJitter) {
        farCalls.push({ vel, ndcJitter: ndcJitter ? [ndcJitter[0], ndcJitter[1]] : null })
      },
      depth: {},
      portalMask: null,
    },
    pose: { x: 0, y: 20, z: 0 },
    shown: { rawSun: [0, 1, 0], direct: 1, low: 0 },
    seen: { first: 1 },
    off: new Set(),
    started: 0,
    phone: false,
    eagerAll: false,
    spaceY: 5000,
    clock: null,
    overlayPasses: { passes: 0, merged: 0, mask: 0 },
    folkSeen: new Map(),
    carplay: { unit: null },
    shedding: () => false,
    updateLocalLights: () => {},
    ensurePlanet: () => {},
    ensureFroxelFog: () => {},
    ensureVolCloudsSize: () => {},
    resetTaa: () => {},
    getPendingShaderProbe: () => null,
    clearPendingShaderProbe: () => {},
    getLost: () => false,
    getActiveFeatures: () => ({ shadows: true, mirrors: false, volumetrics: false, gi: false, fastShade: false }),
    getActiveSpec: () => ({ gi: false, restir: false, contactShadows: false, windField: false, groundTrails: 'off', brickSurface: 'off', gpuFluids: 'off' }),
    getBudgetTier: () => 'high',
    getUpscaleMode: () => (taaOn ? 'tsr' : 'off'),
    getTaaEnabled: () => taaOn,
    getTaaPass: () => (taaOn ? { setFrameReactive() {} } : null),
    getClusterLightsEnabled: () => false,
    getDynShadowsEnabled: () => false,
    getDynShadows: () => null,
    getSkyLutEnabled: () => false,
    getSkyLut: () => null,
    getVolCloudsEnabled: () => false,
    getVolClouds: () => null,
    getVolCloudsMax: () => [0, 0],
    getFroxelFogEnabled: () => false,
    getFroxelFog: () => null,
    getGiOverride: () => null,
    getGiPass: () => null,
    getRestirOverride: () => false,
    getRestirPass: () => null,
    getCatenaryWires: () => null,
    getCatenaryEnabled: () => false,
    getCatenaryShadowsEnabled: () => false,
    getLampPhaseOverride: () => null,
    getFlames: () => new Float32Array(0),
    getPlanet: () => null,
    getSkyEggs: () => null,
    getMarine: () => null,
    getWater: () => ({ draw(...args) { waterCalls.push(args.length) } }),
    getRubble: () => null,
    getGrass: () => null,
    getFolk: () => null,
    getFalling: () => null,
    getShaderProbeGpu: () => null,
    getPortalDraw: () => null,
    getPillars: () => null,
    getPlayHooks: () => null,
  })
  const view = { eye: [0, 20, 0], forward: [0, 0, -1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.7 }
  const step = (now) => renderer.renderScenePass({
    encoder: makeMockEncoder(),
    to: { size: [640, 360], allocSize: [640, 360], color: {}, depth: {} },
    v: view,
    flags: SHADOWS,
    dt: 1 / 60,
    now,
    worldRate: 1,
    podiumActive: false,
    cameraCut: false,
    timed: false,
    timedPhase: 0,
    timedBase: false,
    timedPace: false,
  })

  const out0 = step(16)
  const j0 = [out0.jitter[0], out0.jitter[1]]
  renderer.taaNeedsReset = false
  renderer.taaWasActive = true
  const out1 = step(32)
  const j1 = [out1.jitter[0], out1.jitter[1]]
  assert.equal(farCalls.length, 2)
  assert.equal(farCalls[0].vel, fakeVel)
  assert.ok(farCalls[0].ndcJitter !== null, 'farModel.draw must receive ndcJitter when TAA is active')
  assert.ok(farCalls[0].ndcJitter[0] !== 0 || farCalls[0].ndcJitter[1] !== 0, 'frame 0 farModel ndcJitter must be non-zero')
  assert.ok(Math.abs(farCalls[0].ndcJitter[0] - (2 * j0[0]) / 640) < 1e-12)
  assert.ok(Math.abs(farCalls[0].ndcJitter[1] - -(2 * j0[1]) / 360) < 1e-12)
  assert.ok(Math.abs(farCalls[1].ndcJitter[0] - (2 * j1[0]) / 640) < 1e-12)
  assert.ok(Math.abs(farCalls[1].ndcJitter[1] - -(2 * j1[1]) / 360) < 1e-12)
  assert.notDeepEqual(farCalls[0].ndcJitter, farCalls[1].ndcJitter, 'farModel ndcJitter must advance across Halton phases')
  assert.deepEqual(waterCalls, [4, 4], 'waterRef.draw must stay unjittered (4 args: encoder, to, v, airSeconds)')

  taaOn = false
  step(48)
  assert.deepEqual(farCalls[2].ndcJitter, [0, 0], 'farModel ndcJitter must zero out when TAA is disabled')
  assert.equal(farCalls[2].vel, null)
})
