// Browser/dev-only WGSL/TS shader hot-swap controller (#2883, Wave B1).
// Never imported by production `march.ts` or bundled into public static builds: loaded only in dev/Studio sessions.
// Validates candidate WGSL modules serially with balanced WebGPU error scopes, constructs all candidate pipelines
// and bind groups before publishing any state change, merges concurrent queued edits, and reports unsupported families explicitly.
import {
  classifyShaderFile,
  formatShaderSseEvent,
  normalizeShaderRelPath,
  parseShaderSseEvent,
  SHADER_PASS_FAMILIES,
  type ShaderClassification,
  type ShaderDiagnostic,
  type ShaderHotswapEvent,
  type ShaderPassFamily,
  type ShaderSourceKind,
} from './shader-hotswap-classify.ts'
import type { ShaderWorldSpec, TraceCodeDeps } from './march-trace/common.ts'
import type { ReflCodeDeps } from './march-trace/refl.ts'
import type { ShadeCodeDeps } from './march-shade.ts'
import { marchStates, type MarchState } from './march/state.ts'
import { lightsNow } from './march/globals.ts'
import {
  defaultSplitRefl,
  installShadePair,
  makeEnvProbePipeline,
  makeReflClassifyPipeline,
  makeReflDenoisePipeline,
  makeReflTracePipeline,
  makeTileSpansPipeline,
  makeVisPipeline,
  shadeDepsFor,
  shading,
  visKeyOf,
  warmSparseVis,
} from './march/pipelines.ts'
import {
  invalidateVisBind0,
  makeReflWorldBind0,
  makeShadeBind0,
} from './march/resources.ts'

export {
  classifyShaderFile,
  formatShaderSseEvent,
  normalizeShaderRelPath,
  parseShaderSseEvent,
  SHADER_PASS_FAMILIES,
  type ShaderClassification,
  type ShaderDiagnostic,
  type ShaderHotswapEvent,
  type ShaderPassFamily,
  type ShaderSourceKind,
}

export interface ShaderCompilationMessageLike {
  readonly type: string
  readonly message: string
  readonly lineNum: number
  readonly linePos: number
}

export interface ShaderModuleLike {
  readonly label?: string
  getCompilationInfo?(): Promise<{ readonly messages: readonly ShaderCompilationMessageLike[] }>
}

export interface ShaderDeviceLike<M extends ShaderModuleLike = GPUShaderModule> {
  createShaderModule(descriptor: { readonly label?: string; readonly code: string }): M
  pushErrorScope(filter: GPUErrorFilter): void
  popErrorScope(): Promise<{ readonly message: string } | null>
}

export type WgslValidationResult<M extends ShaderModuleLike = GPUShaderModule> =
  | { readonly ok: true; readonly module: M; readonly warnings: readonly ShaderDiagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly ShaderDiagnostic[] }

export interface AtomicPipelineSwapResult<T> {
  readonly ok: boolean
  readonly active: T
  readonly rolledBack: boolean
  readonly diagnostics: readonly ShaderDiagnostic[]
  readonly ms: number
}

export interface MarchShaderSources {
  readonly shade?: string
  readonly vis?: string
  readonly refl?: string
}

export interface MarchShaderBuildContext {
  readonly world: ShaderWorldSpec
  readonly shadeDeps: ShadeCodeDeps
  readonly traceDeps: TraceCodeDeps
  readonly reflDeps: ReflCodeDeps
  readonly canF16: boolean
  readonly canGroundTrails: boolean
  readonly behind: boolean
}

export interface MarchHotSwapOutcome {
  readonly ok: boolean
  readonly rolledBack: boolean
  readonly swapped: readonly ('shade' | 'vis' | 'refl')[]
  readonly diagnostics: readonly ShaderDiagnostic[]
  readonly ms: number
}

export interface MarchHotSwapTarget {
  shaderBuildContext?(): MarchShaderBuildContext
  hotSwapShaders?(sources: MarchShaderSources): Promise<MarchHotSwapOutcome>
}

export interface FamilySwapResult {
  readonly ok: boolean
  readonly rolledBack: boolean
  readonly diagnostics: readonly ShaderDiagnostic[]
  readonly ms: number
}

export type FamilySwapHandler = (ctx: {
  readonly family: ShaderPassFamily
  readonly event: ShaderHotswapEvent
  readonly importFresh: (url: string) => Promise<Record<string, unknown>>
}) => Promise<FamilySwapResult>

export interface ShaderHotswapReport {
  readonly ok: boolean
  readonly version: number
  readonly families: readonly ShaderPassFamily[]
  readonly files: readonly string[]
  readonly swapped: readonly string[]
  readonly unsupportedFamilies: readonly ShaderPassFamily[]
  readonly skipped: boolean
  readonly rolledBack: boolean
  readonly diagnostics: readonly ShaderDiagnostic[]
  readonly ms: number
}

