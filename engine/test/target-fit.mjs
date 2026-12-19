// How screen targets size at boot and re-fit when a phone is turned (#1733, engine/page/target-fit.ts).
//
//   node engine/test/target-fit.mjs
//
// The owner's iPhone (440x764 portrait <-> 826x378 landscape, `med`, pinned scale 0.67, report
// fb-20261216-032626Z-ea654d49) died inside `targets_grown` ({from:[880,1528], to:[1107,1528]}):
//   1. Boot allocated 1.0x (880x1528) despite pinned 0.67x (590x1024).
//   2. Per-axis max growth turned landscape 1107x507 into a 1107x1528 union square (3.0x pixel bloat)
//      and TAA 1652x756 into a 1652x1528 square (2.0x pixel bloat), spiking past iOS's 2 GB jetsam ceiling.
// The fixed rule uses `growScaleFor` at boot and on resize, holds still for RESIZE_SETTLE_MS, and re-fits
// both axes (`refit: true`) whenever a union square would exceed the exact target area by > REFIT_UNION_RATIO.
import assert from 'node:assert/strict'
import { REFIT_UNION_RATIO, RESIZE_SETTLE_MS, fittedAllocationSize, growScaleFor, planTargetFit } from '../page/target-fit.ts'
import { BUDGETS } from '../page/bay.ts'
import { NOTABLE_CRASH_EVENTS } from '../page/recorder/recovery-probe.ts'
import { createGtao } from '../page/gtao.ts'
import { ensureGtaoSize, releaseGtaoTargets } from '../page/march/resources.ts'

const ALLOC_SCALE = BUDGETS.phone.maxRenderScale // what graphics-settings.ts allocates for (`allocScale`)

/** What boot and growth allocate for, as graphics-settings.ts `fitOrDrain` asks it. */
const newCap = (canvas, e) => {
  const s = growScaleFor({ pinned: !!e.pinned, scale: e.scale, governorMax: e.governorMax ?? ALLOC_SCALE, allocScale: e.allocScale ?? ALLOC_SCALE })
  return [Math.round(canvas[0] * s), Math.round(canvas[1] * s)]
}
/** The old boot/growth cap: the budget's largest scale, pinned or not. */
const oldCap = (canvas, e) => {
  const s = Math.max(e.allocScale ?? ALLOC_SCALE, e.scale)
  return [Math.round(canvas[0] * s), Math.round(canvas[1] * s)]
}

/** The rule before #1733 (graphics-settings.ts `fit`): grow to the size drawn this frame, at once. */
const oldPlan = ({ draw, alloc }) => (draw[0] > alloc[0] || draw[1] > alloc[1])
  ? { grow: [Math.max(draw[0], alloc[0]), Math.max(draw[1], alloc[1])], draw, settling: false, refit: false }
  : { grow: null, draw, settling: false, refit: false }

/** The union-square rule from the first #1733 pass: settled once, but grew per-axis max into a square. */
const unionPlan = ({ draw, alloc, cap, sinceResizeMs }) => {
  if (draw[0] <= alloc[0] && draw[1] <= alloc[1]) return { grow: null, draw, settling: false, refit: false }
  if (sinceResizeMs < RESIZE_SETTLE_MS) {
    const k = Math.min(alloc[0] / draw[0], alloc[1] / draw[1])
    return { grow: null, draw: [Math.max(1, Math.floor(draw[0] * k)), Math.max(1, Math.floor(draw[1] * k))], settling: true, refit: false }
  }
  return { grow: [Math.max(alloc[0], cap[0], draw[0]), Math.max(alloc[1], cap[1], draw[1])], draw, settling: false, refit: false }
}

/**
 * Frames every 16 ms through `timeline` (canvas device px and governor scale by time); returns the growths,
 * peak allocated pixel count, and largest draw seen outside the allocation.
 */
