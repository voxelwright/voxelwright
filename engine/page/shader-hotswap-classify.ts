// Pure file-path classifier and SSE wire schema for dev/Studio WGSL/TS shader hot-swap (#2883, Wave B1).
// Zero DOM, WebGPU, or Node globals so browser (`engine/tsconfig.json`), server (`tsconfig.node.json`),
// and test (`tsconfig.tests.json`) configs can share a single owner cleanly.

export const SHADER_PASS_FAMILIES = [
  'march-shade',
  'march-vis',
  'march-refl',
  'puffs',
  'taa',
  'far',
  'gi',
  'gtao',
  'froxel-fog',
  'glow',
  'vxshader',
] as const

export type ShaderPassFamily = (typeof SHADER_PASS_FAMILIES)[number]
export type ShaderSourceKind = 'wgsl-ts' | 'vxshader'

export interface ShaderClassification {
  readonly relPath: string
  readonly families: readonly ShaderPassFamily[]
  readonly entryModules: readonly string[]
  readonly kind: ShaderSourceKind
}

export interface ShaderHotswapEvent {
  readonly type: 'shader-swap'
  readonly version: number
  readonly token: string
  readonly ts: number
  readonly files: readonly string[]
  readonly families: readonly ShaderPassFamily[]
  readonly entryModules: readonly string[]
  readonly kinds: readonly ShaderSourceKind[]
}

export interface ShaderDiagnostic {
  readonly type: 'error' | 'warning' | 'info'
  readonly message: string
  readonly lineNum: number
  readonly linePos: number
  readonly label?: string
}

const VALID_FAMILIES: ReadonlySet<string> = new Set(SHADER_PASS_FAMILIES)
const VALID_KINDS: ReadonlySet<string> = new Set<ShaderSourceKind>(['wgsl-ts', 'vxshader'])

const MARCH_SHADE_EXACT = new Set([
  'page/march-shade.ts',
  'page/march-shade-wgsl.ts',
  'page/asphalt-look.ts',
  'page/broadway-wgsl.ts',
  'page/brick-surface-wgsl.ts',
  'page/deferred-surface-material.ts',
  'page/paged-cascade-mips-wgsl.ts',
  'page/wind-field-wgsl.ts',
  'page/volumetric-clouds.ts',
  'page/water.ts',
  'page/lights.ts',
  'page/tube-lights.ts',
  'page/march/materials.ts',
])

const MARCH_VIS_EXACT = new Set([
  'page/wall-surface.ts',
  'page/road-surface.ts',
  'page/bridge-surface.ts',
  'page/paged-bricks-wgsl.ts',
])

const MARCH_SHARED_EXACT = new Set([
  'page/march-trace.ts',
  'page/march-trace/common.ts',
  'page/march.ts',
])

const MARCH_REFL_EXACT = new Set([
  'page/march-trace/refl.ts',
  'page/env-probe.ts',
])

const PUFFS_EXACT = new Set([
  'page/puffs.ts',
  'page/smoke-grid.ts',
  'page/billows.ts',
])

const TAA_EXACT = new Set([
  'page/taa.ts',
  'page/taa-config.ts',
])

const GI_EXACT = new Set([
  'page/gi.ts',
  'page/gi-world.ts',
])

/** Normalizes an absolute or relative path into a repo/engine-relative POSIX path. */
export function normalizeShaderRelPath(rawPath: string): string {
  const posix = rawPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '')
  const engineIdx = posix.indexOf('/engine/')
  const trimmed = engineIdx >= 0
    ? posix.slice(engineIdx + '/engine/'.length)
    : posix.startsWith('engine/')
      ? posix.slice('engine/'.length)
      : posix
  return trimmed
}

/**
 * Classifies an edited file path under `engine/` into the affected GPU pass/pipeline families
 * and cache-busted browser entry module URLs, or returns `null` for non-shader files.
 */