function normalizeMessageType(raw: unknown): 'error' | 'warning' | 'info' {
  if (raw === 'error' || raw === 'warning' || raw === 'info') return raw
  return 'error'
}

/**
 * Runs `work()` inside a single WebGPU `'validation'` error scope, guaranteeing `popErrorScope()`
 * is invoked AT MOST ONCE iff `pushErrorScope()` succeeded (never double-popping on rejection).
 */
export async function withValidationScope<T>(
  device: Pick<ShaderDeviceLike, 'pushErrorScope' | 'popErrorScope'>,
  label: string,
  work: () => Promise<T>,
): Promise<{
  readonly ok: boolean
  readonly value?: T
  readonly workError: ShaderDiagnostic | null
  readonly scopeError: ShaderDiagnostic | null
}> {
  let pushed = false
  let value: T | undefined
  let workError: ShaderDiagnostic | null = null
  try {
    device.pushErrorScope('validation')
    pushed = true
    value = await work()
  } catch (err) {
    workError = {
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
      lineNum: 0,
      linePos: 0,
      label,
    }
  }
  let scopeError: ShaderDiagnostic | null = null
  if (pushed) {
    try {
      const gpuErr = await device.popErrorScope()
      if (gpuErr) {
        scopeError = {
          type: 'error',
          message: gpuErr.message,
          lineNum: 0,
          linePos: 0,
          label,
        }
      }
    } catch (err) {
      scopeError = {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        lineNum: 0,
        linePos: 0,
        label,
      }
    }
  }
  const ok = workError === null && scopeError === null
  return { ok, ...(workError === null ? { value } : {}), workError, scopeError }
}

/**
 * Compiles a WGSL shader module inside a single balanced WebGPU validation error scope and inspects
 * `getCompilationInfo()`. Returns `{ ok: false, diagnostics }` on any compile or validation error.
 */
export async function validateWgslModule<M extends ShaderModuleLike = GPUShaderModule>(
  device: ShaderDeviceLike<M>,
  label: string,
  code: string,
): Promise<WgslValidationResult<M>> {
  const diagnostics: ShaderDiagnostic[] = []
  const scoped = await withValidationScope(device, label, async () => {
    const mod = device.createShaderModule({ label, code })
    if (typeof mod.getCompilationInfo === 'function') {
      const info = await mod.getCompilationInfo()
      for (const msg of info.messages) {
        diagnostics.push({
          type: normalizeMessageType(msg.type),
          message: msg.message,
          lineNum: msg.lineNum,
          linePos: msg.linePos,
          label,
        })
      }
    }
    return mod
  })
  if (scoped.workError) diagnostics.push(scoped.workError)
  if (scoped.scopeError && !diagnostics.some((d) => d.type === 'error')) {
    diagnostics.push(scoped.scopeError)
  }

  const errors = diagnostics.filter((d) => d.type === 'error')
  if (!scoped.ok || scoped.value === undefined || errors.length > 0) {
    return { ok: false, diagnostics }
  }
  return { ok: true, module: scoped.value, warnings: diagnostics }
}

/**
 * Atomically compiles a candidate WGSL module and builds replacement pipeline(s) before swapping.
 * On any WGSL compile error, pipeline build throw, or WebGPU validation error, preserves `current`
 * untouched (`rolledBack: true`) and returns structured diagnostics with balanced error scopes.
 */
export async function applyAtomicPipelineSwap<T, M extends ShaderModuleLike = GPUShaderModule>(opts: {
  readonly device: ShaderDeviceLike<M>
  readonly label: string
  readonly code: string
  readonly current: T
  readonly build: (module: M) => Promise<T>
}): Promise<AtomicPipelineSwapResult<T>> {
  const started = performance.now()
  const validated = await validateWgslModule(opts.device, opts.label, opts.code)
  if (!validated.ok) {
    return {
      ok: false,
      active: opts.current,
      rolledBack: true,
      diagnostics: validated.diagnostics,
      ms: performance.now() - started,
    }
  }

  const diagnostics: ShaderDiagnostic[] = [...validated.warnings]
  const built = await withValidationScope(opts.device, opts.label, () => opts.build(validated.module))
  if (built.workError) diagnostics.push(built.workError)
  if (built.scopeError) diagnostics.push(built.scopeError)

  if (!built.ok || built.value === undefined) {
    return {
      ok: false,
      active: opts.current,
      rolledBack: true,
      diagnostics,
      ms: performance.now() - started,
    }
  }
  return {
    ok: true,
    active: built.value,
    rolledBack: false,
    diagnostics,
    ms: performance.now() - started,
  }
}

