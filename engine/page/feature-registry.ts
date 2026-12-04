// Optional verticals of the page (delivery, CarPlay, and later race AI, tuning, the mixer) plug in through this
// lifecycle instead of each adding its own wiring to main.ts (#661). The manifest is features/index.ts.
//
// Order is behaviour, so the registry keeps it: a feature is started where main.ts used to construct it (`start`,
// by id, with what it needs), and `tick` runs every started feature, in manifest order, at the one point of the
// frame where main.ts calls it. Per-frame work that belongs elsewhere in the frame stays a direct call on the
// feature's handle.

/** What a feature is told each frame. main.ts keeps one object and rewrites it, so a frame allocates nothing. */
export interface FeatureFrame {
  /** The frame's timestamp, milliseconds (`requestAnimationFrame`'s). */
  now: number
  /** Seconds since the page started. */
  seconds: number
}

export interface Feature<Id extends string = string, Init = never> {
  readonly id: Id
  /** Builds the feature from what the page hands it. Called once, by `FeatureRegistry.start`. */
  init(ctx: Init): void
  /** Each frame, with the frame's real seconds `dt`. */
  tick(dt: number, ctx: FeatureFrame): void
  /** Drawing, for a feature that draws in the registry's render phase. */
  render?(ctx: FeatureFrame): void
  /** Lets go of what `init` made. */
  destroy(): void
}

// The manifest holds features whose `init` takes different things (`init` is a method, so this accepts them);
// `start` types each one's by id.
type AnyFeature = Feature<string, unknown>
type ById<M extends readonly AnyFeature[], Id extends M[number]['id']> = Extract<M[number], { readonly id: Id }>
type InitOf<F> = F extends Feature<string, infer I> ? I : never

export class FeatureRegistry<const M extends readonly AnyFeature[]> {
  readonly #manifest: M
  /** The started features, in manifest order. */
  #live: AnyFeature[] = []

  constructor(manifest: M) {
    const ids = new Set<string>()
    for (const f of manifest) {
      if (ids.has(f.id)) throw new Error(`feature "${f.id}" is in the manifest twice`)
      ids.add(f.id)
    }
    this.#manifest = manifest
  }

  /** The feature with this id, started or not: its handle for calls main.ts makes at a point of its own. */
  get<Id extends M[number]['id']>(id: Id): ById<M, Id> {
    const f = this.#manifest.find((x) => x.id === id)
    if (!f) throw new Error(`no feature "${id}" in the manifest`)
    return f as ById<M, Id>
  }

  /** Starts a feature with what it needs. A feature starts once. */
  start<Id extends M[number]['id']>(id: Id, ctx: InitOf<ById<M, Id>>): ById<M, Id> {
    const f = this.get(id)
    if (this.#live.includes(f)) throw new Error(`feature "${id}" is already started`)
    f.init(ctx)
    this.#live = this.#manifest.filter((x) => x === f || this.#live.includes(x))
    return f
  }

  tick(dt: number, frame: FeatureFrame): void {
    const live = this.#live
    for (let i = 0; i < live.length; i++) live[i].tick(dt, frame)
  }

  render(frame: FeatureFrame): void {
    const live = this.#live
    for (let i = 0; i < live.length; i++) live[i].render?.(frame)
  }

  /** Destroys every started feature, last started first. */
  destroy(): void {
    const live = this.#live
    this.#live = []
    for (let i = live.length - 1; i >= 0; i--) live[i].destroy()
  }
}
