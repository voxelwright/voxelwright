// Hardware tiers, Quality/Performance modes, frame pacing and velocity-biased streaming (page/bay.ts `BUDGETS`,
// page/perf-mode.ts, page/far.ts `prefetchAway`). Pure maths and tables: no GPU, no server.
//
//   node test/tiers-streaming.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BUDGET, BUDGETS, HOLD, budgetTierFor, capCanvasSize, isIntegratedGpu, lookaheadOf, profileOf, setBudgetTier, streamCentre } from '../page/bay.ts'
import { boxAway, prefetchAway } from '../page/far.ts'
import { createHeldView, createSpare, createTurns } from '../page/turns.ts'
import { carriesLight } from '../page/march/draw-lighting.ts'
import { PACE, blend, clampLimit, createFixedStep, createFramePacer, createLockClimber, createRefreshMeter, LIMIT_ROUNDING, LOCK_ROUNDING, PERFORMANCE_OVER_QUALITY, limitRefreshes, parseLimit, readResolutionPrefs, refreshesPerFrame, createVelocityTracker, lookahead, parseMode, parseTier, perfProfile, readMode, readTier, shutterBlur, writeMode, writeTier } from '../page/perf-mode.ts'

let n = 0
const check = (what, fn) => { fn(); n++; console.log(`  ok   ${what}`) }
const MiB = 2 ** 20
const TIERS = ['phone', 'tablet', 'igpu', 'desktop', 'ultra', 'xr']
const MPH = 0.44704 // metres a second
const cellsPerS = (mph) => mph * MPH * 10

// --- 1. Memory ceilings and what each tier is for ----------------------------------------------------------------
// Ceilings in MiB: far faces (20 B each, the GPU's), then everything a tier holds at once (tiles, packs, audio, faces).
const FACES_MIB = { phone: 60, tablet: 100, igpu: 120, desktop: 240, ultra: 480, xr: 160 }
const TOTAL_MIB = { phone: 128, tablet: 256, igpu: 384, desktop: 700, ultra: 1280, xr: 512 }
for (const tier of TIERS) {
  const b = BUDGETS[tier]
  check(`${tier}: far faces <= ${FACES_MIB[tier]} MiB and the whole hold <= ${TOTAL_MIB[tier]} MiB`, () => {
    const faces = (b.faces * 20) / MiB
    const total = (b.bytes + b.packBytes + b.audioCacheBytes) / MiB + faces
    assert.ok(faces <= FACES_MIB[tier], `${tier} faces ${faces.toFixed(1)} MiB`)
    assert.ok(total <= TOTAL_MIB[tier], `${tier} total ${total.toFixed(1)} MiB`)
  })
  check(`${tier}: shadow maps and froxels fit a GPU (depth maps <= 64 MiB, froxels <= 32 MiB)`, () => {
    assert.ok((b.sunSide ** 2 * 4 + b.dynShadowSize ** 2 * 4) / MiB <= 64)
    assert.ok((b.froxelDims[0] * b.froxelDims[1] * b.froxelDims[2] * 8) / MiB <= 32)
  })
  check(`${tier}: every cap a number the page can use (counts >= 1, scale in 0.5..1.5)`, () => {
    for (const k of ['pool', 'workers', 'faces', 'maxBodies', 'maxFires', 'streetRadius', 'packCache']) assert.ok(b[k] >= 1, `${tier}.${k}`)
    assert.ok(b.maxRenderScale >= 0.5 && b.maxRenderScale <= 1.5)
    assert.equal(b.keep.length, 3)
  })
  check(`${tier}: a fast eye's lookahead (${b.lookaheadMaxM} m) is at most a third of the street radius it streams`, () => {
    assert.ok(b.lookaheadMaxM * 10 <= b.streetRadius / 3, `${tier}: ${b.lookaheadMaxM} m vs ${b.streetRadius / 10} m`)
  })
}
check('phone <= tablet < desktop < ultra on memory, pools, shadows, froxels and the street', () => {
  for (const k of ['bytes', 'packBytes', 'audioCacheBytes', 'pool', 'workers', 'faces', 'streetRadius', 'sunSide', 'dynShadowSize']) {
    assert.ok(BUDGETS.phone[k] <= BUDGETS.tablet[k] && BUDGETS.tablet[k] <= BUDGETS.desktop[k] && BUDGETS.desktop[k] < BUDGETS.ultra[k], k)
  }
  const cells = (t) => BUDGETS[t].froxelDims.reduce((a, b) => a * b, 1)
  assert.ok(cells('tablet') < cells('desktop') && cells('desktop') < cells('ultra'))
})
check('loose bodies are what one thread of the mover steps in real time: no tier buys more with its graphics card (#1924)', () => {
  // A solver step moves 8.3 ms on. With 240 awake one costs 7 to 10 ms on the 4090's host, with 320 12 to 13, with 640 17 and more.
  for (const tier of ['tablet', 'igpu', 'desktop', 'ultra', 'xr']) assert.ok(BUDGETS[tier].maxBodies <= 240, `${tier}: ${BUDGETS[tier].maxBodies}`)
  assert.ok(BUDGETS.phone.maxBodies < BUDGETS.tablet.maxBodies)
  assert.equal(BUDGETS.ultra.maxBodies, BUDGETS.desktop.maxBodies)
})
check('ultra (RTX 4090): 2048 sun and dynamic shadows, 24M faces, 512 MiB pool, 240x135x96 froxels, 2.4 km street', () => {
  const u = BUDGETS.ultra
  assert.equal(u.sunSide, 2048); assert.equal(u.dynShadowSize, 2048)
  assert.ok(u.pool > BUDGETS.desktop.pool && u.faces > BUDGETS.desktop.faces)
  assert.ok(u.froxelDims[0] > BUDGETS.desktop.froxelDims[0] && u.streetRadius > BUDGETS.desktop.streetRadius)
  assert.ok(u.gi && u.restir && u.splitRefl)
  assert.equal(u.maxRenderScale, 1.0, 'supersampling is opt-in: a 4K display must not draw 5K')
  for (const t of TIERS) assert.ok(BUDGETS[t].maxRenderScale <= 1.0, `${t} never supersamples by default`)
})
check('xr: two eyes, no ReSTIR, a crisp scale >= 1.0, the shortest temporal history, below the desktop per eye', () => {
  const x = BUDGETS.xr
  assert.equal(x.eyes, 2)
  for (const t of ['phone', 'tablet', 'desktop', 'ultra']) assert.equal(BUDGETS[t].eyes, 1)
  assert.equal(x.restir, false)
  assert.ok(x.maxRenderScale >= 1.0)
  assert.ok(x.taaHistory < Math.min(...['phone', 'tablet', 'desktop', 'ultra'].map((t) => BUDGETS[t].taaHistory)), 'low temporal lag')
  assert.ok(x.faces < BUDGETS.desktop.faces && x.dynShadowSize <= BUDGETS.desktop.dynShadowSize)
})
check('phone lighting keeps mood and bounce (lite indirect), it does not strip them', () => {
  const l = BUDGETS.phone.lighting
  assert.equal(BUDGETS.phone.gi, false)
  assert.equal(l.indirect, 'lite')
  assert.ok(l.bounce > 0 && l.bounce < BUDGETS.tablet.lighting.bounce, `bounce ${l.bounce}`)
  assert.equal(l.mood, 1)
  assert.ok(l.hemisphere)
  for (const t of TIERS) assert.ok(BUDGETS[t].lighting.indirect !== 'none' && BUDGETS[t].lighting.bounce > 0 && BUDGETS[t].lighting.mood > 0, t)
})
check('budgetTierFor: xr wins, a 4090-class desktop is ultra, phones and tablets never are', () => {
  assert.equal(budgetTierFor('desktop'), 'desktop')
  assert.equal(budgetTierFor('desktop', { gpu: 'NVIDIA GeForce RTX 4090' }), 'ultra')
  assert.equal(budgetTierFor('desktop', { gpu: 'NVIDIA GeForce RTX 4060' }), 'desktop')
  assert.equal(budgetTierFor('desktop', { vramGiB: 24 }), 'ultra')
  assert.equal(budgetTierFor('desktop', { vramGiB: 8 }), 'desktop')
  assert.equal(budgetTierFor('phone', { gpu: 'RTX 4090' }), 'phone')
  assert.equal(budgetTierFor('tablet', { vramGiB: 32 }), 'tablet')
  assert.equal(budgetTierFor('desktop', { xr: true, gpu: 'RTX 4090' }), 'xr')
  assert.equal(budgetTierFor('phone', { xr: true }), 'xr')
})