/** Builds a candidate `visBind0` bind group WITHOUT clearing `st.visBind0Cache` until atomic commit. */
function buildCandidateVisBind0(st: MarchState): { readonly windView: GPUTextureView; readonly bg: GPUBindGroup } {
  const windView = st.extWindField?.textureView ?? st.windFallbackView
  const bg = st.device.createBindGroup({
    layout: st.visLayout0,
    entries: [
      { binding: 0, resource: { buffer: st.globals } },
      { binding: 1, resource: { buffer: st.world.poolBuffer } },
      { binding: 2, resource: { buffer: st.world.topBuffer } },
      { binding: 3, resource: { buffer: st.looks } },
      { binding: 4, resource: { buffer: st.roadBuffer } },
      { binding: 5, resource: { buffer: st.extWindField?.sampleUniformBuffer ?? st.windFallbackUniform } },
      { binding: 6, resource: windView },
      { binding: 7, resource: st.extWindField?.sampler ?? st.windFallbackSamp },
    ],
  })
  return { windView, bg }
}

/**
 * Dev/Studio-only atomic marcher hot-swap:
 * 1. Validates all supplied WGSL modules SERIALLY (zero overlapping device error scopes).
 * 2. Builds ALL candidate pipelines (via `Promise.allSettled`, zero unhandled rejections) AND ALL
 *    candidate bind groups into local variables inside a single balanced validation error scope.
 * 3. Publishes state changes and clears old caches ONLY after every fallible step succeeds.
 */
