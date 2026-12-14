// Automated regression suite for #1613: iOS WebKit RAM reclamation, 2-worker lean streaming,
// pole/road visual-collision lockstep, telemetry counters, missing destroy() coverage, and 4x4 Bayer cross-fade.
//
//   node engine/test/mem-stream-p1.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BUDGETS, createPackReleaseGuard } from '../page/bay.ts'
import { releaseBuffer } from '../page/wasm.ts'
import { columnAskRank, World } from '../page/world.ts'
import { createFurniture } from '../page/street-furniture.ts'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

test('BUDGETS.phone uses lean cook-and-release maker caps with 2 workers and 96 MiB pool (#1613)', () => {
  assert.deepEqual(BUDGETS.phone.keep, [2, 1, 1], 'phone maker workers keep at most 2 L0 + 1 L1 + 1 L2 tile (zero multi-tile thrash or 4-tile duplication)')
  assert.deepEqual(BUDGETS.phone.pageKeep, [4, 1, 0], 'phone page/mover keeps 4 L0 + 1 L1 tile')
  assert.equal(BUDGETS.phone.workers, 2, 'flagship phones get 2 lean maker workers')
  assert.ok(BUDGETS.phone.pool >= 96 && BUDGETS.phone.pool <= 112, `phone pool (${BUDGETS.phone.pool} MiB) stays in 96-112 MiB reinvestment band`)
  assert.ok(BUDGETS.phone.lookaheadSeconds >= 5 && BUDGETS.phone.lookaheadMaxM >= 150, `phone lookahead (${BUDGETS.phone.lookaheadSeconds} s, ${BUDGETS.phone.lookaheadMaxM} m) leads forward streaming`)
})

test('hw-ui eliminates second full-screen WebGPU canvas and uses rg11b10ufloat for alpha-free incident guide (#1613)', () => {
  const mountSrc = read('../page/hw-ui/mount.ts')
  const gpuSrc = read('../page/hw-ui/gpu.ts')
  const marchSrc = read('../page/march.ts')
  assert.ok(!mountSrc.includes('data-hw-overlay'), 'hw-ui/mount.ts must not spawn a second full-screen WebGPU canvas')
  assert.ok(!mountSrc.includes('overlayTarget'), 'hw-ui/mount.ts must remove overlayTarget swapchain path')
  assert.match(gpuSrc, /guideFormat.*rg11b10ufloat-renderable/, 'hw-ui-incident uses rg11b10ufloat when renderable')
  assert.ok(!marchSrc.includes("label: 'march-photo-scratch',\n            size: [photoScratchW, photoScratchH],\n            format: 'rgba16float'"), 'march-photo-scratch uses sceneFormat instead of hardcoded rgba16float')
})

test('missing destroy() methods exist on cleave, fleet-lod2, and racing checkpoints and are wired into teardown (#1613)', () => {
  for (const rel of ['../page/cleave.ts', '../page/fleet-lod2.ts', '../page/racing/checkpoints.ts']) {
    assert.match(read(rel), /destroy\s*\(\s*\)/, `${rel} exposes destroy()`)
  }
  const racingSrc = read('../page/features/racing.ts')
  assert.match(racingSrc, /beacons\?\.destroy\(\)/, 'features/racing.ts destroys checkpoint beacons on rebindGpu and destroy')
  const tier2Src = read('../../games/voxels-world/places/sf/main/tier2.ts')
  assert.match(tier2Src, /combatSpells\?\.cleave\?\.destroy\?\.\(\)/, 'tier2.ts destroys cleave on GPU loss')
  assert.match(tier2Src, /combatSpells\?\.pillars\?\.dispose\?\.\(\)/, 'tier2.ts disposes pillars on GPU loss')
  const huskViewSrc = read('../page/husk-view.ts')
  assert.match(huskViewSrc, /textures\.push\(tintTex\)/, 'husk-view.ts tracks solid glass tint textures for destruction')
})

