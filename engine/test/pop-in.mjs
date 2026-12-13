// Automated anti-pop-in regression checks covering car awake/sleeping state parity, building streaming holes,
// voxel LOD / far-model dithered handovers, and street overlay distance fades (no browser or GPU needed).
//
//   node engine/test/pop-in.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SIDE, World } from '../page/world.ts'
import { setStreetMesh, STREET_MESH_CONSTRAINED_DIST, STREET_MESH_DIST, STREET_MESH_HYSTERESIS, streetMeshWanted } from '../page/street-mesh.ts'
import { readSource } from './lib/page-source.mjs'

const read = (rel) => readSource(new URL(rel, import.meta.url), 'utf8')

test('sleeping mesh cars default on for all devices (160 m unconstrained, 100 m constrained iOS/iPadOS/mobile) with hysteresis', () => {
  const mainSrc = read('../../games/voxels-world/places/sf/main.ts')
  assert.match(
    mainSrc,
    /initialStreetMeshOn:\s*query\.get\('streetMesh'\)\s*!==\s*'0'/,
    'streetMesh defaults on for all devices (including constrained iOS/iPadOS/mobile) so sleeping hero cars match awake hero cars',
  )
  assert.match(
    mainSrc,
    /HERO_GLASS_MAX\s*=\s*Math\.max\(0,\s*Number\(query\.get\('heroGlassMax'\)\s*\?\?\s*\(phone \? 3 : 6\)\)/,
    'HERO_GLASS_MAX caps see-through glass target copies to 3 on constrained devices and 6 on desktop',
  )
  assert.ok(STREET_MESH_DIST >= 1600, `STREET_MESH_DIST (${STREET_MESH_DIST}) should cover at least 160 m on unconstrained desktop`)
  assert.ok(STREET_MESH_CONSTRAINED_DIST >= 1000, `STREET_MESH_CONSTRAINED_DIST (${STREET_MESH_CONSTRAINED_DIST}) should cover at least 100 m on constrained iOS/iPadOS/mobile`)
  assert.ok(STREET_MESH_HYSTERESIS > 1, 'STREET_MESH_HYSTERESIS prevents mesh<->voxel boundary flicker')
  setStreetMesh(true)
  try {
    for (const max of [STREET_MESH_DIST, STREET_MESH_CONSTRAINED_DIST]) {
      assert.equal(streetMeshWanted(true, max - 1, max, false), true)
      assert.equal(streetMeshWanted(true, max + 1, max, false), false)
      assert.equal(
        streetMeshWanted(true, Math.floor(max * 1.1), max, true),
        true,
        'an already-drawn sleeping mesh car stays a mesh through the hysteresis margin',
      )
      assert.equal(
        streetMeshWanted(true, Math.ceil(max * STREET_MESH_HYSTERESIS) + 1, max, true),
        false,
      )
    }
  } finally {
    setStreetMesh(false)
  }
})

test('non-mesh sleeping cars carve wheel wells on their finest exterior LOD on all devices and always feed 3D wheels', () => {
  const streetSrc = read('../../kits/open-world/street/models-render.ts')
  const streetfacesSrc = read('../page/streetfaces.ts')
  const livingWiringSrc = read('../../games/voxels-world/places/sf/main/living-wiring.ts')
  assert.match(streetSrc, /carveSleeping\s*=\s*!m\.heroMesh\s*&&\s*ext\.length > 0/, 'street.ts carves finest sleeping non-mesh LOD on all devices')
  assert.match(streetSrc, /carvedProfiles\.set\(e.data.key, e.data.wheelProfile\)/, 'retain the carved profile')
  assert.match(read('../../kits/open-world/street/traffic-wake.ts'), /got\.wheelProfile && carvedProfiles\.has\(/, 'waking a car respects the carved profile')
  assert.match(streetSrc, /meshMaxDist\s*=\s*DEVICE === 'phone' \? STREET_MESH_CONSTRAINED_DIST : STREET_MESH_DIST/, 'street.ts uses 100 m constrained / 160 m unconstrained mesh reach')
  assert.match(streetfacesSrc, /if\s*\(data\.carve\)/, 'streetfaces.ts supports wheel-well carving during face meshing')
  assert.match(livingWiringSrc, /for\s*\(const w of streetLife \? streetLife\.meshWheels\(\) : \[\]\)/, 'living-wiring.ts feeds streetLife.meshWheels() even when no hero mesh cars are active')
})

test('finer-level lacking columns stay MISSING (never hiding coarser buildings behind empty water) and wake immediately on tile arrival', () => {
  globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, UNIFORM: 64 }
  const workers = []
  const sent = []
  const PrevWorker = globalThis.Worker
  globalThis.Worker = class {
    constructor() {
      workers.push(this)
    }
    postMessage(m) {
      if ('sx' in m) sent.push({ wk: this, a: m })
    }
    terminate() {}
  }
  try {
    const device = { createBuffer: () => ({ size: 0, usage: 0, destroy() {} }), queue: { writeBuffer() {}, submit() {} } }
    const world = new World(device, { grid: [4, 4, 4], levels: 2, poolWords: 1 << 16, workers: 32, merge: () => ({ words: new Int32Array(0), box: [0, 0, 0, 0, 0, 0] }) })
    world.update([32, 32, 32])
    const found = sent.find(({ a }) => a.level === 0)
    assert.ok(found, 'L0 column was requested')
    const { wk: w, a: l0Ask } = found
    const count = l0Ask.y1 - l0Ask.y0 + 1
    // Reply lacking on the finer box (level 0): sectors must NOT become READY (state 3), preserving coarser fallback.
    w.onmessage({
      data: {
        id: l0Ask.id,
        level: l0Ask.level,
        sx: l0Ask.sx,
        sz: l0Ask.sz,
        y0: l0Ask.y0,
        sizes: new Uint32Array(count),
        words: new Uint32Array(0),
        ms: 1,
        refused: 0,
        lacking: true,
      },
    })
    world.flush()
    assert.equal(world.stats.lacking, 1, 'lacking counter recorded the missing tile')
    const lvl0 = world.levels[0]
    for (let sy = l0Ask.y0; sy <= l0Ask.y1; sy++) {
      const slot = lvl0.slot(l0Ask.sx, sy, l0Ask.sz)
      assert.equal(lvl0.state[slot], 0, 'lacking L0 slot stays MISSING so level.whole never exposes an empty-water hole')
    }
    // While held off, update() does not hot-loop the lacking column.
    const asksBefore = sent.length
    world.update([32, 32, 32])
    const reaskedWhileHeld = sent.slice(asksBefore).some(({ a }) => a.level === 0 && a.sx === l0Ask.sx && a.sz === l0Ask.sz)
    assert.equal(reaskedWhileHeld, false, 'lacking column stays held off until its tile arrives or backoff expires')

    // Tile arrives overlapping that column: wakeLacking immediately clears backoff and re-asks on next update().
    const colX = l0Ask.sx * SIDE
    const colZ = l0Ask.sz * SIDE
    world.wakeLacking(colX, colZ, colX + 2500, colZ + 2500)
    const asksBeforeWake = sent.length
    world.update([32, 32, 32])
    const reaskedOnArrival = sent.slice(asksBeforeWake).some(({ a }) => a.level === 0 && a.sx === l0Ask.sx && a.sz === l0Ask.sz)
    assert.equal(reaskedOnArrival, true, 'wakeLacking immediately re-dispatches the column when its Bay tile arrives')
  } finally {
    for (const wk of workers) wk.terminate()
    globalThis.Worker = PrevWorker
  }
})

test('frustum priority, velocity lead, and off-thread askOnAnswer stay active after boot for building streaming', () => {
  const bootSrc = read('../../games/voxels-world/places/sf/main/boot.ts')
  const frameLoopSrc = read('../../games/voxels-world/places/sf/main/frame-loop.ts')
  assert.match(bootSrc, /w\.leadAsks\s*=\s*query\.get\('nearlead'\)\s*!==\s*'0'/, 'near velocity lead defaults on')
  assert.match(bootSrc, /askNowDefault\s*=\s*query\.has\('asknow'\)\s*\?\s*query\.get\('asknow'\)\s*===\s*'1'\s*:\s*tidyOnMakers/, 'askOnAnswer stays on when tidy runs off-thread')
  assert.match(bootSrc, /setTileArrived\(\(_lvl, x0, z0, size\) => w\.wakeLacking\(/, 'bay tile arrivals wake lacking columns immediately')
  assert.match(
    frameLoopSrc,
    /const frustumScratch:\s*\{[\s\S]*?\}\s*=\s*\{[\s\S]*?\}/,
    'frame-loop.ts pre-allocates frustumScratch to avoid per-frame allocations',
  )
  assert.match(
    frameLoopSrc,
    /frustumScratch\.eye\s*=\s*worldEye;[\s\S]*?world\.setFrustum\(frustumScratch,\s*!seen\.near\)/,
    'camera frustum prioritization stays active after seen.near with only=false',
  )
})

test('voxel-to-far handovers, far bands, signs, and distant people use screen-space dithered transitions without near-box window speckling', () => {
  const marchSrc = read('../page/march.ts')
  const traceSrc = read('../page/march-trace.ts')
  const farSrc = read('../page/far.ts')
  const signsSrc = read('../page/storefront-signs.ts')
  const peopleSrc = read('../page/people.ts')
  assert.match(marchSrc, /fn ditherReach\(reach: f32, px: vec2f\) -> f32/, 'march.ts exports shared ditherReach in HANDOVER')
  assert.match(traceSrc, /ditherOn = \(g\.flags & \(64u \| 256u\)\) == 0u;/, 'march-trace.ts gates handover dithering off on PICK/PLAIN rays')
  assert.match(traceSrc, /ditherReach\(baseReach, visPx\)/, 'march-trace.ts uses shared ditherReach for far handover')
  assert.match(farSrc, /ditherReach\(baseReach, in\.pos\.xy\)/, 'far.ts uses matching ditherReach for far handover')
  assert.match(farSrc, /b\.born > 0\.0 && v\.light\.w > 0\.0/, 'far.ts dissolves newly streamed bands in smoothly')
  assert.match(signsSrc, /let distFade = select\(1\.0, 1\.0 - smoothstep\(in\.fade\.y - 220\.0, in\.fade\.y, in\.fade\.z\), in\.fade\.y > 0\.0\)/, 'storefront-signs.ts dissolves signs before outer cull')
  assert.match(peopleSrc, /let distFade = 1\.0 - smoothstep\(1180\.0, 1400\.0, far\)/, 'people.ts dissolves distant pedestrians before REACH=1400 cutoff')
})