export async function hotSwapMarchState(st: MarchState, sources: MarchShaderSources): Promise<MarchHotSwapOutcome> {
  const began = performance.now()
  if (st.marchDestroyed) {
    return {
      ok: false,
      rolledBack: true,
      swapped: [],
      diagnostics: [{ type: 'error', message: 'Marcher destroyed', lineNum: 0, linePos: 0, label: 'march-hotswap' }],
      ms: 0,
    }
  }
  const wantShade = typeof sources.shade === 'string'
  const wantVis = typeof sources.vis === 'string' && st.hasCompute
  const wantRefl = typeof sources.refl === 'string' && st.hasCompute && !st.behind
    && (st.reflModNow !== null || st.reflClassifyPipe !== null || st.splitReflOn)
  if (!wantShade && !wantVis && !wantRefl) {
    return { ok: true, rolledBack: false, swapped: [], diagnostics: [], ms: performance.now() - began }
  }

  // Step 1: Validate WGSL modules serially so device error scopes never overlap across awaits.
  const diagnostics: ShaderDiagnostic[] = []
  let nextShadeMod: GPUShaderModule | null = null
  let nextVisMod: GPUShaderModule | null = null
  let nextReflMod: GPUShaderModule | null = null
  let validationFailed = false

  if (wantShade && sources.shade !== undefined) {
    const res = await validateWgslModule(st.device, 'march-shade', sources.shade)
    if (res.ok) {
      diagnostics.push(...res.warnings)
      nextShadeMod = res.module
    } else {
      diagnostics.push(...res.diagnostics)
      validationFailed = true
    }
  }
  if (!validationFailed && wantVis && sources.vis !== undefined) {
    const res = await validateWgslModule(st.device, 'march-vis', sources.vis)
    if (res.ok) {
      diagnostics.push(...res.warnings)
      nextVisMod = res.module
    } else {
      diagnostics.push(...res.diagnostics)
      validationFailed = true
    }
  }
  if (!validationFailed && wantRefl && sources.refl !== undefined) {
    const res = await validateWgslModule(st.device, 'march-refl', sources.refl)
    if (res.ok) {
      diagnostics.push(...res.warnings)
      nextReflMod = res.module
    } else {
      diagnostics.push(...res.diagnostics)
      validationFailed = true
    }
  }
  if (validationFailed) {
    return { ok: false, rolledBack: true, swapped: [], diagnostics, ms: performance.now() - began }
  }

  const splitMod = st.splitReflOn ? nextReflMod : null
  const wantReflNight = Boolean(nextReflMod)
    && (st.day < 0.35 || lightsNow(st) > 0 || st.screen.up > 0 || st.reflTraceNightPipe !== null || st.envProbeNightPipe !== null)
  const useGtaoDefault = st.gtaoWanted && st.gtaoPass !== null
  const useSplitDefault = defaultSplitRefl(st, true)

  // Step 2: Build ALL candidate pipelines (settled cleanly) AND ALL candidate bind groups BEFORE mutating `st`.
  const scoped = await withValidationScope(st.device, 'march-hotswap', async () => {
    const settled = await Promise.allSettled([
      nextShadeMod ? shading(st, nextShadeMod, false, useGtaoDefault, useSplitDefault) : Promise.resolve(null),
      nextVisMod ? makeVisPipeline(st, nextVisMod, false, false, false) : Promise.resolve(null),
      nextVisMod ? makeVisPipeline(st, nextVisMod, true, false, false) : Promise.resolve(null),
      nextReflMod ? makeReflClassifyPipeline(st, nextReflMod) : Promise.resolve(null),
      nextReflMod ? makeTileSpansPipeline(st, nextReflMod) : Promise.resolve(null),
      splitMod ? makeReflTracePipeline(st, splitMod, false) : Promise.resolve(null),
      splitMod && wantReflNight ? makeReflTracePipeline(st, splitMod, true) : Promise.resolve(null),
      splitMod ? makeReflDenoisePipeline(st, splitMod) : Promise.resolve(null),
      splitMod ? makeEnvProbePipeline(st, splitMod, false) : Promise.resolve(null),
      splitMod && wantReflNight ? makeEnvProbePipeline(st, splitMod, true) : Promise.resolve(null),
    ] as const)

    const errors: string[] = []
    for (const r of settled) {
      if (r.status === 'rejected') {
        errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason))
      }
    }
    if (errors.length > 0) throw new Error(errors.join('\n'))

    const shadePair = settled[0].status === 'fulfilled' ? settled[0].value : null
    const nextVisPlain = settled[1].status === 'fulfilled' ? settled[1].value : null
    const nextVisMirrors = settled[2].status === 'fulfilled' ? settled[2].value : null
    const nextReflCls = settled[3].status === 'fulfilled' ? settled[3].value : null
    const nextTileSpans = settled[4].status === 'fulfilled' ? settled[4].value : null
    const nextReflDay = settled[5].status === 'fulfilled' ? settled[5].value : null
    const nextReflNight = settled[6].status === 'fulfilled' ? settled[6].value : null
    const nextReflDen = settled[7].status === 'fulfilled' ? settled[7].value : null
    const nextEnvDay = settled[8].status === 'fulfilled' ? settled[8].value : null
    const nextEnvNight = settled[9].status === 'fulfilled' ? settled[9].value : null

    const nextShadeBind0 = nextShadeMod ? makeShadeBind0(st) : null
    const nextVisBind0 = nextVisMod ? buildCandidateVisBind0(st) : null
    const nextReflWorldBind0 = nextReflMod && st.reflWorldBind0 ? makeReflWorldBind0(st) : null

    return {
      shadePair,
      nextVisPlain,
      nextVisMirrors,
      nextReflCls,
      nextTileSpans,
      nextReflDay,
      nextReflNight,
      nextReflDen,
      nextEnvDay,
      nextEnvNight,
      nextShadeBind0,
      nextVisBind0,
      nextReflWorldBind0,
    }
  })

  if (scoped.workError) diagnostics.push(scoped.workError)
  if (scoped.scopeError) diagnostics.push(scoped.scopeError)
  if (!scoped.ok || !scoped.value) {
    return { ok: false, rolledBack: true, swapped: [], diagnostics, ms: performance.now() - began }
  }
  if (st.marchDestroyed) {
    diagnostics.push({ type: 'error', message: 'Marcher destroyed during swap', lineNum: 0, linePos: 0, label: 'march-hotswap' })
    return { ok: false, rolledBack: true, swapped: [], diagnostics, ms: performance.now() - began }
  }

  // Step 3: Commit atomically — every fallible GPU call has already succeeded.
  const built = scoped.value
  const swapped: ('shade' | 'vis' | 'refl')[] = []
  st.reshadeGen++
  if (nextShadeMod && built.shadePair && built.nextShadeBind0) {
    st.shadeModNow = nextShadeMod
    installShadePair(st, built.shadePair[0], built.shadePair[1])
    st.shadeClassCompileByVariant.clear()
    st.lastClassCompileKey = ''
    st.diveWarmFormat = undefined
    st.coldShadeToken++
    st.coldShadePending = false
    st.lastDrawnShade = null
    st.lastShadeTiled = false
    st.requestedShadeKey = ''
    st.shadeBind0 = built.nextShadeBind0
    swapped.push('shade')
  }
  if (nextVisMod && built.nextVisBind0) {
    st.visModNow = nextVisMod
    st.visPipelines.clear()
    st.sparsePipelines.clear()
    if (built.nextVisPlain) st.visPipelines.set(visKeyOf(st, false, false, false), built.nextVisPlain)
    if (built.nextVisMirrors) st.visPipelines.set(visKeyOf(st, true, false, false), built.nextVisMirrors)
    invalidateVisBind0(st)
    st.visBind0Cache.set(built.nextVisBind0.windView, built.nextVisBind0.bg)
    st.visBind0 = built.nextVisBind0.bg
    if (st.sparseVisOn) {
      warmSparseVis(st, false, false, false)
      warmSparseVis(st, true, false, false)
    }
    swapped.push('vis')
  }
  if (nextReflMod) {
    st.reflModNow = nextReflMod
    st.reflClassifyPipe = built.nextReflCls
    st.tileSpansPipe = built.nextTileSpans
    st.reflTraceDayPipe = built.nextReflDay
    st.reflTraceNightPipe = built.nextReflNight
    st.reflDenoisePipe = built.nextReflDen
    st.envProbeDayPipe = built.nextEnvDay
    st.envProbeNightPipe = built.nextEnvNight
    st.envProbe?.invalidate()
    st.reflNeedsReset = true
    if (built.nextReflWorldBind0) st.reflWorldBind0 = built.nextReflWorldBind0
    swapped.push('refl')
  }
  return { ok: true, rolledBack: false, swapped, diagnostics, ms: performance.now() - began }
}