test('pole/road visual-collision lockstep gates poles until GPU upload and prioritizes next 200 m forward cone (#1613)', () => {
  const f = createFurniture()
  const events = []
  f.onUploaded = (tx, tz, ready) => events.push([tx, tz, ready])
  assert.equal(f.isTileUploaded(500, 500, 1024), false, 'unheard tile stays gated')
  f.hear('0_0', new Int32Array([1, 500, 100, 500, 80, 1000, 0, 1000]))
  f.hear('1_0', new Int32Array([1, 1500, 100, 500, 80, 1000, 0, 1000]))
  assert.equal(f.isTileUploaded(500, 500, 1024), false, 'heard but not GPU-uploaded tile stays gated')
  f.markUploaded(new Set(['1_0']), new Set(['0_0']))
  assert.equal(f.isTileUploaded(500, 500, 1024), true, 'markUploaded unlocks lockstep for fully uploaded tile')
  assert.equal(f.isTileUploaded(1500, 500, 1024), false, 'truncated/out-of-reach tile stays gated until fully uploaded')
  assert.deepEqual(events, [[0, 0, true]])
  f.markUploaded(new Set(), new Set(['0_0', '1_0']))
  assert.equal(f.isTileUploaded(1500, 500, 1024), true, 'previously truncated tile unlocks once fully uploaded')

  const rNearL0 = columnAskRank({ far: 2, levelIndex: 0, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 5, stale: false, forwardNear200m: true })
  const rNearL1 = columnAskRank({ far: 2, levelIndex: 1, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 5, stale: false, forwardNear200m: true })
  const rSideL0 = columnAskRank({ far: 2, levelIndex: 0, inFrustum: true, inDriveCone: false, movingFast: true, farFrom: 5, stale: false, forwardNear200m: false })
  assert.ok(rNearL0 < rNearL1, `L0 (${rNearL0}) beats L1 (${rNearL1}) in next-200m forward cone`)
  assert.ok(rNearL0 < rSideL0, `forward-cone L0 (${rNearL0}) beats side L0 (${rSideL0})`)

  const furnViewSrc = read('../page/street-furniture-view.ts')
  assert.match(furnViewSrc, /from\.markUploaded\(truncatedTiles, drawnTiles\)/, 'street-furniture-view.ts notifies furniture lockstep with truncated/drawn tile sets')
  const worldSrc = read('../page/world.ts')
  assert.match(worldSrc, /const eyeSx = this\.lastEye/, 'world.ts roofs() centers quadrants on eye sector under forward residency shift')
  const huskStreetSrc = read('../page/husk-street.ts')
  assert.match(huskStreetSrc, /fleetLod2Pack\.destroy\(\)/, 'husk-street.ts calls FleetLod2GpuPack.destroy() on unload')
  const huskViewSrc2 = read('../page/husk-view.ts')
  assert.match(huskViewSrc2, /slot === 'mask'/, 'husk-view.ts keeps semantic reflector mask uncompressed')
  const occSrc = read('../page/hero-mesh/occupancy.ts')
  assert.match(occSrc, /Keep semantic surface mask uncompressed/, 'hero-mesh/occupancy.ts keeps semantic surface mask uncompressed')
})

