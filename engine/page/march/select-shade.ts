// Choose a compiled variant as a unit. Never reconstruct a fallback's overrides
// from today's settings, or claim that it was the variant the frame asked for.
import type { MarchState } from './state.ts'
import { lightsNow } from './globals.ts'
import { takesUpgrades } from '../pipeline-registry.ts'
import { type CompiledShade, type ShadeVariant, requireShade, shadeCanWait, shadeKeyOf, visKeyOf, warmClassPipelines, warmVariant, warmVis } from './pipelines.ts'

function sameSurface(a: ShadeVariant, b: ShadeVariant) {
  return a.useFastShade === b.useFastShade && a.useAutotile === b.useAutotile
    && a.trackCMask === b.trackCMask && a.useStudioPodium === b.useStudioPodium
}

function cachedFallback(st: MarchState, request: ShadeVariant, glass: boolean) {
  const cached = (s: ShadeVariant) => st.shadePipelines.get(shadeKeyOf(s))
  const clear = request.foggy ? { ...request, foggy: false } : request
  const daytimeLight = clear.night && ((lightsNow(st) === 0 && st.screen.up === 0) || st.day > 0.5)
  if (glass) {
    // Keep transparent glass while fog, local occlusion or indirect lighting warms.
    let match = request.foggy ? cached(clear) : undefined
    if (!match && clear.occ) match = cached({ ...clear, occ: false })
    if (!match && (clear.useGi || clear.useRestir)) match = cached({ ...clear, useGi: false, useRestir: false })
    // The one night variant the loader waits for (`shadeCanWait`).
    if (!match && clear.occ) match = cached({ ...clear, occ: false, useGi: false, useRestir: false })
    if (!match && daytimeLight) match = cached({ ...clear, night: false, occ: false, useCluster: false, useClusterGobo: false, useRestir: false })
    if (match) return match
  }

  const plain = clear.mirrors ? { ...clear, mirrors: false, useSplitRefl: false } : clear
  let match = plain !== request ? cached(plain) : undefined
  if (!match && plain.occ) match = cached({ ...plain, occ: false })
  if (match) return match

  // Keep GTAO if possible. A daytime fallback is only safe for a transient light.
  const base = { ...plain, useCluster: false, useClusterGobo: false, useGi: false, useRestir: false, useCaustics: false }
  if (plain.useCluster || plain.useGi || plain.useRestir || plain.useCaustics) match = cached(base)
  if (!match && base.useGtao) match = cached({ ...base, useGtao: false })
  if (!match && daytimeLight) {
    const day = { ...base, night: false, occ: false }
    match = cached(day) ?? cached({ ...day, useGtao: false })
  }
  return match
}

function recordColdDraw(st: MarchState, pipeline: GPURenderPipeline) {
  if (st.drawnShadePipelines.has(pipeline)) return
  st.drawnShadePipelines.add(pipeline)
  st.coldShadeDraws++
  if (typeof st.device.queue.onSubmittedWorkDone !== 'function') return
  const token = ++st.coldShadeToken
  st.coldShadePending = true
  const drained = () => { if (st.coldShadeToken === token) st.coldShadePending = false }
  queueMicrotask(() => { void st.device.queue.onSubmittedWorkDone().then(drained, drained) })
}

/** Without sun maps every shadow is traced, so a variant without the ray would light everything (#1880). */
const castsShadows = (st: MarchState, s: ShadeVariant) => st.maps || s.traceSun

export function selectShade(st: MarchState, request: ShadeVariant, compute: boolean, far: boolean, defer: boolean, waitingForSplit: boolean): CompiledShade {
  // Exact attachment layouts. Neither draw changes the last interactive frame.
  if (request.readback || request.isUnder) return requireShade(st, request)

  // Glass can be deferred independently of the other secondary passes.
  if (request.mirrors && !defer) st.deferMirrors = false
  const key = shadeKeyOf(request)
  const glass = !compute || st.visPipelines.has(visKeyOf(st, true, far, false))
  let selected = !request.mirrors || glass ? st.shadePipelines.get(key) : undefined
  if (!selected) selected = cachedFallback(st, request, request.mirrors && glass)

  // WebKit specializes at first use. Pace cold draws on the GPU drain (#431).
  const last = st.lastDrawnShade
  if (last && last.format === request.format && (!last.mirrors || glass) && castsShadows(st, last)
      && (!selected || (st.coldShadePending && !st.drawnShadePipelines.has(selected.pipeline)
        && sameSurface(last, request)))) {
    selected = last
  }
  if (!selected && request.format === st.format) {
    if (request.mirrors && glass && st.initMirrors && castsShadows(st, st.initMirrors)) selected = st.initMirrors
    else if (st.initPlain && castsShadows(st, st.initPlain) && (!compute || st.visPipelines.has(visKeyOf(st, false, far, false)))) selected = st.initPlain
  }
  // No compatible boot/previous frame (e.g. a different target format, or the maps just turned off).
  selected ??= requireShade(st, request.mirrors && !glass ? { ...request, mirrors: false, useSplitRefl: false } : request)
  const intermediate = request.mirrors && (st.gtaoGrowing || st.reflLoading) && !request.night && !request.foggy
    && ((st.gtaoWanted && !request.useGtao) || (st.splitReflOn && !request.useSplitRefl))
  if (selected.key !== key) {
    // A live material edit can precede warmSecondary. Only warm the edited
    // boot path here, leaving speculative lighting and visibility deferred.
    const boot = request.mirrors ? st.initMirrors : st.initPlain
    if (!defer || (boot && !request.night && !request.foggy && !sameSurface(boot, request))) {
      if (!defer && request.mirrors && !glass) warmVis(st, true, far, false)
      if (!intermediate && !waitingForSplit) {
        // A hidden frame behind the loader asks too. What it draws meanwhile must be lit by the same sky to stand in: by night
        // with the lamps, so the loader waits for the variant that has them, and no longer for the rest (#2591).
        const lit = selected.night === request.night || st.day > 0.5
        const lamps = { ...request, foggy: false, useGi: false, useRestir: false }
        const lampsFirst = !lit && shadeCanWait(st, request) && !shadeCanWait(st, lamps)
        if (lampsFirst) warmVariant(st, lamps)
        warmVariant(st, request, shadeCanWait(st, request) && selected.foggy === request.foggy && (lit || lampsFirst))
        if (request.mirrors && request.foggy) warmVariant(st, { ...request, foggy: false })
      }
    }
  }
  const waitingForLighting = !st.fastShadeOn && (
    (st.giOn && !request.useGi && !st.extGi)
    || (st.restirExpected && request.night && !request.useRestir && !st.extRestir)
  )
  if (!defer && !waitingForSplit && !intermediate && !waitingForLighting && takesUpgrades(st.device)) {
    warmClassPipelines(st, request, true)
  }
  recordColdDraw(st, selected.pipeline)
  st.requestedShadeKey = key
  st.lastDrawnShade = selected
  return selected
}
