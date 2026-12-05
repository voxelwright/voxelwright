// The driven car's engine, from loops rendered by engine-sim (tools/engine-sim,
// engine/sound/engine-loops.mjs). Each car has its own engine: a ladder of
// loops from idle to redline, on load and off load. They play in the audio
// thread (dsp.ts EngineLoops, the `village-engine` worklet), every loop read
// from one engine phase so the two rungs either side of the rpm sound in step;
// this file chooses the engine, cuts its loops out of the decoded file and
// tells the worklet the rpm, throttle and level.

export interface SimEnginePoint {
  rpm: number
  load: 'on' | 'off'
  /** Where the loop window starts in the engine's file, seconds. */
  start: number
  /** The loop's length, seconds: a whole number of engine cycles. */
  length: number
  /** How many engine cycles (two turns of a four-stroke's crank) the loop holds. */
  cycles: number
}

export interface SimEngineEntry {
  file: string
  engine: string
  cars: string[]
  /** A regular expression tested against the car's name, lower case. */
  match: string
  cylinders: number
  stroke?: number
  idle: number
  redline: number
  /** How the renderer loaded the engine: `soft` is a car on a driveline that gives, `hold` a rigid clamp (#715). The player does not read it. */
  renderLoad?: 'soft' | 'hold'
  /** The off-load loop at idle is the engine idling by itself on a governor, not held at idle speed. */
  freeIdle?: boolean
  points: SimEnginePoint[]
}

/** Which engine a car plays: the first whose `match` fits its name, else the fallback. */
export function engineFor(engines: Record<string, SimEngineEntry> | undefined, name: string, fallback?: string): string | null {
  if (!engines) return null
  const n = name.toLowerCase()
  for (const [id, e] of Object.entries(engines)) {
    try { if (new RegExp(e.match).test(n)) return id } catch { /* a bad pattern in the manifest matches nothing */ }
  }
  return fallback && engines[fallback] ? fallback : null
}

/** The game's rpm (0 to 1; about 0.15 at idle, near 1 at the shift) as the engine's own. */
export const realRpm = (e: Pick<SimEngineEntry, 'idle' | 'redline'>, rpm: number): number =>
  e.idle + (e.redline - e.idle) * Math.min(1, Math.max(0, (rpm - 0.15) / 0.84))

export interface SimEngine {
  /** The engine being played (or loading), or null. */
  readonly id: string | null
  /** True once the chosen engine's loops are in the audio thread: the old engine bed should then stay silent. */
  readonly live: boolean
  /** Chooses the engine (null stops it). Loading is lazy; `live` turns true when it can sound. */
  choose(id: string | null): void
  /** Sets where the engine is: game rpm 0..1 (0 is off), load 0..1, and overall level. */
  update(rpm: number, load: number, level: number): void
  /** The decoded file of the engine playing now, so the decoded-audio cache does not evict it. */
  readonly buffer: AudioBuffer | null
}

/** The game's load (about 0.1 coasting, 0.45 and up with the pedal down) as throttle 0..1. */
export const throttleOf = (load: number): number => Math.min(1, Math.max(0, (load - 0.12) / 0.38))

export function createSimEngine(
  context: BaseAudioContext,
  out: AudioNode,
  engines: () => Record<string, SimEngineEntry> | undefined,
  load: (file: string) => Promise<AudioBuffer | null>,
): SimEngine {
  let id: string | null = null
  let entry: SimEngineEntry | null = null
  let buffer: AudioBuffer | null = null
  let live = false
  let token = 0
  let node: AudioWorkletNode | null = null
  let last = { rpm: 0, load: 0, level: 0 }

  // The worklet is dsp.ts's, added by sound.ts; made when first wanted so a context without it never fails here.
  const worklet = (): AudioWorkletNode | null => {
    if (node) return node
    try {
      node = new AudioWorkletNode(context, 'village-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] })
      node.connect(out)
    } catch { node = null }
    return node
  }

  const send = () => {
    if (!node || !entry) return
    const sounding = live && last.rpm > 0.005 && last.level > 0
    node.port.postMessage({ want: [realRpm(entry, last.rpm), throttleOf(last.load), sounding ? last.level : 0] })
  }

  return {
    get id() { return id },
    get live() { return live },
    get buffer() { return live ? buffer : null },
    choose(next) {
      if (next === id) return
      live = false
      node?.port.postMessage({ want: [0, 0, 0] })
      id = next
      entry = next ? engines()?.[next] ?? null : null
      buffer = null
      if (!entry) { id = null; return }
      const mine = ++token, e = entry
      void load(e.file).then((buf) => {
        if (mine !== token || !buf) return
        const w = worklet()
        if (!w) return
        const data = buf.getChannelData(0), sr = buf.sampleRate
        const loops = e.points.map((p) => ({
          rpm: p.rpm, on: p.load === 'on', cycles: p.cycles,
          data: data.slice(Math.round(p.start * sr), Math.round((p.start + p.length) * sr)),
        }))
        w.port.postMessage({ loops, stroke: e.stroke ?? 4 }, loops.map((l) => l.data.buffer))
        buffer = buf
        live = true
        send()
      })
    },
    update(rpm, ld, level) {
      last = { rpm, load: ld, level }
      send()
    },
  }
}