test('jitter-aware far handover and 4x4 Bayer prop entrances (#1613)', () => {
  // HANDOVER moved into march/wgsl-lib.ts when march.ts was split (#1603).
  const marchSrc = read('../page/march/wgsl-lib.ts')
  const farSrc = read('../page/far.ts')
  const furnViewSrc = read('../page/street-furniture-view.ts')
  const signsSrc = read('../page/storefront-signs.ts')
  assert.match(marchSrc, /fn bayer4x4\(px: vec2f\) -> f32/, 'march.ts HANDOVER defines 4x4 Bayer matrix')
  // pop-in.mjs covers the signature and both callers. The band must use the same
  // jitter as the renderer and the still view must be able to turn it off.
  assert.match(marchSrc, /let turning = any\(jit != vec2f\(0\.0\)\)/)
  assert.match(marchSrc, /select\(0\.0, handoverBand\(reach\), turning/)
  assert.match(farSrc, /\(v\.light\.w - b\.born\) \/ 0\.25/, 'far.ts uses 0.25 s Bayer entrance dissolve')
  assert.match(furnViewSrc, /fn bayer4x4\(px: vec2f\) -> f32/, 'street-furniture-view.ts uses 4x4 Bayer screen-door cross-fade')
  assert.match(furnViewSrc, /in\.fade < 0\.999 && dither > in\.fade/, 'street-furniture-view.ts fades newly-heard props in over 0.25 s')
  assert.match(signsSrc, /const M = array<f32, 16>/, 'storefront-signs.ts uses 4x4 Bayer matrix')
})

test('WebKit boot-peak caps, compact phone L0 halo & ring priority, and lockstep tile-diagonal guard (#1659)', () => {
  // Immediate 28 m L0 safety ring must beat L1/L2 skirts and lookahead pre-bakes, while stale (-1) still wins.
  const rStale = columnAskRank({ far: 3, levelIndex: 0, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 5, stale: true, nearL0Ring: true })
  const rRingFront = columnAskRank({ far: 3, levelIndex: 0, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 5, stale: false, nearL0Ring: true })
  const rRingRear = columnAskRank({ far: 3, levelIndex: 0, inFrustum: false, inDriveCone: false, movingFast: true, farFrom: 5, stale: false, nearL0Ring: true })
  const rSkirt = columnAskRank({ far: 1, levelIndex: 1, inFrustum: true, inDriveCone: true, movingFast: true, farFrom: 5, stale: false, skirt: true })
  assert.equal(rStale, -1, 'stale column rank remains -1')
  assert.ok(rRingFront >= 0 && rRingFront < rRingRear, `front nearL0Ring (${rRingFront}) outranks rear nearL0Ring (${rRingRear})`)
  assert.ok(rRingRear < rSkirt, `nearL0Ring (${rRingRear}) outranks L1/L2 skirt (${rSkirt})`)

  const baySrc = read('../page/bay.ts')
  assert.match(baySrc, /const MAX_PHONE_INFLIGHT_TILES = 2/, 'bay.ts bounds concurrent phone raw tile fetches/cooks to 2')
  assert.match(baySrc, /serializePhoneHandoff/, 'bay.ts serializes non-isolated phone static-pack worker handoffs')
  assert.match(baySrc, /createPackReleaseGuard/, 'bay.ts guards page static-pack release against active prepares and handoffs')

  const worldSrc = read('../page/world.ts')
  assert.match(worldSrc, /planCompactL0Halo/, 'world.ts pre-bakes 1-sector outer halo around compact 8x8 L0 phone box')
  assert.match(worldSrc, /isCompactPhoneL0/, 'world.ts gates compact-L0 behaviors explicitly on phone tier')
  assert.match(worldSrc, /askBayTile/, 'world.ts routes non-urgent maker asks with Bay tile affinity')
  assert.match(worldSrc, /urgentL0/, 'world.ts partitions urgent near-eye/frustum L0 answers ahead of coarse pendingTakes')

  const furnViewSrc = read('../page/street-furniture-view.ts')
  assert.ok(
    !/if \(d > reach\)\s*\{\s*if \(!thing\.down && thing\.tile\) truncatedTiles\.add\(thing\.tile\)/.test(furnViewSrc),
    'street-furniture-view.ts must not poison truncatedTiles on d > reach (tile diagonal exceeds phone reach)',
  )
  assert.match(furnViewSrc, /standing\[i\]\.d <= 1200/, 'street-furniture-view.ts only locks tiles on nearby buffer-cap truncation')

  const webkitFootprintSrc = read('./webkit-footprint.mjs')
  assert.match(webkitFootprintSrc, /export const BOOT_BUDGET_MIB = 1331/, 'webkit-footprint.mjs defines explicit 1331 MiB (1.3 GiB) boot ceiling')
  assert.match(webkitFootprintSrc, /bootPeakMB/, 'webkit-footprint.mjs reports bootPeakMB separately from steady play')
  assert.match(webkitFootprintSrc, /drivePeakSampledMB/, 'webkit-footprint.mjs reports drivePeakSampledMB separately from boot')
  assert.match(webkitFootprintSrc, /atBootMost/, 'webkit-footprint.mjs records per-phase worker/GPU/cache allocation breakdown')
  assert.match(webkitFootprintSrc, /check\(\(finalPace\?\.lateSectorInFrustum \?\? 0\) === 0/, 'webkit-footprint.mjs enforces 0 late frustum sectors')
  assert.match(webkitFootprintSrc, /check\(\(finalPace\?\.invisibleHit \?\? 0\) === 0/, 'webkit-footprint.mjs enforces 0 invisible hits')
  assert.match(webkitFootprintSrc, /check\(\(bootMaxRow\?\.max \?\? Infinity\) <= bootBudgetMiB \* MB/, 'webkit-footprint.mjs enforces boot peak ceiling')
})

test('planCompactL0Halo stages 1-sector perimeter without churn and serves shift hits; non-phone tiers stay unaffected (#1659)', () => {
  const prevUsage = globalThis.GPUBufferUsage
  const prevWorker = globalThis.Worker
  const mockWorkers = []
  globalThis.GPUBufferUsage = { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04 }
  globalThis.Worker = class MockWorker {
    onmessage = null
    onerror = null
    inbox = []
    constructor() { mockWorkers.push(this) }
    postMessage(msg) { if (!msg?.tiles) this.inbox.push(msg) }
    terminate() {}
  }
  const makeDevice = () => ({
    createBuffer: (d) => ({ label: d.label, size: d.size, destroy() {} }),
    queue: { writeBuffer() {} },
  })
  const pump = (world, eye, payloadWords = 16384) => {
    for (let step = 0; step < 250; step++) {
      world.update(eye)
      world.flush()
      let answered = 0
      for (const w of mockWorkers) {
        for (const m of w.inbox.splice(0)) {
          if (typeof m.level !== 'number' || m.kind === 'tidy') continue
          const count = m.y1 - m.y0 + 1
          const sizes = new Uint32Array(count)
          sizes[0] = payloadWords
          const words = new Uint32Array(payloadWords)
          w.onmessage({ data: { id: m.id, level: m.level, sx: m.sx, sz: m.sz, y0: m.y0, sizes, words, ms: 1, refused: 0 } })
          answered++
        }
      }
      if (!answered) break
    }
    world.update(eye)
    world.flush()
  }
  try {
    // 1. Phone compact 8x8 L0: symmetric centering + 1-sector halo staging under 4 MiB / 64 cap -> 0 evictions & stagedHits on shift.
    const phoneWorld = new World(makeDevice(), {
      grid: [8, 4, 8],
      levels: 1,
      poolWords: 2 << 20,
      workers: 1,
      compactL0: true,
      maxStagedBytes: 4 << 20,
      maxStagedCount: 64,
    })
    pump(phoneWorld, [256, 128, 256])
    assert.ok(phoneWorld.stagedCount >= 16, `compact L0 halo should stage outer perimeter (got ${phoneWorld.stagedCount})`)
    assert.ok(phoneWorld.stagedByteCount > 0 && phoneWorld.stagedByteCount <= (4 << 20), `staged bytes (${phoneWorld.stagedByteCount}) stay within 4 MiB cap`)
    assert.equal(phoneWorld.stagedEvictions, 0, '4 MiB / 64 cap holds compact L0 halo without eviction churn')
    const hitsBeforeShift = phoneWorld.stagedHits
    // Shift 1 sector along +X: newly entering L0 columns must claim directly from staged halo.
    phoneWorld.update([320, 128, 256])
    phoneWorld.flush()
    assert.ok(phoneWorld.stagedHits > hitsBeforeShift, `1-sector shift must claim halo columns from staged cache (before=${hitsBeforeShift}, after=${phoneWorld.stagedHits})`)
    phoneWorld.destroy()

    // 2. Non-phone 8x8 L0 (`compactL0: false`): must NOT activate phone compact halo when idle with no streamHint.
    mockWorkers.length = 0
    const desktopWorld = new World(makeDevice(), {
      grid: [8, 4, 8],
      levels: 1,
      poolWords: 2 << 20,
      workers: 1,
      compactL0: false,
    })
    pump(desktopWorld, [256, 128, 256])
    assert.equal(desktopWorld.stagedCount, 0, 'non-phone tier with grid 8 must not activate compact-phone L0 halo')
    desktopWorld.destroy()
  } finally {
    globalThis.GPUBufferUsage = prevUsage
    globalThis.Worker = prevWorker
  }
})

test('createPackReleaseGuard blocks release during active prepares/handoffs and supports clean worker recycle reload (#1659)', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  let landmarksCache = null
  let kerbsCache = null
  let fetches = 0
  const guard = createPackReleaseGuard({
    canRelease: () => true,
    onRelease: (kind, buf) => {
      if (kind === 'landmarks') landmarksCache = null
      else kerbsCache = null
      releaseBuffer(buf)
    },
    delayMs: 25,
  })
  const fetchPack = (kind, bytes) => {
    if (kind === 'landmarks' && landmarksCache) return landmarksCache
    if (kind === 'kerbs' && kerbsCache) return kerbsCache
    fetches++
    const buf = new ArrayBuffer(bytes)
    new Uint8Array(buf).fill(kind === 'landmarks' ? 0x4c : 0x4b)
    guard.track(kind, buf)
    if (kind === 'landmarks') landmarksCache = buf
    else kerbsCache = buf
    return buf
  }

  // Boot: main prepare and initial worker handoff overlap.
  guard.beginPrepare()
  guard.beginHandoff()
  const lnd1 = fetchPack('landmarks', 1024)
  const krb1 = fetchPack('kerbs', 512)
  assert.equal(fetches, 2)

  // Ending handoff while prepare is still active must NOT release buffers.
  guard.endHandoff()
  await sleep(45)
  assert.equal(guard.releasedCount, 0, 'must not release while prepare is active')
  assert.equal(lnd1.byteLength, 1024)
  assert.equal(krb1.byteLength, 512)

  // Starting a second handoff and ending prepare must NOT release while handoff is active.
  guard.beginHandoff()
  guard.endPrepare(true)
  await sleep(45)
  assert.equal(guard.releasedCount, 0, 'must not release while handoff is active')
  assert.equal(lnd1.byteLength, 1024)

  // Once both prepare and handoff finish, debounce fires, detaching both ArrayBuffers and clearing caches.
  guard.endHandoff()
  await sleep(60)
  assert.equal(guard.releasedCount, 2, 'idle phone releases landmarks and kerbs ArrayBuffers')
  assert.equal(lnd1.byteLength, 0, 'landmarks ArrayBuffer detached via releaseBuffer')
  assert.equal(krb1.byteLength, 0, 'kerbs ArrayBuffer detached via releaseBuffer')
  assert.equal(landmarksCache, null)
  assert.equal(kerbsCache, null)

  // Recycled worker arrives later: cleanly re-fetches intact buffers and releases again when done.
  guard.beginHandoff()
  const lnd2 = fetchPack('landmarks', 1024)
  const krb2 = fetchPack('kerbs', 512)
  assert.equal(fetches, 4, 'recycled worker re-fetches cleared packs cleanly')
  assert.equal(lnd2.byteLength, 1024, 'recycled worker receives intact landmarks buffer')
  assert.equal(new Uint8Array(lnd2)[0], 0x4c)
  assert.equal(krb2.byteLength, 512, 'recycled worker receives intact kerbs buffer')
  guard.endHandoff()
  await sleep(60)
  assert.equal(guard.releasedCount, 4, 're-fetched buffers are released again after recycled handoff completes')
  assert.equal(lnd2.byteLength, 0)
  assert.equal(krb2.byteLength, 0)
})