/** Creates a dev/Studio hot-swap adapter for a live `Marcher` via the WeakMap registry (zero prod coupling). */
export function createLiveMarchHotSwapTarget(marchHandle: object | null | undefined): MarchHotSwapTarget | null {
  if (!marchHandle) return null
  const st = marchStates.get(marchHandle)
  if (!st) return null
  return {
    shaderBuildContext(): MarchShaderBuildContext {
      return {
        world: st.world,
        shadeDeps: shadeDepsFor(st, st.canF16),
        traceDeps: st.traceDeps,
        reflDeps: st.reflDeps,
        canF16: st.canF16,
        canGroundTrails: st.canGroundTrails,
        behind: st.behind,
      }
    },
    hotSwapShaders(sources: MarchShaderSources): Promise<MarchHotSwapOutcome> {
      return hotSwapMarchState(st, sources)
    },
  }
}

/** Appends a cache-busting `?hotswap=<token>` query parameter to a dev module URL. */
export function cacheBustedModuleUrl(entryModule: string, token: string): string {
  const sep = entryModule.includes('?') ? '&' : '?'
  return `${entryModule}${sep}hotswap=${encodeURIComponent(token)}`
}

/** Formats shader diagnostics into a compact multi-line message for console/HUD display. */
export function formatDiagnosticsSummary(diagnostics: readonly ShaderDiagnostic[]): string {
  const errors = diagnostics.filter((d) => d.type === 'error')
  const list = errors.length ? errors : diagnostics
  return list
    .slice(0, 4)
    .map((d) => `${d.label ? `[${d.label}] ` : ''}${d.lineNum > 0 ? `${d.lineNum}:${d.linePos} ` : ''}${d.message}`)
    .join('\n')
}

function strProp(mod: Record<string, unknown> | null, key: string, fallback: string): string {
  const val: unknown = mod ? Reflect.get(mod, key) : undefined
  return typeof val === 'string' ? val : fallback
}

function numProp(mod: Record<string, unknown> | null, key: string, fallback: number): number {
  const val: unknown = mod ? Reflect.get(mod, key) : undefined
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback
}

function fn1StrProp(
  mod: Record<string, unknown> | null,
  key: string,
  arg: unknown,
  fallback: string,
): string {
  const fn: unknown = mod ? Reflect.get(mod, key) : undefined
  if (typeof fn !== 'function') return fallback
  const out: unknown = Reflect.apply(fn, undefined, [arg])
  return typeof out === 'string' ? out : fallback
}

function fn2StrProp(
  mod: Record<string, unknown> | null,
  key: string,
  arg0: unknown,
  arg1: unknown,
  fallback: string,
): string {
  const fn: unknown = mod ? Reflect.get(mod, key) : undefined
  if (typeof fn !== 'function') return fallback
  const out: unknown = Reflect.apply(fn, undefined, [arg0, arg1])
  return typeof out === 'string' ? out : fallback
}

async function tryImportFresh(
  importFresh: (url: string) => Promise<Record<string, unknown>>,
  url: string,
): Promise<Record<string, unknown> | null> {
  try {
    return await importFresh(url)
  } catch {
    return null
  }
}

/**
 * Rebuilds `shadeDeps`, `traceDeps`, and `reflDeps` from freshly cache-busted dependency modules
 * (`wgsl-lib.ts`, `materials.ts`, `config.ts`, `sun.ts`, `water.ts`) so edits to shared WGSL helpers
 * are never masked by stale dependency strings captured at boot.
 */
