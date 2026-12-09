// Landmark-derived generic vehicle panel cutter (#584).
// Extracts core geometric landmarks in fine cells from posed wheels/wells and reviewed
// semantic masks, then synthesizes base exterior panel shut-line cuts (parts 0..=15),
// wheel-arch liners, and engine-bay dimensions cleanly for any vehicle size or proportion.
import { HERO_PART_ID } from '../page/hero-limits.mjs'
import { MASK_ID } from './asset-masks.mjs'

const ALL_EXTERIOR = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 6)
const BODY_PANELS = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 6)
const PAINT_BADGE = (1 << 0) | (1 << 6)

const round2 = (v) => Math.round(v * 100) / 100
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length * 0.5)
  return sorted.length % 2 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid])
}

/**
 * Detects core geometric landmarks in fine cells of the posed vehicle `[length, height, width]`:
 * - `rearAxleX`, `frontAxleX`: longitudinal centers of rear and front wheel axles
 * - `windshieldFootX`: frontmost `GLASS` cell along the windshield cowl (top/left mask, or wheel fallback)
 * - `beltlineY`: lower `GLASS` sill height along the cabin side in the left/right mask
 * - helpers: `size`, `midZ`, `roofY`, `sillY`, `frontX`, `rearX`, `wheelRadius`, `wheelInnerOffset`, `wheelOuterOffset`
 */