function run(plan, timeline, endMs, capFor = newCap, bootCapFor = capFor) {
  const at = (t) => { let cur = timeline[0]; for (const e of timeline) if (e.t <= t) cur = e; return cur }
  let canvas = at(0).canvas, changedAt = -Infinity
  const first = at(0)
  const bootDraw = [Math.round(first.canvas[0] * first.scale), Math.round(first.canvas[1] * first.scale)]
  const bootC = bootCapFor(first.canvas, first)
  let alloc = [Math.max(bootDraw[0], bootC[0]), Math.max(bootDraw[1], bootC[1])]
  let peakPixels = alloc[0] * alloc[1]
  const growths = []
  let overflow = 0
  for (let t = 0; t <= endMs; t += 16) {
    const e = at(t)
    if (e.canvas[0] !== canvas[0] || e.canvas[1] !== canvas[1]) { canvas = e.canvas; changedAt = t }
    const draw = [Math.round(canvas[0] * e.scale), Math.round(canvas[1] * e.scale)]
    const c = capFor(canvas, e)
    const cap = [Math.max(draw[0], c[0]), Math.max(draw[1], c[1])]
    const p = plan({ draw, alloc, cap, sinceResizeMs: t - changedAt })
    if (p.grow) {
      growths.push({ t, to: p.grow, refit: Boolean(p.refit) })
      alloc = [...p.grow]
      peakPixels = Math.max(peakPixels, alloc[0] * alloc[1])
    }
    if (p.draw[0] > alloc[0] || p.draw[1] > alloc[1]) overflow++
  }
  return { growths, alloc, peakPixels, overflow }
}

const LAND = [1652, 756], PORT = [756, 1652]
// iOS reports more than one size while it animates a turn; the governor (ceiling 0.67 here, an upscaler preset's) then
// steps the scale back up.
const G = { governorMax: 0.67 }
const turn = [
  { t: 0, canvas: LAND, scale: 0.59, ...G },
  { t: 500, canvas: [1100, 1200], scale: 0.59, ...G },
  { t: 600, canvas: [756, 1500], scale: 0.59, ...G },
  { t: 700, canvas: PORT, scale: 0.59, ...G },
  { t: 2000, canvas: PORT, scale: 0.63, ...G },
  { t: 2500, canvas: PORT, scale: 0.67, ...G },
]

// The old rule: the fault as measured.
assert.equal(ALLOC_SCALE, 1, 'the phone budget allocates for a full-scale frame (bay.ts BUDGETS.phone.maxRenderScale)')
const before = run(oldPlan, turn, 4000, oldCap)
assert.ok(before.growths.length >= 3, `old rule grows ${before.growths.length} times in one turn`)

// The new rule: one refit once the size holds still, exact portrait cap (no union square), and zero governor reallocs.
const after = run(planTargetFit, turn, 4000)
assert.equal(after.growths.length, 1, `one refit a turn: ${JSON.stringify(after.growths)}`)
assert.ok(after.growths[0].t >= 700 + RESIZE_SETTLE_MS, `refit at ${after.growths[0].t} ms, before the size held still`)
assert.equal(after.growths[0].refit, true, 'orientation flip marks refit=true so downstream targets re-fit instead of union-growing')
assert.deepEqual(after.alloc, [Math.round(PORT[0] * 0.67), Math.round(PORT[1] * 0.67)])
assert.equal(after.overflow, 0, 'a frame was drawn larger than what is allocated')

// Exact reproduction of report fb-20261216-032626Z-ea654d49 (iPhone portrait 880x1528 -> landscape 1652x756, pinned 0.67).
const PHONE_PORT = [880, 1528]
const crashTurn = [
  { t: 0, canvas: PHONE_PORT, scale: 0.67, pinned: true },
  { t: 500, canvas: [1248, 1154], scale: 0.67, pinned: true },
  { t: 600, canvas: LAND, scale: 0.67, pinned: true },
]
const prevUnion = run(unionPlan, crashTurn, 2000, newCap, oldCap)
assert.deepEqual(prevUnion.alloc, [1107, 1528], 'previous union rule bloated portrait->landscape to 1107x1528 (3.0x landscape area)')
const fixedCrash = run(planTargetFit, crashTurn, 2000)
assert.equal(fixedCrash.growths.length, 1)
assert.equal(fixedCrash.growths[0].refit, true)
assert.deepEqual(fixedCrash.alloc, [1107, 507], 'fixed rule allocates exact landscape 1107x507 (no 1107x1528 union square)')
assert.ok(fixedCrash.peakPixels <= 610_000, `peak pixels stay <= 610k (got ${fixedCrash.peakPixels} vs old ${prevUnion.peakPixels})`)