export async function buildFreshMarchDeps(
  importFresh: (url: string) => Promise<Record<string, unknown>>,
  baseCtx: MarchShaderBuildContext,
): Promise<MarchShaderBuildContext> {
  const [wgslLib, materialsMod, configMod, sunMod, waterMod] = await Promise.all([
    tryImportFresh(importFresh, '/page/march/wgsl-lib.ts'),
    tryImportFresh(importFresh, '/page/march/materials.ts'),
    tryImportFresh(importFresh, '/page/march/config.ts'),
    tryImportFresh(importFresh, '/page/sun.ts'),
    tryImportFresh(importFresh, '/page/water.ts'),
  ])

  const GLOBALS = strProp(wgslLib, 'GLOBALS', baseCtx.shadeDeps.GLOBALS)
  const SCREEN = strProp(wgslLib, 'SCREEN', baseCtx.shadeDeps.SCREEN)
  const HANDOVER = strProp(wgslLib, 'HANDOVER', baseCtx.traceDeps.HANDOVER)
  const LIGHT = fn1StrProp(wgslLib, 'lightWgsl', baseCtx.canF16, baseCtx.shadeDeps.LIGHT)
  const GLASS = strProp(wgslLib, 'GLASS', baseCtx.shadeDeps.GLASS)
  const AIR = strProp(wgslLib, 'AIR', baseCtx.shadeDeps.AIR)
  const NOISE = strProp(wgslLib, 'NOISE', baseCtx.shadeDeps.NOISE)
  const FOG = strProp(wgslLib, 'FOG', baseCtx.shadeDeps.FOG)

  const rawEdited: unknown = wgslLib ? Reflect.get(wgslLib, 'EDITED') : undefined
  const EDITED: TraceCodeDeps['EDITED'] = typeof rawEdited === 'function'
    ? (boxes: string) => {
        const res: unknown = Reflect.apply(rawEdited, undefined, [boxes])
        return typeof res === 'string' ? res : baseCtx.traceDeps.EDITED(boxes)
      }
    : baseCtx.traceDeps.EDITED

  const rawSunlit: unknown = wgslLib ? Reflect.get(wgslLib, 'sunlitText') : undefined
  const sunlitText: ShadeCodeDeps['sunlitText'] = typeof rawSunlit === 'function'
    ? (marks: boolean) => {
        const res: unknown = Reflect.apply(rawSunlit, undefined, [marks])
        return typeof res === 'string' ? res : baseCtx.shadeDeps.sunlitText(marks)
      }
    : baseCtx.shadeDeps.sunlitText

  const freshPaint = materialsMod && typeof Reflect.get(materialsMod, 'PAINT') === 'string' && typeof Reflect.get(materialsMod, 'AUTOTILE') === 'string'
    ? `${strProp(materialsMod, 'PAINT', '')}${strProp(materialsMod, 'AUTOTILE', '')}`
    : baseCtx.shadeDeps.PAINT
  const NIGHT_WALL = strProp(materialsMod, 'NIGHT_WALL', baseCtx.shadeDeps.NIGHT_WALL)
  const LANDMARK_LIGHT = strProp(materialsMod, 'LANDMARK_LIGHT', baseCtx.shadeDeps.LANDMARK_LIGHT)
  const LEAF_NIGHT = strProp(materialsMod, 'LEAF_NIGHT', baseCtx.shadeDeps.LEAF_NIGHT)

  const PANE_LIGHT = numProp(configMod, 'PANE_LIGHT', baseCtx.shadeDeps.PANE_LIGHT)
  const LIT_LETTERS = numProp(configMod, 'LIT_LETTERS', baseCtx.shadeDeps.LIT_LETTERS)
  const EDITS = numProp(configMod, 'EDITS', baseCtx.shadeDeps.EDITS)
  const TRIES = numProp(configMod, 'TRIES', baseCtx.shadeDeps.TRIES)
  const THROUGH = strProp(configMod, 'THROUGH', baseCtx.shadeDeps.THROUGH)
  const PANES = numProp(configMod, 'PANES', baseCtx.traceDeps.PANES)

  const SUN_AROUND = numProp(sunMod, 'SUN_AROUND', baseCtx.shadeDeps.SUN_AROUND)
  const SUN_SIDE = numProp(sunMod, 'SUN_SIDE', baseCtx.shadeDeps.SUN_SIDE)
  const SUN_TILE = numProp(sunMod, 'SUN_TILE', baseCtx.shadeDeps.SUN_TILE)

  const WATER_CAUSTICS_WGSL = strProp(waterMod, 'WATER_CAUSTICS_WGSL', baseCtx.shadeDeps.WATER_CAUSTICS_WGSL)
  const WATER_CAUSTICS_BINDING = fn2StrProp(waterMod, 'waterCausticsBinding', 3, 8, baseCtx.shadeDeps.WATER_CAUSTICS_BINDING)

  return {
    ...baseCtx,
    shadeDeps: {
      GLOBALS, SCREEN, LIGHT, GLASS, PAINT: freshPaint, AIR, NOISE,
      NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
      PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH,
      SUN_AROUND, SUN_SIDE, SUN_TILE,
      WATER_CAUSTICS_WGSL, WATER_CAUSTICS_BINDING,
    },
    traceDeps: {
      GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES,
    },
    reflDeps: {
      GLOBALS, LIGHT, GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText,
      PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
    },
  }
}

function callShadeBuilder(mod: Record<string, unknown>, ctx: MarchShaderBuildContext): string {
  const fn: unknown = Reflect.get(mod, 'shadeCode')
  if (typeof fn !== 'function') throw new Error('Hot-swapped module is missing shadeCode() export')
  const result: unknown = Reflect.apply(fn, undefined, [ctx.world, ctx.shadeDeps, ctx.canF16, false, ctx.canGroundTrails])
  if (typeof result !== 'string') throw new Error('shadeCode() did not return a WGSL string')
  return result
}

function callVisBuilder(mod: Record<string, unknown>, ctx: MarchShaderBuildContext): string {
  const fn: unknown = Reflect.get(mod, 'visCode')
  if (typeof fn !== 'function') throw new Error('Hot-swapped module is missing visCode() export')
  const result: unknown = Reflect.apply(fn, undefined, [ctx.world, ctx.traceDeps, ctx.behind])
  if (typeof result !== 'string') throw new Error('visCode() did not return a WGSL string')
  return result
}