export function classifyShaderFile(filePath: string): ShaderClassification | null {
  if (typeof filePath !== 'string' || !filePath.trim()) return null
  const relPath = normalizeShaderRelPath(filePath.trim())
  if (!relPath || relPath.includes('..')) return null
  if (/(?:^|\/)tests?\//.test(relPath) || /\.test\.[cm]?[jt]sx?$/.test(relPath) || /\.d\.[cm]?ts$/.test(relPath)) {
    return null
  }

  if (relPath.endsWith('.vxshader')) {
    return { relPath, families: ['vxshader'], entryModules: [], kind: 'vxshader' }
  }
  if (!relPath.startsWith('page/') || !relPath.endsWith('.ts')) return null

  if (MARCH_SHARED_EXACT.has(relPath)) {
    return {
      relPath,
      families: ['march-vis', 'march-shade', 'march-refl'],
      entryModules: ['/page/march-trace.ts', '/page/march-shade.ts'],
      kind: 'wgsl-ts',
    }
  }
  if (MARCH_SHADE_EXACT.has(relPath) || relPath.startsWith('page/march-shade/') || relPath.startsWith('page/material/')) {
    return {
      relPath,
      families: ['march-shade'],
      entryModules: ['/page/march-shade.ts'],
      kind: 'wgsl-ts',
    }
  }
  if (MARCH_REFL_EXACT.has(relPath)) {
    return {
      relPath,
      families: ['march-refl'],
      entryModules: ['/page/march-trace.ts'],
      kind: 'wgsl-ts',
    }
  }
  if (MARCH_VIS_EXACT.has(relPath) || relPath.startsWith('page/march-trace/')) {
    return {
      relPath,
      families: ['march-vis'],
      entryModules: ['/page/march-trace.ts'],
      kind: 'wgsl-ts',
    }
  }
  if (relPath.startsWith('page/march/')) {
    return {
      relPath,
      families: ['march-vis', 'march-shade', 'march-refl'],
      entryModules: ['/page/march-trace.ts', '/page/march-shade.ts'],
      kind: 'wgsl-ts',
    }
  }
  if (PUFFS_EXACT.has(relPath)) {
    return { relPath, families: ['puffs'], entryModules: ['/page/puffs.ts'], kind: 'wgsl-ts' }
  }
  if (TAA_EXACT.has(relPath)) {
    return { relPath, families: ['taa'], entryModules: ['/page/taa.ts'], kind: 'wgsl-ts' }
  }
  if (relPath === 'page/far.ts' || /^page\/far-[^/]+\.ts$/.test(relPath)) {
    return { relPath, families: ['far'], entryModules: ['/page/far.ts'], kind: 'wgsl-ts' }
  }
  if (GI_EXACT.has(relPath) || relPath.startsWith('page/gi/')) {
    return { relPath, families: ['gi'], entryModules: ['/page/gi.ts'], kind: 'wgsl-ts' }
  }
  if (relPath === 'page/gtao.ts') {
    return { relPath, families: ['gtao'], entryModules: ['/page/gtao.ts'], kind: 'wgsl-ts' }
  }
  if (relPath === 'page/froxel-fog.ts') {
    return { relPath, families: ['froxel-fog'], entryModules: ['/page/froxel-fog.ts'], kind: 'wgsl-ts' }
  }
  if (relPath === 'page/glow.ts' || relPath.startsWith('page/glow/')) {
    return { relPath, families: ['glow'], entryModules: ['/page/glow.ts'], kind: 'wgsl-ts' }
  }
  return null
}

/** Formats a `ShaderHotswapEvent` as an SSE frame (`event: shader-swap`). */
export function formatShaderSseEvent(event: ShaderHotswapEvent): string {
  return `event: shader-swap\ndata: ${JSON.stringify(event)}\n\n`
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isFamily(value: string): value is ShaderPassFamily {
  return VALID_FAMILIES.has(value)
}

function isSourceKind(value: string): value is ShaderSourceKind {
  return VALID_KINDS.has(value)
}

/** Parses and validates a JSON-encoded `ShaderHotswapEvent` payload from an SSE `data` string. */
export function parseShaderSseEvent(raw: string): ShaderHotswapEvent | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const type: unknown = Reflect.get(parsed, 'type')
  const version: unknown = Reflect.get(parsed, 'version')
  const token: unknown = Reflect.get(parsed, 'token')
  const ts: unknown = Reflect.get(parsed, 'ts')
  const files: unknown = Reflect.get(parsed, 'files')
  const familiesRaw: unknown = Reflect.get(parsed, 'families')
  const entryModules: unknown = Reflect.get(parsed, 'entryModules')
  const kindsRaw: unknown = Reflect.get(parsed, 'kinds')

  if (type !== 'shader-swap') return null
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null
  if (typeof token !== 'string' || !token.length) return null
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return null
  if (!isStringArray(files) || !files.length) return null
  if (!isStringArray(familiesRaw) || !familiesRaw.length) return null
  if (!isStringArray(entryModules)) return null
  if (!isStringArray(kindsRaw) || !kindsRaw.length) return null

  const families: ShaderPassFamily[] = []
  for (const f of familiesRaw) {
    if (!isFamily(f)) return null
    families.push(f)
  }
  const kinds: ShaderSourceKind[] = []
  for (const k of kindsRaw) {
    if (!isSourceKind(k)) return null
    kinds.push(k)
  }
  return { type: 'shader-swap', version, token, ts, files, families, entryModules, kinds }
}
