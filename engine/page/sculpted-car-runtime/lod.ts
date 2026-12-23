import type { HuskStreetInput } from '../husk-street.ts'
import type { HuskPlanned } from '../husk-car.ts'
import { SCULPTED_LOD_COUNT } from '../sculpted-car-decode.ts'
import { SCULPTED_LOD_CAMERA_CUT_M, stepSculptedHiStream, type SculptedLodInput } from '../sculpted-car-lod.ts'
import type { SculptedDriverTelemetry } from '../sculpted-car-rig.ts'
import type { SculptedCrossFadeDraw, SculptedLodControls } from './types.ts'
import { resolveLoadedTierIdx, type SculptedModelSlot } from './model.ts'
import type { Residency } from './residency.ts'

export function applyLodControls(slot: SculptedModelSlot, controls: SculptedLodControls, residency: Residency): void {
  if (controls.allowEvict !== undefined) slot.allowEvict = Boolean(controls.allowEvict)
  if (controls.evictHoldSec !== undefined && Number.isFinite(controls.evictHoldSec) && controls.evictHoldSec > 0) {
    slot.evictHoldSec = controls.evictHoldSec
  }
  if (controls.fadeEnabled !== undefined) slot.fadeEnabled = Boolean(controls.fadeEnabled)
  if (controls.fadeSec !== undefined && Number.isFinite(controls.fadeSec) && controls.fadeSec >= 0) {
    slot.lod.fadeSec = controls.fadeSec
  }
  if (controls.forceTier !== undefined) {
    slot.forceTier = controls.forceTier === null ? null : Math.max(0, Math.min(SCULPTED_LOD_COUNT - 1, Math.floor(controls.forceTier)))
  }
  if (controls.hiPinned !== undefined) slot.hiPinned = Boolean(controls.hiPinned)
  if (controls.forceEvictHi) residency.evictHi(slot, true)
}

export function planTier(slot: SculptedModelSlot, planned: HuskPlanned, heroCarKey?: number): void {
  const distM = Math.sqrt(planned.d2) * 0.1
  if (distM < slot.nearestPlannedDistM) slot.nearestPlannedDistM = distM
  if (slot.vlodMode) {
    // In two-file VLOD1 mode, `SculptedLodController` owns exact hysteretic L0..L4 & cross-fade tiers;
    // still provide a valid initial level here so `m.byLevel` and shadow casts see a loaded tier.
    const isHero = (heroCarKey !== undefined && planned.car.key === heroCarKey)
    const want = slot.forceTier !== null
      ? slot.forceTier
      : isHero
        ? 0
        : (slot.lod.states.get(planned.car.key)?.tier ?? (distM < 15 ? 0 : distM < 30 ? 1 : distM < 65 ? 2 : distM < 135 ? 3 : 4))
    planned.level = resolveLoadedTierIdx(slot, want)
    return
  }
  const keepNear =
    (heroCarKey !== undefined && planned.car.key === heroCarKey) ||
    (planned.car.key > 0 && planned.d2 < 120 * 120) ||
    (planned.level === 0 && planned.px > 1150)
  if (keepNear) {
    planned.level = resolveLoadedTierIdx(slot, 0)
    return
  }
  const wanted = Math.max(1, Math.min(planned.level, SCULPTED_LOD_COUNT - 1))
  planned.level = resolveLoadedTierIdx(slot, wanted)
}