const auto = { override: null, saved: 'auto' }
const rtx4090 = { adapterInfo: { vendor: 'nvidia', architecture: 'ada-lovelace', device: '', description: 'NVIDIA GeForce RTX 4090' }, limits: { maxTextureDimension2D: 32768 } }
check('igpu: caps backing canvas, disables heavy desktop passes and sparseVis, enables fastShade (#811)', () => {
  const g = BUDGETS.igpu
  assert.equal(g.gi, false); assert.equal(g.restir, false); assert.equal(g.gtao, false)
  assert.equal(g.volClouds, false); assert.equal(g.froxelFog, false); assert.equal(g.dynShadows, false)
  assert.equal(g.mirrors, true); assert.equal(g.taa, false); assert.equal(g.sparseVis, false); assert.equal(g.splitRefl, false)
  assert.equal(g.fastShade, true); assert.ok(g.marchDetail > 1); assert.equal(g.qualityRenderScale, 0.80); assert.equal(g.minRenderScale, 0.80)
  assert.equal(g.maxCanvasPixels, 921_600)
  assert.equal(BUDGETS.phone.maxCanvasPixels, 1_600_000, 'phone caps backing canvas to 1.60M px (~2x Retina) for WebKit jetsam safety (#544, #1598)')
  for (const t of ['tablet', 'desktop', 'ultra', 'xr']) assert.equal(BUDGETS[t].maxCanvasPixels, Infinity, t)
})
check('capCanvasSize: caps backing pixels while preserving aspect ratio and even dimensions (#811)', () => {
  assert.deepEqual(capCanvasSize(3440, 1440, 921_600), [1484, 622])
  assert.deepEqual(capCanvasSize(1920, 1080, 921_600), [1280, 720])
  assert.deepEqual(capCanvasSize(1280, 720, 921_600), [1280, 720])
  assert.deepEqual(capCanvasSize(3440, 1440, Infinity), [3440, 1440])
})
check('isIntegratedGpu and budgetTierFor: Intel Gen12LP / UHD / Iris / Vega / fallback resolve to igpu; Arc, Apple, RTX stay desktop/ultra (#811)', () => {
  const uhd770 = { adapterInfo: { vendor: 'intel', architecture: 'gen-12lp', device: '', description: '' } }
  assert.equal(isIntegratedGpu(uhd770), true)
  assert.equal(isIntegratedGpu({ adapterInfo: { vendor: 'intel', architecture: 'gen-11' } }), true)
  assert.equal(isIntegratedGpu({ adapterInfo: { vendor: 'intel', architecture: 'xe-lpg' } }), true)
  assert.equal(isIntegratedGpu({ gpu: 'Intel(R) UHD Graphics 770' }), true)
  assert.equal(isIntegratedGpu({ gpu: 'AMD Radeon Vega 8 Graphics' }), true)
  assert.equal(isIntegratedGpu({ isFallbackAdapter: true }), true)
  assert.equal(isIntegratedGpu({ adapterInfo: { vendor: 'intel', architecture: 'xe-hpg', description: 'Intel Arc A770' } }), false)
  assert.equal(isIntegratedGpu({ adapterInfo: { vendor: 'apple', architecture: 'metal-3' } }), false)
  assert.equal(isIntegratedGpu({ gpu: 'NVIDIA GeForce RTX 4060' }), false)
  assert.equal(budgetTierFor('desktop', { override: null, saved: 'auto', ...uhd770 }), 'igpu')
  assert.equal(budgetTierFor('desktop', { override: 'desktop', saved: 'auto', ...uhd770 }), 'desktop')
  assert.equal(budgetTierFor('desktop', { override: null, saved: 'desktop', ...uhd770 }), 'desktop')
  assert.equal(budgetTierFor('phone', { override: null, saved: 'auto', ...uhd770 }), 'phone')
  assert.equal(budgetTierFor('tablet', { override: null, saved: 'auto', ...uhd770 }), 'tablet')
})
check('setBudgetTier updates live BUDGET binding and HOLD caps (#811)', () => {
  setBudgetTier('igpu')
  assert.equal(BUDGET, BUDGETS.igpu); assert.equal(HOLD.bytes, BUDGETS.igpu.bytes)
  setBudgetTier('desktop')
  assert.equal(BUDGET, BUDGETS.desktop); assert.equal(HOLD.bytes, BUDGETS.desktop.bytes)
})
check('tier choice: parseTier takes the six tiers and auto, nothing else', () => {
  for (const t of [...TIERS, 'auto']) assert.equal(parseTier(t), t)
  for (const bad of ['Ultra', '', 'max', null, undefined, 4090]) assert.equal(parseTier(bad), null)
})
check('tier choice: readTier/writeTier persist, default to auto, ignore garbage, survive a blocked store', () => {
  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) }
  assert.equal(readTier(storage), 'auto')
  assert.equal(writeTier('ultra', storage), true); assert.equal(readTier(storage), 'ultra')
  assert.equal(writeTier('auto', storage), true); assert.equal(readTier(storage), 'auto'); assert.equal(store.size, 0, 'auto clears the saved choice')
  assert.equal(writeTier('max', storage), false); assert.equal(store.size, 0)
  store.set('vw.tier', 'garbage'); assert.equal(readTier(storage), 'auto')
  const blocked = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }
  assert.equal(readTier(blocked), 'auto'); assert.equal(writeTier('xr', blocked), false)
  assert.equal(readTier(null), 'auto'); assert.equal(writeTier('xr', null), false)
  const separate = new Map(); const both = { getItem: (k) => separate.get(k) ?? null, setItem: (k, v) => void separate.set(k, v) }
  writeMode('quality', both); writeTier('xr', both); assert.equal(readMode(both), 'quality'); assert.equal(readTier(both), 'xr')
})
check('tier resolution level 3 (automatic): the browser class, a 4090 via adapter.info, xr from a session, limits can refuse', () => {
  assert.equal(budgetTierFor('desktop', auto), 'desktop')
  assert.equal(budgetTierFor('phone', auto), 'phone'); assert.equal(budgetTierFor('tablet', auto), 'tablet')
  assert.equal(budgetTierFor('desktop', { ...auto, ...rtx4090 }), 'ultra')
  assert.equal(budgetTierFor('desktop', { ...auto, adapterInfo: { description: 'NVIDIA GeForce RTX 4060' }, limits: rtx4090.limits }), 'desktop')
  assert.equal(budgetTierFor('desktop', { ...auto, ...rtx4090, limits: { maxTextureDimension2D: 8192 } }), 'desktop', 'a card that cannot make a 16384 texture is not ultra')
  assert.equal(budgetTierFor('desktop', { ...auto, gpu: 'RTX 5090' }), 'ultra'); assert.equal(budgetTierFor('desktop', { ...auto, vramGiB: 24 }), 'ultra')
  assert.equal(budgetTierFor('phone', { ...auto, ...rtx4090 }), 'phone'); assert.equal(budgetTierFor('tablet', { ...auto, vramGiB: 32 }), 'tablet')
  assert.equal(budgetTierFor('desktop', { ...auto, ...rtx4090, xr: true }), 'xr'); assert.equal(budgetTierFor('phone', { ...auto, xr: true }), 'xr')
})
check('tier resolution level 2 (saved): a saved tier beats the hardware, a saved auto does not', () => {
  assert.equal(budgetTierFor('desktop', { override: null, saved: 'desktop', ...rtx4090 }), 'desktop', 'a 4090 owner who chose desktop gets desktop')
  assert.equal(budgetTierFor('phone', { override: null, saved: 'ultra' }), 'ultra')
  assert.equal(budgetTierFor('desktop', { override: null, saved: 'phone', xr: true }), 'phone', 'saved beats an XR session too')
  assert.equal(budgetTierFor('desktop', { override: null, saved: 'auto', ...rtx4090 }), 'ultra')
  assert.equal(budgetTierFor('desktop', { override: null, saved: 'nonsense', ...rtx4090 }), 'ultra', 'a bad saved value is auto')
  assert.equal(budgetTierFor('desktop', { override: null, saved: null }), 'desktop')
})
check('tier resolution level 1 (?tier=): the override beats the saved choice and the hardware; ?tier=auto skips the saved choice', () => {
  assert.equal(budgetTierFor('desktop', { override: 'tablet', saved: 'ultra', ...rtx4090 }), 'tablet')
  assert.equal(budgetTierFor('phone', { override: 'xr', saved: 'desktop' }), 'xr')
  assert.equal(budgetTierFor('desktop', { override: 'phone', saved: 'auto', xr: true }), 'phone')
  assert.equal(budgetTierFor('desktop', { override: 'auto', saved: 'phone', ...rtx4090 }), 'ultra', '?tier=auto ignores the saved tier and detects')
  assert.equal(budgetTierFor('desktop', { override: 'bogus', saved: 'phone' }), 'phone', 'a bad override is no override')
  assert.equal(budgetTierFor('desktop', { override: '', saved: 'auto' }), 'desktop')
})
check('tier resolution defaults to the page\'s own ?tier= and stored choice (none under Node: automatic)', () => {
  assert.equal(budgetTierFor('desktop'), 'desktop'); assert.equal(budgetTierFor('desktop', rtx4090), 'ultra')
})

