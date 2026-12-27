// A refresh of the grass costs a few rows a frame, not the whole patch on one (page/grass.ts, #958). A crash resets
// the world and asks the grass to re-sample its 128 by 128 patch: 16,384 calls of `sampleGround` on that one frame,
// 8 to 11 ms on the page's thread in every night chase. Nothing here is timed: texels sampled a frame, for a fixed
// refresh, and what the patch is once it is done.
//
//   node test/grass-refresh.mjs
import { PATCH_TEXELS, REBUILD_ROWS, createGrass } from '../page/grass.ts'
import { MOST_TOUCHED, touchGrass, grassGroundArrived } from '../page/grass-touched.ts'

// Object.assign, not `globalThis.X = …`: an assignment in a checked script would retype the page's WebGPU globals.
const any = new Proxy({}, { get: () => 1 })
Object.assign(globalThis, { GPUBufferUsage: any, GPUTextureUsage: any, GPUShaderStage: any })
const stub = () => new Proxy(function () {}, { get: (_, k) => (k === 'then' ? undefined : stub()), apply: () => stub() })
const writes = { height: 0, mask: 0 }
const device = new Proxy({}, {
  get: (_, k) => {
    if (k === 'queue') return { writeBuffer() {}, writeTexture: (dst) => { writes[dst.texture.label === 'grass-height-patch' ? 'height' : 'mask']++ } }
    if (k === 'createTexture') return (d) => ({ label: d.label, createView: stub, destroy() {} })
    if (k === 'createRenderPipelineAsync') return async () => stub()
    if (k === 'createShaderModule') return () => ({ getCompilationInfo: async () => ({ messages: [] }) })
    return () => stub()
  },
})

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const ALL = PATCH_TEXELS * PATCH_TEXELS

// A lawn everywhere, then (after the crash) a road over the middle of it. `calls` counts the texels a frame asks about.
let calls = 0, road = false
const ground = (x, z) => {
  calls++
  const onRoad = road && Math.abs(x - 3200) < 120 && Math.abs(z - 3200) < 120
  return { y: 100 + (onRoad ? 3 : 0), kind: onRoad ? 6 : 3 }
}
const frames = (grass, eye, n, options) => {
  const per = []
  for (let i = 0; i < n; i++) { calls = 0; grass.update(eye, ground, { dt: 1 / 60, ...(i === 0 ? options : {}) }); per.push(calls) }
  return per
}

const grass = await createGrass(device, 'rgba8unorm')
const eye = [3200, 200, 3200]
const first = frames(grass, eye, 1)
check(first[0] === ALL && grass.stats.grassTexels === ALL, `the first fill is whole before anything is drawn (${first[0]} texels, ${grass.stats.grassTexels} grass)`)
check(frames(grass, eye, 3).every((n) => n === 0), 'standing still samples nothing')

// Coarse land cover showed a lawn. A detailed tile reveals a street
// while the camera is stationary. The patch should react without a reset.
road = true
grassGroundArrived(0, 0, 2500)
check(frames(grass, eye, 2).every(n => n === 0), 'a remote street never re-samples the patch')
grass.scorch([3000, 100, 3200], 24, 1)
const fires = grass.stats.scorchedTexels
grassGroundArrived(2500, 2500, 2500)
const loaded = frames(grass, eye, 10)
check(grass.stats.grassTexels === ALL - 48 ** 2 && Math.max(...loaded) <= REBUILD_ROWS * PATCH_TEXELS,
  'a new fine street clears the old lawn within the row budget')
check(fires > 0 && grass.stats.scorchedTexels === fires, 'fine ground keeps scorch marks on the adjoining lawn')
road = false
frames(grass, eye, 12, { forceRefresh: true })

// The crash: the world is reset and the patch refreshed, with a road now where the lawn was.
road = true
const refresh = frames(grass, eye, 12, { forceRefresh: true })
check(Math.max(...refresh) <= REBUILD_ROWS * PATCH_TEXELS, `a refresh asks about at most ${REBUILD_ROWS * PATCH_TEXELS} texels a frame (the most was ${Math.max(...refresh)}; it was ${ALL} on one frame)`)
check(refresh.reduce((a, b) => a + b, 0) === ALL, `and about every texel once in all (${refresh.reduce((a, b) => a + b, 0)} of ${ALL})`)
check(refresh.findIndex((n) => n === 0) === ALL / (REBUILD_ROWS * PATCH_TEXELS), `in ${ALL / (REBUILD_ROWS * PATCH_TEXELS)} frames (${refresh.join(', ')})`)
const roadTexels = Math.round(((240 / 5) ** 2))
check(Math.abs(grass.stats.grassTexels - (ALL - roadTexels)) <= 100, `the patch then shows the road's no-grass where it is (${ALL - grass.stats.grassTexels} texels without grass; the road covers about ${roadTexels})`)
check(frames(grass, eye, 3).every((n) => n === 0), 'and a finished refresh samples nothing')

