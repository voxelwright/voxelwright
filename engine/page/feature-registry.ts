// Optional systems of the page (delivery, CarPlay, frame pacing, tyre rubber, the racing mix, the Race Tuner, ...)
// plug in through this lifecycle instead of each adding its own closures to main.ts (#661). The manifest is
// features/index.ts.
//
// A feature names the phase of the frame it works in, and main.ts calls each phase once at its one place:
//
//   init       once, by `FeatureRegistry.start(id, init)`, where main.ts used to construct it, with what it needs
//   onStep     every fixed sim step of the frame (`EngineFrame.steps` times, `stepDt` seconds each; perf-mode.ts)
//   onTick     once a frame, after the player and the eye have moved, with the frame's real seconds
//   onLights   while the frame's local lights are collected (lights.ts `LocalLightSink`), after the world's own
//   onOverlay  once a frame after the picture is handed to the GPU: DOM, HUD readouts, anything off the GPU's path
//   destroy    lets go of what `init` made, in reverse manifest order
//
// Order is behaviour, so the registry keeps the manifest's order inside every phase. A feature only lands in the
// phases it defines (the lists are built when it starts), so a frame calls no empty hooks and allocates nothing:
// main.ts keeps one `EngineFrame` and rewrites it in place.
import type { LocalLightSink } from './lights.ts'
import type { BudgetTier, PerfMode, PerfProfile } from './perf-mode.ts'

/** What the driven car is doing this frame (living.ts telemetry), or null on foot. */
export interface DrivingFrame {
  kmh: number
  /** Overall tyre slip 0..1 (longitudinal and lateral). */
  slip: number
  drifting: boolean
}

/**
 * What every feature is told each frame. main.ts owns the one object and rewrites it before each phase, so a frame
 * allocates nothing. Positions are cells (10 cm); velocities cells a second.
 */
export interface EngineFrame {
  /** The frame's timestamp, milliseconds (`requestAnimationFrame`'s). */
  now: number
  /** Seconds since the page started. */
  seconds: number
  /** Real seconds since the last drawn frame (not slowed by spells or the world's pace), clamped like the frame clock. */
  dt: number
  /** How fast the world goes this frame (a shared world's pace times the spells'): `dt * worldRate` is world time. */
  worldRate: number
  /** The eye, cells. */
  readonly eye: [number, number, number]
  /** The eye's smoothed ground velocity, cells a second (perf-mode.ts `createVelocityTracker`; 0 across a jump). */
  readonly eyeVelocity: [number, number]
  /** The driven car, or null. */
  driving: DrivingFrame | null
  /** 0 dry .. 1 pouring. */
  rain: number
  /** 0 by day .. 1 at night (march.lights). */
  dark: number
  indoors: boolean
  /** Fixed sim steps this frame (perf-mode.ts `createFixedStep`), each `stepDt` seconds; `alpha` blends the last two. */
  steps: number
  stepDt: number
  alpha: number
}

/** The tier, mode and profile the page runs on (perf-mode.ts), and how to change the mode. */
export interface EnginePerf {
  readonly tier: BudgetTier
  readonly mode: PerfMode
  readonly profile: PerfProfile
}

/** What the registry hands every phase: the frame and the page's performance profile. */
export interface EngineContext {
  readonly frame: EngineFrame
  readonly perf: EnginePerf
}

/** A frame with nothing in it: what main.ts starts from, and what tests drive. */
export function emptyFrame(): EngineFrame {
  return { now: 0, seconds: 0, dt: 0, worldRate: 1, eye: [0, 0, 0], eyeVelocity: [0, 0], driving: null, rain: 0, dark: 0, indoors: false, steps: 0, stepDt: 1 / 120, alpha: 0 }
}

/** @deprecated The old name of `EngineFrame` (#661): it is the same object. */
export type FeatureFrame = EngineFrame

export interface Feature<Id extends string = string, Init = never> {
  readonly id: Id
  /** Builds the feature from what the page hands it. Called once, by `FeatureRegistry.start`. */
  init(init: Init, ctx: EngineContext): void
  /** Each fixed sim step, `stepDt` seconds (EngineFrame `steps` times a frame). */
  onStep?(stepDt: number, frame: EngineFrame): void
  /** Each frame, with the frame's real seconds `dt`. */
  onTick?(dt: number, frame: EngineFrame): void
  /** Adds the feature's lights to the frame's local lights. */
  onLights?(lights: LocalLightSink, frame: EngineFrame): void
  /** After the frame is submitted: DOM, HUD, readouts. */
  onOverlay?(frame: EngineFrame): void
  /** Lets go of what `init` made. */
  destroy(): void
}

// The manifest holds features whose `init` takes different things (`init` is a method, so this accepts them);
// `start` types each one's by id.
type AnyFeature = Feature<string, unknown>
type ById<M extends readonly AnyFeature[], Id extends M[number]['id']> = Extract<M[number], { readonly id: Id }>
type InitOf<F> = F extends Feature<string, infer I> ? I : never