// --- 2. Velocity-biased lookahead --------------------------------------------------------------------------------
const at150 = cellsPerS(150)
for (const tier of ['desktop', 'ultra', 'xr']) {
  check(`${tier}: 150 mph looks 350-500 m ahead`, () => {
    const a = lookahead(at150, 0, lookaheadOf(tier))
    assert.ok(a.metres >= 350 && a.metres <= 500, `${tier}: ${a.metres.toFixed(0)} m`)
    assert.ok(Math.abs(a.speed - 67.056) < 0.01)
    assert.ok(a.dx > 0 && a.dz === 0 && Math.abs(a.dx - a.metres * 10) < 1e-6)
  })
}
check('phone and tablet look ahead less, inside their budgets (<= 150 m, <= 300 m)', () => {
  assert.ok(lookahead(at150, 0, lookaheadOf('phone')).metres <= 150)
  assert.ok(lookahead(at150, 0, lookaheadOf('tablet')).metres <= 300)
  assert.ok(lookahead(at150, 0, lookaheadOf('phone')).metres > 0)
})
check('lookahead is clamped by speed: never past maxM however fast, none when parked or walking', () => {
  for (const tier of TIERS) {
    for (const mph of [0, 3, 8, 14, 30, 60, 100, 150, 250, 600, 5000]) {
      const a = lookahead(cellsPerS(mph), 0, lookaheadOf(tier))
      assert.ok(a.metres >= 0 && a.metres <= BUDGETS[tier].lookaheadMaxM + 1e-9, `${tier} ${mph} mph: ${a.metres}`)
      assert.ok(Math.hypot(a.dx, a.dz) <= BUDGETS[tier].lookaheadMaxM * 10 + 1e-6)
    }
    assert.equal(lookahead(0, 0, lookaheadOf(tier)).metres, 0)
    assert.equal(lookahead(14, 0, lookaheadOf(tier)).metres, 0, 'walking pace (1.4 m/s)')
    assert.equal(lookahead(cellsPerS(10), 0, lookaheadOf(tier)).metres, 0, '10 mph (4.5 m/s) is not biased')
  }
  assert.equal(lookahead(NaN, 0, lookaheadOf('desktop')).metres, 0)
  assert.equal(lookahead(Infinity, 0, lookaheadOf('desktop')).metres, 0)
})
check('lookahead grows smoothly with speed (non-decreasing, no jump at the fade edges) and points along the velocity', () => {
  let last = 0
  for (let mph = 0; mph <= 200; mph += 0.5) {
    const m = lookahead(cellsPerS(mph), 0, lookaheadOf('desktop')).metres
    assert.ok(m >= last - 1e-9, `${mph} mph`)
    assert.ok(m - last < 12, `step at ${mph} mph: ${m - last}`)
    last = m
  }
  const d = lookahead(cellsPerS(90) * 0.6, cellsPerS(90) * 0.8, lookaheadOf('ultra'))
  assert.ok(Math.abs(d.dx / Math.hypot(d.dx, d.dz) - 0.6) < 1e-9 && Math.abs(d.dz / Math.hypot(d.dx, d.dz) - 0.8) < 1e-9)
})
check('streamCentre shifts the prefetch centre forward and leaves a parked eye where it is', () => {
  const still = streamCentre(5000, 7000, 0, 0, 'desktop')
  assert.deepEqual([still.x, still.z], [5000, 7000])
  const fast = streamCentre(5000, 7000, 0, -at150, 'desktop')
  assert.equal(fast.x, 5000)
  assert.ok(fast.z < 7000 - 3500 && fast.z > 7000 - 5000, `z ${fast.z}`)
})
check('velocity tracker: follows a 150 mph car, ignores a teleport, ignores repeats within a frame', () => {
  const tr = createVelocityTracker()
  let x = 1000
  let v
  for (let i = 0; i <= 120; i++) { v = tr.update(x, 0, i * 16.667); x += at150 / 60 }
  assert.ok(Math.abs(v[0] - at150) / at150 < 0.03, `vx ${v[0]} vs ${at150}`)
  assert.ok(Math.abs(v[1]) < 1)
  const same = [...tr.update(x, 0, 120 * 16.667)]
  assert.deepEqual(same, [...v], 'a second pass in the same frame changes nothing')
  const after = tr.update(x + 900_000, 0, 121 * 16.667) // 90 km in one frame: a cut, not a drive
  assert.deepEqual([...after], [0, 0])
  const tr2 = createVelocityTracker()
  tr2.update(0, 0, 0)
  assert.deepEqual([...tr2.update(10, 0, 5000)], [0, 0], 'a tab coming back after seconds')
})
const boxX = (x0, size = 5000) => ({ lo: [x0, -1000, -size / 2], hi: [x0 + size, 4000, size / 2] })
check('far.ts prefetchAway: a tile ahead of a fast eye asks as if under it, one behind asks as far as it is', () => {
  const eye = [0, 500, 0]
  const lead = lookahead(at150, 0, lookaheadOf('desktop'))
  const front = boxX(3500), back = boxX(-8500)
  const d = (t) => boxAway(eye[0], eye[1], eye[2], t.lo, t.hi)
  assert.equal(d(front), 3500); assert.equal(d(back), 3500)
  assert.equal(prefetchAway(d(front), eye[0], eye[1], eye[2], lead.dx, lead.dz, front.lo, front.hi), 0, 'ahead: within the 402 m reach')
  assert.equal(prefetchAway(d(back), eye[0], eye[1], eye[2], lead.dx, lead.dz, back.lo, back.hi), 3500, 'behind: unchanged')
  assert.equal(prefetchAway(d(front), eye[0], eye[1], eye[2], 0, 0, front.lo, front.hi), 3500, 'parked: unchanged')
})
check('far.ts: at 150 mph the prefetched ring (tiles within 600 m) grows ahead of the car and not behind it', () => {
  const lead = lookahead(at150, 0, lookaheadOf('desktop'))
  const count = (dx, dz) => {
    let ahead = 0, behind = 0
    for (let tx = -20; tx < 20; tx++) for (let tz = -20; tz < 20; tz++) {
      const lo = [tx * 5000, 0, tz * 5000], hi = [tx * 5000 + 5000, 4000, tz * 5000 + 5000]
      const near = prefetchAway(boxAway(2500, 500, 2500, lo, hi), 2500, 500, 2500, dx, dz, lo, hi) < 6000
      if (!near) continue
      if (tx * 5000 + 2500 > 2500) ahead++; else behind++
    }
    return { ahead, behind }
  }
  const moving = count(lead.dx, lead.dz), parked = count(0, 0)
  assert.ok(moving.ahead >= 2 * parked.ahead, `moving ${JSON.stringify(moving)} vs parked ${JSON.stringify(parked)}`)
  assert.equal(moving.behind, parked.behind, 'nothing is added behind')
  assert.ok(Math.abs(parked.ahead - parked.behind) <= 4, `parked is even: ${JSON.stringify(parked)}`)
})
check('far.ts and bay.ts are wired: far prefetches by prefetchAway, bay.near/warm take a velocity', () => {
  const far = readFileSync(new URL('../page/far.ts', import.meta.url), 'utf8')
  const bay = readFileSync(new URL('../page/bay.ts', import.meta.url), 'utf8')
  const tiles = readFileSync(new URL('../page/bay/tiles.ts', import.meta.url), 'utf8')
  assert.ok(far.includes('prefetchAway(d, ex, ey, ez, leadX, leadZ'))
  assert.ok(far.includes('d: dPre'))
  assert.ok(/export const near = .*velocity\?/.test(bay) && /async function warm\(.*velocity\?/.test(tiles))
})

// --- 3. Quality / Performance and frame pacing -------------------------------------------------------------------
check('quality is a locked 30 fps with a 180 degree shutter (1/60 s) on phone, tablet, desktop and ultra', () => {
  for (const tier of ['phone', 'tablet', 'desktop', 'ultra']) {
    const p = perfProfile(tier, 'quality')
    assert.equal(p.targetFps, 30); assert.equal(p.locked, true)
    assert.equal(p.shutterAngle, 180)
    assert.equal(p.look.motionBlur, 0.5)
    assert.ok(Math.abs((p.shutterAngle / 360 / p.targetFps) - 1 / 60) < 1e-12, 'exposure is 1/60 s')
    assert.ok(p.look.motionBlurMaxPx >= 4 && p.look.motionBlurMaxPx <= 48, "inside glow.ts's clamp")
  }
})
check('performance is 60+ fps, unlocked, with a lighter shutter than quality', () => {
  for (const tier of TIERS) {
    const p = perfProfile(tier, 'performance'), q = perfProfile(tier, 'quality')
    assert.ok(p.targetFps >= 60 && p.locked === false, tier)
    assert.ok(p.look.motionBlur <= q.look.motionBlur && p.look.motionBlur >= 0 && p.look.motionBlur <= 1, tier)
    assert.ok(p.floorFps >= 30 && p.floorFps <= p.targetFps)
  }
  assert.equal(perfProfile('phone', 'performance').look.motionBlur, 0, 'a phone spares the blur pass')
  assert.equal(perfProfile('ultra', 'performance').targetFps, 120)
})
check('xr: both modes hold the 72 fps stereo floor and draw no motion blur', () => {
  for (const mode of ['quality', 'performance']) {
    const p = perfProfile('xr', mode)
    assert.ok(p.targetFps >= 72 && p.floorFps >= 72, mode)
    assert.equal(p.look.motionBlur, 0)
  }
  assert.equal(profileOf('xr', 'quality').tier, 'xr')
})
check('sim runs at 120 Hz (desktop, xr) or 240 Hz (ultra), 60 on phones/tablets/igpu, apart from the frame rate', () => {
  assert.deepEqual(TIERS.map((t) => PACE[t].simHz), [60, 60, 60, 120, 240, 120])
  assert.equal(perfProfile('igpu', 'quality').look.motionBlur, 0, 'igpu spares motion blur in quality too')
  assert.equal(perfProfile('igpu', 'performance').look.motionBlur, 0, 'igpu spares motion blur in performance')
  for (const t of TIERS) for (const m of ['quality', 'performance']) assert.equal(perfProfile(t, m).simHz, PACE[t].simHz)
})
check('shutterBlur calibrates: 0 deg none, 180 deg half a frame, 360 deg a whole one, clamped', () => {
  assert.equal(shutterBlur(0), 0); assert.equal(shutterBlur(180), 0.5); assert.equal(shutterBlur(360), 1); assert.equal(shutterBlur(720), 1); assert.equal(shutterBlur(-5), 0)
})
check('mode selector: parse, default performance, stored choice, a blocked store is the default', () => {
  assert.equal(parseMode('quality'), 'quality'); assert.equal(parseMode('performance'), 'performance'); assert.equal(parseMode('ultra'), null); assert.equal(parseMode(null), null)
  const store = new Map()
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v) }
  assert.equal(readMode(storage), 'performance')
  assert.equal(writeMode('quality', storage), true)
  assert.equal(readMode(storage), 'quality')
  store.set('vw.perfmode', 'garbage'); assert.equal(readMode(storage), 'performance')
  const blocked = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }
  assert.equal(readMode(blocked), 'performance'); assert.equal(writeMode('quality', blocked), false)
  assert.equal(readMode(null), 'performance'); assert.equal(writeMode('quality', null), false)
})
/** Refreshes of a display at `hz` with Gaussian rAF jitter (`sd` ms, Box-Muller, seeded): Gate 1 measured sd 1.07 ms (#704). */
const refreshes = (hz, seconds, sd, seed = 11) => {
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const out = []
  for (let i = 0; i < hz * seconds; i++) out.push(i * (1000 / hz) + sd * Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd()))
  return out
}
/** Each admitted interval in whole refreshes. */
const vsyncsOf = (times, hz) => times.slice(1).map((t, i) => Math.round((t - times[i]) / (1000 / hz)))
/** A display refreshing at `hz` with a little deterministic jitter; counts what a pacer lets through over `seconds`. */
const run = (fps, hz, seconds, jitter = 0.8, rounding = fps === 30 ? LOCK_ROUNDING.quality : LOCK_ROUNDING.performance) => {
  const pacer = createFramePacer(fps, rounding)
  const times = []
  let seed = 7
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  for (let i = 0; i < hz * seconds; i++) {
    const now = i * (1000 / hz) + (rnd() - 0.5) * 2 * jitter
    if (pacer.due(now)) times.push(now)
  }
  return times
}
check('frame time math before any refresh is seen (60 Hz assumed): 30 fps = 2 refreshes, 33.33 ms; 60 and over = every refresh', () => {
  assert.ok(Math.abs(createFramePacer(30).interval - 33.3333) < 1e-3)
  assert.equal(createFramePacer(30).vsyncs, 2)
  assert.ok(Math.abs(createFramePacer(60).interval - 16.6667) < 1e-3)
  assert.equal(createFramePacer(120).vsyncs, 1, '120 asked of a 60 Hz screen is every refresh')
  assert.equal(createFramePacer(0).interval, 0)
})
check('the divisor table the owner approved (#704): Quality at least 30, Performance the nearest 60, a whole fraction of the refresh', () => {
  const q = (hz) => hz / refreshesPerFrame(hz, 30, LOCK_ROUNDING.quality), p = (hz) => hz / refreshesPerFrame(hz, 60, LOCK_ROUNDING.performance)
  assert.deepEqual([165, 144, 120, 60].map(q), [33, 36, 30, 30])
  assert.deepEqual([165, 144, 120, 60].map(p), [55, 72, 60, 60])
  // A reading a little off the panel's rate does not flip the lock (a 60 Hz panel read at 58.6 or 61.4 Hz, 144 at 143.9 or 144.1).
  for (const hz of [58.6, 59.94, 61.4]) assert.equal(refreshesPerFrame(hz, 30, LOCK_ROUNDING.quality), 2, `${hz} Hz`)
  for (const hz of [143.9, 144.1]) { assert.equal(refreshesPerFrame(hz, 60, LOCK_ROUNDING.performance), 2); assert.equal(refreshesPerFrame(hz, 30, LOCK_ROUNDING.quality), 4) }
  for (const hz of [164.5, 165.5]) { assert.equal(refreshesPerFrame(hz, 60, LOCK_ROUNDING.performance), 3); assert.equal(refreshesPerFrame(hz, 30, LOCK_ROUNDING.quality), 5) }
  assert.equal(refreshesPerFrame(165, 0), 1, 'Max is every refresh')
})
/** A pacer at `fps` fed a display at `hz` (Gaussian jitter `sd`), from the first refresh: its drawn frames' refresh counts, after the first second. */
const lockOn = (hz, fps, rounding, seconds = 20, sd = 0.3) => {
  const p = createFramePacer(fps, rounding)
  const t = refreshes(hz, seconds, sd).filter((now) => p.due(now))
  return { p, v: vsyncsOf(t.filter((x) => x > 1000), hz), drawn: t.length }
}
check('the divisor pacer on 60, 120, 144 and 165 Hz: it measures the refresh and draws every n-th one, n from the table (#704)', () => {
  for (const [hz, nq, np] of [[60, 2, 1], [120, 4, 2], [144, 4, 2], [165, 5, 3]]) {
    for (const [mode, fps, n] of [['quality', 30, nq], ['performance', 60, np]]) {
      const { p, v } = lockOn(hz, fps, LOCK_ROUNDING[mode])
      assert.ok(Math.abs(p.period - 1000 / hz) < 0.05, `${hz} Hz ${mode}: measured ${p.period} ms`)
      assert.equal(p.vsyncs, n, `${hz} Hz ${mode}`)
      assert.ok(Math.abs(p.lockedFps - hz / n) < 0.3, `${hz} Hz ${mode}: lockedFps ${p.lockedFps}`)
      assert.equal(v.filter((k) => k !== n).length, 0, `${hz} Hz ${mode}: refresh counts ${[...new Set(v)].join(', ')} (want only ${n})`)
    }
  }
})
check('a page always behind (every drawn frame 4 refreshes at 165 Hz) keeps the refresh it measured, and the lock with it', () => {
  const p = createFramePacer(60, LOCK_ROUNDING.performance), ms = 1000 / 165
  let i = 0
  for (; i < 165; i++) p.due(i * ms) // a light page: every refresh offered, 165 Hz learned
  assert.ok(Math.abs(p.period - ms) < 0.02)
  // Heavy: the browser offers only every fourth refresh (each one drawn, all late).
  // (The first may fall a refresh after the light page's last frame, early, and be let go by.)
  let drawn = 0
  for (let k = 0; k < 400; k++, i += 4) if (p.due(i * ms)) drawn++
  assert.ok(drawn >= 399, `${drawn} of 400 drawn`)
  assert.ok(Math.abs(p.period - ms) < 0.02, `still ${ms.toFixed(3)} ms, not ${p.period}`)
  assert.equal(p.vsyncs, 3, '55 fps is still the lock')
})
check('moved to another display: 165 Hz to 60 Hz is measured again (the meter alone, and after redetect at once)', () => {
  const p = createFramePacer(30, LOCK_ROUNDING.quality)
  let t = 0
  for (let i = 0; i < 330; i++) p.due((t += 1000 / 165))
  assert.equal(p.lockedFps, 33)
  // On its own: a 60 Hz run is no whole multiple of 6.06 ms, and two estimates in a row agree on it.
  for (let i = 0; i < 120; i++) p.due((t += 1000 / 60))
  assert.ok(Math.abs(p.period - 1000 / 60) < 0.05, `re-measured ${p.period}`)
  assert.equal(p.lockedFps, 30)
  // And 60 to 120 Hz after redetect (the window's screen changed, features/pacing.ts): the first estimate is taken.
  p.redetect()
  for (let i = 0; i < 40; i++) p.due((t += 1000 / 120))
  assert.ok(Math.abs(p.period - 1000 / 120) < 0.05, `after redetect ${p.period}`)
  assert.equal(p.vsyncs, 4)
})
check('the refresh meter shared by a new rate keeps what it measured (features/pacing.ts makes a pacer per rate)', () => {
  const meter = createRefreshMeter()
  const a = createFramePacer(30, LOCK_ROUNDING.quality, meter)
  for (let i = 0; i < 100; i++) a.due(i * (1000 / 144))
  const b = createFramePacer(60, LOCK_ROUNDING.performance, meter)
  assert.ok(Math.abs(b.period - 1000 / 144) < 0.05)
  assert.equal(b.lockedFps, 72)
})
/**
 * A page on a display at `hz` under Performance's lock and the climber, `cost(t, ms since the last frame)` = [thread, card] ms a frame.
 * A frame that costs more than its slot is on time only at the refresh after it is done: the next is that much later.
 */
