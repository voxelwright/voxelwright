// The loader a realm's page shows until the visitor can use it (#450, loading.html, put in by sf/build.mjs): told
// each stage as it ends, how far the active stage is, and when the place is ready or the page has failed. A page without
// it (the engine's own, a world the server keeps) is told nothing.

/** The stages, in the order boot passes them. Only done() ends handoff. */
export type Stage = 'gpu' | 'engine' | 'skyline' | 'world' | 'fleet' | 'shaders' | 'handoff' | 'streets'

export interface Loader {
  step(stage: Stage, next?: string): void
  progress(share: number): void
  stageProgress?(stage: Stage, share: number, detail?: string, timeoutMs?: number): void
  /** Expected wait for street life after measured warmup, when arriving by map. */
  arrivalEstimate?(ms: number): void
  /** A compile that actually took a device slot. Release it on success or failure. */
  compiling?(label: string): ((success: boolean) => void) | undefined
  shaderProgress?(done: number, total: number): void
  onSkipShaders?(cb: () => void): void
  /** Which of its pictures is the eye the page opens with, or none where it opens elsewhere: said once chosen, and as it is reframed. */
  view(picture: 'wide' | 'upright' | null): void
  done(): void
  fail(): void
}

const shown = (globalThis as { villageLoading?: Loader }).villageLoading

export const loading: Loader = {
  step: (stage, next) => shown?.step(stage, next),
  progress: (share) => shown?.progress(share),
  stageProgress: (...args) => shown?.stageProgress?.(...args),
  arrivalEstimate: shown?.arrivalEstimate,
  compiling: shown?.compiling,
  shaderProgress: (done, total) => shown?.shaderProgress?.(done, total),
  onSkipShaders: (cb) => shown?.onSkipShaders?.(cb),
  view: (picture) => shown?.view(picture),
  done: () => shown?.done(),
  fail: () => shown?.fail(),
}