export function selectTiers(
  slot: SculptedModelSlot,
  residency: Residency,
  shown: readonly HuskPlanned[],
  input: HuskStreetInput,
  driver?: SculptedDriverTelemetry,
  fading?: readonly SculptedCrossFadeDraw[],
  allPlanned?: readonly HuskPlanned[],
  /** Whether a passive player's car can be blended yet (pipelines.ts `ghosts`). */
  blended: () => boolean = () => false,
) {
  const { requestHiLoad, evictHi } = residency
  let effectiveShown: readonly HuskPlanned[] = shown
  let fadeList: readonly SculptedCrossFadeDraw[] | null = fading && fading.length > 0 ? fading : null

  if (slot.vlodMode && fading === undefined) {
    const nowMs = performance.now()
    const dtSec =
      typeof input.frameDtSec === 'number' && Number.isFinite(input.frameDtSec) && input.frameDtSec >= 0
        ? Math.min(0.1, input.frameDtSec)
        : (slot.lastStepMs > 0 ? Math.max(1 / 240, Math.min(0.1, (nowMs - slot.lastStepMs) / 1000)) : 1 / 60)
    slot.lastStepMs = nowMs
    const eyeNow = input.view.eye
    let cameraCut = Boolean(input.cameraCut)
    if (!cameraCut && slot.lastEye) {
      const jumpM = Math.hypot(eyeNow[0] - slot.lastEye[0], eyeNow[1] - slot.lastEye[1], eyeNow[2] - slot.lastEye[2]) * 0.1
      if (jumpM > SCULPTED_LOD_CAMERA_CUT_M) cameraCut = true
    }
    if (!slot.lastEye) slot.lastEye = [eyeNow[0], eyeNow[1], eyeNow[2]]
    else {
      slot.lastEye[0] = eyeNow[0]
      slot.lastEye[1] = eyeNow[1]
      slot.lastEye[2] = eyeNow[2]
    }

    const candidates = allPlanned && allPlanned.length > 0 ? allPlanned : shown
    const heroKey = driver?.carKey
    const lodInputs: SculptedLodInput[] = new Array(candidates.length)
    for (let i = 0; i < candidates.length; i++) {
      const p = candidates[i]
      const distM = Math.sqrt(p.d2) * 0.1
      const isHero = (heroKey !== undefined && p.car.key === heroKey)
      lodInputs[i] = {
        key: p.car.key,
        distM,
        visible: p.visible,
        isHero,
        ...(slot.forceTier !== null ? { forceTier: slot.forceTier } : {}),
      }
    }
    const hiReady = Boolean(slot.tiers[0])
    const plan = slot.lod.step(lodInputs, {
      hiReady,
      dtSec,
      cameraCut,
      maxTier: SCULPTED_LOD_COUNT - 1,
      fadeEnabled: slot.fadeEnabled,
    })
    slot.lastByTier = plan.byTier
    slot.lastActiveTransitions = plan.activeTransitions
    slot.lastL0HeldAtL1 = plan.l0HeldAtL1
    slot.lastNearestDistM = plan.nearestDistM

    if (slot.lod.maxL0 > 0) {
      const streamAction = stepSculptedHiStream(
        slot.hiStream,
        plan.nearestDistM,
        plan.hasHero || slot.hiPinned || slot.forceTier === 0,
        dtSec,
        nowMs / 1000,
        { evictHoldSec: slot.evictHoldSec, allowEvict: slot.allowEvict },
      )
      if (streamAction === 'load') {
        void requestHiLoad(slot)
      } else if (streamAction === 'evict') {
        evictHi(slot, false)
      }
    }

    const settledPlanned: HuskPlanned[] = new Array(plan.settled.length)
    for (let i = 0; i < plan.settled.length; i++) {
      const d = plan.settled[i]
      const p = candidates[d.index]
      p.level = d.tier
      settledPlanned[i] = p
    }
    effectiveShown = settledPlanned
    if (plan.fading.length > 0) {
      const fadingDraws: SculptedCrossFadeDraw[] = new Array(plan.fading.length)
      for (let i = 0; i < plan.fading.length; i++) {
        const d = plan.fading[i]
        const p = candidates[d.index]
        if (d.mode > 0) p.level = d.tier
        fadingDraws[i] = { planned: p, tier: d.tier, mode: d.mode === -1 ? -1 : 1, cut: d.cut }
      }
      fadeList = fadingDraws
    } else {
      fadeList = null
    }
  }

  // The car of somebody in passive mode is drawn see-through, by the cross-fade's own pipelines (ghost-look.ts).
  const isGhost = (p: HuskPlanned) => (p.car.ghost ?? 0) > 0
  if (effectiveShown.some(isGhost) || fadeList?.some((d) => isGhost(d.planned))) {
    const drawn: SculptedCrossFadeDraw[] = [], ghost = blended() ? -3 : -2
    slot.ghosts = ghost === -3
    for (const p of effectiveShown) if (isGhost(p)) drawn.push({ planned: p, tier: p.level, mode: ghost, cut: p.car.ghost! })
    // (One that changes its level meanwhile does so at once: two patterns do not go into one.)
    for (const d of fadeList ?? []) if (!isGhost(d.planned)) drawn.push(d); else if (d.mode > 0) drawn.push({ ...d, mode: ghost, cut: d.planned.car.ghost! })
    effectiveShown = effectiveShown.filter((p) => !isGhost(p))
    fadeList = drawn
  }

  return { effectiveShown, fadeList }
}