const climbOn = (hz, seconds, cost, climber = createLockClimber()) => {
  const p = createFramePacer(60, LOCK_ROUNDING.performance), ms = 1000 / hz, drawn = []
  let busyTo = 0, last = 0
  for (let i = 0; i < hz * seconds; i++) {
    const t = i * ms
    if (t < busyTo - 1e-6) { p.period; continue } // the page is still at the last frame: this refresh is not offered
    p.climb(climber.refreshes)
    if (!p.due(t)) continue
    const [cpu, gpu] = cost(t)
    if (last) climber.frame({ nowMs: t, base: p.vsyncs, periodMs: p.period, cpuMs: cpu, gpuMs: gpu, gapMs: t - last })
    drawn.push([t, p.climbed || p.vsyncs]); last = t
    busyTo = t + Math.max(cpu, gpu)
  }
  const rate = (from, to) => drawn.filter(([t]) => t >= from * 1000 && t < to * 1000).length / (to - from)
  // (Past the first moments, while the refresh itself is being measured.)
  const changes = drawn.filter(([t, n], i) => t > 300 && n !== drawn[i - 1][1]).map(([t, n]) => [Math.round(t / 100) / 10, n])
  return { rate, changes, drawn }
}
check('Performance climbs over its lock where the frames fit: 55 to 82 to 165 on 165 Hz, 60 to 120 on 120 Hz, a refresh at a time (#2272, #2590)', () => {
  const light = climbOn(165, 20, () => [3, 4])
  assert.deepEqual(light.changes.map(([, n]) => n), [2, 1], `it went ${JSON.stringify(light.changes)}`)
  assert.ok(light.changes[1][0] < 6, `there by ${light.changes[1][0]} s`)
  assert.ok(Math.abs(light.rate(10, 20) - 165) < 1, `${light.rate(10, 20)} a second`)
  const mid = climbOn(165, 20, () => [6, 9.5])
  assert.deepEqual(mid.changes.map(([, n]) => n), [2])
  assert.ok(Math.abs(mid.rate(10, 20) - 82.5) < 0.6, `${mid.rate(10, 20)} a second`)
  const gaps = mid.drawn.filter(([t]) => t > 10000).map(([t], i, a) => i ? Math.round((t - a[i - 1][0]) / (1000 / 165)) : 2)
  assert.ok(gaps.every((g) => g === 2), 'every frame two refreshes long')
  assert.ok(Math.abs(climbOn(120, 20, () => [3, 5]).rate(10, 20) - 120) < 1)
  assert.deepEqual(climbOn(60, 10, () => [3, 5]).changes, [], '60 is every refresh of 60 Hz already')
})
check('a scene that does not fit stays at the lock, whichever of the thread and the card is the slow one', () => {
  for (const c of [[6, 11.5], [11.5, 6]]) {
    const r = climbOn(165, 20, () => c)
    assert.deepEqual(r.changes, []); assert.ok(Math.abs(r.rate(2, 20) - 55) < 0.5)
  }
  // Nine frames in ten that fit are not enough: the tenth would be late.
  let i = 0
  assert.deepEqual(climbOn(165, 20, () => [6, ++i % 10 ? 8 : 14]).changes, [])
})
check('a climb that turns out late goes back at once, and tries again less and less often: no going to and fro at the edge', () => {
  // What it hears (8 ms) is not what it gets once the card is asked for more: one frame in four takes 14.
  let i = 0, fast = false
  const c = createLockClimber(), r = climbOn(165, 90, () => { fast = c.refreshes === 2; return [5, fast && ++i % 4 === 0 ? 14 : 8] }, c)
  const ups = r.changes.filter(([, n]) => n === 2).map(([t]) => t), downs = r.changes.filter(([, n]) => n === 3).map(([t]) => t)
  assert.ok(downs[0] - ups[0] < 0.6, `back after ${(downs[0] - ups[0]).toFixed(2)} s`)
  assert.ok(ups.length <= 5, `${ups.length} tries in 90 s: ${ups}`)
  for (let k = 2; k < ups.length; k++) assert.ok(ups[k] - ups[k - 1] > 1.6 * (ups[k - 1] - ups[k - 2]) - 1.5, `tries at ${ups}`)
})
check('the governor\'s lock is over the climb: held to fewer frames, the pacer does not climb', () => {
  const p = createFramePacer(60, LOCK_ROUNDING.performance)
  for (let i = 0; i < 165; i++) p.due(i * (1000 / 165))
  p.climb(2); assert.equal(p.climbed, 2); assert.equal(p.vsyncs, 3); assert.ok(Math.abs(p.interval - 3000 / 165) < 0.05, 'the mode\'s own frame stays the budget')
  p.hold(4); assert.equal(p.climbed, 0); assert.equal(p.held, 4)
  p.hold(0); assert.equal(p.climbed, 2)
  p.climb(3); assert.equal(p.climbed, 0, 'no fewer refreshes than the lock is no climb')
})
check('30 fps lock on a 60 Hz display (jittered): exactly 30 frames a second, 33.3 ms apart', () => {
  const t = run(30, 60, 10)
  assert.ok(Math.abs(t.length - 300) <= 1, `${t.length} frames in 10 s`)
  for (let i = 1; i < t.length; i++) assert.ok(Math.abs(t[i] - t[i - 1] - 33.333) < 2.5, `gap ${t[i] - t[i - 1]}`)
})
check('30 fps lock on 120 Hz, 60 on 60 Hz: exactly 30 and 60 a second; on 144 Hz the whole fractions, 36 and 72 (no drift)', () => {
  assert.ok(Math.abs(run(30, 120, 10).length - 300) <= 1)
  assert.ok(Math.abs(run(30, 144, 10).length - 360) <= 2, `${run(30, 144, 10).length}`)
  assert.equal(run(60, 60, 10, 0).length, 600)
  assert.ok(Math.abs(run(60, 144, 10).length - 720) <= 2, `${run(60, 144, 10).length}`)
})
check('a stall restarts the schedule: no burst of catch-up frames afterwards', () => {
  const p = createFramePacer(30)
  assert.equal(p.due(0), true); assert.equal(p.due(33.4), true); assert.equal(p.due(66.7), true)
  assert.equal(p.due(1500), true, 'the first frame after a 1.4 s stall')
  assert.equal(p.due(1516.7), false, 'the next refresh waits')
  assert.equal(p.due(1533.4), true)
  p.reset(); assert.equal(p.due(2000), true); assert.equal(p.due(2001), false)
})
check('30 on 60 Hz with Gaussian rAF jitter (sd 1.2 ms): every frame two refreshes apart for a minute (#704)', () => {
  const p = createFramePacer(30)
  const t = refreshes(60, 60, 1.2).filter((now) => p.due(now))
  const v = vsyncsOf(t, 60)
  const off = v.filter((n) => n !== 2).length
  assert.equal(off, 0, `${off} of ${v.length} intervals were not two refreshes: ${[...new Set(v)].join(', ')}`)
})
check('30 on a display a little off 60 Hz (59.9 and 60.1, jittered): no refresh skipped as the schedule drifts (#704)', () => {
  for (const hz of [59.9, 60.1]) {
    const p = createFramePacer(30)
    const v = vsyncsOf(refreshes(hz, 120, 0.8).filter((now) => p.due(now)), hz)
    assert.equal(v.filter((n) => n !== 2).length, 0, `${hz} Hz: ${[...new Set(v)].join(', ')}`)
  }
})
check('a refresh the browser never offered: the late frame restarts the schedule, no 17 ms catch-up frame (#704)', () => {
  const p = createFramePacer(30)
  const ms = 1000 / 60
  for (let i = 0; i <= 20; i++) p.due(i * ms) // learn 60 Hz, frames at 0, 2, 4 ... 20
  // Refresh 22 (the due one) is not offered: the GPU was behind. Refresh 23 is late, and is drawn.
  assert.equal(p.due(23 * ms), true, 'the late frame is drawn at once')
  assert.equal(p.due(24 * ms), false, 'one refresh after a late frame is not a frame (it was: 50 ms then 17 ms)')
  assert.equal(p.due(25 * ms), true, 'a whole interval after the late frame')
  assert.equal(p.due(26 * ms), false)
  assert.equal(p.due(27 * ms), true)
})
check('30 on 120 Hz: the pacer learns the refresh and draws every fourth one, jittered (#704)', () => {
  const p = createFramePacer(30)
  const t = refreshes(120, 20, 0.6).filter((now) => p.due(now))
  assert.ok(Math.abs(p.period - 1000 / 120) < 0.3, `learned ${p.period}`)
  // (Its first estimate comes after 16 refreshes, the fifth frame: the frames before it are on the 60 Hz it assumed.)
  const v = vsyncsOf(t, 120).slice(6)
  assert.equal(v.filter((n) => n !== 4).length, 0, `${[...new Set(v)].join(', ')}`)
})
check('fixed step: 120 Hz at 60 fps is 2 steps a frame, 240 Hz at 30 fps is 8, alpha stays in [0, 1)', () => {
  const a = createFixedStep(120)
  for (let i = 0; i < 600; i++) { const r = a.advance(1000 / 60); assert.equal(r.steps, 2); assert.ok(r.alpha >= 0 && r.alpha < 1) }
  const b = createFixedStep(240)
  for (let i = 0; i < 300; i++) { const r = b.advance(1000 / 30); assert.equal(r.steps, 8); assert.equal(r.dt, 1 / 240) }
})
check('fixed step is independent of the frame rate: the same sim time gives the same state at 30, 60 and 144 fps', () => {
  const sim = (hz, fps) => {
    const f = createFixedStep(hz)
    let x = 0, v = 20, steps = 0
    for (let i = 0; i < fps * 10; i++) { const r = f.advance(1000 / fps); for (let k = 0; k < r.steps; k++) { v += -9.81 * r.dt * 0.01; x += v * r.dt; steps++ } }
    return { x, steps }
  }
  for (const hz of [120, 240]) {
    const base = sim(hz, 60)
    for (const fps of [30, 144, 75]) { const s = sim(hz, fps); assert.ok(Math.abs(s.steps - base.steps) <= 1, `${hz} Hz @ ${fps}: ${s.steps} vs ${base.steps}`); assert.ok(Math.abs(s.x - base.x) < 0.5, `x ${s.x} vs ${base.x}`) }
    assert.ok(Math.abs(base.steps - hz * 10) <= 1)
  }
})
check('fixed step: a long hitch is clamped and its excess steps dropped, never a spiral', () => {
  const f = createFixedStep(240)
  const r = f.advance(5000)
  assert.ok(r.steps <= 24, `${r.steps} steps`)
  assert.equal(r.steps, 24)
  assert.equal(r.dropped, 0, 'the 100 ms clamp is already within the step cap')
  const tight = createFixedStep(240, 1000, 10)
  const t = tight.advance(1000)
  assert.equal(t.steps, 10); assert.ok(t.dropped > 0)
  assert.ok(tight.advance(1000 / 60).alpha < 1)
  assert.equal(createFixedStep(120).advance(-5).steps, 0)
})
check('render interpolation: blend(prev, cur, alpha) is exact at 0, 1 and between', () => {
  const out = [0, 0, 0]
  blend([0, 10, -4], [10, 20, 4], 0, out); assert.deepEqual(out, [0, 10, -4])
  blend([0, 10, -4], [10, 20, 4], 1, out); assert.deepEqual(out, [10, 20, 4])
  blend([0, 10, -4], [10, 20, 4], 0.25, out); assert.deepEqual(out, [2.5, 12.5, -2])
  const f = createFixedStep(120), prev = [0], cur = [0], pic = [0]
  let simT = 0
  const r = f.advance(20) // 20 ms: 2 steps of 8.33 ms, 3.33 ms left over: alpha 0.4
  for (let k = 0; k < r.steps; k++) { prev[0] = cur[0]; simT += r.dt * 1000; cur[0] = simT }
  blend(prev, cur, r.alpha, pic)
  const step = 1000 / 120
  assert.ok(Math.abs(pic[0] - (simT - step + step * r.alpha)) < 1e-9 && Math.abs(r.alpha - 0.4) < 1e-6)
})