function callReflBuilder(mod: Record<string, unknown>, ctx: MarchShaderBuildContext): string {
  const fn: unknown = Reflect.get(mod, 'reflCode')
  if (typeof fn !== 'function') throw new Error('Hot-swapped module is missing reflCode() export')
  const result: unknown = Reflect.apply(fn, undefined, [ctx.world, ctx.reflDeps, ctx.canF16])
  if (typeof result !== 'string') throw new Error('reflCode() did not return a WGSL string')
  return result
}

async function defaultDynamicImport(url: string): Promise<Record<string, unknown>> {
  const mod: unknown = await import(/* @vite-ignore */ url)
  if (typeof mod !== 'object' || mod === null) return {}
  return Object.fromEntries(Object.entries(mod))
}

/** Merges two pending `ShaderHotswapEvent`s without losing earlier queued files/families, keeping the latest token. */
export function mergeHotswapEvents(prev: ShaderHotswapEvent, next: ShaderHotswapEvent): ShaderHotswapEvent {
  const files = [...new Set([...prev.files, ...next.files])].sort()
  const families = [...new Set([...prev.families, ...next.families])].sort()
  const entryModules = [...new Set([...prev.entryModules, ...next.entryModules])].sort()
  const kinds = [...new Set([...prev.kinds, ...next.kinds])].sort()
  return {
    type: 'shader-swap',
    version: Math.max(prev.version, next.version),
    token: next.token,
    ts: Math.max(prev.ts, next.ts),
    files,
    families,
    entryModules,
    kinds,
  }
}

export interface ShaderHotswapClientOptions {
  readonly march?: MarchHotSwapTarget | null
  readonly swappers?: Readonly<Partial<Record<ShaderPassFamily, FamilySwapHandler>>>
  readonly importModule?: (url: string) => Promise<Record<string, unknown>>
  readonly onResult?: (report: ShaderHotswapReport) => void
  readonly onNotice?: (text: string, ms?: number) => void
  readonly logError?: (message: string, diagnostics: readonly ShaderDiagnostic[]) => void
}

export interface ShaderHotswapClient {
  handleEvent(event: ShaderHotswapEvent): Promise<ShaderHotswapReport>
  readonly busy: boolean
  readonly lastReport: ShaderHotswapReport | null
}

/**
 * Creates a serialized dev-mode shader hot-swap client that merges concurrent queued edits,
 * re-imports cache-busted shader + dependency modules, validates and swaps affected GPU pipelines
 * atomically, and surfaces explicit diagnostics for compile errors OR unsupported pass families.
 */
