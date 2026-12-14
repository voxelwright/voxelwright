// Automated anti-pop-in regression checks covering car awake/sleeping state parity, building streaming holes,
// voxel LOD / far-model dithered handovers, and street overlay distance fades (no browser or GPU needed).
//
//   node engine/test/pop-in.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SIDE, World } from '../page/world.ts'
import { rows } from '../page/edits.ts'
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
  assert.match(bootSrc, /const tidyOnMakers\s*=\s*query\.get\('tidyhere'\)\s*!==\s*'1'/, 'tidyOnMakers defaults on unless ?tidyhere=1')
  assert.match(bootSrc, /const askNowDefault\s*=\s*query\.has\('asknow'\)\s*\?\s*query\.get\('asknow'\)\s*===\s*'1'\s*:\s*true/, 'askOnAnswer defaults on independently of tidyOnMakers (#1617)')
  assert.match(bootSrc, /w\.tidyOnMakers\s*=\s*tidyOnMakers/, 'boot wires tidyOnMakers onto World')
  assert.match(bootSrc, /w\.askOnAnswer\s*=\s*askNowDefault/, 'boot wires askNowDefault onto World')
  assert.match(frameLoopSrc, /world\.askOnAnswer\s*=\s*askNowDefault/, 'frame-loop restores askNowDefault after boot')
  assert.match(bootSrc, /setTileArrived\(\(_lvl, x0, z0, size\) => w\.wakeLacking\(/, 'bay tile arrivals wake lacking columns immediately')
  assert.match(
    read('../../games/voxels-world/places/sf/main/frame-scratch.ts'),
    /const frustumScratch:\s*\{[\s\S]*?\}\s*=\s*\{[\s\S]*?\}/,
    'frame-scratch.ts pre-allocates frustumScratch to avoid per-frame allocations',
  )
  assert.match(
    frameLoopSrc,
    /frustumScratch\.eye\s*=\s*worldEye;[\s\S]*?world\.setFrustum\(frustumScratch,\s*!seen\.near\s*&&\s*!fullBootFrustum\)/,
    'camera frustum prioritization stays active during boot and after seen.near with only=false',
  )
  assert.match(
    frameLoopSrc,
    /seen\.near\s*=\s*performance\.now\(\)[\s\S]*?world\.setFrustum\(frustumScratch,\s*false\)/,
    'seen.near completion keeps frustum prioritization active with only=false',
  )
})