export function detectVehicleLandmarks({ size, wheels = [], wells = [], masks = null, scale = null }) {
  if (!Array.isArray(size) || size.length !== 3 || size.some((n) => !Number.isFinite(n) || n <= 0)) {
    throw new Error(`Invalid vehicle size for landmark detection: ${JSON.stringify(size)}`)
  }
  const [W, H, D] = size
  const midZ = D * 0.5

  // 1. Rear & front axle X and wheel radius from posed wells/wheels (with proportional fallback).
  let rearAxleX = W * 0.215
  let frontAxleX = W * 0.805
  let wheelRadius = Math.min(H * 0.21, W * 0.078)

  if (Array.isArray(wells) && wells.length >= 2) {
    const sortedWells = [...wells].sort((a, b) => a.x - b.x)
    const rearWell = sortedWells[0]
    const frontWell = sortedWells[sortedWells.length - 1]
    rearAxleX = rearWell.x
    frontAxleX = frontWell.x
    wheelRadius = 0.5 * (rearWell.r + frontWell.r)
  } else if (Array.isArray(wheels) && wheels.length >= 2) {
    const sortedWheels = [...wheels].sort((a, b) => a.x - b.x)
    const half = Math.floor(sortedWheels.length / 2)
    const rearGroup = sortedWheels.slice(0, half)
    const frontGroup = sortedWheels.slice(half)
    const avg = (arr, k) => arr.reduce((s, item) => s + item[k], 0) / arr.length
    rearAxleX = avg(rearGroup, 'x')
    frontAxleX = avg(frontGroup, 'x')
    wheelRadius = avg(sortedWheels, 'r')
  }

  let wheelInnerOffset = D * 0.28
  let wheelOuterOffset = D * 0.40
  if (Array.isArray(wheels) && wheels.length > 0) {
    const innerOffsets = wheels.map((w) => Math.abs(w.z - midZ) - (w.width ?? wheelRadius * 0.72) * 0.5)
    const outerOffsets = wheels.map((w) => Math.abs(w.z - midZ) + (w.width ?? wheelRadius * 0.72) * 0.5)
    wheelInnerOffset = clamp(median(innerOffsets), D * 0.16, midZ - 2)
    wheelOuterOffset = clamp(median(outerOffsets), wheelInnerOffset + 4, midZ - 1)
  }

  // 2. Infer mask resolution scale (pixels per fine cell) and scan silhouette + GLASS landmarks.
  const sideMask = masks?.left ?? masks?.right ?? null
  const topMask = masks?.top ?? null
  const effScale = scale
    ?? (sideMask && sideMask.W >= W ? sideMask.W / W : null)
    ?? (topMask && topMask.W >= W ? topMask.W / W : null)
    ?? 4

  let rearX = 2.0
  let frontX = W - 2.25
  let roofY = H - 4.5
  let sillY = Math.max(4.0, H * 0.132)
  let wfSide = null
  let beltlineY = null

  if (sideMask?.mask && sideMask.W > 0 && sideMask.H > 0) {
    let minPx = sideMask.W
    let maxPx = -1
    let maxPy = -1
    let minSillPy = sideMask.H
    let maxGlassX = -1
    const wbLoPx = Math.floor((rearAxleX + wheelRadius * 1.15) * effScale)
    const wbHiPx = Math.ceil((frontAxleX - wheelRadius * 1.15) * effScale)

    for (let y = 0; y < sideMask.H; y++) {
      const row = y * sideMask.W
      for (let x = 0; x < sideMask.W; x++) {
        const id = sideMask.mask[row + x]
        if (id === MASK_ID.NONE) continue
        if (x < minPx) minPx = x
        if (x > maxPx) maxPx = x
        if (y > maxPy) maxPy = y
        if (x >= wbLoPx && x <= wbHiPx && y < minSillPy) minSillPy = y
        if (id === MASK_ID.GLASS && x > maxGlassX) maxGlassX = x
      }
    }
    if (maxPx >= minPx) {
      rearX = minPx / effScale
      frontX = maxPx / effScale
    }
    if (maxPy >= 0) roofY = maxPy / effScale
    if (minSillPy < sideMask.H) sillY = minSillPy / effScale
    if (maxGlassX >= 0) wfSide = maxGlassX / effScale

    // Beltline Y: median lower GLASS sill height across the door window columns (between rear arch and A-pillar).
    const cabinLoPx = Math.max(0, Math.floor((rearAxleX + wheelRadius * 1.1) * effScale))
    const cabinHiPx = Math.min(sideMask.W - 1, Math.ceil((wfSide ?? (frontAxleX - wheelRadius)) * effScale))
    const glassLowYs = []
    for (let x = cabinLoPx; x <= cabinHiPx; x++) {
      for (let y = 0; y < sideMask.H; y++) {
        if (sideMask.mask[y * sideMask.W + x] === MASK_ID.GLASS) {
          glassLowYs.push(y / effScale)
          break
        }
      }
    }
    const medBelt = median(glassLowYs)
    if (medBelt !== null) beltlineY = medBelt
  }

  let wfTop = null
  if (topMask?.mask && topMask.W > 0 && topMask.H > 0) {
    const zLo = Math.floor(topMask.H * 0.25)
    const zHi = Math.ceil(topMask.H * 0.75)
    let maxGlassX = -1
    for (let z = zLo; z <= Math.min(topMask.H - 1, zHi); z++) {
      const row = z * topMask.W
      for (let x = 0; x < topMask.W; x++) {
        if (topMask.mask[row + x] === MASK_ID.GLASS && x > maxGlassX) maxGlassX = x
      }
    }
    if (maxGlassX >= 0) wfTop = maxGlassX / effScale
  }

  const wheelbase = Math.max(20, frontAxleX - rearAxleX)
  const fallbackWindshieldFootX = clamp(
    frontAxleX - wheelRadius * 1.1,
    rearAxleX + wheelbase * 0.55,
    frontAxleX - wheelRadius * 0.45,
  )
  const windshieldFootX = wfTop !== null && wfSide !== null
    ? Math.max(wfTop, wfSide)
    : (wfTop ?? wfSide ?? fallbackWindshieldFootX)

  const fallbackBeltlineY = sillY + (roofY - sillY) * 0.64
  const resolvedBeltlineY = beltlineY ?? fallbackBeltlineY

  return Object.freeze({
    size: Object.freeze([W, H, D]),
    midZ: round2(midZ),
    rearAxleX: round2(rearAxleX),
    frontAxleX: round2(frontAxleX),
    windshieldFootX: round2(windshieldFootX),
    beltlineY: round2(resolvedBeltlineY),
    roofY: round2(roofY),
    sillY: round2(sillY),
    rearX: round2(rearX),
    frontX: round2(frontX),
    wheelRadius: round2(wheelRadius),
    wheelInnerOffset: round2(wheelInnerOffset),
    wheelOuterOffset: round2(wheelOuterOffset),
  })
}

/**
 * Generates base exterior panel shut-line cuts (covering `HERO_PART_ID` 0..=15),
 * default `wheelArchLiners`, and default `engineBay` from detected landmarks, then
 * merges optional per-car overrides cleanly.
 */
