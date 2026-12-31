// Candidate shader extraction helpers for `frame bench --cand-overlay` and `--cand-dist <dir>` (#2883, Wave B1).
// Extracts live worktree WGSL directly from `engine/page/*` for core march/puffs passes (capturing both vertex
// and fragment stages on render pipelines) and normalizes captured `stages[]` from `frame-lab-lib.mjs` `summary()`
// for cross-dist or `sf-overlay` capture fallback on one frozen frame.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import type { ShaderWorldSpec, TraceCodeDeps } from '../page/march-trace/common.ts'
import type { ReflCodeDeps } from '../page/march-trace/refl.ts'
import type { ShadeCodeDeps } from '../page/march-shade.ts'

export type CapturedStageKind = 'compute' | 'vertex' | 'fragment'

export interface CapturedStageSpec {
  readonly stage: CapturedStageKind
  readonly entryPoint: string | null
  readonly code: string | null
  readonly constants: Readonly<Record<string, number>>
}

export interface CapturedPipelineSpec {
  readonly label: string
  readonly passLabel?: string
  readonly shaders: readonly string[]
  readonly stages: readonly CapturedStageSpec[]
}

export interface CapturedPassSummary {
  readonly label: string
  readonly pipelines: readonly {
    readonly label?: string
    readonly shaders?: readonly string[]
    readonly stages?: readonly CapturedStageSpec[]
  }[]
}

export interface LiveMarchRuntimeSpec {
  readonly world: ShaderWorldSpec
  readonly canF16: boolean
  readonly canGroundTrails: boolean
  readonly behind: boolean
  readonly sceneFormat: string
}

export interface WorktreeCandidateResult {
  readonly source: 'worktree-direct'
  readonly shaderModules: Readonly<Record<string, string>>
  readonly pipelineStages: readonly CapturedPipelineSpec[]
  readonly uncoveredShaders: readonly string[]
}

export interface ExitCodedError extends Error {
  exitCode: number
}

function usageErr(message: string): ExitCodedError {
  return Object.assign(new Error(message), { exitCode: 2 })
}

/** Validates that a built SF dist directory exists and contains `sf/index.html` (exit code 2 on failure). */
export function validateBuiltSfDist(rawPath: string | undefined, flagName: string): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw usageErr(`Expected a directory path for ${flagName}`)
  }
  const abs = resolve(rawPath)
  let isDir = false
  try {
    isDir = statSync(abs).isDirectory()
  } catch {
    throw usageErr(`${flagName} "${rawPath}" does not exist (${abs})`)
  }
  if (!isDir) {
    throw usageErr(`${flagName} "${rawPath}" is not a directory (${abs})`)
  }
  const indexHtml = join(abs, 'sf', 'index.html')
  if (!existsSync(indexHtml)) {
    throw usageErr(`${flagName} "${rawPath}" is not a built SF folder (missing ${indexHtml})`)
  }
  return abs
}