export function createShaderHotswapClient(opts: ShaderHotswapClientOptions): ShaderHotswapClient {
  const importModule = opts.importModule ?? defaultDynamicImport
  let inFlight = false
  let pending: ShaderHotswapEvent | null = null
  let pendingWaiters: ((report: ShaderHotswapReport) => void)[] = []
  let lastReport: ShaderHotswapReport | null = null

  const applyOne = async (event: ShaderHotswapEvent): Promise<ShaderHotswapReport> => {
    const started = performance.now()
    const swapped: string[] = []
    const unsupportedFamilies: ShaderPassFamily[] = []
    const diagnostics: ShaderDiagnostic[] = []
    let rolledBack = false
    const importFresh = (entryModule: string) => importModule(cacheBustedModuleUrl(entryModule, event.token))

    const marchFamilies = event.families.filter((f): f is 'march-shade' | 'march-vis' | 'march-refl' =>
      f === 'march-shade' || f === 'march-vis' || f === 'march-refl')
    const canSwapMarch = Boolean(opts.march?.shaderBuildContext && opts.march?.hotSwapShaders)
    if (marchFamilies.length > 0) {
      if (!canSwapMarch || !opts.march?.shaderBuildContext || !opts.march?.hotSwapShaders) {
        for (const f of marchFamilies) {
          if (!opts.swappers?.[f]) {
            unsupportedFamilies.push(f)
            diagnostics.push({
              type: 'warning',
              message: `No live hot-swap handler registered for family "${f}" — reload page to apply`,
              lineNum: 0,
              linePos: 0,
              label: f,
            })
          }
        }
      } else {
        const wantsShade = marchFamilies.includes('march-shade')
        const wantsVis = marchFamilies.includes('march-vis')
        const wantsRefl = marchFamilies.includes('march-refl')
        try {
          const baseCtx = opts.march.shaderBuildContext()
          const [freshCtx, shadeMod, traceMod] = await Promise.all([
            buildFreshMarchDeps(importFresh, baseCtx),
            wantsShade ? importFresh('/page/march-shade.ts') : Promise.resolve(null),
            wantsVis || wantsRefl ? importFresh('/page/march-trace.ts') : Promise.resolve(null),
          ])
          const sources: { shade?: string; vis?: string; refl?: string } = {}
          if (shadeMod) sources.shade = callShadeBuilder(shadeMod, freshCtx)
          if (traceMod && wantsVis) sources.vis = callVisBuilder(traceMod, freshCtx)
          if (traceMod && wantsRefl) sources.refl = callReflBuilder(traceMod, freshCtx)
          const res = await opts.march.hotSwapShaders(sources)
          diagnostics.push(...res.diagnostics)
          if (res.ok) {
            for (const part of res.swapped) swapped.push(`march-${part}`)
          } else {
            rolledBack = true
          }
        } catch (err) {
          rolledBack = true
          diagnostics.push({
            type: 'error',
            message: err instanceof Error ? err.message : String(err),
            lineNum: 0,
            linePos: 0,
            label: 'march',
          })
        }
      }
    }

    for (const family of event.families) {
      const handler = opts.swappers?.[family]
      if (handler) {
        try {
          const res = await handler({ family, event, importFresh })
          diagnostics.push(...res.diagnostics)
          if (res.ok) swapped.push(family)
          else rolledBack = true
        } catch (err) {
          rolledBack = true
          diagnostics.push({
            type: 'error',
            message: err instanceof Error ? err.message : String(err),
            lineNum: 0,
            linePos: 0,
            label: family,
          })
        }
      } else if (family !== 'march-shade' && family !== 'march-vis' && family !== 'march-refl') {
        unsupportedFamilies.push(family)
        diagnostics.push({
          type: 'warning',
          message: `No live hot-swap handler registered for family "${family}" — reload page to apply`,
          lineNum: 0,
          linePos: 0,
          label: family,
        })
      }
    }

    const hasError = diagnostics.some((d) => d.type === 'error')
    const skipped = !rolledBack && !hasError && swapped.length === 0
    const ok = !rolledBack && !hasError && swapped.length > 0
    const report: ShaderHotswapReport = {
      ok,
      version: event.version,
      families: event.families,
      files: event.files,
      swapped,
      unsupportedFamilies,
      skipped,
      rolledBack,
      diagnostics,
      ms: performance.now() - started,
    }
    lastReport = report
    opts.onResult?.(report)

    if (rolledBack || hasError) {
      const summary = formatDiagnosticsSummary(report.diagnostics) || 'Shader hot-swap failed'
      if (opts.logError) opts.logError(summary, report.diagnostics)
      else console.error(`[shader-hotswap] rollback (kept previous pipeline):\n${summary}`)
      opts.onNotice?.(`Shader hot-swap failed (rolled back): ${summary.split('\n')[0]}`, 5000)
    } else if (skipped) {
      const label = unsupportedFamilies.length ? unsupportedFamilies.join(', ') : event.families.join(', ')
      opts.onNotice?.(`Shader hot-swap skipped (unsupported: ${label}) — reload page to apply`, 3500)
    } else {
      const extra = unsupportedFamilies.length ? ` (unsupported: ${unsupportedFamilies.join(', ')})` : ''
      opts.onNotice?.(`Shader hot-swapped: ${report.swapped.join(', ')} (${Math.round(report.ms)} ms)${extra}`, 2400)
    }
    return report
  }

  const handleEvent = (event: ShaderHotswapEvent): Promise<ShaderHotswapReport> => {
    if (inFlight) {
      pending = pending ? mergeHotswapEvents(pending, event) : event
      return new Promise<ShaderHotswapReport>((resolve) => {
        pendingWaiters.push(resolve)
      })
    }
    inFlight = true
    return (async () => {
      try {
        let result = await applyOne(event)
        while (pending) {
          const next = pending
          const waiters = pendingWaiters
          pending = null
          pendingWaiters = []
          result = await applyOne(next)
          for (const resolve of waiters) resolve(result)
        }
        return result
      } finally {
        inFlight = false
      }
    })()
  }

  return {
    handleEvent,
    get busy() { return inFlight },
    get lastReport() { return lastReport },
  }
}

export interface EventSourceLike {
  addEventListener(type: string, listener: (ev: { readonly data?: unknown }) => void): void
  close(): void
}

/** Connects a browser dev/Studio session to the dev server's `/__dev/shader-events` SSE stream. */
export function connectDevShaderEvents(opts: {
  readonly url?: string
  readonly client: ShaderHotswapClient
  readonly createEventSource?: (url: string) => EventSourceLike
}): { readonly close: () => void } {
  const url = opts.url ?? '/__dev/shader-events'
  const factory = opts.createEventSource ?? ((u: string) => new EventSource(u))
  const source = factory(url)
  source.addEventListener('shader-swap', (ev) => {
    if (typeof ev.data !== 'string') return
    const parsed = parseShaderSseEvent(ev.data)
    if (!parsed) return
    void opts.client.handleEvent(parsed)
  })
  return {
    close() {
      source.close()
    },
  }
}
