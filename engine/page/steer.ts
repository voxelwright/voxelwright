// The frame clock (#330): each frame's interval, discontinuities, and the screen's own rate. The dynamic resolution
// that used to live here (`steerScale`, #129) is res-governor.ts's (#704), owned by the pacing feature.

const WINDOW_SIZE = 120
const SCREEN_PERCENTILE = 0.1

/** Tracks frame-to-frame cadence, discontinuity clamping, and percentile-based screen refresh estimation (#330). */
export interface FrameClock {
  frameMs: number
  screenMs: number
  fastestMs: number
  last: number
  resumed: boolean
  samples: Float32Array
  scratch: Float32Array
  sampleCount: number
}

export function createFrameClock(now: number): FrameClock {
  return {
    frameMs: 16.7,
    screenMs: 16.7,
    fastestMs: 16.7,
    last: now,
    resumed: false,
    samples: new Float32Array(WINDOW_SIZE),
    scratch: new Float32Array(WINDOW_SIZE),
    sampleCount: 0,
  }
}

export interface FrameStep {
  gap: number
  dt: number
  discontinuity: boolean
}

/**
 * Advances `clock` for one frame at `now` (ms). Clamps negative rAF timestamps to `gap >= 0` and `dt <= 0.1`,
 * skips `frameMs` / `screenMs` / `steer` updates across tab-visibility resumes, rest exits, or >500 ms hitches,
 * and estimates `screenMs` from the 10th percentile of 120 active frames so single-frame rAF jitter cannot latch
 * `fastestMs` to 4 ms (#330).
 */
export function stepFrameClock(clock: FrameClock, now: number, resting: boolean, wasResting: boolean): FrameStep {
  const gap = Math.max(0, now - clock.last)
  const dt = Math.min(0.1, gap / 1000)
  const discontinuity = clock.resumed || (wasResting && !resting) || gap > 500
  if (clock.resumed || (wasResting && !resting)) clock.frameMs = clock.screenMs
  clock.resumed = false
  if (!resting && !discontinuity) {
    clock.frameMs += (gap - clock.frameMs) * 0.05
    clock.samples[clock.sampleCount++] = gap
    if (clock.sampleCount >= WINDOW_SIZE) {
      clock.scratch.set(clock.samples)
      clock.scratch.sort()
      const was = clock.screenMs
      clock.screenMs = Math.max(4, clock.scratch[Math.floor(WINDOW_SIZE * SCREEN_PERCENTILE)])
      clock.sampleCount = 0
      if (Math.abs(clock.screenMs - was) < 1) clock.fastestMs = Math.min(clock.fastestMs, clock.screenMs)
    }
  }
  clock.last = now
  return { gap, dt, discontinuity }
}
