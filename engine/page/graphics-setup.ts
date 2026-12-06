// The Graphics preset (#704): which of Quality, Performance and Custom is chosen, and Custom's frame-rate limit.
//
// Quality and Performance are the two modes (perf-mode.ts): each draws at the whole fraction of the display's refresh its
// rule picks (features/pacing.ts) and takes its settings from the mode (`perfProfile`): Graphics quality High, dynamic
// resolution on, the full film shutter. Custom is the player's own Graphics quality, individual settings and frame-rate
// limit. It starts from the preset it was chosen on, frame-rate lock included, so nothing jumps; and the controls only
// Custom shows (Graphics quality, motion blur, dynamic resolution and its scale, the upscaler, the limit) switch a
// preset to Custom when they are used, whatever way they are reached (`custom()`). Choosing Quality or Performance
// again puts that preset's values back.
// main.ts owns the picture's state (the level, the scale, the governor); this owns the choice, and tells main.ts what
// to set through `GraphicsSetupWiring`. Strictly erasable TypeScript, so Node tests it as it is (engine/test/graphics-setup.mjs).
import { QUALITY_STEPS, type QualityStep } from './res-governor.ts'
import { parseMode, parseSetup, RESOLUTION_VERSION, type FpsLimit, type GraphicsSetup, type PerfMode, type ResolutionPrefs } from './perf-mode.ts'

/**
 * Graphics quality's levels (Custom) are the Graphics presets of main.ts (shadows, mirrors) and a count of the governor's
 * quality steps (`QUALITY_STEPS`, cheapest to lose first) held shed whatever the governor says: Low sheds all seven (the
 * fog's refresh, the global lighting's rate, the far cascades, the sun's shadow tiles, the local lights' budget, ReSTIR
 * and the global lighting), Medium the fog's, High none. The count is a prefix of `QUALITY_STEPS`, so reordering the steps
 * changes what Medium sheds: engine/test/graphics-setup.mjs pins each level's set. GI and ReSTIR run only at High, so
 * at Low their four steps change nothing; Low's lighting saving is `lightsBudget`.
 */
export const LEVEL_SHED = { low: QUALITY_STEPS.length, medium: 1, high: 0 } as const
export type GraphicsLevel = keyof typeof LEVEL_SHED
/** Whether a Graphics quality level holds a quality step shed. */
export const levelSheds = (level: GraphicsLevel, step: QualityStep): boolean => LEVEL_SHED[level] > QUALITY_STEPS.indexOf(step)

/** What the preset sets in the page: the pacing feature's lock, and the picture's own values. */
export interface GraphicsSetupWiring {
  readonly pacing: {
    readonly rate: number
    readonly mode: PerfMode
    setMode(mode: PerfMode): void
    setRate(fps: number): void
    setLimit(fps: number): void
    setMotionBlur(strength: number, keep?: boolean): void
  }
  /** The Graphics quality level (the Graphics presets, main.ts `draws`): the preset's is High. */
  level(level: 'high', keep: boolean): void
  /** Dynamic resolution on (the governor steers; a manual scale is let go). */
  dynamicResolution(): void
  /** The upscaler as the page opens it (TSR where it can, and the address's `?taa=` over it): a preset puts it back. */
  upscaler(keep: boolean): void
  /** What changed, for a record (telemetry). */
  changed?(setup: GraphicsSetup): void
}

export interface GraphicsSetupState {
  readonly setup: GraphicsSetup
  /** Custom's frame-rate limit (the last one set, or the preset's lock Custom started from). */
  readonly limit: FpsLimit
}

export interface GraphicsSetupChoice extends GraphicsSetupState {
  /** The preset: Quality and Performance put their values back; Custom keeps what is. */
  choose(next: GraphicsSetup, keep?: boolean): void
  /** A control only Custom shows was used: Custom from here, with the values the preset had. */
  custom(): void
  /** Custom's frame-rate limit. */
  setLimit(limit: FpsLimit, keep?: boolean): void
  /** The engineer's frame rate (`engine.perf.rate`, frame-pace --fps): 30 is Quality, 60 Performance, 0 (every refresh) Custom, Match display. */
  setEngineerRate(fps: 0 | 30 | 60): void
  /**
   * What a kept choice says (perf-mode.ts `readResolutionPrefs`; null when nothing is kept): Custom as it was left, limit
   * included, or else a preset with its own values, the default Performance when none is kept. (So a page that was
   * opened by an older build with a kept Low, a motion blur or a manual scale is the preset it was migrated to.)
   */
  load(prefs: Pick<ResolutionPrefs, 'setup' | 'limit'> | null): void
  /** The address: `?mode=` is that preset for the visit, over the kept one; `?fps=max` draws every refresh (Custom, Match display), for the visit. */
  address(query: { get(name: string): string | null }): void
  /** What is kept of it (merged into `village.resolution`). */
  kept(): { v: number; setup: GraphicsSetup; limit?: FpsLimit }
}

export function createGraphicsSetup(wiring: GraphicsSetupWiring, keep: () => void, first: GraphicsSetup = 'performance'): GraphicsSetupChoice {
  let setup: GraphicsSetup = first
  let limit: FpsLimit = first === 'custom' ? { fps: 0 } : { fps: wiring.pacing.rate, from: first }
  const { pacing } = wiring
  const preset = (m: PerfMode, saving: boolean) => {
    setup = m
    pacing.setMode(m)
    wiring.level('high', saving)
    pacing.setMotionBlur(1, saving)
    wiring.dynamicResolution()
    wiring.upscaler(saving)
  }
  const self: GraphicsSetupChoice = {
    get setup() { return setup },
    get limit() { return limit },
    choose(next, saving = true) {
      if (!parseSetup(next)) return
      if (next === 'custom') {
        if (setup !== 'custom') {
          limit = pacing.rate === 0 ? { fps: 0 } : { fps: pacing.rate, from: pacing.mode }
          setup = 'custom'
        }
      } else preset(next, saving)
      wiring.changed?.(setup)
      if (saving) keep()
    },
    custom() { if (setup !== 'custom') self.choose('custom') },
    setLimit(next, saving = true) {
      limit = next
      if (next.from) pacing.setMode(next.from)
      else pacing.setLimit(next.fps)
      if (saving) keep()
    },
    setEngineerRate(fps) {
      pacing.setRate(fps)
      setup = fps === 30 ? 'quality' : fps === 60 ? 'performance' : 'custom'
      if (setup === 'custom') limit = { fps: 0 }
    },
    load(prefs) {
      if (prefs?.setup === 'custom') { setup = 'custom'; if (prefs.limit) self.setLimit(prefs.limit, false) }
      else preset(prefs?.setup ?? 'performance', false)
    },
    address(query) {
      const mode = parseMode(query.get('mode'))
      if (mode) self.choose(mode, false)
      if (query.get('fps') === 'max') { self.choose('custom', false); self.setLimit({ fps: 0 }, false) }
    },
    kept() { return { v: RESOLUTION_VERSION, setup, ...(setup === 'custom' ? { limit } : {}) } },
  }
  return self
}
