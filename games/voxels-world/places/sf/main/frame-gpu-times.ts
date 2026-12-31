// The GPU's own times for a frame: the frame clock's readback, the cost of every pass where each is stamped
// (gpu-frame-cost.ts), and the smoothed milliseconds the page, the governor and the telemetry read.
import { createFrameCost, createGpuPassBreakdown, passesInOrder, type FrameCost, type GpuPassBreakdown } from '../../../../../engine/page/gpu-frame-cost.ts'
import { PACE_CLOCK_PHASE, paceClockWords } from '../../../../../engine/page/pace-probe.ts'
import type { SunRoomStats } from './local-ui.ts'

import type { FrameLoopDeps, FrameTimestampClock } from './frame-loop-contract.ts'

export interface GpuTimesContext {
  readonly deps: Pick<FrameLoopDeps, 'query' | 'gpu' | 'device' | 'isLost' | 'pacing' | 'clocked' | 'report' | 'getSceneRenderer' | 'fixedGpuMs'>
  readonly clock: FrameTimestampClock | null
  /** The sun-tile budget: the readback keeps its measured cost of a tile. */
  readonly sunRoom: SunRoomStats
  /** Releases the busy flag even for failed maps. Only a successful map supplies words. */
  readonly onReadbackDone: () => void
  readonly onReadbackSuccess?: () => void
}

