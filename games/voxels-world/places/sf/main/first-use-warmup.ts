// Pipelines the first storefront, car normal map and destruction ask for after the loader (#1878). Each was compiled
// then, as a late compile in play: on an iPhone the storefront signs froze the drive for 1.9 s, and the first blast on
// a desktop compiled eleven pipelines. They are registered here as boot-gate providers so they compile behind the
// loader, and each one makes pipelines only: no sign atlas, no rubble bodies, no rune texture, so a phone holds the
// pipeline objects and nothing else that it would not hold once those features are in use.
import type { ShaderWarmupProvider } from './boot-gate.ts'

/** The pipeline warmers this module calls, loaded on demand so none of them is on the Frame 1 bundle. */
export interface FirstUseWarmers {
  storefrontSigns(device: GPUDevice, format: GPUTextureFormat): Promise<void>
  normalOct(device: GPUDevice): Promise<void>
  heroShadows(device: GPUDevice): Promise<void>
  avbdRubble(device: GPUDevice, format: GPUTextureFormat): Promise<void>
  cleave(device: GPUDevice, format: GPUTextureFormat): Promise<void>
  dynamicSbv(device: GPUDevice, format: GPUTextureFormat): Promise<void>
  characters(device: GPUDevice, format: GPUTextureFormat, skinCache: boolean, giProbe?: boolean): Promise<void>
}

export const lazyFirstUseWarmers: FirstUseWarmers = {
  storefrontSigns: (device, format) => import('../../../../../engine/page/storefront-signs.ts').then((m) => m.warmStorefrontSignPipelines(device, format)),
  normalOct: (device) => import('../../../../../engine/page/normal-oct.ts').then((m) => m.warmNormalOctPipelines(device)),
  heroShadows: (device) => import('../../../../../engine/page/hero-mesh.ts').then((m) => m.warmHeroShadowPipelines(device)),
  avbdRubble: (device, format) => import('../../../../../engine/page/avbd-rubble.ts').then((m) => m.warmAvbdRubblePipelines(device, format)),
  cleave: (device, format) => import('../../../../../engine/page/cleave.ts').then((m) => m.warmCleavePipelines(device, format)),
  dynamicSbv: (device, format) => import('../../../../../engine/page/dynamic-sbv.ts').then((m) => m.warmDynamicSbvPipelines(device, format)),
  characters: (device, format, skinCache, giProbe) => import('../../../../../kits/characters/characters.ts').then((m) => m.warmCharacterPipelines(device, format, { skinCache, giProbe })),
}

export interface FirstUseWarmupDeps {
  readonly device: GPUDevice
  /** The scene colour format the passes draw into (`gpu.sceneFormat`). */
  readonly format: GPUTextureFormat
  readonly query: { get(name: string): string | null }
  /** Features switched off by name (`?off=avbd`). */
  readonly off: { has(name: string): boolean }
  readonly phone: boolean
  /** The dynamic shadow pass is on for this boot (`pipelines.dynShadowsEnabled`): off at `min` and on a `med` phone. */
  readonly dynShadows: boolean
  /** Whether voxel GI is active for this boot (compute-capable session with GI enabled, #2017). */
  readonly gi?: boolean
  readonly warmers?: FirstUseWarmers
}

/**
 * The providers for what the first minutes need, in the order the boot gate runs them: the cheap, near-certain ones
 * first (storefront signs, normal maps), then the first destruction's. Each is its own provider so a timeout or failure
 * in one never costs the others (the gate records it as optional and carries on).
 */
export function firstUseWarmupProviders(deps: FirstUseWarmupDeps): ShaderWarmupProvider[] {
  const { device, format, query, off } = deps
  const warmers = deps.warmers ?? lazyFirstUseWarmers
  const giProbe = Boolean(
    deps.gi &&
    !off.has('gi') &&
    query.get('gi') !== '0' &&
    query.get('charGi') !== '0' &&
    typeof device.createComputePipelineAsync === 'function',
  )
  const providers: ShaderWarmupProvider[] = [
    { id: 'first-use-storefront-signs', phases: ['first5m'], warm: () => warmers.storefrontSigns(device, format) },
    { id: 'first-use-normal-oct', phases: ['first5m'], warm: () => warmers.normalOct(device) },
    // People: the lit, velocity and aux pipelines (`char-lit`, `char-vel`, ...), plus `char-gi-probe` when GI is on (#2017).
    // The skinning-cache variants only exist with `?charCompute=1` off a phone.
    { id: 'first-use-characters', phases: ['first5m'], warm: () => warmers.characters(device, format, !deps.phone && query.get('charCompute') === '1', giProbe) },
    // The rigid bodies a blast frees: cull, bin, sun, trace and Hi-Z pipelines (`dynamic-sbv.ts`), without the renderer's buffers.
    { id: 'first-use-dynamic-sbv', phases: ['first5m'], warm: () => warmers.dynamicSbv(device, format) },
  ]
  // The hero cars' shadow casters (`hero-mesh/renderer.ts`, three compiles), first drawn with the first car in daylight.
  if (deps.dynShadows && !off.has('dynShadows') && typeof device.createRenderPipelineAsync === 'function') {
    providers.splice(2, 0, { id: 'first-use-hero-shadows', phases: ['first5m'], warm: () => warmers.heroShadows(device) })
  }
  // The rubble's solver and draw (`avbd-rubble.ts`, eight compiles), unless the page runs without it (`openRubblePass`).
  if (query.get('avbd') !== '0' && !off.has('avbd') && typeof device.createComputePipelineAsync === 'function') {
    providers.push({ id: 'first-use-rubble', phases: ['first5m'], warm: () => warmers.avbdRubble(device, format) })
  }
  // The cleave tool's seam and glint (`cleave.ts`, two compiles).
  providers.push({ id: 'first-use-cleave', phases: ['first5m'], warm: () => warmers.cleave(device, format) })
  return providers
}