test('World refill behavior across all tidyhere/asknow combinations, off-thread tidy, and worker retirement (#1675)', () => {
  globalThis.GPUBufferUsage ??= { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, UNIFORM: 64 }
  const PrevWorker = globalThis.Worker
  const makeDevice = () => ({ createBuffer: () => ({ size: 0, usage: 0, destroy() {} }), queue: { writeBuffer() {}, submit() {} } })

  const combos = [
    { qs: '', wantTidyOnMakers: true, wantAskOnAnswer: true },
    { qs: 'tidyhere=0&asknow=1', wantTidyOnMakers: true, wantAskOnAnswer: true },
    { qs: 'tidyhere=1', wantTidyOnMakers: false, wantAskOnAnswer: true },
    { qs: 'tidyhere=1&asknow=1', wantTidyOnMakers: false, wantAskOnAnswer: true },
    { qs: 'tidyhere=0&asknow=0', wantTidyOnMakers: true, wantAskOnAnswer: false },
    { qs: 'tidyhere=1&asknow=0', wantTidyOnMakers: false, wantAskOnAnswer: false },
  ]

  for (const { qs, wantTidyOnMakers, wantAskOnAnswer } of combos) {
    const query = new URLSearchParams(qs)
    const tidyOnMakers = query.get('tidyhere') !== '1'
    const askOnAnswer = query.has('asknow') ? query.get('asknow') === '1' : true
    assert.equal(tidyOnMakers, wantTidyOnMakers, `${qs || '(default)'}: tidyOnMakers`)
    assert.equal(askOnAnswer, wantAskOnAnswer, `${qs || '(default)'}: askOnAnswer`)

    const workers = []
    globalThis.Worker = class {
      onmessage = null
      onerror = null
      sent = []
      terminated = false
      constructor() { workers.push(this) }
      postMessage(m) {
        if (m?.tiles) { m.tiles.close?.(); return }
        this.sent.push(m)
      }
      terminate() { this.terminated = true }
    }

    let world = null
    try {
      let syncMerges = 0
      world = new World(makeDevice(), {
        grid: [8, 4, 8],
        levels: 1,
        poolWords: 128 * 1024,
        workers: 1,
        merge: () => {
          syncMerges++
          return { words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }
        },
      })
      world.tidyOnMakers = tidyOnMakers
      world.askOnAnswer = askOnAnswer

      // Seed 5 overlapping row edits covering multiple columns near the origin so shouldTidy(reach) triggers
      // both on initial update() and on any subsequent refill column.
      for (let i = 0; i < 5; i++) {
        world.edit(rows([0, 96, 0, 0, 8 + i], [0, 0, 0, 96, 1, 96]))
      }
      world.update([0, 0, 0])

      const w0 = workers[0]
      const colAsks = () => w0.sent.filter((m) => typeof m.level === 'number')
      const tidyAsks = () => w0.sent.filter((m) => m.kind === 'tidy')

      assert.ok(colAsks().length >= 1, `${qs || '(default)'}: initial update dispatches column ask`)
      if (tidyOnMakers) {
        assert.equal(syncMerges, 0, `${qs || '(default)'}: tidyOnMakers=true never runs sync merge on main thread`)
        assert.ok(tidyAsks().length >= 1, `${qs || '(default)'}: tidyOnMakers=true dispatches off-thread tidy work`)
      } else {
        assert.ok(syncMerges >= 1, `${qs || '(default)'}: tidyhere=1 runs sync merge during update()`)
        assert.equal(tidyAsks().length, 0, `${qs || '(default)'}: tidyhere=1 sends no off-thread tidy messages`)
      }

      const firstAsk = colAsks()[0]
      const asksBeforeAnswer = colAsks().length
      const syncMergesBeforeAnswer = syncMerges
      w0.onmessage({
        data: {
          id: firstAsk.id,
          level: firstAsk.level,
          sx: firstAsk.sx,
          sz: firstAsk.sz,
          y0: firstAsk.y0,
          sizes: new Uint32Array(firstAsk.y1 - firstAsk.y0 + 1),
          words: new Uint32Array(0),
          ms: 1,
          refused: 0,
        },
      })

      if (askOnAnswer) {
        assert.ok(
          colAsks().length > asksBeforeAnswer,
          `${qs || '(default)'}: askOnAnswer=true refills worker immediately on answer`,
        )
        assert.equal(
          syncMerges,
          syncMergesBeforeAnswer,
          `${qs || '(default)'}: onmessage askOnAnswer refill never runs sync main-thread merge even when tidyhere=1`,
        )
      } else {
        assert.equal(
          colAsks().length,
          asksBeforeAnswer,
          `${qs || '(default)'}: asknow=0 defers next column ask until update()`,
        )
        world.update([0, 0, 0])
        assert.ok(
          colAsks().length > asksBeforeAnswer,
          `${qs || '(default)'}: asknow=0 dispatches next column on subsequent update()`,
        )
      }
    } finally {
      world?.destroy()
      for (const wk of workers) wk.terminate()
      globalThis.Worker = PrevWorker
    }
  }

  // Worker retirement: an over-budget worker stops receiving askOnAnswer refills while draining and retires cleanly.
  const workers = []
  globalThis.Worker = class {
    onmessage = null
    onerror = null
    sent = []
    terminated = false
    constructor() { workers.push(this) }
    postMessage(m) {
      if (m?.tiles) { m.tiles.close?.(); return }
      this.sent.push(m)
    }
    terminate() { this.terminated = true }
  }
  let retireWorld = null
  try {
    retireWorld = new World(makeDevice(), {
      grid: [8, 4, 8],
      levels: 1,
      poolWords: 128 * 1024,
      workers: 1,
      maxWorkerWasmBytes: 24 << 20,
      merge: () => ({ words: Int32Array.of(2, 0), box: [0, 0, 0, 0, 0, 0] }),
    })
    retireWorld.tidyOnMakers = true
    retireWorld.askOnAnswer = true
    retireWorld.update([0, 0, 0])
    const w0 = workers[0]
    const initialAsks = w0.sent.filter((m) => typeof m.level === 'number')
    assert.ok(initialAsks.length >= 1, 'initial worker received column ask(s)')

    // First answer reports Wasm memory above maxWorkerWasmBytes (40 MiB > 24 MiB): must retire, never refill w0.
    const asksBeforeOver = initialAsks.length
    const [first, ...rest] = initialAsks
    w0.onmessage({
      data: {
        id: first.id,
        level: first.level,
        sx: first.sx,
        sz: first.sz,
        y0: first.y0,
        sizes: new Uint32Array(first.y1 - first.y0 + 1),
        words: new Uint32Array(0),
        ms: 1,
        refused: 0,
        wasmBytes: 40 << 20,
      },
    })
    assert.equal(
      w0.sent.filter((m) => typeof m.level === 'number').length,
      asksBeforeOver,
      'retiring worker must NOT receive new askOnAnswer refills',
    )
    // Drain any remaining in-flight asks on w0 so retirement completes.
    for (const pending of rest) {
      w0.onmessage({
        data: {
          id: pending.id,
          level: pending.level,
          sx: pending.sx,
          sz: pending.sz,
          y0: pending.y0,
          sizes: new Uint32Array(pending.y1 - pending.y0 + 1),
          words: new Uint32Array(0),
          ms: 1,
          refused: 0,
          wasmBytes: 40 << 20,
        },
      })
    }
    assert.equal(w0.terminated, true, 'drained over-budget worker is terminated cleanly')
    assert.equal(
      w0.sent.filter((m) => typeof m.level === 'number').length,
      asksBeforeOver,
      'retired worker never received additional asks while draining',
    )
    retireWorld.update([0, 0, 0])
    assert.ok(workers.length >= 2, 'a fresh replacement worker is hired after retirement')
    assert.ok(
      workers[1].sent.some((m) => typeof m.level === 'number'),
      'replacement worker resumes column streaming',
    )
  } finally {
    retireWorld?.destroy()
    for (const wk of workers) wk.terminate()
    globalThis.Worker = PrevWorker
  }
})

