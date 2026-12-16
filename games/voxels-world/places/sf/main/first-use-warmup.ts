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
  avbdRubble(device: GPUDevice, format: GPUTextureFormat): Promise<void>
  cleave(device: GPUDevice, format: GPUTextureFormat): Promise<void>
}

export const lazyFirstUseWarmers: FirstUseWarmers = {
  storefrontSigns: (device, format) => import('../../../../../engine/page/storefront-signs.ts').then((m) => m.warmStorefrontSignPipelines(device, format)),
  normalOct: (device) => import('../../../../../engine/page/normal-oct.ts').then((m) => m.warmNormalOctPipelines(device)),
  avbdRubble: (device, format) => import('../../../../../engine/page/avbd-rubble.ts').then((m) => m.warmAvbdRubblePipelines(device, format)),
  cleave: (device, format) => import('../../../../../engine/page/cleave.ts').then((m) => m.warmCleavePipelines(device, format)),
}

export interface FirstUseWarmupDeps {
  readonly device: GPUDevice
  /** The scene colour format the passes draw into (`gpu.sceneFormat`). */
  readonly format: GPUTextureFormat
  readonly query: { get(name: string): string | null }
  /** Features switched off by name (`?off=avbd`). */
  readonly off: { has(name: string): boolean }
  /** `march.ensureDynamicSbv`: builds the rigid-body renderer and its pipelines, or answers null off the paged core. */
  readonly ensureDynamicSbv: () => Promise<unknown>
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
  const providers: ShaderWarmupProvider[] = [
    { id: 'first-use-storefront-signs', phases: ['first5m'], warm: () => warmers.storefrontSigns(device, format) },
    { id: 'first-use-normal-oct', phases: ['first5m'], warm: () => warmers.normalOct(device) },
    // The rigid bodies a blast frees: the trace, cull, bin and sun pipelines (`dynamic-sbv.ts`, six compiles).
    { id: 'first-use-dynamic-sbv', phases: ['first5m'], warm: () => deps.ensureDynamicSbv().then(() => undefined) },
  ]
  // The rubble's solver and draw (`avbd-rubble.ts`, eight compiles), unless the page runs without it (`openRubblePass`).
  if (query.get('avbd') !== '0' && !off.has('avbd') && typeof device.createComputePipelineAsync === 'function') {
    providers.push({ id: 'first-use-rubble', phases: ['first5m'], warm: () => warmers.avbdRubble(device, format) })
  }
  // The cleave tool's seam and glint (`cleave.ts`, two compiles).
  providers.push({ id: 'first-use-cleave', phases: ['first5m'], warm: () => warmers.cleave(device, format) })
  return providers
}
