// Declarative Richter K3 (BMW G01 LCI X3, #584) overrides layered atop the landmark-derived
// generic vehicle panel cutter (`hero-landmarks.mjs`). Base panel shut-line cuts, engine bay,
// and wheel-arch liners are synthesized automatically from detected landmarks; only K3-specific
// semantic refinements, parametric grille, exhaust tips, badges, and undertray clips live here.
import { HERO_PART_ID } from '../../page/hero-limits.mjs'
import { kidneyApertureLoop } from '../hero-grille.mjs'
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 45

const PAINT_BADGE = (1 << 0) | (1 << 6)

// Parametric twin-kidney grille; the aperture label cut below follows its exact outline.
const GRILLE = Object.freeze({
  style: 'twin-kidney',
  mid: MID,
  x0: 184.0,
  yRef: 29.5,
  rake: -0.10,
  zCurve: 0.0050,
  yBot: 23.85,
  yTop: 35.2,
  innerZ: 0.65,
  outerZ: 16.9,
  frameW: 0.92,
  frameProud: 0.42,
  skirtDepth: 1.05,
  slatCount: 7,
  slatFaceW: 0.34,
  slatRecess: 0.16,
  slatDepth: 1.95,
  backDepth: 2.25,
  centerCamera: true,
  part: HERO_PART_ID.FRONT_BUMPER,
})
const KIDNEY_LOOP = kidneyApertureLoop(GRILLE, 0.12).map(([dz, y]) => [MID - dz, y])
const BRIDGE_H = GRILLE.yTop - GRILLE.yBot
const EXHAUST_RING = (r) => Array.from({ length: 16 }, (_, i) => [22.5 + r * Math.cos(i * Math.PI / 8), 16.5 + r * Math.sin(i * Math.PI / 8)])