// --- Refresh handling across displays and the divisor table (#704) --------------------------------------------------
/** Quality's and Performance's refresh counts on a display, the way the pacing feature asks (Performance is held to 1.5 times Quality's rate). */
const QUALITY_FPS = 30
const vq = (hz) => refreshesPerFrame(hz, QUALITY_FPS, LOCK_ROUNDING.quality)
const vp = (hz) => refreshesPerFrame(hz, 60, LOCK_ROUNDING.performance, QUALITY_FPS)
check('the divisor table: every refresh asked of the whole-fraction rule, Quality and Performance in frames a second', () => {
  // The rule. Quality is the whole fraction of the refresh at or just over 30 (never under 30 by more than the 5% of measuring
  // noise): 33 on 165 Hz, 36 on 144, 37.5 on 75. Performance is the whole fraction nearest 60 (45 on 90 Hz, 50 on 100),
  // a tie going to the higher rate (144 Hz: 72 and 48 are equally near), and at least 1.5 times Quality's: where the
  // screen cannot give that (50 Hz) it is Quality's.
  // A variable-refresh panel (ProMotion, VRR) is the refresh its rAF cadence arrives at: steady 120 Hz is 30 and 60.
  const table = [
    // [refresh Hz, Quality fps, Performance fps]
    [50, 50, 50],
    [60, 30, 60],
    [75, 37.5, 75],
    [90, 30, 45],
    [100, 100 / 3, 50],
    [120, 30, 60],
    [144, 36, 72],
    [165, 33, 55],
    [240, 30, 60],
  ]
  for (const [hz, q, p] of table) {
    assert.ok(Math.abs(hz / vq(hz) - q) < 1e-9, `${hz} Hz Quality ${hz / vq(hz)} not ${q}`)
    assert.ok(Math.abs(hz / vp(hz) - p) < 1e-9, `${hz} Hz Performance ${hz / vp(hz)} not ${p}`)
  }
})
check('the divisor rule holds on every refresh from 30 to 480 Hz: Quality at least 30, Performance never under Quality and 1.5 times it where it is more', () => {
  for (let hz = 30; hz <= 480; hz += 0.5) {
    const q = hz / vq(hz), p = hz / vp(hz)
    assert.ok(q >= 30 * 0.95 || hz < 30, `${hz} Hz Quality ${q}`)
    assert.ok(p >= q - 1e-9, `${hz} Hz Performance ${p} under Quality ${q}`)
    assert.ok(Math.abs(p - q) < 1e-9 || p >= q * PERFORMANCE_OVER_QUALITY - 1e-9, `${hz} Hz Performance ${p} is under 1.5 times Quality ${q}`)
  }
})
/** A pacer fed `hz` for `seconds` from `t`, jittered; returns the time after, and the (lockedFps, refreshHz) it showed after each refresh. */
const feed = (p, hz, seconds, t = 0, sd = 0.3, seed = 5) => {
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
  const seen = []
  for (let i = 0; i < hz * seconds; i++) {
    t += 1000 / hz
    p.due(t + sd * Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd()))
    seen.push([p.lockedFps, p.refreshHz])
  }
  return { t, seen }
}
const modePacer = (mode, meter) => (mode === 'quality' ? createFramePacer(30, LOCK_ROUNDING.quality, meter) : createFramePacer(60, LOCK_ROUNDING.performance, meter, QUALITY_FPS))
check('the divisor table end to end: a pacer fed each refresh measures it and locks at the table\'s rate, both modes', () => {
  const rows = [[50, 50, 50], [75, 37.5, 75], [90, 30, 45], [100, 100 / 3, 50], [240, 30, 60], [120, 30, 60]]
  for (const [hz, q, p] of rows) {
    for (const [mode, want] of [['quality', q], ['performance', p]]) {
      const pacer = modePacer(mode)
      feed(pacer, hz, 4)
      assert.ok(Math.abs(pacer.refreshHz - hz) < hz * 0.01, `${hz} Hz ${mode}: measured ${pacer.refreshHz}`)
      assert.ok(Math.abs(pacer.lockedFps - want) < want * 0.01, `${hz} Hz ${mode}: locked ${pacer.lockedFps}, the table says ${want}`)
    }
  }
})
check('moving the window to a display with another refresh: 60 to 165 and 144 to 120 are followed, from the timestamps alone and after redetect', () => {
  for (const [a, b, qa, qb, pa, pb] of [[60, 165, 30, 33, 60, 55], [144, 120, 36, 30, 72, 60], [165, 60, 33, 30, 55, 60]]) {
    for (const mode of ['quality', 'performance']) {
      for (const redetect of [false, true]) {
        const p = modePacer(mode)
        let { t } = feed(p, a, 4)
        assert.ok(Math.abs(p.lockedFps - (mode === 'quality' ? qa : pa)) < 0.4, `${a} Hz first ${p.lockedFps}`)
        if (redetect) p.redetect()
        ;({ t } = feed(p, b, 4, t))
        assert.ok(Math.abs(p.refreshHz - b) < 0.6, `${a} to ${b} Hz ${mode}${redetect ? ' (redetect)' : ''}: ${p.refreshHz} Hz`)
        assert.ok(Math.abs(p.lockedFps - (mode === 'quality' ? qb : pb)) < 0.4, `${a} to ${b} Hz ${mode}${redetect ? ' (redetect)' : ''}: locked ${p.lockedFps}`)
      }
    }
  }
})
check('120 to 60 Hz is a whole multiple, so only the window\'s move (redetect) says it is another display; the timestamps alone read a page that is behind', () => {
  const alone = modePacer('quality')
  let { t } = feed(alone, 120, 4)
  feed(alone, 60, 4, t)
  assert.ok(Math.abs(alone.refreshHz - 120) < 0.6, 'no event: still 120 Hz, as a page 2 refreshes late would read')
  const told = modePacer('quality')
  ;({ t } = feed(told, 120, 4))
  told.redetect()
  feed(told, 60, 4, t)
  assert.ok(Math.abs(told.refreshHz - 60) < 0.6, `after redetect ${told.refreshHz} Hz`)
  assert.ok(Math.abs(told.lockedFps - 30) < 0.4, `${told.lockedFps}`)
})
check('while the refresh is measured again the old lock is kept; it changes once, only when the new refresh is agreed on, never to a rate in between', () => {
  for (const [a, b] of [[165, 60], [60, 165], [144, 120], [120, 60]]) {
    const p = modePacer('quality')
    let { t } = feed(p, a, 4)
    const before = p.lockedFps, interval = p.interval
    p.redetect()
    const { seen } = feed(p, b, 3, t)
    const after = seen[seen.length - 1][0]
    const values = [...new Set(seen.map(([fps]) => fps))]
    // (A refresh refined a hair, 33 then 32.9, is the same lock.)
    assert.deepEqual(values.filter((fps) => Math.abs(fps - before) > 0.5 && Math.abs(fps - after) > 0.5), [], `${a} to ${b} Hz: locks ${values.join(', ')} (before ${before}, after ${after})`)
    // Not at once: a first estimate is only a candidate (two agree), so at least 16 + 16 refreshes go by on the old lock.
    const firstNew = seen.findIndex(([fps]) => Math.abs(fps - before) > 0.5)
    assert.ok(firstNew === -1 || firstNew >= 28, `${a} to ${b} Hz: the lock changed after ${firstNew} refreshes`)
    assert.ok(interval > 0)
  }
})
check('a half-measured display is never locked to: refreshes from two displays mixed (a window half over each) leave the old lock until one cadence is steady', () => {
  const p = modePacer('quality')
  let { t } = feed(p, 165, 4)
  const before = p.lockedFps
  p.redetect()
  const seen = []
  // 20 refreshes of a 60 Hz display, then back to 165, then 60 again, in short runs: no estimate agrees.
  for (let r = 0; r < 6; r++) {
    const a = feed(p, r % 2 ? 165 : 60, 0.2, t); t = a.t; seen.push(...a.seen)
  }
  assert.ok(seen.every(([fps]) => Math.abs(fps - before) < 0.5), `lock moved to ${[...new Set(seen.map(([f]) => f))].join(', ')} on a mixed cadence`)
  const settled = feed(p, 165, 3, t)
  assert.ok(Math.abs(settled.seen[settled.seen.length - 1][0] - before) < 0.4, 'and 165 Hz steady is the lock it had')
})
check('a window spanning two displays: the rAF cadence that arrives is the one locked to, screen metadata or not', () => {
  // The screen says it moved (redetect) but the browser still drives rAF from the first display: the lock stays what it was.
  const same = modePacer('performance')
  let { t } = feed(same, 165, 4)
  same.redetect()
  feed(same, 165, 3, t)
  assert.ok(Math.abs(same.refreshHz - 165) < 0.6 && Math.abs(same.lockedFps - 55) < 0.4, `${same.refreshHz} Hz, ${same.lockedFps} fps`)
  // The screen says nothing but the browser switches the display driving rAF (the window is mostly on the other): it is followed.
  const driven = modePacer('performance')
  ;({ t } = feed(driven, 144, 4))
  feed(driven, 60, 4, t)
  assert.ok(Math.abs(driven.refreshHz - 60) < 0.6 && Math.abs(driven.lockedFps - 60) < 0.4, `${driven.refreshHz} Hz, ${driven.lockedFps} fps`)
})
check('a variable-refresh display (ProMotion, VRR) whose rAF arrives at a steady 120 Hz is a 120 Hz display, whatever the panel can drop to', () => {
  for (const [mode, want] of [['quality', 30], ['performance', 60]]) {
    const p = modePacer(mode)
    // (Frames the page skipped are rAF callbacks that did not come: a few missing timestamps do not move the refresh.)
    let t = 0
    for (let i = 0; i < 120 * 6; i++) { t += 1000 / 120; if (i % 37 !== 5) p.due(t) }
    assert.ok(Math.abs(p.refreshHz - 120) < 1.2 && Math.abs(p.lockedFps - want) < 0.4, `${mode}: ${p.refreshHz} Hz locked ${p.lockedFps}`)
  }
})
check('a page whose graphics card is behind gets its callbacks at any time at all: the refresh it measured, and the lock, stay (#2590)', () => {
  // Clay St on Ultra at 165 Hz, as recorded: two callbacks in five on a refresh, the others 3 to 25 ms apart as they fall.
  let bad = 0
  for (let seed = 1; seed <= 20; seed++) {
    let x = seed * 7919, t = 0
    const chance = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648
    const p = modePacer('performance')
    for (let i = 0; i < 165 * 2; i++) { t += 1000 / 165; p.due(t) }
    for (let i = 0; i < 6000; i++) {
      const behind = i % 1200 > 300
      t += chance() < (behind ? 0.25 : 0.7) ? 1000 / 165 * (chance() < 0.8 ? 1 : 2) : 3 + 22 * chance() ** 1.5
      p.due(t)
      if (Math.abs(p.refreshHz - 165) > 4 || Math.abs(p.lockedFps - 55) > 1.4) { bad++; break }
    }
  }
  assert.equal(bad, 0, `${bad} of 20 minutes lost the refresh`)
  // And one that was first seen in such a stretch is put right by the first good one.
  const late = createRefreshMeter()
  let t = 0
  for (let i = 0; i < 64; i++) { t += [14.5, 14.4, 14.6][i % 3]; late.sample(t) }
  for (let i = 0; i < 165; i++) { t += 1000 / 165; late.sample(t) }
  assert.ok(Math.abs(late.hz - 165) < 1, `${late.hz} Hz`)
})
check('a window that may have moved keeps the refresh it measured until the new one is sure (#2590)', () => {
  // Full screen on the same 165 Hz display, while the graphics card is behind: gaps of any length, none of them the display's.
  const p = modePacer('performance')
  let { t } = feed(p, 165, 4)
  p.redetect()
  for (let round = 0; round < 40; round++) for (let i = 0; i < 16; i++) {
    t += 7 + 0.8 * i; p.due(t)
    assert.ok(Math.abs(p.refreshHz - 165) < 4, `round ${round}: ${p.refreshHz} Hz`)
  }
  // On another display for good it is followed, a whole multiple too.
  feed(p, 82.5, 4, t)
  assert.ok(Math.abs(p.refreshHz - 82.5) < 1, `${p.refreshHz} Hz`)
})
check('a frame that is timed carries the light like any other: the clock waits for one that makes it (#2590)', () => {
  const giTiming = { cascadeBegin: {}, cascadeEnd: {} }
  assert.equal(carriesLight({ giCarry: true, giTiming }, true), true)
  assert.equal(carriesLight({ giCarry: true }, false), false, 'nothing to carry yet')
  assert.equal(carriesLight({ giCarry: true, giReset: true }, true), false)
  assert.equal(carriesLight({ giCarry: true, giForceFull: true }, true), false)
  assert.equal(carriesLight({ giCarry: false }, true), false)
})
check('fog made for one view is not shown over a turned one (#2590)', () => {
  const held = createHeldView(), cells = [160, 90, 64], tanHalf = 0.6
  const look = (yaw, on = 0, roll = 0, aside = 0) => ({ eye: [Math.sin(yaw) * on + Math.cos(yaw) * aside, 17, -Math.cos(yaw) * on + Math.sin(yaw) * aside], forward: [Math.sin(yaw), 0, -Math.cos(yaw)], right: [Math.cos(yaw) * Math.cos(roll), Math.sin(roll), Math.sin(yaw) * Math.cos(roll)], tanHalf })
  assert.equal(held.holds(look(0), 2.6, cells), false, 'none was made yet')
  held.keep(look(0.3))
  assert.equal(held.holds(look(0.3), 2.6, cells), true)
  assert.equal(held.holds(look(0.302), 2.6, cells), true, 'a tenth of a degree is under half a cell')
  assert.equal(held.holds(look(0.32), 2.6, cells), false, 'a degree is not')
  assert.equal(held.holds(look(0.3, 0, 0.05), 2.6, cells), false, 'nor is a view that leans')
  assert.equal(held.holds(look(0.3, 5), 2.6, cells), true, 'half a metre on, at the wheel')
  assert.equal(held.holds(look(0.3, 0, 0, 0.6), 2.6, cells), true, 'a sidestep')
  assert.equal(held.holds(look(0.3, 0, 0, 5), 2.6, cells), false, 'half a metre to the side')
  assert.equal(held.holds(look(0.3, 400), 2.6, cells), false, 'a cut to another place')
  assert.equal(held.holds({ ...look(0.3), tanHalf: 0.5 }, 2.6, cells), false, 'another zoom')
})
check('light and fog carried from frame to frame take turns over 72 frames a second, at least 40 times a second each, and are done every frame under that (#2590)', () => {
  for (const hz of [30, 55, 60, 72, 82.5, 120, 144, 165, 240]) {
    const turns = createTurns(), n = Math.round(hz * 4)
    let light = 0, fog = 0, both = 0
    for (let i = 0; i < n; i++) { turns.next(1000 / hz); if (turns.first) light++; if (turns.second) fog++; if (turns.first && turns.second) both++ }
    if (hz <= 72) assert.equal(both, n, `${hz}: ${both} of ${n}`)
    else assert.ok(both === 0 && light / 4 >= 40 && fog / 4 >= 40 && light / 4 <= 77 && fog / 4 <= 77, `${hz}: light ${light / 4}, fog ${fog / 4} a second, ${both} together`)
  }
  // Uneven frames, a stall and a number that is none: neither is ever left for longer than three frames.
  const turns = createTurns()
  let l = 0, f = 0
  for (const dt of [12, 13, 9, 30, 12, 100, 6, 6, 6, 6, 6, NaN, 12, 12, 0, 12, 12]) { turns.next(dt); l = turns.first ? 0 : l + 1; f = turns.second ? 0 : f + 1; assert.ok(l <= 3 && f <= 3, `${dt}: ${l} ${f}`) }
})
check('frames that come late at a quick pace go on taking turns, and a pace of 60 is one after half a second (#2590)', () => {
  for (const long of [18.2, 24.2]) {
    const turns = createTurns()
    let both = 0, sinceA = 0, sinceB = 0, most = 0
    const next = (dt) => { turns.next(dt); sinceA += dt; sinceB += dt; most = Math.max(most, sinceA, sinceB); if (turns.first) sinceA = 0; if (turns.second) sinceB = 0; return turns.first && turns.second }
    for (let i = 0; i < 40; i++) next(12.1)
    // (A crash: a third of a second of late frames with a short one now and then.)
    for (let i = 0; i < 60; i++) both += next(i % 12 === 11 ? 12.1 : long)
    assert.ok(both === 0 && most <= 50, `${long} ms: ${both} of 60 late frames did both, and one waited ${most.toFixed(0)} ms`)
    let settled = 0
    for (let i = 0; i < 90; i++) { const b = next(16.7); if (i >= 35) settled += b }
    assert.equal(settled, 55, 'at 60 a second every frame does both')
  }
})
check('after a frame with no time over, what may wait waits for two frames at most; at 60 with 12 ms of work it never does (#2590)', () => {
  const run = (frames) => { const s = createSpare(); return frames.map(([dt, spent]) => { s.next(dt, spent); return s.none }) }
  assert.ok(!run(Array(200).fill([16.7, 12])).includes(true), 'a device that is always busy still gets its slices')
  assert.ok(!run(Array(200).fill([12.1, 8])).includes(true), 'nor does a common frame at 82 wait')
  const crash = run([...Array(40).fill([12.1, 7]), ...Array(30).fill([18.2, 13])]).slice(40)
  assert.deepEqual(crash.slice(0, 6), [true, true, false, true, true, false])
  assert.equal(crash.filter((x) => !x).length, 10, 'one frame in three goes on with it')
})
check('a frame-rate limit holds to the whole fraction of the refresh at or under it: 45 on 165 Hz, 100 on 144 Hz, 500 clamps to 360', () => {
  assert.equal(clampLimit(500), 360); assert.equal(clampLimit('500'), 360); assert.equal(clampLimit(5), 20); assert.equal(clampLimit('45.4'), 45)
  assert.equal(clampLimit(''), null); assert.equal(clampLimit('abc'), null); assert.equal(clampLimit(NaN), null); assert.equal(clampLimit(null), null)
  const fpsAt = (hz, typed) => hz / limitRefreshes(hz, typed)
  assert.ok(Math.abs(fpsAt(165, 45) - 41.25) < 1e-9, `45 on 165 Hz is ${fpsAt(165, 45)}`)
  assert.ok(Math.abs(fpsAt(144, 100) - 72) < 1e-9, `100 on 144 Hz is ${fpsAt(144, 100)}`)
  assert.equal(fpsAt(144, clampLimit(500)), 144, '360 on a 144 Hz display is every refresh')
  assert.equal(fpsAt(60, 120), 60, 'more than the display gives is every refresh')
  assert.equal(fpsAt(60, 30), 30); assert.equal(fpsAt(120, 60), 60); assert.equal(fpsAt(165, 60), 55); assert.equal(fpsAt(144, 60), 48)
  for (const hz of [59.94, 60.2, 119.88, 143.9, 144.1, 165]) for (const typed of [20, 30, 45, 60, 100, 120, 240, 360]) {
    const fps = hz / limitRefreshes(hz, typed)
    assert.ok(fps <= typed * 1.06 || typed >= hz, `${typed} on ${hz} Hz is ${fps}: over the limit`)
  }
  // End to end, through a pacer on a measured display.
  const pacer = createFramePacer(45, LIMIT_ROUNDING)
  feed(pacer, 165, 4)
  assert.ok(Math.abs(pacer.lockedFps - 41.25) < 0.4, `${pacer.lockedFps}`)
  const hundred = createFramePacer(100, LIMIT_ROUNDING)
  feed(hundred, 144, 4)
  assert.ok(Math.abs(hundred.lockedFps - 72) < 0.4, `${hundred.lockedFps}`)
})
check('kept resolution (village.resolution) is read whatever version wrote it: v4 keeps setup, autoDetect, base, features and limit; v1-v3 quality/performance migrate to autoDetect', () => {
  assert.deepEqual(readResolutionPrefs({ v: 2, auto: true, scale: 0.7, target: 30 }), { autoDetect: true, auto: true })
  assert.deepEqual(readResolutionPrefs({ v: 2, auto: true, scale: 0.7, target: 60 }), { autoDetect: true, auto: true })
  assert.deepEqual(readResolutionPrefs({ v: 2, auto: true, target: 0 }), { setup: 'custom', autoDetect: false, limit: { fps: 0 }, auto: true })
  assert.deepEqual(readResolutionPrefs({ v: 2, auto: false, scale: 0.5, target: 30 }), { autoDetect: true, auto: false, scale: 0.5 })
  assert.deepEqual(readResolutionPrefs({ auto: true, target: 60 }), { autoDetect: true, auto: true }, 'a v1 with no version')
  assert.deepEqual(readResolutionPrefs({ auto: false, scale: 0.67, target: 30 }), { autoDetect: true, auto: true }, 'a v1 pin at the old landing default is dynamic resolution')
  assert.deepEqual(readResolutionPrefs({ v: 2, auto: false, scale: 0.67, target: 30 }), { autoDetect: true, auto: false, scale: 0.67 }, 'a v2 pin is the player\'s')
  assert.deepEqual(readResolutionPrefs({ v: 3, setup: 'quality', auto: true }), { autoDetect: true, auto: true })
  assert.deepEqual(readResolutionPrefs({ v: 3, setup: 'custom', auto: false, scale: 0.8, limit: { fps: 100 } }), { setup: 'custom', autoDetect: false, auto: false, scale: 0.8, limit: { fps: 100 } })
  assert.deepEqual(readResolutionPrefs({ v: 3, setup: 'custom', auto: true, limit: { fps: 30, from: 'quality' } }), { setup: 'custom', autoDetect: false, auto: true, limit: { fps: 30, from: 'quality' } })
  assert.deepEqual(readResolutionPrefs({ v: 3, setup: 'custom', auto: true, limit: { fps: 0, unlimited: true } }).limit, { fps: 0 })
  assert.deepEqual(readResolutionPrefs({ v: 3, setup: 'custom', auto: true, limit: { fps: 9000 } }).limit, { fps: 360 }, 'a limit kept out of range is clamped')
  assert.deepEqual(readResolutionPrefs({ v: 4, setup: 'min', autoDetect: false, auto: true }), { setup: 'min', autoDetect: false, auto: true })
  assert.deepEqual(readResolutionPrefs({ v: 4, setup: 'ultra', autoDetect: true, auto: true }), { setup: 'ultra', autoDetect: true, auto: true })
  assert.deepEqual(readResolutionPrefs({ v: 4, setup: 'custom', autoDetect: false, base: 'med', features: { gi: true }, limit: { fps: 120 }, auto: false, scale: 0.75 }), { setup: 'custom', autoDetect: false, base: 'med', features: { gi: true }, limit: { fps: 120 }, auto: false, scale: 0.75 })
  assert.equal(readResolutionPrefs({ v: 3, setup: 'custom', limit: { fps: 'x' } }).limit, undefined)
  assert.deepEqual(readResolutionPrefs({ v: 4, setup: 'min', limit: { fps: 100 } }).limit, { fps: 100 }, 'v4 Screen FPS limit is preserved alongside any Graphics preset')
  assert.equal(readResolutionPrefs({ v: 4, setup: 'fast' }).setup, undefined)
  assert.equal(readResolutionPrefs({ v: 2, target: 45 }).setup, undefined, 'a frame rate that was never offered is no preset')
  assert.equal(readResolutionPrefs(null), null); assert.equal(readResolutionPrefs('x'), null)
  assert.deepEqual(parseLimit({ fps: 0 }), { fps: 0 }); assert.equal(parseLimit({ fps: Infinity }), null)
})

console.log(`tiers-streaming: ${n} checks passed`)