export class FeatureRegistry<const M extends readonly AnyFeature[]> {
  readonly #manifest: AnyFeature[]
  readonly #order: readonly string[] | null
  readonly #ctx: EngineContext
  /** The started features, in manifest order, and each phase's share of them. */
  #live: AnyFeature[] = []
  #step: AnyFeature[] = []
  #tick: AnyFeature[] = []
  #lights: AnyFeature[] = []
  #overlay: AnyFeature[] = []

  constructor(manifest: M, ctx: EngineContext, order?: readonly string[]) {
    const ids = new Set<string>()
    for (const f of manifest) {
      if (ids.has(f.id)) throw new Error(`feature "${f.id}" is in the manifest twice`)
      ids.add(f.id)
    }
    this.#manifest = [...manifest]
    this.#order = order ? [...order] : null
    this.#ctx = ctx
  }

  /** Registers an additional lazy-loaded feature into the manifest, preserving canonical order when provided. */
  register<F extends AnyFeature>(feature: F): F {
    const existing = this.#manifest.find((x) => x.id === feature.id)
    if (existing) {
      if (existing === feature) return feature
      throw new Error(`feature "${feature.id}" is in the manifest twice`)
    }
    this.#manifest.push(feature)
    if (this.#order) {
      const rank = (id: string) => { const i = this.#order!.indexOf(id); return i >= 0 ? i : this.#order!.length }
      this.#manifest.sort((a, b) => rank(a.id) - rank(b.id))
    }
    return feature
  }

  /** Registers (if needed) and starts a dynamically loaded feature with full type safety on its init payload. */
  registerAndStart<F extends AnyFeature>(feature: F, init: InitOf<F>): F {
    this.register(feature)
    if (this.#live.includes(feature)) throw new Error(`feature "${feature.id}" is already started`)
    feature.init(init, this.#ctx)
    this.#live = this.#manifest.filter((x) => x === feature || this.#live.includes(x))
    this.#phases()
    return feature
  }

  /** Whether a feature is registered in the manifest (even before it is started). */
  has(id: string): boolean {
    return this.#manifest.some((x) => x.id === id)
  }

  /** Whether a feature (static or dynamically registered) has been started. */
  started(id: string): boolean {
    return this.#live.some((f) => f.id === id)
  }

  get context(): EngineContext { return this.#ctx }

  /** The feature with this id, started or not: its handle for calls main.ts makes at a point of its own. */
  get<Id extends M[number]['id']>(id: Id): ById<M, Id> {
    const f = this.#manifest.find((x) => x.id === id)
    if (!f) throw new Error(`no feature "${id}" in the manifest`)
    return f as ById<M, Id>
  }

  /** Starts a feature with what it needs. A feature starts once; one whose `init` throws is not started. */
  start<Id extends M[number]['id']>(id: Id, init: InitOf<ById<M, Id>>): ById<M, Id> {
    const f = this.get(id)
    if (this.#live.includes(f)) throw new Error(`feature "${id}" is already started`)
    f.init(init, this.#ctx)
    this.#live = this.#manifest.filter((x) => x === f || this.#live.includes(x))
    this.#phases()
    return f
  }

  #phases(): void {
    const live = this.#live
    this.#step = live.filter((f) => typeof f.onStep === 'function')
    this.#tick = live.filter((f) => typeof f.onTick === 'function')
    this.#lights = live.filter((f) => typeof f.onLights === 'function')
    this.#overlay = live.filter((f) => typeof f.onOverlay === 'function')
  }

  /** The frame's fixed steps (`frame.steps` of `frame.stepDt`), then every `onTick`. */
  tick(): void {
    const frame = this.#ctx.frame
    const step = this.#step
    if (step.length) for (let s = 0; s < frame.steps; s++) for (let i = 0; i < step.length; i++) step[i].onStep!(frame.stepDt, frame)
    const tick = this.#tick
    for (let i = 0; i < tick.length; i++) tick[i].onTick!(frame.dt, frame)
  }

  lights(sink: LocalLightSink): void {
    const frame = this.#ctx.frame
    const list = this.#lights
    for (let i = 0; i < list.length; i++) list[i].onLights!(sink, frame)
  }

  overlay(): void {
    const frame = this.#ctx.frame
    const list = this.#overlay
    for (let i = 0; i < list.length; i++) list[i].onOverlay!(frame)
  }

  /** Destroys every started feature in reverse manifest order. One that throws does not stop the rest. */
  destroy(): void {
    const live = this.#live
    this.#live = []
    this.#phases()
    for (let i = live.length - 1; i >= 0; i--) {
      try { live[i].destroy() } catch (e) { console.warn(`feature "${live[i].id}" destroy failed:`, e) }
    }
  }
}
