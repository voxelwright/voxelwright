import type { HuskCarPose } from '../husk-car.ts'
import type { HuskPaintOverride } from '../husk-materials.ts'
import type { Wheels } from '../wheels.ts'
import type { DeformState } from '../crash-field.ts'
import { computeSculptedHiddenMaskInto, type MutableSculptedHiddenMask } from '../vehicle-damage-map.ts'
import {
  createPanelSpringState,
  hasActivePanelDamage,
  resetPanelSpringState,
  type PanelSpringState,
} from '../vehicle-damage-panels.ts'
import { applyShreddedTiresToPartMask } from '../vehicle-damage-tires.ts'
import { computeUnderstructureRevealMask, UNDERSTRUCTURE_REVEAL_BIT } from '../vehicle-damage-understructure.ts'
import type { SculptedTierKind } from '../sculpted-car-decode.ts'
import { sculptedWheelKey, type SculptedDamageScalars } from '../sculpted-car-rig.ts'
import type { SculptedModelSlot, RuntimeState } from './model.ts'

export function createRigDamage(frame: RuntimeState['frame']) {
  const glassCrackScratch: [number, number, number, number] = [0, 0, 0, 0]
  const hiddenMaskInputScratch: {
    partMask?: number
    shatteredGlass?: number
    shatteredPanes?: number
    detachedPanels?: number
    detachedWheels?: number
    wrecked?: boolean
    glassCrack?: ArrayLike<number> | null
  } = {}
  const hiddenMaskOutScratch: MutableSculptedHiddenMask = {
    partMask: 0xffffffff,
    hiddenPartMask: 0,
    shatteredGlass: 0,
    hiddenPaneMask: 0,
    shatteredPanes: 0,
    hasHidden: false,
    tierKind: 'hero',
  }
  const rigKinScratch: {
    speedKmh?: number
    dtSec?: number
    simTimeSec?: number
    frameNo?: number
  } = {}
  const rigDamageScratch: {
    panelHealth?: readonly number[] | null
    detachedPanels?: number
    wheelHealth?: readonly number[] | null
    detachedWheels?: number
    tirePressure?: readonly number[] | null
    tireShredded?: number
    front?: 0 | 1 | 2 | 3
    wrecked?: boolean
    speedMps?: number
    grounded?: boolean
    paintOverride?: HuskPaintOverride | null
    kinematics?: typeof rigKinScratch
    simTimeSec?: number
    frameNo?: number
    springState?: PanelSpringState | null
  } = {}
  const underRevealInputScratch: {
    panelHealth?: readonly number[] | null
    detachedPanels?: number
    detachedWheels?: number
    wheelHealth?: readonly number[] | null
    doorFL?: number
    doorFR?: number
    hoodDamage?: number
    hullCrush?: readonly number[] | null
    front?: 0 | 1 | 2 | 3
    deform?: DeformState | null
    partMask?: number
  } = {}

  const panelHealthScratch: [number, number, number, number, number, number] = [1, 1, 1, 1, 1, 1]
  /** Each panel's health as drawn: the core's, or what the recorded blows left of its mounts when that is less (#2590). */
  const panelHealthForCar = (car: HuskCarPose): readonly number[] | null => {
    if (car.loosePart) return null
    let any = false
    const told = car.panelHealth
    for (let h = 0; h < car.hide.length; h++) {
      const loose = car.hide[h]?.deform?.panelLoose
      if (!loose) continue
      for (let p = 0; p < 6; p++) {
        if (!any) for (let k = 0; k < 6; k++) panelHealthScratch[k] = told?.[k] ?? 1
        any = true
        panelHealthScratch[p] = Math.min(panelHealthScratch[p], 1 - loose[p])
      }
    }
    return any ? panelHealthScratch : told ?? null
  }

  const detachedWheelsMaskForCar = (
    car: HuskCarPose,
    wheels: Wheels['state'] | undefined,
  ): number => {
    let mask = (car.detachedWheels ?? 0) & 0x0f
    const st = wheels?.get(sculptedWheelKey(car.key))
    const corners = st?.wheels
    if (corners) {
      for (let c = 0; c < 4; c++) {
        if (corners[c]?.detached) mask |= 1 << c
      }
    }
    return mask & 0x0f
  }

  const hiddenMaskForCar = (
    car: HuskCarPose,
    tierKind: SculptedTierKind,
    wheels: Wheels['state'] | undefined,
  ) => {
    const detachedWheels = detachedWheelsMaskForCar(car, wheels)
    let anyGlass = false
    glassCrackScratch[0] = 0
    glassCrackScratch[1] = 0
    glassCrackScratch[2] = 0
    glassCrackScratch[3] = 0
    const hide = car.hide
    let shatteredPanes = 0
    for (let h = 0; h < hide.length; h++) {
      shatteredPanes |= hide[h]?.deform?.shatteredPanes ?? 0
      const gc = hide[h]?.deform?.glassCrack
      if (!gc) continue
      for (let z = 0; z < 4; z++) {
        const v = gc[z] ?? 0
        if (Number.isFinite(v) && v > glassCrackScratch[z]) {
          glassCrackScratch[z] = v
          anyGlass = true
        }
      }
    }
    const shredded = (car.tireShredded ?? 0) & 0x0f
    hiddenMaskInputScratch.partMask =
      shredded !== 0 ? applyShreddedTiresToPartMask(car.partMask ?? 0xffffffff, shredded) : car.partMask
    hiddenMaskInputScratch.shatteredGlass = car.shatteredGlass
    hiddenMaskInputScratch.shatteredPanes = shatteredPanes
    hiddenMaskInputScratch.detachedPanels = car.detachedPanels
    hiddenMaskInputScratch.detachedWheels = detachedWheels
    hiddenMaskInputScratch.wrecked = Boolean(car.wrecked)
    hiddenMaskInputScratch.glassCrack = anyGlass ? glassCrackScratch : null
    return computeSculptedHiddenMaskInto(hiddenMaskInputScratch, tierKind, hiddenMaskOutScratch)
  }

  /**
   * What `fillSculptedRig` needs to pose this car's damage. A car is posed more than once a frame (both tiers of a level
   * change, and its shadow), and every one of them reads the car's own springs: the first to ask steps them, the rest get
   * the angle it left (`stepDampedPanelSpring`), so a bonnet never stands at two angles in one picture (#2590).
   * `keep` starts springs for a car that has none; the shadow of a car nobody draws does not, for nothing would end them.
   */
  function populateRigDamage(
    slot: Pick<SculptedModelSlot, 'panelSprings'>,
    car: HuskCarPose,
    detachedWheelsMask: number,
    paintOverride: HuskPaintOverride | null | undefined,
    keep: boolean,
  ): SculptedDamageScalars {
    const panelHealth = panelHealthForCar(car)
    let springState: PanelSpringState | null = slot.panelSprings.get(car.key) ?? null
    if (!hasActivePanelDamage(panelHealth, car.detachedPanels)) {
      if (springState) resetPanelSpringState(springState)
      springState = null
    } else if (!springState && keep) {
      springState = createPanelSpringState()
      slot.panelSprings.set(car.key, springState)
    }
    rigKinScratch.dtSec = frame.dtSec
    rigKinScratch.simTimeSec = frame.simTimeSec
    rigKinScratch.frameNo = frame.number
    rigDamageScratch.panelHealth = panelHealth
    rigDamageScratch.detachedPanels = car.detachedPanels
    rigDamageScratch.wheelHealth = car.wheelHealth ?? null
    rigDamageScratch.detachedWheels = detachedWheelsMask
    rigDamageScratch.tirePressure = car.tirePressure ?? null
    rigDamageScratch.tireShredded = car.tireShredded
    rigDamageScratch.front = car.front
    rigDamageScratch.wrecked = car.wrecked
    rigDamageScratch.speedMps = car.speedMps
    rigDamageScratch.grounded = car.grounded
    rigDamageScratch.paintOverride = paintOverride
    rigDamageScratch.kinematics = rigKinScratch
    rigDamageScratch.simTimeSec = frame.simTimeSec
    rigDamageScratch.frameNo = frame.number
    rigDamageScratch.springState = springState
    return rigDamageScratch
  }

  function revealUnderstructure(
    slot: SculptedModelSlot,
    i: number,
    car: HuskCarPose,
    detachedWheelsMask: number,
    deform: DeformState | null,
    hiddenMask: MutableSculptedHiddenMask,
  ): void {
    if (slot.understructure && !car.loosePart) {
      underRevealInputScratch.panelHealth = panelHealthForCar(car)
      underRevealInputScratch.detachedPanels = car.detachedPanels
      underRevealInputScratch.detachedWheels = detachedWheelsMask
      underRevealInputScratch.wheelHealth = car.wheelHealth ?? null
      underRevealInputScratch.doorFL = car.doorFL
      underRevealInputScratch.doorFR = car.doorFR
      underRevealInputScratch.hoodDamage = deform?.hoodDamage
      underRevealInputScratch.hullCrush = car.hullCrush ?? null
      underRevealInputScratch.front = car.front ?? deform?.front
      underRevealInputScratch.deform = deform
      underRevealInputScratch.partMask = hiddenMask.partMask
      slot.instUnderstructureMask[i] = computeUnderstructureRevealMask(underRevealInputScratch)
    } else {
      slot.instUnderstructureMask[i] = UNDERSTRUCTURE_REVEAL_BIT.NONE
    }
  }

  return { detachedWheelsMaskForCar, hiddenMaskForCar, populateRigDamage, revealUnderstructure }
}

export type RigDamage = ReturnType<typeof createRigDamage>
