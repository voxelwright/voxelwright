// The driven car's engine, simulated live (#2503). core/engine-sound (Rust, page/engine-sound.wasm) works out the gas
// in every cylinder and the waves in every pipe in the audio thread (dsp.ts `LiveEngine`, the `village-live-engine`
// worklet), so revs, lifts, pops and the limiter are the engine's own. This file picks the engine by the car's name,
// loads the wasm the first time one is wanted, and tells the worklet the revs, the pedal and the level.
// Until an engine is running, and where the wasm will not run, cars play the shared `engine` beds (ai.ts).

/**
 * The engines, in the order of `ENGINES` in core/engine-sound/src/spec.rs: one for every car in the Valet
 * (valet-models.ts) that burns fuel, and none besides. `match` is tested against the car's name, lower case.
 */
export const LIVE_ENGINES = [
  { id: 'turbo_six', match: /richter/ },
  { id: 'flat_v8', match: /coupe/ },
  { id: 'turbo_boxer', match: /hoshi/ },
  { id: 'inline_four', match: /rove/ },
  { id: 'kart_single', match: /\bkart\b/ },
  { id: 'muscle_v8', match: /interceptor/ },
  { id: 'blown_v8', match: /duelist|hawk/ },
  { id: 'turbo_v8', match: /adler/ },
  { id: 'turbo_flat_six', match: /steiner/ },
  { id: 'v12', match: /furia/ },
  { id: 'bus_diesel', match: /\bbus\b/ },
] as const
/** What a car a player makes plays, having no engine of its own. */
const COMMON = LIVE_ENGINES.findIndex((e) => e.id === 'inline_four')

/** The live engine named for a car: its place in `LIVE_ENGINES`, or -1. */
export const ownEngine = (name: string): number => LIVE_ENGINES.findIndex((e) => e.match.test(name.toLowerCase()))
/** Which live engine a combustion car plays. */
export const liveEngineFor = (name: string): number => {
  const own = ownEngine(name)
  return own < 0 ? COMMON : own
}

/** The game's rpm (0.15 at idle, 0.99 at the redline) as 0 at idle to 1 at the redline. */
export const revsOf = (rpm: number): number => Math.min(1, Math.max(0, (rpm - 0.15) / 0.84))
/** The game's load (0.1 off the pedal, 0.48 just on it, 1 flat out) as the pedal, 0 to 1. */
export const pedalOf = (load: number): number => Math.min(1, Math.max(0, (load - 0.12) / 0.88))
/** Brings full throttle to the level the other beds are mixed against. */
const LEVEL = 0.8

/** Something that happens once: a gear going in, or a pop the player also sees as flame. */
export type EngineEvent = 'shift' | 'pop'

export interface LiveEngineSound {
  /** The engine being played (or loading), or null. */
  readonly id: string | null
  /** True once the chosen engine runs in the audio thread: the shared engine beds should then stay silent. */
  readonly live: boolean
  /** Chooses the engine (null stops it). Loading is lazy; `live` turns true when it can sound. */
  choose(id: string | null): void
  /** Sets where the engine is: game rpm 0..1 (0 is off), load 0..1, and overall level. */
  update(rpm: number, load: number, level: number): void
  /** Passes an event to the engine; false when it is not sounding, and the caller plays its own sound. */
  event(kind: EngineEvent): boolean
}

export function createLiveEngine(
  context: BaseAudioContext,
  out: AudioNode,
  /** Told once if the engine cannot run here (no wasm, a failed download, a fault in the audio thread). */
  failed: (why: unknown) => void,
  /** The wasm's bytes; the checks pass their own. */
  bytes: () => Promise<ArrayBuffer> = async () => {
    const r = await fetch(new URL('../engine-sound.wasm', import.meta.url))
    if (!r.ok) throw new Error(`engine-sound.wasm: ${r.status}`)
    return r.arrayBuffer()
  },
): LiveEngineSound {
  let id: string | null = null
  let live = false
  let broken = false
  let node: AudioWorkletNode | null = null
  let loading: Promise<void> | null = null
  let last = { rpm: 0, load: 0, level: 0 }

  const fail = (why: unknown) => {
    if (broken) return
    broken = true
    live = false
    id = null
    node?.disconnect()
    node = null
    failed(why)
  }
  const send = () => {
    if (!node) return
    const sounding = live && last.rpm > 0.005
    node.port.postMessage({ want: [revsOf(last.rpm), pedalOf(last.load), sounding ? last.level * LEVEL : 0] })
  }
  /** Starts engine `kind` in the worklet, which answers `ready` or `failed`. */
  const begin = (kind: number) => {
    loading ??= bytes().then((wasm) => {
      node = new AudioWorkletNode(context, 'village-live-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] })
      node.port.onmessage = (e: MessageEvent<{ ready?: number; failed?: string }>) => {
        if (e.data.failed !== undefined) return fail(new Error(e.data.failed))
        // The answer to an engine since swapped for another, or left, is not this one's.
        if (id === null || LIVE_ENGINES[e.data.ready ?? -1]?.id !== id) return
        live = true
        send()
      }
      node.connect(out)
      node.port.postMessage({ wasm }, [wasm])
    })
    loading.then(() => { if (id === LIVE_ENGINES[kind].id) node?.port.postMessage({ start: kind }) }).catch(fail)
  }

  return {
    get id() { return id },
    get live() { return live },
    choose(next) {
      if (next === id) return
      const kind = LIVE_ENGINES.findIndex((e) => e.id === next)
      live = false
      send()
      id = kind < 0 || broken ? null : LIVE_ENGINES[kind].id
      if (id !== null) begin(kind)
    },
    update(rpm, load, level) {
      last = { rpm, load, level }
      send()
    },
    event(kind) {
      if (!live) return false
      node?.port.postMessage({ event: kind })
      return true
    },
  }
}