export const RICHTER_K3_OVERRIDES = Object.freeze({
  id: 'suv',
  mid: MID,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  fairing: Object.freeze({
    normalIters: 6,
    vertexIters: 8,
    creaseDeg: 18.0,
    maxDispCells: 0.38,
  }),
  reduceTarget: 42_000,

  // Undertray flap clip zones lifting front air-dam tabs and rocker tabs flush to the belly.
  undertrayClips: Object.freeze([
    [170.5, 177.0, 10.5, 25.0, 9.3, 1.6, 1.6, 2],
    [170.5, 177.0, 65.0, 79.5, 9.3, 1.6, 1.6, 2],
    [129.0, 134.5, 6.5, 12.5, 9.2, 1.2, 1.2, 2],
    [129.0, 134.5, 77.5, 83.5, 9.2, 1.2, 1.2, 2],
  ]),

  // K3-specific semantic border refinements executed before the generic landmark panel cuts.
  semanticCuts: Object.freeze([
    {
      name: 'rear-plate-rect',
      plane: 'ZY',
      bounds: [4.0, 10.0, 34.6, 39.8, 33.0, 57.0],
      labelMask: PAINT_BADGE,
      targetType: 'label',
      target: 6,
      poly: [[33.6, 35.0], [56.4, 35.0], [56.4, 39.45], [33.6, 39.45]],
    },
    {
      name: 'rear-exhaust-tip-dark',
      plane: 'ZY',
      bounds: [0.0, 6.5, 13.0, 20.0, 19.0, 26.0],
      labelMask: 1 << 3,
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: EXHAUST_RING(3.35),
    },
    {
      name: 'rear-window-lower-frit',
      plane: 'ZY',
      bounds: [6.0, 16.0, 46.6, 48.7, 20.5, 69.5],
      labelMask: 1 << 0,
      targetType: 'label',
      target: 2,
      poly: [[20.8, 46.8], [69.2, 46.8], [69.2, 48.6], [20.8, 48.6]],
    },
    {
      name: 'rear-diffuser-below',
      plane: 'XY',
      bounds: [0.0, 26.0, 8.0, 21.6, 57.0, 90.0],
      labelMask: 1 << 0,
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [0.0, 8.0], [25.5, 8.0], [25.5, 10.4], [20.0, 11.0], [14.0, 12.6], [12.5, 14.4],
        [11.0, 16.2], [9.5, 18.0], [8.0, 19.5], [6.5, 20.5], [4.0, 21.0], [0.0, 21.3],
      ],
    },
    {
      name: 'rear-diffuser-above',
      plane: 'XY',
      bounds: [0.0, 22.0, 12.4, 24.5, 57.0, 90.0],
      labelMask: 1 << 2,
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [0.0, 21.3], [4.0, 21.0], [6.5, 20.5], [8.0, 19.5], [9.5, 18.0], [11.0, 16.2],
        [12.5, 14.4], [14.0, 12.6], [22.0, 12.6], [22.0, 24.5], [0.0, 24.5],
      ],
    },
    {
      name: 'front-grille-kidney-clean',
      plane: 'ZY',
      bounds: [179.5, 186.5, GRILLE.yBot - 0.4, GRILLE.yTop + 0.4, MID - GRILLE.outerZ - 0.4, MID],
      labelMask: (1 << 0) | (1 << 3),
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: KIDNEY_LOOP,
    },
    {
      name: 'front-grille-bridge-clean',
      plane: 'ZY',
      bounds: [179.5, 186.5, GRILLE.yBot + BRIDGE_H * 0.12, GRILLE.yTop - BRIDGE_H * 0.08, MID - GRILLE.innerZ - 0.3, MID + GRILLE.innerZ + 0.3],
      labelMask: (1 << 0) | (1 << 3),
      targetType: 'label',
      target: 2,
      poly: [
        [MID - GRILLE.innerZ - 0.3, GRILLE.yBot + BRIDGE_H * 0.12], [MID + GRILLE.innerZ + 0.3, GRILLE.yBot + BRIDGE_H * 0.12],
        [MID + GRILLE.innerZ + 0.3, GRILLE.yTop - BRIDGE_H * 0.08], [MID - GRILLE.innerZ - 0.3, GRILLE.yTop - BRIDGE_H * 0.08],
      ],
    },
    {
      name: 'front-lower-center-intake',
      plane: 'ZY',
      bounds: [160.0, 187.0, 8.0, 23.3, 21.0, 69.0],
      labelMask: (1 << 0) | (1 << 3),
      targetType: 'label',
      target: 2,
      poly: [
        [25.1, 23.05], [64.9, 23.05], [68.0, 20.1], [68.4, 19.1], [65.75, 16.4], [62.4, 12.75],
        [62.4, 11.5], [61.5, 8.5], [28.5, 8.5], [27.6, 11.5], [27.6, 12.75], [24.25, 16.4],
        [21.6, 19.1], [22.0, 20.1],
      ],
    },
    {
      name: 'front-air-curtains',
      plane: 'ZY',
      bounds: [170.0, 182.0, 13.8, 26.0, 69.0, 79.0],
      labelMask: (1 << 0) | (1 << 3),
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [78.0, 25.6], [74.4, 25.4], [73.9, 21.5], [73.25, 19.4], [70.0, 15.25], [69.6, 14.25],
        [75.0, 14.4], [77.5, 15.4], [78.1, 17.0],
      ],
    },
    {
      name: 'front-headlight-lower-clean',
      plane: 'ZY',
      bounds: [158.0, 182.0, 28.0, 33.2, 61.5, 81.5],
      labelMask: 1 << 4,
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [62.0, 28.0], [81.0, 28.0], [81.0, 31.9], [79.0, 31.6], [77.5, 30.65], [75.0, 30.55],
        [70.0, 30.3], [66.0, 30.45], [63.5, 31.6], [62.6, 33.0], [62.0, 33.0],
      ],
    },
    {
      name: 'front-headlight-upper-clean',
      plane: 'ZY',
      bounds: [158.0, 182.0, 33.2, 39.5, 61.5, 81.5],
      labelMask: 1 << 4,
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [62.0, 33.3], [63.1, 33.3], [65.0, 34.1], [70.0, 35.3], [75.0, 36.6], [78.5, 37.2],
        [79.4, 36.2], [79.8, 34.5], [81.0, 34.5], [81.0, 39.5], [62.0, 39.5],
      ],
    },
  ]),

  grille: GRILLE,
  exhaustTips: Object.freeze({ tips: [{ z: 22.5, y: 16.5, r: 2.95, rIn: 2.2 }], x: 1.85, depth: 1.6, mid: MID }),
  badges: Object.freeze({
    front: Object.freeze({ centre: [182.2, 36.1, 45], normal: Object.freeze([0.38, 0.925, 0]) }),
    rear: Object.freeze({ centre: [5.6, 43.55, 45], normal: Object.freeze([-0.98, -0.2, 0]) }),
  }),
  normalSmoothZones: Object.freeze([
    Object.freeze({
      bounds: [182.5, 186.5, 20.8, 24.2, 24.0, 66.0],
      layer: 0,
      passes: 14,
      targetBlend: 0.45,
      targetNormal: [0.992, 0.055, 0.0],
      targetZSlope: 0.011,
      midZ: MID,
    }),
  ]),
})

const RICHTER_K3_DEFAULT_LANDMARKS = Object.freeze({
  size: Object.freeze([188, 70, 90]),
  midZ: MID,
  rearAxleX: 40.0,
  frontAxleX: 151.4,
  windshieldFootX: 135.25,
  beltlineY: 45.25,
  roofY: 65.5,
  sillY: 9.25,
  rearX: 2.0,
  frontX: 185.75,
  wheelRadius: 14.3,
  wheelInnerOffset: 25.2,
  wheelOuterOffset: 36.0,
})

/** Builds the Richter K3 cut specification from live detected vehicle landmarks. */
export function buildRichterK3Cuts(landmarks = RICHTER_K3_DEFAULT_LANDMARKS) {
  return deriveGenericVehicleCuts(landmarks, RICHTER_K3_OVERRIDES)
}

/** Backward-compatible static Richter K3 cut spec built from its default `[188, 70, 90]` landmarks. */
export const RICHTER_K3_CUTS = buildRichterK3Cuts(RICHTER_K3_DEFAULT_LANDMARKS)