// A fire laid while a refresh is under way is still there when it is done; one laid before it began is gone (a reset).
grass.scorch([3200, 100, 3200], 40, 1)
check(grass.stats.scorchedTexels > 0, `a fire scorches texels (${grass.stats.scorchedTexels})`)
calls = 0
grass.update(eye, ground, { dt: 1 / 60, forceRefresh: true })
check(grass.stats.scorchedTexels === 0, 'a refresh clears the old fire at once')
grass.scorch([3200, 100, 3200], 40, 1)
const lit = grass.stats.scorchedTexels
frames(grass, eye, 10)
check(lit > 0 && grass.stats.scorchedTexels === lit, `a fire laid during a refresh survives its later rows (${grass.stats.scorchedTexels} of ${lit} texels)`)

// A shopfront or a room laid beside the road (#1443): only the grass under it can have changed. It used to refresh the whole
// patch, and driving down Clay with the fronts on it hardly stopped; and it put out every fire within 32 m.
const state = { grassNeedsRefresh: false, grassTouched: [] }
const shop = [3330, 90, 3330, 3392, 130, 3365]
let laid = false
const withShop = (x, z) => { const g = ground(x, z); return laid && x >= shop[0] && x < shop[3] && z >= shop[2] && z < shop[5] ? { ...g, kind: 0 } : g }
frames(grass, eye, 10, { forceRefresh: true })
grass.scorch([3200, 100, 3200], 40, 1)
const before = grass.stats.grassTexels, alight = grass.stats.scorchedTexels
laid = true
touchGrass(state, shop)
calls = 0
grass.update(eye, withShop, { dt: 1 / 60, forceRefresh: state.grassNeedsRefresh, touched: state.grassTouched })
const asked = calls, under = (62 / 5) * (35 / 5)
check(asked > 0 && asked <= 200, `a shopfront laid asks about the texels over it alone (${asked}; a whole refresh is ${ALL})`)
check(Math.abs(before - grass.stats.grassTexels - under) <= 15, `and the grass under it is gone (${before - grass.stats.grassTexels} texels; it covers about ${Math.round(under)})`)
check(alight > 0 && grass.stats.scorchedTexels === alight, `and a fire further along the street stays (${grass.stats.scorchedTexels} of ${alight} texels)`)
check(frames(grass, eye, 3).every((n) => n === 0), 'and nothing is asked after it')
for (let i = 0; i <= MOST_TOUCHED; i++) touchGrass(state, shop)
check(state.grassNeedsRefresh && state.grassTouched.length === 0, 'with no grass drawn the list does not grow: past its limit it is one whole refresh')

// A jump over the whole patch (a teleport): no frame asks about more than the budget, the old place's grass is gone at once, and the new place fills in.
const far = [3200 + 5000, 200, 3200]
const jumped = frames(grass, far, 12)
check(Math.max(...jumped) <= REBUILD_ROWS * PATCH_TEXELS, `a jump over the patch asks about at most ${REBUILD_ROWS * PATCH_TEXELS} texels a frame (the most was ${Math.max(...jumped)})`)
check(grass.stats.grassTexels === ALL, `and the new place is all grass once it is done (${grass.stats.grassTexels})`)
check(frames(grass, far, 1)[0] === 0, 'and then nothing is asked')

// A shorter jump (an unstick: 20 m, 40 texels): the strips that come in are not all asked for on the frame either.
const near = [far[0] + 200, 200, far[2]]
const hopped = frames(grass, near, 12)
check(Math.max(...hopped) <= REBUILD_ROWS * PATCH_TEXELS, `a 20 m hop asks about at most ${REBUILD_ROWS * PATCH_TEXELS} texels a frame (the most was ${Math.max(...hopped)}; it was ${40 * PATCH_TEXELS} on one frame)`)
check(grass.stats.grassTexels === ALL, `and the patch is all grass again after it (${grass.stats.grassTexels})`)

// Driving: a car at 160 km/h moves 0.74 m a frame, 1.5 texels: a strip a frame, not a refresh.
let driven = 0, worst = 0
for (let i = 0; i < 120; i++) { calls = 0; grass.update([near[0] + i * 7.4, 200, near[2]], ground, { dt: 1 / 60 }); driven += calls; worst = Math.max(worst, calls) }
check(worst <= 3 * PATCH_TEXELS, `driving at 160 km/h samples a strip a frame (${worst} texels at most)`)

if (failures.length) { console.log(`\n${failures.length} failed`); process.exit(1) }
console.log('\ngrass-refresh: all ok')
