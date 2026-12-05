// The driven car's engine, from loops rendered by engine-sim (tools/engine-sim,
// engine/sound/engine-loops.mjs). Each car has its own engine: a ladder of
// loops from idle to redline, on load and off load. The two loops either side
// of the engine's rpm sound together, each bent to the rpm (at most about 13%),
// weighted by how near each is; on and off load are crossfaded by throttle.
// Every loop of the chosen engine plays from the start, silent until wanted,
// so a crossfade never begins a source mid-sound.

export interface SimEnginePoint {
  rpm: number
  load: 'on' | 'off'
  /** Where the loop window starts in the engine's file, seconds. */
  start: number
  /** The loop's length, seconds: a whole number of engine cycles. */
  length: number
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

/**
 * Weights of a rung ladder (sorted rpm) for an rpm: the two rungs either side, equal power by log rpm.
 * Outside the ladder the end rung takes it all.
 */
export function rungs(ladder: readonly number[], rpm: number): { i: number; w: number }[] {
  if (rpm <= ladder[0]) return [{ i: 0, w: 1 }]
  const last = ladder.length - 1
  if (rpm >= ladder[last]) return [{ i: last, w: 1 }]
  let i = 0
  while (ladder[i + 1] < rpm) i++
  const t = Math.log(rpm / ladder[i]) / Math.log(ladder[i + 1] / ladder[i])
  return [{ i, w: Math.cos(t * Math.PI / 2) }, { i: i + 1, w: Math.sin(t * Math.PI / 2) }]
}

interface Voice { point: SimEnginePoint; src: AudioBufferSourceNode; gain: GainNode }

export interface SimEngine {
  /** The engine being played (or loading), or null. */
  readonly id: string | null
  /** True once the chosen engine's loops are decoded and sounding: the old engine bed should then stay silent. */
  readonly live: boolean
  /** Chooses the engine (null stops it). Loading is lazy; `live` turns true when it can sound. */
  choose(id: string | null): void
  /** Sets where the engine is: game rpm 0..1 (0 is off), load 0..1, and overall level. */
  update(rpm: number, load: number, level: number): void
  /** The buffer playing now, so the decoded-audio cache does not evict it. */
  readonly buffer: AudioBuffer | null
}

export function createSimEngine(
  context: BaseAudioContext,
  out: AudioNode,
  engines: () => Record<string, SimEngineEntry> | undefined,
  load: (file: string) => Promise<AudioBuffer | null>,
): SimEngine {
  let id: string | null = null
  let entry: SimEngineEntry | null = null
  let buffer: AudioBuffer | null = null
  let voices: { on: Voice[]; off: Voice[] } | null = null
  let token = 0
  let last = { rpm: 0, load: 0, level: 0 }

  const stop = () => {
    if (!voices) return
    const now = context.currentTime
    for (const v of [...voices.on, ...voices.off]) {
      v.gain.gain.setTargetAtTime(0, now, 0.03)
      try { v.src.stop(now + 0.2) } catch { /* already stopped */ }
      v.src.onended = () => { v.src.disconnect(); v.gain.disconnect() }
    }
    voices = null
  }

  const start = (e: SimEngineEntry, buf: AudioBuffer) => {
    const now = context.currentTime
    const make = (point: SimEnginePoint): Voice => {
      const src = context.createBufferSource()
      src.buffer = buf
      src.loop = true
      src.loopStart = point.start
      src.loopEnd = point.start + point.length
      const gain = context.createGain()
      gain.gain.value = 0
      src.connect(gain).connect(out)
      // Each loop starts somewhere else in itself, so rungs sounding together are not in step.
      src.start(now, point.start + Math.random() * point.length)
      return { point, src, gain }
    }
    const sorted = [...e.points].sort((a, b) => a.rpm - b.rpm)
    voices = { on: sorted.filter((p) => p.load === 'on').map(make), off: sorted.filter((p) => p.load === 'off').map(make) }
    apply()
  }

  const apply = () => {
    if (!voices || !entry) return
    const now = context.currentTime
    const sounding = last.rpm > 0.005 && last.level > 0
    const rpm = realRpm(entry, last.rpm)
    // Throttle: the game's load is about 0.1 coasting and 0.45 and up with the pedal down.
    const t = Math.min(1, Math.max(0, (last.load - 0.12) / 0.38))
    const sides: [Voice[], number][] = [[voices.on, Math.sin(t * Math.PI / 2)], [voices.off, Math.cos(t * Math.PI / 2)]]
    for (const [set, side] of sides) {
      if (!set.length) continue
      const ladder = set.map((v) => v.point.rpm)
      const want = new Float32Array(set.length)
      for (const { i, w } of rungs(ladder, rpm)) want[i] = w * side
      for (let i = 0; i < set.length; i++) {
        const v = set[i]
        v.gain.gain.setTargetAtTime(sounding ? want[i] * last.level : 0, now, 0.035)
        v.src.playbackRate.setTargetAtTime(Math.min(1.6, Math.max(0.6, rpm / v.point.rpm)), now, 0.025)
      }
    }
  }

  return {
    get id() { return id },
    get live() { return !!voices },
    get buffer() { return voices ? buffer : null },
    choose(next) {
      if (next === id) return
      stop()
      id = next
      entry = next ? engines()?.[next] ?? null : null
      buffer = null
      if (!entry) { id = null; return }
      const mine = ++token, e = entry
      void load(e.file).then((buf) => {
        if (mine !== token || !buf) return
        buffer = buf
        start(e, buf)
      })
    },
    update(rpm, ld, level) {
      last = { rpm, load: ld, level }
      apply()
    },
  }
}