export function deriveGenericVehicleCuts(landmarks, overrides = {}) {
  const [W, H, D] = landmarks.size
  const midZ = overrides.mid ?? landmarks.midZ
  const {
    rearAxleX, frontAxleX, windshieldFootX, beltlineY,
    roofY, sillY, rearX, frontX, wheelRadius,
    wheelInnerOffset = D * 0.28,
    wheelOuterOffset = D * 0.40,
  } = landmarks

  const wheelbase = Math.max(20, frontAxleX - rearAxleX)
  const bodyH = Math.max(12, beltlineY - sillY)
  const cabinH = Math.max(20, roofY - sillY)
  const midX = round2(W * 0.5)
  const sideZ0 = round2(midZ + D * 0.211)

  const doorFloorY = round2(sillY + cabinH * 0.085)
  const frontBumperSeamX = round2(clamp(frontAxleX + wheelRadius * 1.08, frontAxleX + 4, frontX - 6))
  const rearBumperSeamX = round2(clamp(rearAxleX - wheelRadius * 1.02, rearX + 6, rearAxleX - 4))
  const frontDoorHingeX = round2(clamp(
    Math.min(frontAxleX - wheelRadius * 1.55, windshieldFootX - 6.5),
    rearAxleX + wheelbase * 0.55,
    frontAxleX - wheelRadius * 0.8,
  ))
  const bPillarX = round2(rearAxleX + wheelbase * 0.422)
  const rearDoorRearBotX = round2(clamp(rearAxleX + wheelRadius * 1.10, rearAxleX + 4, bPillarX - 8))
  const rearDoorRearTopX = round2(clamp(rearAxleX + wheelRadius * 0.28, rearAxleX, rearDoorRearBotX - 4))
  const hoodCowlX = round2(clamp(windshieldFootX + 1.75, frontDoorHingeX + 3, frontAxleX))
  const hoodNoseX = round2(Math.max(frontBumperSeamX + 4, frontX - 2.15))

  const hoodTopY = round2(sillY + bodyH * 0.722)
  const bumperTopY = round2(hoodTopY + 0.2)
  const lampFootY = round2(sillY + bodyH * 0.590)
  const tailgateBotY = round2(sillY + bodyH * 0.483)
  const tailgateTopY = round2(Math.max(beltlineY + 4, roofY - 2.0))
  const doorTopFrontY = round2(beltlineY - 0.35)
  const doorTopMidY = round2(beltlineY + 0.45)
  const doorTopRearY = round2(beltlineY + 1.85)
  const hoodHalfW = round2(D * 0.311)
  const hoodNoseHalfW = round2(D * 0.133)

  const baseCuts = [
    // 1. Front bumper fascia, intakes and chin (seam from the front arch up to the headlight foot).
    {
      name: 'front-bumper',
      plane: 'XY',
      bounds: [round2(frontBumperSeamX - 2.3), round2(W + 2), 0.0, round2(bumperTopY + 0.4), 0.0, D],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.FRONT_BUMPER,
      poly: [
        [frontBumperSeamX, 0.0],
        [round2(W + 2), 0.0],
        [round2(W + 2), bumperTopY],
        [round2(hoodNoseX - 0.6), hoodTopY],
        [round2(hoodNoseX - 3.1), round2(hoodTopY - 2.4)],
        [round2(frontBumperSeamX + 7.2), round2(lampFootY + 0.4)],
        [round2(frontBumperSeamX + 0.2), lampFootY],
        [round2(frontBumperSeamX - 1.3), round2(sillY + bodyH * 0.41)],
        [frontBumperSeamX, round2(doorFloorY + 2.0)],
      ],
    },
    // 2. Rear bumper with diffuser, reflectors and exhaust tips (seam behind the rear arch).
    {
      name: 'rear-bumper',
      plane: 'XY',
      bounds: [0.0, round2(rearBumperSeamX + 0.5), 0.0, round2(bumperTopY + 0.4), 0.0, D],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.REAR_BUMPER,
      poly: [
        [0.0, 0.0],
        [rearBumperSeamX, 0.0],
        [rearBumperSeamX, round2(sillY + bodyH * 0.09)],
        [round2(rearBumperSeamX - 2.0), round2(sillY + bodyH * 0.27)],
        [round2(rearBumperSeamX - 6.5), round2(sillY + bodyH * 0.425)],
        [round2(rearBumperSeamX - 10.5), round2(sillY + bodyH * 0.576)],
        [round2(Math.max(rearX + 4, rearBumperSeamX - 12.5)), round2(bumperTopY - 0.1)],
        [0.0, round2(bumperTopY - 0.1)],
      ],
    },
    // 3. Front fenders (FR + mirrored FL), from the bumper seam to the front door hinge shut line.
    {
      name: 'front-fenders',
      plane: 'XY',
      bounds: [round2(frontDoorHingeX - 1.2), round2(frontBumperSeamX + 8.2), round2(doorFloorY - 2.0), round2(beltlineY + 0.75), sideZ0, D],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.FENDER_FR,
      mirrorZ: midZ,
      mirrorTarget: HERO_PART_ID.FENDER_FL,
      poly: [
        [round2(frontDoorHingeX - 0.7), round2(doorFloorY - 0.5)],
        [round2(frontBumperSeamX - 0.3), round2(doorFloorY - 0.5)],
        [round2(frontBumperSeamX - 1.3), round2(sillY + bodyH * 0.41)],
        [round2(frontBumperSeamX + 0.2), lampFootY],
        [round2(frontBumperSeamX + 7.2), round2(lampFootY + 0.4)],
        [round2(frontBumperSeamX + 4.2), round2(hoodTopY + 1.1)],
        [round2(frontAxleX + wheelRadius * 0.6), round2(doorTopFrontY - 3.7)],
        [round2(frontDoorHingeX + 11.3), round2(doorTopFrontY - 0.4)],
        [round2(frontDoorHingeX + 0.3), doorTopFrontY],
        [frontDoorHingeX, round2(sillY + bodyH * 0.52)],
      ],
    },
    // 4. Hood (from cowl behind windshield foot to front nose above grille).
    {
      name: 'hood',
      plane: 'XZ',
      bounds: [round2(hoodCowlX - 1.0), round2(Math.min(W, hoodNoseX + 2.4)), hoodTopY, round2(Math.min(H, beltlineY + 6.75)), round2(midZ - hoodHalfW - 2.0), round2(midZ + hoodHalfW + 2.0)],
      labelMask: PAINT_BADGE,
      targetType: 'part',
      target: HERO_PART_ID.HOOD,
      poly: [
        [hoodCowlX, round2(midZ - hoodHalfW)],
        [round2(hoodCowlX + (hoodNoseX - hoodCowlX) * 0.28), round2(midZ - hoodHalfW - 0.5)],
        [round2(hoodCowlX + (hoodNoseX - hoodCowlX) * 0.60), round2(midZ - hoodHalfW + 1.5)],
        [round2(hoodCowlX + (hoodNoseX - hoodCowlX) * 0.815), round2(midZ - hoodHalfW * 0.82)],
        [round2(hoodNoseX - 2.6), round2(midZ - hoodHalfW * 0.625)],
        [hoodNoseX, round2(midZ - hoodNoseHalfW)],
        [hoodNoseX, round2(midZ + hoodNoseHalfW)],
        [round2(hoodNoseX - 2.6), round2(midZ + hoodHalfW * 0.625)],
        [round2(hoodCowlX + (hoodNoseX - hoodCowlX) * 0.815), round2(midZ + hoodHalfW * 0.82)],
        [round2(hoodCowlX + (hoodNoseX - hoodCowlX) * 0.60), round2(midZ + hoodHalfW - 1.5)],
        [round2(hoodCowlX + (hoodNoseX - hoodCowlX) * 0.28), round2(midZ + hoodHalfW + 0.5)],
        [hoodCowlX, round2(midZ + hoodHalfW)],
      ],
    },
    // 5. Tailgate / decklid (from bumper cove up to roof header / spoiler).
    {
      name: 'tailgate',
      plane: 'ZY',
      bounds: [0.0, round2(Math.max(rearBumperSeamX - 1.5, rearX + 18.0)), round2(tailgateBotY - 0.25), round2(Math.min(H, roofY - 0.5)), round2(midZ - D * 0.30), round2(midZ + D * 0.30)],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.TAILGATE,
      poly: [
        [round2(midZ - D * 0.228), tailgateBotY],
        [round2(midZ + D * 0.228), tailgateBotY],
        [round2(midZ + D * 0.261), round2(tailgateBotY + 1.25)],
        [round2(midZ + D * 0.276), round2(tailgateBotY + 3.75)],
        [round2(midZ + D * 0.280), round2(tailgateBotY + 9.25)],
        [round2(midZ + D * 0.287), round2(beltlineY - 0.75)],
        [round2(midZ + D * 0.267), round2(beltlineY + (tailgateTopY - beltlineY) * 0.59)],
        [round2(midZ + D * 0.233), tailgateTopY],
        [round2(midZ - D * 0.233), tailgateTopY],
        [round2(midZ - D * 0.267), round2(beltlineY + (tailgateTopY - beltlineY) * 0.59)],
        [round2(midZ - D * 0.287), round2(beltlineY - 0.75)],
        [round2(midZ - D * 0.280), round2(tailgateBotY + 9.25)],
        [round2(midZ - D * 0.276), round2(tailgateBotY + 3.75)],
        [round2(midZ - D * 0.261), round2(tailgateBotY + 1.25)],
      ],
    },
    // 6. Front doors (FR + mirrored FL): hinge shut line to B-pillar shut line.
    {
      name: 'front-doors',
      plane: 'XY',
      bounds: [round2(bPillarX - 1.5), round2(frontDoorHingeX + 1.3), round2(doorFloorY - 0.5), round2(doorTopMidY + 0.5), sideZ0, D],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_FR,
      mirrorZ: midZ,
      mirrorTarget: HERO_PART_ID.DOOR_FL,
      poly: [
        [bPillarX, doorFloorY],
        [round2(frontDoorHingeX - 0.7), doorFloorY],
        [frontDoorHingeX, round2(sillY + bodyH * 0.52)],
        [round2(frontDoorHingeX + 0.3), doorTopFrontY],
        [round2(bPillarX + (frontDoorHingeX - bPillarX) * 0.70), round2(doorTopFrontY + 0.4)],
        [round2(bPillarX - 0.8), doorTopMidY],
      ],
    },
    // 7. Rear doors (RR + mirrored RL): B-pillar shut line back around the rear wheel arch to C-pillar.
    {
      name: 'rear-doors',
      plane: 'XY',
      bounds: [round2(rearDoorRearTopX - 1.5), round2(bPillarX + 1.0), round2(doorFloorY - 0.5), round2(doorTopRearY + 1.1), sideZ0, D],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_RR,
      mirrorZ: midZ,
      mirrorTarget: HERO_PART_ID.DOOR_RL,
      poly: [
        [rearDoorRearBotX, doorFloorY],
        [bPillarX, doorFloorY],
        [round2(bPillarX - 0.8), doorTopMidY],
        [rearDoorRearTopX, doorTopRearY],
        [round2(rearDoorRearTopX - 0.3), round2(sillY + bodyH * 0.688)],
        [round2(rearDoorRearTopX + 3.0), round2(sillY + bodyH * 0.59)],
        [round2(rearDoorRearTopX + 7.5), round2(sillY + bodyH * 0.493)],
        [round2(rearDoorRearBotX - 1.0), round2(sillY + bodyH * 0.34)],
      ],
    },
    // 8. Fixed glass, front headlamps, and rear taillights (tag without re-slicing smooth-SDF boundaries).
    {
      name: 'glass-fixed',
      plane: 'XY',
      bounds: [0.0, round2(W + 2), 0.0, round2(H + 2), 0.0, D],
      labelMask: 1 << 1, // GLASS
      targetType: 'part',
      target: HERO_PART_ID.GLASS_FIXED,
      noSlice: true,
      poly: [[0, 0], [round2(W + 2), 0], [round2(W + 2), round2(H + 2)], [0, round2(H + 2)]],
    },
    {
      name: 'lamps-front',
      plane: 'XY',
      bounds: [midX, round2(W + 2), 0.0, round2(H + 2), 0.0, D],
      labelMask: 1 << 4, // LAMP
      targetType: 'part',
      target: HERO_PART_ID.LAMPS_FRONT,
      noSlice: true,
      poly: [[midX, 0], [round2(W + 2), 0], [round2(W + 2), round2(H + 2)], [midX, round2(H + 2)]],
    },
    {
      name: 'lamps-rear',
      plane: 'XY',
      bounds: [0.0, midX, 0.0, round2(H + 2), 0.0, D],
      labelMask: 1 << 4, // LAMP
      targetType: 'part',
      target: HERO_PART_ID.LAMPS_REAR,
      noSlice: true,
      poly: [[0, 0], [midX, 0], [midX, round2(H + 2)], [0, round2(H + 2)]],
    },
  ]

  // Shut lines measured off the source's own texture (`hero-shut-lines.mjs`) replace the proportional guesses above,
  // so a two-door coupe's long door, a frunk lid and a bumper seam land where the source paints them.
  const shut = overrides.shutLines ?? null
  if (shut) {
    const byName = new Map(baseCuts.map((c, i) => [c.name, i]))
    const swap = (name, cut) => { baseCuts[byName.get(name)] = cut }
    if (shut.door) {
      const { rear, front, bottom = [] } = shut.door
      if (!(rear?.length >= 2 && front?.length >= 2)) throw new Error('shutLines.door needs rear and front lines, top to bottom')
      const frontUp = [...front].reverse()
      const top = (pts, y) => [[pts[0][0], y], ...pts.slice(1)]
      // The door: its rear line down, along the bottom, its front line up; the top edge holds the generic door tops.
      const doorPoly = [...top(rear, doorTopMidY), ...bottom, ...[...top(front, doorTopFrontY)].reverse()]
      const xs = doorPoly.map(([x]) => x), ys = doorPoly.map(([, y]) => y)
      swap('front-doors', {
        name: 'front-doors',
        plane: 'XY',
        bounds: [round2(Math.min(...xs) - 1.5), round2(Math.max(...xs) + 1.3), round2(Math.min(...ys) - 0.5), round2(doorTopMidY + 0.5), sideZ0, D],
        labelMask: BODY_PANELS,
        targetType: 'part',
        target: HERO_PART_ID.DOOR_FR,
        mirrorZ: midZ,
        mirrorTarget: HERO_PART_ID.DOOR_FL,
        poly: doorPoly.map(([x, y]) => [round2(x), round2(y)]),
      })
      // The fender's rear edge is the door's front line; with a traced bumper seam its front edge is that seam and
      // its top runs at the beltline (the lid's XZ cut, later, takes back the lid's own faces).
      const fender = baseCuts[byName.get('front-fenders')]
      const hinge = top([...front], doorTopFrontY).map(([x, y]) => [round2(x), round2(y)])
      const seam = shut.frontBumperTop ? shut.frontBumperTop.map(([x, y]) => [round2(x), round2(y)]).sort((a, b) => a[0] - b[0]) : null
      const nose = seam ? [
        [round2(seam[0][0] - 5), round2(doorFloorY - 0.5)], [round2(seam[0][0] - 5), seam[0][1]], ...seam,
        [round2(seam[seam.length - 1][0] + 0.25), round2(beltlineY + 0.5)],
      ] : fender.poly.slice(1, -2)
      const fenderPoly = [[round2(frontUp[0][0] - 0.7), round2(doorFloorY - 0.5)], ...nose, ...hinge]
      const fx = fenderPoly.map(([x]) => x), fy = fenderPoly.map(([, y]) => y)
      swap('front-fenders', {
        ...fender,
        bounds: [round2(Math.min(...fx) - 1.2), round2(Math.max(...fx) + 1.0), round2(Math.min(...fy) - 1.5), round2(Math.max(...fy) + 0.75), ...fender.bounds.slice(4)],
        poly: fenderPoly,
      })
    }
    if (shut.rearDoor) {
      // A four-door car's rear door from its traced lines: the C-pillar line down (round the arch, where the door's
      // lower rear edge follows it), along the bottom, the B-pillar line up; its top holds the generic door tops.
      if ((overrides.doors ?? 4) !== 4) throw new Error('shutLines.rearDoor is for a four-door car')
      const { rear, front, bottom = [] } = shut.rearDoor
      if (!(rear?.length >= 2 && front?.length >= 2)) throw new Error('shutLines.rearDoor needs rear and front lines, top to bottom')
      const top = (pts, y) => [[pts[0][0], y], ...pts.slice(1)]
      const poly = [...top(rear, doorTopRearY), ...bottom, ...[...top(front, doorTopMidY)].reverse()].map(([x, y]) => [round2(x), round2(y)])
      const xs = poly.map(([x]) => x), ys = poly.map(([, y]) => y)
      swap('rear-doors', {
        name: 'rear-doors',
        plane: 'XY',
        bounds: [round2(Math.min(...xs) - 1.5), round2(Math.max(...xs) + 1.0), round2(Math.min(...ys) - 0.5), round2(doorTopRearY + 1.1), sideZ0, D],
        labelMask: BODY_PANELS,
        targetType: 'part',
        target: HERO_PART_ID.DOOR_RR,
        mirrorZ: midZ,
        mirrorTarget: HERO_PART_ID.DOOR_RL,
        poly,
      })
    }
    if (shut.frontBumperTop) {
      // The bumper: everything ahead of the top seam's front end, and below the seam back to the front arch's lip.
      const seam = shut.frontBumperTop.map(([x, y]) => [round2(x), round2(y)]).sort((a, b) => a[0] - b[0])
      const [archX, archY] = seam[0], [noseX] = seam[seam.length - 1]
      const backX = round2(archX - 5)
      swap('front-bumper', {
        name: 'front-bumper',
        plane: 'XY',
        bounds: [round2(backX - 1), round2(W + 2), 0.0, round2(H + 2), 0.0, D],
        labelMask: ALL_EXTERIOR,
        targetType: 'part',
        target: HERO_PART_ID.FRONT_BUMPER,
        poly: [[backX, 0.0], [round2(W + 2), 0.0], [round2(W + 2), round2(H + 2)], [round2(noseX + 0.25), round2(H + 2)], ...seam.reverse(), [backX, archY]],
      })
    }
    if (shut.frontLid) {
      // The front lid from its traced side line (rear to front, z on the near side) and nose edge; mirrored about midZ.
      const { side, nose } = shut.frontLid
      const near = [...side, ...nose].filter(([, z]) => z < midZ).map(([x, z]) => [round2(x), round2(z)])
      const poly = [...near, ...[...near].reverse().map(([x, z]) => [x, round2(2 * midZ - z)])]
      const lidXs = poly.map(([x]) => x), lidZs = poly.map(([, z]) => z)
      swap('hood', {
        name: 'hood',
        plane: 'XZ',
        // Down to under the nose: the lid's own front edge, not a height contour, is where it ends.
        bounds: [round2(Math.min(...lidXs) - 1.0), round2(Math.max(...lidXs) + 1.0), round2(shut.frontLid.floorY ?? hoodTopY), round2(Math.min(H, beltlineY + 6.75)), round2(Math.min(...lidZs) - 1.0), round2(Math.max(...lidZs) + 1.0)],
        labelMask: PAINT_BADGE,
        targetType: 'part',
        target: HERO_PART_ID.HOOD,
        poly,
      })
    }
  }

  // Merge per-car replaceCuts (accepting either { [name]: cut } map or array of cuts keyed by name).
  const replaceMap = new Map()
  if (Array.isArray(overrides.replaceCuts)) {
    for (const c of overrides.replaceCuts) if (c?.name) replaceMap.set(c.name, c)
  } else if (overrides.replaceCuts && typeof overrides.replaceCuts === 'object') {
    for (const [k, v] of Object.entries(overrides.replaceCuts)) replaceMap.set(k, v)
  }

  // A two-door car (a coupe) has no rear doors: its long front doors are a `replaceCuts['front-doors']` and the rear
  // quarters stay BODY, so the bake requires parts 0..15 without DOOR_RL and DOOR_RR (`requiredParts`).
  const doors = overrides.doors ?? 4
  if (doors !== 2 && doors !== 4) throw new Error(`a hero vehicle has 2 or 4 doors, not ${doors}`)
  const mergedBaseCuts = baseCuts
    .filter((c) => doors === 4 || c.name !== 'rear-doors')
    .map((c) => (replaceMap.has(c.name) ? replaceMap.get(c.name) : c))
  const requiredParts = Object.freeze(Array.from({ length: HERO_PART_ID.FENDER_FR + 1 }, (_, part) => part)
    .filter((part) => doors === 4 || (part !== HERO_PART_ID.DOOR_RL && part !== HERO_PART_ID.DOOR_RR)))
  const cuts = Object.freeze([
    ...(overrides.semanticCuts ?? []),
    ...mergedBaseCuts,
    ...(overrides.extraCuts ?? []),
  ])

  // Where the engine sits (`engine`: 'front' unless a car says 'rear' or 'mid'). A front engine's bay fills the
  // space under the hood; a rear or mid engine's sits behind the cabin under the decklid, from the tail's crash
  // structure to just ahead of the rear axle (mid) or over it (rear), and the front lid covers an empty frunk.
  const engine = overrides.engine ?? 'front'
  if (!['front', 'rear', 'mid'].includes(engine)) throw new Error(`a hero vehicle's engine is front, rear or mid, not ${engine}`)
  const defaultEngineBay = engine === 'front' ? Object.freeze({
    x0: round2(hoodCowlX + 1.6),
    x1: round2(Math.max(hoodCowlX + 12, frontX - 12.25)),
    y0: round2(sillY + cabinH * 0.106),
    y1: round2(hoodTopY + 0.2),
    mid: midZ,
    halfW: round2(Math.max(8, wheelInnerOffset - 1.6)),
  }) : Object.freeze({
    x0: round2(rearX + 10),
    x1: round2(engine === 'rear' ? rearAxleX - wheelRadius * 0.25 : rearAxleX + wheelRadius * 2.2),
    y0: round2(sillY + cabinH * 0.106),
    y1: round2(sillY + bodyH * 0.722 + 0.2),
    mid: midZ,
    halfW: round2(Math.max(8, wheelInnerOffset - 1.6)),
  })

  const defaultWheelArchLiners = Object.freeze({
    mid: midZ,
    innerOffset: round2(Math.max(6, wheelInnerOffset - 4.2)),
    outerOffset: round2(Math.min(midZ - 4, wheelOuterOffset - 3.4)),
    archPad: 0.95,
  })

  const defaultFairing = Object.freeze({
    normalIters: 6,
    vertexIters: 8,
    creaseDeg: 18.0,
    maxDispCells: 0.38,
  })

  return Object.freeze({
    id: overrides.id ?? 'vehicle',
    mid: midZ,
    doors,
    ...(overrides.engine ? { engine } : {}),
    requiredParts,
    minIslandTris: overrides.minIslandTris ?? 16,
    semanticPasses: overrides.semanticPasses ?? 6,
    panelRecessCells: overrides.panelRecessCells ?? 0.0,
    fairing: overrides.fairing ? Object.freeze({ ...defaultFairing, ...overrides.fairing }) : defaultFairing,
    reduceTarget: overrides.reduceTarget ?? 42_000,
    // Robust paint-normal fairing in chartHeroMesh (#584): off unless a car opts in (`true` or PAINT_FAIRING overrides).
    paintFairing: overrides.paintFairing ?? null,
    // Boxes of the side wall the surface mask draws as trim whatever the source's texture says (`rasterSurfaceMask`).
    ...(overrides.trimBands ? { trimBands: Object.freeze([...overrides.trimBands]) } : {}),
    // 3D posed-space boxes seeded as TRIM_MATTE when view projection is occluded (e.g. overhang intake shelves).
    ...(overrides.trimBoxes ? { trimBoxes: Object.freeze([...overrides.trimBoxes]) } : {}),
    // Every car gets solid rimmed opening/breakaway panels; `false` turns the flanges off.
    panelRims: overrides.panelRims === false ? false : Object.freeze({ depth: 0.55, inset: 0.25, ...(overrides.panelRims ?? {}) }),
    undertrayClips: Object.freeze([...(overrides.undertrayClips ?? [])]),
    cuts,
    grille: overrides.grille ?? null,
    exhaustTips: overrides.exhaustTips ?? null,
    engineBay: overrides.engineBay ? Object.freeze({ ...defaultEngineBay, ...overrides.engineBay }) : defaultEngineBay,
    wheelArchLiners: overrides.wheelArchLiners
      ? Object.freeze({ ...defaultWheelArchLiners, ...overrides.wheelArchLiners })
      : defaultWheelArchLiners,
    badges: overrides.badges ?? null,
    // Trim faces that take the procedural grille/intake shading (`GRILLE_INTAKE`): ahead of `minX`, below `maxY`.
    intake: Object.freeze({ minX: round2(W - 20), maxY: 26.5, ...(overrides.intake ?? {}) }),
    ...(overrides.lod1Target ? { lod1Target: overrides.lod1Target } : {}),
    ...(overrides.livery ? { livery: overrides.livery } : {}),
    ...(overrides.equipment ? { equipment: overrides.equipment } : {}),
    ...(overrides.cabin ? { cabin: overrides.cabin } : {}),
    normalSmoothZones: Object.freeze([...(overrides.normalSmoothZones ?? [])]),
  })
}