// Ten turns back and forth: peak allocated pixels stay flat at single-orientation size (never square-bloating).
const flips = [{ t: 0, canvas: LAND, scale: 0.59, pinned: true }]
for (let i = 0; i < 10; i++) flips.push({ t: 1000 + i * 1000, canvas: i % 2 ? LAND : PORT, scale: 0.59, pinned: true })
const ten = run(planTargetFit, flips, 12000)
const singleOrientPx = Math.round(LAND[0] * 0.59) * Math.round(LAND[1] * 0.59)
assert.equal(ten.peakPixels, singleOrientPx, `ten turns keep peak allocated pixels flat at single-orientation ${singleOrientPx} (got ${ten.peakPixels})`)
assert.equal(ten.growths.length, 10, 'each settled orientation flip re-fits once without intermediate-size thrashing')
assert.equal(ten.overflow, 0)

// A pinned (manual) scale allocates to itself on desktop too (no 4x over-allocation on 4K resize).
const desk = [{ t: 0, canvas: [1280, 720], scale: 0.5, pinned: true }, { t: 100, canvas: [3840, 2160], scale: 0.5, pinned: true }]
assert.deepEqual(run(planTargetFit, desk, 1000).alloc, [1920, 1080], 'pinned 50%, 1280x720 -> 3840x2160')
assert.deepEqual(run(planTargetFit, desk, 1000, oldCap).alloc, [3840, 2160], 'the old cap grew to the full scale')

// Steered with no lower ceiling: portrait turn re-fits to full-scale portrait (756x1652), never 1652x1652 square.
const steeredTurn = [{ t: 0, canvas: LAND, scale: 0.59 }, { t: 100, canvas: PORT, scale: 0.59 }, { t: 1500, canvas: PORT, scale: 1 }]
const steered = run(planTargetFit, steeredTurn, 3000)
assert.equal(steered.growths.length, 1)
assert.deepEqual(steered.alloc, PORT)

// Shared `fittedAllocationSize` rule (used by TAA, march, glow, optics):
// - portrait -> landscape TAA canvas flips to exact 1652x756 (not 1652x1528 union square)
assert.deepEqual(fittedAllocationSize([880, 1528], [1652, 756]), { size: [1652, 756], refit: true })
// - minor address-bar / window wiggle stays grow-only (union/exact <= REFIT_UNION_RATIO)
const minor = fittedAllocationSize([1200, 720], [1250, 700])
assert.equal(minor.refit, false)
assert.deepEqual(minor.size, [1250, 720])
assert.ok((1250 * 720) / (1250 * 700) <= REFIT_UNION_RATIO)

// Settling keeps the frame's shape: it is drawn smaller inside the allocation, not squashed.
const settling = planTargetFit({ draw: [446, 975], alloc: [1107, 507], cap: [507, 1107], sinceResizeMs: 50 })
assert.equal(settling.grow, null)
assert.equal(settling.refit, false)
assert.ok(settling.settling && settling.draw[0] <= 1107 && settling.draw[1] <= 507)
assert.ok(Math.abs(settling.draw[0] / settling.draw[1] - 446 / 975) < 0.01, 'aspect kept while settling')
// A size that fits needs nothing.
assert.deepEqual(planTargetFit({ draw: [400, 300], alloc: [500, 400], cap: [500, 400], sinceResizeMs: 0 }), { grow: null, draw: [400, 300], settling: false, refit: false })

// The crash box hears a resize and a growth (written at once, so `last:` names them if the tab dies there).
assert.ok(NOTABLE_CRASH_EVENTS.has('resize') && NOTABLE_CRASH_EVENTS.has('targets_grown'), 'crash box records resize and targets_grown')

// Phone min must relinquish med backing even though the new draw fits both axes.
const down = { draw: [922, 421], alloc: [1487, 680], cap: [1024, 468], maxPixels: 480_000, sinceResizeMs: RESIZE_SETTLE_MS }
assert.deepEqual(planTargetFit(down).grow, down.cap)
assert.ok(planTargetFit(down).refit)
assert.equal(planTargetFit({ ...down, sinceResizeMs: 10 }).grow, null)
assert.equal(planTargetFit({ ...down, maxPixels: undefined }).grow, null)
for (const scale of [1, 0.9, 0.95, 1]) {
  const draw = down.cap.map(n => Math.round(n * scale))
  assert.equal(planTargetFit({ ...down, alloc: down.cap, draw, cap: draw }).grow, null)
}