export function createGpuTimes({ deps, clock, sunRoom, onReadbackDone, onReadbackSuccess }: GpuTimesContext) {
  const {
    query,
    gpu,
    device,
    isLost,
    pacing,
    clocked,
    report,
    getSceneRenderer,
    fixedGpuMs,
  } = deps
  let gpuMs = 0, marchMs = 0, windowMs = 0
  const costGovernor = pacing.governor
  let taaMs = 0, gtaoMs = 0, clusterLightsMs = 0, dynShadowsMs = 0, volCloudsMs = 0, froxelFogMs = 0
  // The frame's whole GPU cost (gpu-frame-cost.ts, #941): every pass stamped, on a GPU that draws them in order and
  // whose clock the governor believes (`clocked`: not a phone's). `?framecost=0` leaves it out.
  const frameCost: FrameCost | null = clocked && query.get('framecost') !== '0' && passesInOrder((gpu.adapter as { info?: { vendor?: string } }).info)
    ? createFrameCost({
        device, isLost, faults: gpu.faults,
        // The governor's whole-cost sample: the frame's passes added up, of which the march's share (its last reading,
        // by the pixels) grows with the scale and the rest is taken as fixed.
        onCost: (at, sumMs, _spanMs, origin) => {
          if (!(marchPerScale2 > 0)) return
          // The sum belongs to the resolved draw. The independent march clock only estimates its split.
          const governor = pacing.governor, scaled = marchPerScale2 * at * at
          const age = governor === costGovernor && Number.isSafeInteger(origin) && origin > 0 && origin <= governor.turn
            ? governor.turn + 1 - origin : 0
          governor.sample(at, scaled, 0, sumMs, age)
          pacing.feed.sample(at, scaled, 0, sumMs, age)
        },
        onOff: (why) => { report.notes.push(`frame cost off: ${why}`) },
      })
    : null
  /** The march's last span over the scale it was drawn at, squared: ms at scale 1 (0 before the frame clock's first reading). */
  let marchPerScale2 = 0
  const clockWordsScratch = new BigUint64Array(18)
  /** What the frame now in flight ran, filled by the frame that asks for the readback (guarded by `clock.busy`, so one at a time). */
  const sample = {
    phase: 0, scale: 1, paceFrame: 0, sunDrew: 0, windowed: false, gtaoRan: false, taaRan: false, clusterRan: false,
    dynShadowRan: false, volCloudsRan: false, froxelFogRan: false, giRan: false,
    /** The volume shown was an earlier frame's: no stamps of it were written, and what it was measured at stays. */
    fogCarried: false, giCarried: false,
  }
  const onClockDone = () => { if (clock) clock.busy = false; onReadbackDone() }
  const onClockWords = (words: BigUint64Array) => {
    onReadbackSuccess?.()
    // (Not the light's span of a frame that carried it: that would begin where another frame's did.)
    if (sample.paceFrame && !(sample.giCarried && (sample.phase === 1 || sample.phase === PACE_CLOCK_PHASE))) paceClockWords(sample.paceFrame, sample.phase, words)
    const [a, b, c, d, e, f, g0, g1, t0, t1, cl0, cl1, ds0, ds1, vc0, vc1, ff0, ff1] = words
    // What a tile of the sun's maps took, from the first of this frame's beginning to the last one's end (a query
    // nothing wrote keeps what it last read: counted only where tiles were drawn). Held to what a tile can be, so
    // one wild reading (a phone's clock gives them, raw-webgpu) neither stops the maps nor floods the frame.
    if (sample.sunDrew > 0 && f > e) sunRoom.tileMs += (Math.max(0.05, Math.min(8, Number(f - e) / 1e6 / sample.sunDrew)) - sunRoom.tileMs) * 0.2
    const sceneRenderer = getSceneRenderer()
    if (sample.phase === 0) {
      if (sample.gtaoRan) { if (g1 > g0) { const ms = Number(g1 - g0) / 1e6; gtaoMs = gtaoMs ? gtaoMs + (ms - gtaoMs) * 0.2 : ms } } else { gtaoMs = 0 }
      if (sample.taaRan) { if (t1 > t0) { const ms = Number(t1 - t0) / 1e6; taaMs = taaMs ? taaMs + (ms - taaMs) * 0.2 : ms } } else { taaMs = 0 }
      if (sample.clusterRan) { if (cl1 > cl0) { const ms = Number(cl1 - cl0) / 1e6; clusterLightsMs = clusterLightsMs ? clusterLightsMs + (ms - clusterLightsMs) * 0.2 : ms } } else { clusterLightsMs = 0 }
      if (sample.dynShadowRan) { if (ds1 > ds0) { const ms = Number(ds1 - ds0) / 1e6; dynShadowsMs = dynShadowsMs ? dynShadowsMs + (ms - dynShadowsMs) * 0.2 : ms } } else { dynShadowsMs = 0 }
      if (sample.volCloudsRan) { if (vc1 > vc0) { const ms = Number(vc1 - vc0) / 1e6; volCloudsMs = volCloudsMs ? volCloudsMs + (ms - volCloudsMs) * 0.2 : ms } } else { volCloudsMs = 0 }
      if (sample.fogCarried) { /* as last measured */ } else if (sample.froxelFogRan) { if (ff1 > ff0) { const ms = Number(ff1 - ff0) / 1e6; froxelFogMs = froxelFogMs ? froxelFogMs + (ms - froxelFogMs) * 0.2 : ms } } else { froxelFogMs = 0 }
    } else if (sample.giCarried && sample.phase < 3) {
      // (As last measured: the phase's next turn may meet a frame that makes them.)
    } else if (sample.phase === 1) {
      if (sample.giRan) { if (g1 > g0) { const ms = Number(g1 - g0) / 1e6; sceneRenderer.giMs = sceneRenderer.giMs ? sceneRenderer.giMs + (ms - sceneRenderer.giMs) * 0.2 : ms } } else { sceneRenderer.giMs = 0 }
    } else if (sample.phase === 2) {
      if (sample.giRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; sceneRenderer.giCascadeMs = sceneRenderer.giCascadeMs ? sceneRenderer.giCascadeMs + (ms - sceneRenderer.giCascadeMs) * 0.2 : ms }
    } else if (sample.phase === 3) {
      if (sample.giRan) {
        if (g1 > g0) { const ms = Number(g1 - g0) / 1e6; sceneRenderer.giTraceMs = sceneRenderer.giTraceMs ? sceneRenderer.giTraceMs + (ms - sceneRenderer.giTraceMs) * 0.2 : ms }
        if (t1 > t0) { const ms = Number(t1 - t0) / 1e6; sceneRenderer.giSvgfMs = sceneRenderer.giSvgfMs ? sceneRenderer.giSvgfMs + (ms - sceneRenderer.giSvgfMs) * 0.2 : ms }
      }
    }
    const through = sample.windowed && d > c ? Number(d - c) / 1e6 : 0
    windowMs += (through - windowMs) * 0.1
    // (The last one as it was is kept beside the smoothed: late frames are answered by what the march took just now.)
    // Both marches as one stretch of the GPU's time, from where the page's own began to where the window's ended: added
    // up, the two overlapped and were counted for more than they took.
    if (b > a) {
      marchMs = sample.windowed && d > a ? Number(d - a) / 1e6 : Number(b - a) / 1e6
      gpuMs += (marchMs - gpuMs) * 0.1
      // The governor's GPU sample: the march's own span (it grows with the pixels) and the timed output-size passes.
      // (Where every pass is stamped the governor's sample is the whole frame's, given as each of those is read: gpu-frame-cost.ts.)
      marchPerScale2 = marchMs / Math.max(0.01, sample.scale * sample.scale)
      if (clocked && !frameCost?.on) { const fixedMs = fixedGpuMs(); pacing.governor.sample(sample.scale, marchMs, fixedMs); pacing.feed.sample(sample.scale, marchMs, fixedMs) }
    }
  }
  const readbackOptions = clock
    ? {
        buffer: clock.read,
        device,
        isLost,
        faults: gpu.faults,
        into: clockWordsScratch,
        onDone: onClockDone,
        onWords: onClockWords,
      }
    : null

  const r3NonNeg = (v: number): number => (Number.isFinite(v) && v > 0 ? Math.round(v * 1000) / 1000 : 0)
  const computeTotalGpuMs = (): number => {
    if (!gpu.canTime) return 0
    if (frameCost?.on && frameCost.hasReading) return r3NonNeg(Math.max(frameCost.smoothSumMs, gpuMs))
    if (!clock) return 0
    // The portal march and nested GTAO/GI intervals are already inside the clock span.
    return r3NonNeg(gpuMs + taaMs + froxelFogMs + volCloudsMs + dynShadowsMs + clusterLightsMs)
  }
  // The clock keeps zero until it has a valid timestamp pair, and resets on disabled passes.
  const measured = (ms: number) => ms > 0 ? r3NonNeg(ms) : null
  const snapshotGpuPassMs = (): GpuPassBreakdown => {
    if (!gpu.canTime) return createGpuPassBreakdown(false, 'none')
    if (frameCost?.on && frameCost.hasReading) {
      const out = frameCost.passBreakdown()
      const marchFloor = r3NonNeg(gpuMs)
      if (out.totalGpuMs < marchFloor) out.totalGpuMs = marchFloor
      return out
    }
    const out = createGpuPassBreakdown(true, clock ? 'clock' : 'none')
    if (!clock) return out
    out.marchMs = r3NonNeg(gpuMs)
    out.marchSpan = measured(gpuMs)
    out.gtao = measured(gtaoMs)
    out.gi = measured(getSceneRenderer().giMs)
    out.taa = measured(taaMs)
    out.froxelFog = measured(froxelFogMs)
    out.volClouds = measured(volCloudsMs)
    out.dynShadows = measured(dynShadowsMs)
    out.clusterLights = measured(clusterLightsMs)
    out.totalGpuMs = computeTotalGpuMs()
    return out
  }

  return {
    frameCost,
    sample,
    readbackOptions,
    computeTotalGpuMs,
    snapshotGpuPassMs,
    /** The anti-aliasing pass did not run: its time is not carried on. */
    clearTaa: () => { taaMs = 0 },
    get gpuMs() { return gpuMs },
    get marchMs() { return marchMs },
    get windowMs() { return windowMs },
    get taaMs() { return taaMs },
    get gtaoMs() { return gtaoMs },
    get clusterLightsMs() { return clusterLightsMs },
    get dynShadowsMs() { return dynShadowsMs },
    get volCloudsMs() { return volCloudsMs },
    get froxelFogMs() { return froxelFogMs },
  }
}