/** Finds a bundled `core*.wasm` inside a built SF dist (`assets/core-*.wasm`, `page/core.wasm`, or `core.wasm`). */
export function findDistCoreWasm(distDir: string): string | null {
  const abs = resolve(distDir)
  const assetsDir = join(abs, 'assets')
  if (existsSync(assetsDir)) {
    try {
      const bundled = readdirSync(assetsDir)
        .filter((name) => /^core[\w.-]*\.wasm$/.test(name))
        .sort()
      for (const name of bundled) {
        const candidate = join(assetsDir, name)
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
      }
    } catch {
      // Fall through to direct path checks.
    }
  }
  for (const rel of [join('page', 'core.wasm'), 'core.wasm']) {
    const candidate = join(abs, rel)
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

/**
 * Resolves `/page/core.wasm` for `sf-overlay` when the worktree's `engine/page/core.wasm` is absent:
 * aliases the bundled `assets/core-*.wasm` from `distDir` if present, or fails fast with exit code 2
 * and an actionable build command when neither exists.
 */
export function createOverlayCoreWasmHandler(opts: {
  readonly distDir: string
  readonly codeDir: string
}): ((req: IncomingMessage, res: ServerResponse) => boolean) | null {
  const worktreeWasm = join(resolve(opts.codeDir), 'page', 'core.wasm')
  if (existsSync(worktreeWasm)) return null
  const distWasm = findDistCoreWasm(opts.distDir)
  if (!distWasm) {
    throw usageErr(
      `Missing ${worktreeWasm} and no bundled core*.wasm found in ${resolve(opts.distDir)}. `
      + `Build core.wasm first: npm --prefix engine run core -- --release`,
    )
  }
  let cachedBytes: Buffer | null = null
  return (req: IncomingMessage, res: ServerResponse): boolean => {
    const parsed = new URL(req.url ?? '/', 'http://x')
    if (parsed.pathname !== '/page/core.wasm') return false
    if (req.method !== 'GET' && req.method !== 'HEAD') return false
    if (!cachedBytes) cachedBytes = readFileSync(distWasm)
    res.writeHead(200, {
      'Content-Type': 'application/wasm',
      'Cache-Control': 'no-store',
      'Content-Length': cachedBytes.length,
    })
    res.end(req.method === 'HEAD' ? undefined : cachedBytes)
    return true
  }
}

export const DEFAULT_SHADER_WORLD: ShaderWorldSpec = {
  stride: 1024,
  levels: Array.from({ length: 6 }, () => ({ grid: [16, 8, 16] as const })),
  options: { grid: [16, 8, 16] as const, fine: 0, bricks: true, surveyedWalls: true, fineSun: false },
}

export const DEFAULT_LIVE_MARCH_RUNTIME: LiveMarchRuntimeSpec = {
  world: DEFAULT_SHADER_WORLD,
  canF16: true,
  canGroundTrails: true,
  behind: false,
  sceneFormat: 'rgba16float',
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toGrid3(value: unknown): readonly [number, number, number] | null {
  if (!Array.isArray(value) || value.length !== 3) return null
  const a = value[0], b = value[1], c = value[2]
  if (typeof a === 'number' && typeof b === 'number' && typeof c === 'number'
    && Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c)) {
    return [a, b, c]
  }
  return null
}

/** Normalizes a runtime snapshot extracted from `globalThis.engine` into a validated `LiveMarchRuntimeSpec`. */
export function normalizeLiveMarchRuntime(raw: unknown): LiveMarchRuntimeSpec {
  if (!isObjectRecord(raw)) return DEFAULT_LIVE_MARCH_RUNTIME
  const rawWorld = isObjectRecord(raw.world) ? raw.world : null
  const rawOpts = rawWorld && isObjectRecord(rawWorld.options) ? rawWorld.options : null
  const stride = typeof rawWorld?.stride === 'number' && Number.isFinite(rawWorld.stride) && rawWorld.stride > 0
    ? rawWorld.stride
    : DEFAULT_SHADER_WORLD.stride
  const optGrid = toGrid3(rawOpts?.grid) ?? DEFAULT_SHADER_WORLD.options.grid
  const rawLevels = Array.isArray(rawWorld?.levels) ? rawWorld.levels : []
  const levels: { readonly grid: readonly [number, number, number] }[] = []
  for (const item of rawLevels) {
    if (isObjectRecord(item)) {
      const g = toGrid3(item.grid)
      if (g) levels.push({ grid: g })
    }
  }
  const world: ShaderWorldSpec = {
    stride,
    levels: levels.length ? levels : DEFAULT_SHADER_WORLD.levels,
    options: {
      grid: optGrid,
      fine: typeof rawOpts?.fine === 'number' && Number.isFinite(rawOpts.fine) ? rawOpts.fine : DEFAULT_SHADER_WORLD.options.fine,
      bricks: typeof rawOpts?.bricks === 'boolean' ? rawOpts.bricks : DEFAULT_SHADER_WORLD.options.bricks,
      surveyedWalls: typeof rawOpts?.surveyedWalls === 'boolean' ? rawOpts.surveyedWalls : DEFAULT_SHADER_WORLD.options.surveyedWalls,
      fineSun: typeof rawOpts?.fineSun === 'boolean' ? rawOpts.fineSun : DEFAULT_SHADER_WORLD.options.fineSun,
      ...(typeof rawOpts?.roadMaterial === 'string' ? { roadMaterial: rawOpts.roadMaterial } : {}),
    },
  }
  return {
    world,
    canF16: typeof raw.canF16 === 'boolean' ? raw.canF16 : DEFAULT_LIVE_MARCH_RUNTIME.canF16,
    canGroundTrails: typeof raw.canGroundTrails === 'boolean' ? raw.canGroundTrails : DEFAULT_LIVE_MARCH_RUNTIME.canGroundTrails,
    behind: typeof raw.behind === 'boolean' ? raw.behind : DEFAULT_LIVE_MARCH_RUNTIME.behind,
    sceneFormat: typeof raw.sceneFormat === 'string' && raw.sceneFormat.length > 0
      ? raw.sceneFormat
      : DEFAULT_LIVE_MARCH_RUNTIME.sceneFormat,
  }
}

function isStageKind(value: unknown): value is CapturedStageKind {
  return value === 'compute' || value === 'vertex' || value === 'fragment'
}

function sanitizeConstants(raw: unknown): Readonly<Record<string, number>> {
  const out: Record<string, number> = {}
  if (!isObjectRecord(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    else if (typeof v === 'boolean') out[k] = v ? 1 : 0
  }
  return out
}

/** Flattens captured `frameLab.capture()` passes into a deduplicated `CapturedPipelineSpec[]` list. */
export function flattenCapturedPasses(passes: readonly CapturedPassSummary[]): CapturedPipelineSpec[] {
  const out: CapturedPipelineSpec[] = []
  const seen = new Set<string>()
  for (const pass of passes) {
    for (const pipe of pass.pipelines ?? []) {
      const stages: CapturedStageSpec[] = []
      for (const s of pipe.stages ?? []) {
        if (!isStageKind(s.stage)) continue
        stages.push({
          stage: s.stage,
          entryPoint: typeof s.entryPoint === 'string' ? s.entryPoint : null,
          code: typeof s.code === 'string' ? s.code : null,
          constants: sanitizeConstants(s.constants),
        })
      }
      if (!stages.length) continue
      const label = typeof pipe.label === 'string' ? pipe.label : ''
      const shaders = Array.isArray(pipe.shaders) ? pipe.shaders.filter((sh): sh is string => typeof sh === 'string') : []
      const stageSig = stages.map((s) => {
        const consts = Object.entries(s.constants)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${k}=${Object.is(v, -0) ? '-0' : String(v)}`)
          .join(',')
        const codeId = s.code === null ? 'null' : createHash('sha256').update(s.code).digest('hex')
        return `${s.stage}:${s.entryPoint ?? ''}:{${consts}}:${codeId}`
      }).join('+')
      const key = `${label}|${stageSig}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ label, passLabel: pass.label, shaders, stages })
    }
  }
  return out
}

function installWebGpuStubGlobals(): void {
  const g: Record<string, unknown> = globalThis
  if (g.GPUBufferUsage === undefined) {
    g.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  }
  if (g.GPUTextureUsage === undefined) {
    g.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }
  }
  if (g.GPUShaderStage === undefined) {
    g.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  }
  if (g.GPUColorWrite === undefined) {
    g.GPUColorWrite = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 }
  }
  if (g.GPUMapMode === undefined) {
    g.GPUMapMode = { READ: 1, WRITE: 2 }
  }
}

interface RecordedStageDesc {
  readonly module?: { readonly __wgsl?: string; readonly __label?: string }
  readonly entryPoint?: string
  readonly constants?: Record<string, unknown>
}

interface RecordedComputeDesc {
  readonly label?: string
  readonly compute?: RecordedStageDesc
}

interface RecordedRenderDesc {
  readonly label?: string
  readonly vertex?: RecordedStageDesc
  readonly fragment?: RecordedStageDesc
}

/**
 * Creates a stub recording GPU device that captures ALL stages (both `vertex` and `fragment` on render
 * pipelines, plus `compute` on compute pipelines) with exact WGSL code, shader labels, entry points, and constants.
 */
export function createFullStageRecordingDevice(passLabel = ''): {
  readonly device: Record<string, unknown>
  readonly pipelines: CapturedPipelineSpec[]
} {
  installWebGpuStubGlobals()
  const pipelines: CapturedPipelineSpec[] = []
  const stub = (extra: Record<string, unknown> = {}) => ({ destroy() {}, createView() { return {} }, ...extra })

  const toStage = (stage: CapturedStageKind, desc: RecordedStageDesc | undefined): CapturedStageSpec | null => {
    if (!desc) return null
    return {
      stage,
      entryPoint: typeof desc.entryPoint === 'string' ? desc.entryPoint : null,
      code: typeof desc.module?.__wgsl === 'string' ? desc.module.__wgsl : null,
      constants: sanitizeConstants(desc.constants),
    }
  }

  const shadersOf = (descs: readonly (RecordedStageDesc | undefined)[]): string[] => {
    const set = new Set<string>()
    for (const d of descs) {
      if (typeof d?.module?.__label === 'string' && d.module.__label.length > 0) set.add(d.module.__label)
    }
    return [...set]
  }

  const recordCompute = (raw: unknown) => {
    if (!isObjectRecord(raw)) return stub()
    const d: RecordedComputeDesc = raw
    const cs = toStage('compute', d.compute)
    if (cs) {
      pipelines.push({
        label: typeof d.label === 'string' && d.label.length > 0 ? d.label : (cs.entryPoint ?? 'compute'),
        passLabel,
        shaders: shadersOf([d.compute]),
        stages: [cs],
      })
    }
    return stub()
  }

  const recordRender = (raw: unknown) => {
    if (!isObjectRecord(raw)) return stub()
    const d: RecordedRenderDesc = raw
    const stages: CapturedStageSpec[] = []
    const vs = toStage('vertex', d.vertex)
    const fs = toStage('fragment', d.fragment)
    if (vs) stages.push(vs)
    if (fs) stages.push(fs)
    if (stages.length > 0) {
      pipelines.push({
        label: typeof d.label === 'string' && d.label.length > 0 ? d.label : (fs?.entryPoint ?? vs?.entryPoint ?? 'render'),
        passLabel,
        shaders: shadersOf([d.vertex, d.fragment]),
        stages,
      })
    }
    return stub()
  }

  const device: Record<string, unknown> = {
    features: new Set(['shader-f16', 'float32-filterable', 'rg11b10ufloat-renderable', 'timestamp-query', 'subgroups']),
    limits: { maxStorageBufferBindingSize: 1 << 30, maxBufferSize: 1 << 30, maxTextureDimension2D: 8192 },
    queue: { writeBuffer() {}, writeTexture() {}, submit() {}, onSubmittedWorkDone: async () => {} },
    createShaderModule(desc: { readonly code?: string; readonly label?: string }) {
      return {
        label: desc.label ?? '',
        __wgsl: desc.code ?? '',
        __label: desc.label ?? '',
        getCompilationInfo: async () => ({ messages: [] }),
      }
    },
    createBindGroupLayout(d: unknown) { return { __bgl: d } },
    createPipelineLayout(d: unknown) { return { __pl: d } },
    createBindGroup(d: unknown) { return { __bg: d } },
    createBuffer(d: { readonly size?: number }) {
      const size = typeof d.size === 'number' ? d.size : 0
      return stub({ size, getMappedRange: () => new ArrayBuffer(size), unmap() {} })
    },
    createTexture(d: { readonly size?: unknown }) { return stub({ size: d.size }) },
    createSampler() { return stub() },
    createComputePipeline: recordCompute,
    createComputePipelineAsync: async (d: unknown) => recordCompute(d),
    createRenderPipeline: recordRender,
    createRenderPipelineAsync: async (d: unknown) => recordRender(d),
  }
  return { device, pipelines }
}

/** Extracts all `puffs` pipelines from the live worktree with BOTH vertex and fragment stages preserved. */
export async function extractPuffsCandidatePipelines(sceneFormat = 'rgba16float'): Promise<CapturedPipelineSpec[]> {
  const { device, pipelines } = createFullStageRecordingDevice('puffs')
  const puffsMod = await import('../page/puffs.ts')
  const pending: unknown = Reflect.apply(puffsMod.puffs, undefined, [device, sceneFormat])
  await pending
  return pipelines
}

const DIRECT_MARCH_MODULES = new Set([
  'march-shade',
  'march-vis',
  'march-refl',
  'march-beam',
  'march-sun',
  'march-half-gbuf',
  'march-vis-podium',
])

/**
 * Extracts candidate WGSL modules and pipeline specs directly from the live worktree (`engine/page/*`)
 * for core `march-*` and `puffs` passes using the frozen base frame's `runtime` configuration.
 * Passes whose compiled shader graphs depend on live frame/viewport config (`taa`, `far`, `gtao`, `gi`,
 * `froxel-fog`, `glow`, etc.) stay in `uncoveredShaders` so callers capture them faithfully via `sf-overlay`.
 */
export async function extractWorktreeCandidate(opts: {
  readonly basePasses: readonly CapturedPassSummary[]
  readonly runtime?: LiveMarchRuntimeSpec
  readonly extractPuffs?: (sceneFormat: string) => Promise<readonly CapturedPipelineSpec[]>
}): Promise<WorktreeCandidateResult> {
  const runtime = opts.runtime ?? DEFAULT_LIVE_MARCH_RUNTIME
  const wantedShaders = new Set<string>()
  const wantedPassLabels = new Set<string>()
  for (const pass of opts.basePasses) {
    if (pass.label) wantedPassLabels.add(pass.label)
    for (const pipe of pass.pipelines ?? []) {
      for (const sh of pipe.shaders ?? []) if (sh) wantedShaders.add(sh)
      if (pipe.label) wantedPassLabels.add(pipe.label)
    }
  }

  const shaderModules: Record<string, string> = {}
  const pipelineStages: CapturedPipelineSpec[] = []
  const coveredShaders = new Set<string>()

  const needsMarch = [...wantedShaders].some((sh) => DIRECT_MARCH_MODULES.has(sh))
  if (needsMarch) {
    const [
      { shadeCode },
      { beamCode, visCode, visPodiumCode, halfGbufCode, reflCode, sunCode },
      { GLOBALS, SCREEN, HANDOVER, EDITED, lightWgsl, GLASS, AIR, NOISE, FOG, sunlitText },
      { PAINT, AUTOTILE, NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT },
      { PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES },
      { SUN_AROUND, SUN_SIDE, SUN_TILE },
      { WATER_CAUSTICS_WGSL, waterCausticsBinding },
    ] = await Promise.all([
      import('../page/march-shade.ts'),
      import('../page/march-trace.ts'),
      import('../page/march/wgsl-lib.ts'),
      import('../page/march/materials.ts'),
      import('../page/march/config.ts'),
      import('../page/sun.ts'),
      import('../page/water.ts'),
    ])
    const traceDeps: TraceCodeDeps = { GLOBALS, HANDOVER, EDITED, GLASS, LIT_LETTERS, EDITS, TRIES, THROUGH, PANES }
    const shadeDeps: ShadeCodeDeps = {
      GLOBALS, SCREEN, LIGHT: lightWgsl(runtime.canF16), GLASS, PAINT: PAINT + AUTOTILE, AIR, NOISE,
      NIGHT_WALL, LANDMARK_LIGHT, LEAF_NIGHT, FOG, sunlitText,
      PANE_LIGHT, LIT_LETTERS, EDITS, TRIES, THROUGH,
      SUN_AROUND, SUN_SIDE, SUN_TILE,
      WATER_CAUSTICS_WGSL,
      WATER_CAUSTICS_BINDING: waterCausticsBinding(3, 8),
    }
    const reflDeps: ReflCodeDeps = {
      GLOBALS, LIGHT: lightWgsl(runtime.canF16), GLASS, AIR, NOISE, LANDMARK_LIGHT, sunlitText,
      PANE_LIGHT, LIT_LETTERS, EDITS, TRIES,
    }
    if (wantedShaders.has('march-shade')) {
      shaderModules['march-shade'] = shadeCode(runtime.world, shadeDeps, runtime.canF16, false, runtime.canGroundTrails)
      coveredShaders.add('march-shade')
    }
    if (wantedShaders.has('march-vis')) {
      shaderModules['march-vis'] = visCode(runtime.world, traceDeps, runtime.behind)
      coveredShaders.add('march-vis')
    }
    if (wantedShaders.has('march-refl')) {
      shaderModules['march-refl'] = reflCode(runtime.world, reflDeps, runtime.canF16)
      coveredShaders.add('march-refl')
    }
    if (wantedShaders.has('march-beam')) {
      shaderModules['march-beam'] = beamCode(runtime.world, traceDeps, runtime.behind)
      coveredShaders.add('march-beam')
    }
    if (wantedShaders.has('march-sun')) {
      shaderModules['march-sun'] = sunCode(runtime.world, traceDeps)
      coveredShaders.add('march-sun')
    }
    if (wantedShaders.has('march-half-gbuf')) {
      shaderModules['march-half-gbuf'] = halfGbufCode(traceDeps)
      coveredShaders.add('march-half-gbuf')
    }
    if (wantedShaders.has('march-vis-podium')) {
      shaderModules['march-vis-podium'] = visPodiumCode(traceDeps)
      coveredShaders.add('march-vis-podium')
    }
  }

  const wantsPuffs = [...wantedShaders, ...wantedPassLabels].some((s) => /^puffs?\b|^puffs-/i.test(s))
  if (wantsPuffs) {
    const extractPuffs = opts.extractPuffs ?? extractPuffsCandidatePipelines
    const pipes = await extractPuffs(runtime.sceneFormat)
    pipelineStages.push(...pipes)
    for (const sh of wantedShaders) {
      if (/^puffs?/i.test(sh) || pipes.some((p) => p.shaders.includes(sh))) coveredShaders.add(sh)
    }
  }

  const uncoveredShaders = [...wantedShaders].filter((sh) => !coveredShaders.has(sh)).sort()
  return {
    source: 'worktree-direct',
    shaderModules,
    pipelineStages,
    uncoveredShaders,
  }
}

/** Builds a `frame-lab-lib.mjs` variant from extracted worktree or captured candidate passes. */
export function buildCandidateFromExtracted(opts: {
  readonly name: string
  readonly shaderModules?: Readonly<Record<string, string>>
  readonly pipelineStages?: readonly CapturedPipelineSpec[]
  readonly constants?: Readonly<Record<string, number>>
}): {
  readonly name: string
  readonly shaderModules?: Readonly<Record<string, string>>
  readonly pipelineStages?: readonly CapturedPipelineSpec[]
  readonly constants?: Readonly<Record<string, number>>
} {
  const hasModules = opts.shaderModules && Object.keys(opts.shaderModules).length > 0
  const hasPipelines = opts.pipelineStages && opts.pipelineStages.length > 0
  const hasConsts = opts.constants && Object.keys(opts.constants).length > 0
  return {
    name: opts.name,
    ...(hasModules ? { shaderModules: opts.shaderModules } : {}),
    ...(hasPipelines ? { pipelineStages: opts.pipelineStages } : {}),
    ...(hasConsts ? { constants: opts.constants } : {}),
  }
}