// Rotation screen-target release & refit must free GTAO textures and resize in place with ZERO shader/pipeline recompiles (#2114).
{
  const prevGlobals = {
    GPUShaderStage: globalThis.GPUShaderStage,
    GPUBufferUsage: globalThis.GPUBufferUsage,
    GPUTextureUsage: globalThis.GPUTextureUsage,
  }
  globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  globalThis.GPUBufferUsage ??= { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  globalThis.GPUTextureUsage ??= { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  try {
    let shaderModules = 0
    let computePipelines = 0
    let texturesCreated = 0
    let texturesDestroyed = 0
    let lastUniformF32 = null
    const destroyedViews = new WeakSet()
    const checkBindGroupLive = (bg, where) => {
      for (const entry of bg?.entries ?? []) {
        if (entry?.resource && typeof entry.resource === 'object' && destroyedViews.has(entry.resource)) {
          throw new Error(`${where} referenced destroyed texture view (${entry.resource.label})`)
        }
      }
    }
    const stubDevice = {
      createShaderModule() {
        shaderModules++
        return { getCompilationInfo: async () => ({ messages: [] }) }
      },
      createBindGroupLayout(d) { return { label: d?.label } },
      createPipelineLayout(d) { return { label: d?.label } },
      async createComputePipelineAsync(d) { computePipelines++; return { label: d?.label } },
      createBuffer(d) { return { label: d?.label, destroy() {} } },
      createTexture(d) {
        texturesCreated++
        let destroyed = false
        const views = []
        return {
          label: d?.label,
          size: d?.size,
          createView(v) {
            const view = { label: d?.label, view: v ?? null }
            views.push(view)
            if (destroyed) destroyedViews.add(view)
            return view
          },
          destroy() {
            if (!destroyed) {
              destroyed = true
              texturesDestroyed++
              for (const view of views) destroyedViews.add(view)
            }
          },
        }
      },
      createBindGroup(d) {
        const bg = { label: d?.label, entries: d?.entries }
        checkBindGroupLive(bg, `createBindGroup(${d?.label})`)
        return bg
      },
      queue: {
        writeBuffer(_buf, _off, data) {
          if (ArrayBuffer.isView(data)) {
            lastUniformF32 = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
          }
        },
        onSubmittedWorkDone: async () => {},
      },
    }
    const makeEncoder = () => {
      let passes = 0
      return {
        get passes() { return passes },
        beginComputePass() {
          passes++
          return {
            setPipeline() {},
            setBindGroup(_i, bg) { checkBindGroupLive(bg, 'setBindGroup') },
            dispatchWorkgroups() {},
            end() {},
          }
        },
      }
    }
    const gtao = await createGtao(stubDevice, [1652, 756], { halfRes: true, temporal: false, visInput: true, skipPrivateRaw: true })
    assert.equal(shaderModules, 4, 'initial createGtao compiles 4 vis-input shaders')
    assert.equal(computePipelines, 4, 'initial createGtao compiles 4 vis-input compute pipelines')
    assert.equal(gtao.ready, true)
    const initCreated = texturesCreated // 1 dummy normal + 5 screen targets (depthPyramid, raw, denoised, hist0, hist1)
    assert.equal(initCreated, 6)

    const vis0View = { label: 'vis0' }
    const vis1View = { label: 'vis1' }
    const dispatchOnce = (pass, w, h, extra = {}) => {
      const enc = makeEncoder()
      const out = pass.dispatch(enc, {
        vis0: vis0View,
        vis1: vis1View,
        renderSize: [w, h],
        allocSize: [w, h],
        projParams: { tanHalfFovY: 0.55 },
        halfRes: true,
        ...extra,
      })
      assert.equal(enc.passes, 4, 'GTAO encodes all 4 compute passes with live views')
      assert.equal(destroyedViews.has(out), false, 'returned denoised view is live')
      return out
    }

    const fallbackView = { label: 'gtao-fallback' }
    const stubState = {
      device: stubDevice,
      marchDestroyed: false,
      gtaoWanted: true,
      hasCompute: true,
      behind: false,
      gtaoGrowing: null,
      gtaoFailed: false,
      gtaoGen: 0,
      gtaoPass: gtao,
      gtaoMax: [1652, 756],
      gtaoFallbackView: fallbackView,
      lastGtaoRan: true,
      boundGtaoView: gtao.view,
      boundGiView: { label: 'gi-zero' },
      boundRestirView: { label: 'restir-zero' },
      halfGeomView: null,
      zeroHalfView: { label: 'zero-half' },
      reflFallbackView: { label: 'refl-fallback' },
      reflHistView: null,
      vis0View,
      vis1View,
      shadeExtra: { label: 'shade-extra' },
      shadeLayout1: { label: 'shade-layout1' },
      shadeBind1: null,
      shadeBind1Refl: null,
      taaMetaOn: false,
    }

    // Dispatch before rotation
    dispatchOnce(gtao, 1652, 756)

    // Landscape -> portrait rotation release + resize + dispatch
    releaseGtaoTargets(stubState)
    assert.equal(stubState.gtaoPass, gtao, 'releaseGtaoTargets preserves the compiled GtaoPass instance')
    assert.equal(stubState.lastGtaoRan, false, 'releaseGtaoTargets clears lastGtaoRan so resume resets history')
    assert.equal(gtao.ready, false, 'screen targets are released while draining')
    assert.equal(stubState.boundGtaoView, fallbackView, 'shadeBind1 falls back to 1.0 AO view before textures are destroyed')
    assert.equal(texturesDestroyed, 5, 'all 5 screen-sized GTAO textures destroyed before drain')
    checkBindGroupLive(stubState.shadeBind1, 'shadeBind1 after releaseGtaoTargets')

    ensureGtaoSize(stubState, 880, 1528)
    assert.equal(stubState.gtaoPass, gtao, 'ensureGtaoSize reuses existing GtaoPass synchronously')
    assert.equal(gtao.ready, true)
    assert.deepEqual(stubState.gtaoMax, [880, 1528])
    assert.equal(stubState.boundGtaoView, gtao.view)
    checkBindGroupLive(stubState.shadeBind1, 'shadeBind1 after portrait resize')
    dispatchOnce(gtao, 880, 1528)

    // Portrait -> landscape rotation back + dispatch
    releaseGtaoTargets(stubState)
    assert.equal(texturesDestroyed, 10)
    ensureGtaoSize(stubState, 1652, 756)
    assert.equal(gtao.ready, true)
    assert.deepEqual(stubState.gtaoMax, [1652, 756])
    checkBindGroupLive(stubState.shadeBind1, 'shadeBind1 after landscape resize')
    dispatchOnce(gtao, 1652, 756)
    assert.equal(gtao.stats().dispatches, 3)
    assert.equal(gtao.stats().reallocs, 2)
    assert.equal(shaderModules, 4, 'zero shader recompiles across landscape <-> portrait rotations')
    assert.equal(computePipelines, 4, 'zero compute pipeline recompiles across landscape <-> portrait rotations')

    gtao.destroy()
    assert.equal(texturesDestroyed, texturesCreated, 'destroy frees remaining textures including dummy normal')

    // Temporal GTAO resume after skip must clear temporalValid when reset=true (!lastGtaoRan, #2114).
    const temporalGtao = await createGtao(stubDevice, [640, 360], { halfRes: true, temporal: true, visInput: true, skipPrivateRaw: true })
    const pvp = new Float32Array(16)
    dispatchOnce(temporalGtao, 640, 360, { prevViewProj: pvp, reset: false })
    assert.equal(lastUniformF32[55], 0, 'first frame has no prior temporal history')
    dispatchOnce(temporalGtao, 640, 360, { prevViewProj: pvp, reset: false })
    assert.equal(lastUniformF32[55], 1, 'consecutive frame enables temporal reprojection')
    // Simulate a skipped frame (`gtaoOff` shed) -> first resumed dispatch passes reset: true (`!st.lastGtaoRan`).
    dispatchOnce(temporalGtao, 640, 360, { prevViewProj: pvp, reset: true })
    assert.equal(lastUniformF32[55], 0, 'resumed frame after skip resets temporal history instead of reprojecting stale AO')
    temporalGtao.destroy()
    assert.equal(texturesDestroyed, texturesCreated, 'temporal GTAO destroy frees all textures')
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  }
}

console.log(`target-fit: ok (old rule ${before.growths.length} growths a turn, new 1 refit; crash turn peak ${Math.round(prevUnion.peakPixels / 1000)}k -> ${Math.round(fixedCrash.peakPixels / 1000)}k px; GTAO rotation 0 recompiles)`)