test('voxel-to-far handovers, far bands, signs, and distant people use screen-space dithered transitions without near-box window speckling', () => {
  const marchSrc = read('../page/march.ts')
  const traceSrc = read('../page/march-trace.ts')
  const farSrc = read('../page/far.ts')
  const signsSrc = read('../page/storefront-signs.ts')
  const peopleSrc = read('../page/people.ts')
  assert.match(marchSrc, /fn ditherReach\(reach: f32, px: vec2f, jit: vec2f\) -> f32/, 'march.ts exports shared ditherReach in HANDOVER')
  assert.match(traceSrc, /ditherOn = \(g\.flags & \(64u \| 256u\)\) == 0u;/, 'march-trace.ts gates handover dithering off on PICK/PLAIN rays')
  assert.match(traceSrc, /ditherReach\(baseReach, visPx, handoverJit\)/, 'march-trace.ts uses shared ditherReach for far handover')
  assert.match(farSrc, /ditherReach\(baseReach, in\.pos\.xy, shadeExtra\.jitter\.xy\)/, 'far.ts uses matching ditherReach for far handover')
  assert.match(farSrc, /b\.born > 0\.0 && v\.light\.w > 0\.0/, 'far.ts dissolves newly streamed bands in smoothly')
  assert.match(signsSrc, /let distFade = select\(1\.0, 1\.0 - smoothstep\(in\.fade\.y - 220\.0, in\.fade\.y, in\.fade\.z\), in\.fade\.y > 0\.0\)/, 'storefront-signs.ts dissolves signs before outer cull')
  assert.match(peopleSrc, /let distFade = 1\.0 - smoothstep\(1180\.0, 1400\.0, far\)/, 'people.ts dissolves distant pedestrians before REACH=1400 cutoff')
})
