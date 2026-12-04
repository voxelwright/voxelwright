// Declarative curve-sliced multi-part cut specification for Richter K3 (BMW G01 LCI X3, #584).
// Consumed generically by `hero-bake.mjs` and Rust/Wasm `hero_preqem.rs` so Cars #2-#11 only
// author their own `*-cuts.mjs` specification with zero bespoke surface-fitter code.
import { HERO_PART_ID } from '../../page/hero-limits.mjs'
import { kidneyApertureLoop } from '../hero-grille.mjs'

export const MID = 45

const ALL_EXTERIOR = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 6)
const BODY_PANELS = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 6)
const PAINT_BADGE = (1 << 0) | (1 << 6)

// The parametric twin-kidney grille; the aperture label cut below follows its exact outline.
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
// Exhaust tip outline (left side; the cut mirrors it) at z 22.5, y 16.5 in fine cells.
const EXHAUST_RING = (r) => Array.from({ length: 16 }, (_, i) => [22.5 + r * Math.cos(i * Math.PI / 8), 16.5 + r * Math.sin(i * Math.PI / 8)])

/**
 * Richter K3 cut spec in fine cells of the reviewed `richter-k3-lci.glb` `[188, 70, 90]` pose
 * (`x` length rear->front, `y` height ground->roof, `z` width left->right, `MID = 45`).
 * Every coordinate below was measured on the posed source (5-view probe of surface hits).
 */
export const RICHTER_K3_CUTS = Object.freeze({
  id: 'suv',
  mid: MID,
  // Semantic island despeckling threshold (< 16 triangles merged into dominant neighbor).
  minIslandTris: 16,
  // Smooth-SDF semantic border Taubin passes (C1 contours eliminating raw triangle sawteeth).
  semanticPasses: 6,
  // No physical panel recess: bending normals along door and fender seams read as false shading
  // steps in reflections. Thin shut lines come from the SHUTLINE subrole and seam shading instead.
  panelRecessCells: 0.0,
  // Feature-preserving bilateral normal fairing: keeps > 18 deg creases crisp, hard-clamped <= 0.38 <= 0.45 cells.
  fairing: Object.freeze({
    normalIters: 6,
    vertexIters: 8,
    creaseDeg: 18.0,
    maxDispCells: 0.38,
  }),
  // Target exterior triangle budget before cabin, liners, grille, and engine bay are appended.
  reduceTarget: 42_000,

  // Undertray flap clip zones: [x0, x1, z0, z1, yFloor, featherX, featherZ, labelOverride (2 = TRIM_MATTE)].
  // Lifts the two front air-dam tabs (x 172-176, y down to 6.6) and the small rocker tabs flush to the belly.
  undertrayClips: Object.freeze([
    [170.5, 177.0, 10.5, 25.0, 9.3, 1.6, 1.6, 2],
    [170.5, 177.0, 65.0, 79.5, 9.3, 1.6, 1.6, 2],
    [129.0, 134.5, 6.5, 12.5, 9.2, 1.2, 1.2, 2],
    [129.0, 134.5, 77.5, 83.5, 9.2, 1.2, 1.2, 2],
  ]),

  // Declarative 2D-polygon + 3D-slab semantic refinements and panel shut-line cuts.
  // Executed in order inside Rust/Wasm `hero_slice_cuts`:
  //   plane: 'XY' (0), 'XZ' (1), 'ZY' (2)
  //   bounds: [x0, x1, y0, y1, z0, z1]
  //   targetType: 'part' (0) | 'label' (1)
  cuts: Object.freeze([
    // --- Semantic border refinements ---
    // Crisp symmetric rear licence plate rectangle (plate face x 6.6-7.7, z 33.6-56.5, y 34.9-39.4).
    {
      name: 'rear-plate-rect',
      plane: 'ZY',
      bounds: [4.0, 10.0, 34.6, 39.8, 33.0, 57.0],
      labelMask: PAINT_BADGE,
      targetType: 'label',
      target: 6, // BADGE_PLATE
      poly: [
        [33.6, 35.0], [56.4, 35.0], [56.4, 39.45], [33.6, 39.45],
      ],
    },
    // Exhaust tips: the source rings go dark; `exhaustTips` below lays symmetric procedural chrome over them
    // (reducing the source rings left one tip with 12% more chrome than the other).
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
    // Razor-straight rear window lower frit edge (hides the asymmetric wiper arm; glass starts at y 48.6).
    {
      name: 'rear-window-lower-frit',
      plane: 'ZY',
      bounds: [6.0, 16.0, 46.6, 48.7, 20.5, 69.5],
      labelMask: 1 << 0, // BODY_PAINT only
      targetType: 'label',
      target: 2, // TRIM_MATTE
      poly: [
        [20.8, 46.8], [69.2, 46.8], [69.2, 48.6], [20.8, 48.6],
      ],
    },
    // Tall M-Sport diffuser top contour seen from the side (rear face y 21.3 sweeping to 12.6 at the arch).
    {
      name: 'rear-diffuser-below',
      plane: 'XY',
      bounds: [0.0, 26.0, 8.0, 21.6, 57.0, 90.0],
      labelMask: 1 << 0, // BODY_PAINT -> TRIM_MATTE below the diffuser line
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
      labelMask: 1 << 2, // stray TRIM_MATTE above the diffuser line -> BODY_PAINT
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [0.0, 21.3], [4.0, 21.0], [6.5, 20.5], [8.0, 19.5], [9.5, 18.0], [11.0, 16.2],
        [12.5, 14.4], [14.0, 12.6], [22.0, 12.6], [22.0, 24.5], [0.0, 24.5],
      ],
    },
    // G01 LCI twin kidneys: the source frame and slats are hidden behind the parametric 3D grille, so
    // the whole aperture (frame included, z 28.1-61.9, y 23.8-35.2) is matte; no chrome remnants survive.
    {
      name: 'front-grille-kidney-clean',
      plane: 'ZY',
      bounds: [179.5, 186.5, GRILLE.yBot - 0.4, GRILLE.yTop + 0.4, MID - GRILLE.outerZ - 0.4, MID],
      labelMask: (1 << 0) | (1 << 3), // BODY_PAINT & CHROME_METAL -> TRIM_MATTE inside the surround only
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: KIDNEY_LOOP,
    },
    {
      // Under the slim chrome bridge between the kidneys.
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
    // Satin-black lower centre intake and chin lip (zero silver: brushed chrome is reserved for the grille).
    {
      name: 'front-lower-center-intake',
      plane: 'ZY',
      bounds: [160.0, 187.0, 8.0, 23.3, 21.0, 69.0],
      labelMask: (1 << 0) | (1 << 3), // stray PAINT/CHROME -> TRIM_MATTE
      targetType: 'label',
      target: 2,
      poly: [
        [25.1, 23.05], [64.9, 23.05], [68.0, 20.1], [68.4, 19.1], [65.75, 16.4], [62.4, 12.75],
        [62.4, 11.5], [61.5, 8.5], [28.5, 8.5], [27.6, 11.5], [27.6, 12.75], [24.25, 16.4],
        [21.6, 19.1], [22.0, 20.1],
      ],
    },
    // Slim vertical triangular M-Sport air curtains (z 11.9-20.4, y 14.3-25.6, mirrored).
    {
      name: 'front-air-curtains',
      plane: 'ZY',
      bounds: [170.0, 182.0, 13.8, 26.0, 69.0, 79.0],
      labelMask: (1 << 0) | (1 << 3), // stray white bites -> TRIM_MATTE
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [78.0, 25.6], [74.4, 25.4], [73.9, 21.5], [73.25, 19.4], [70.0, 15.25], [69.6, 14.25],
        [75.0, 14.4], [77.5, 15.4], [78.1, 17.0],
      ],
    },
    // Slim G01 LCI headlight lens: clear LAMP spill below the lower and above the upper eyelid.
    {
      name: 'front-headlight-lower-clean',
      plane: 'ZY',
      bounds: [158.0, 182.0, 28.0, 33.2, 61.5, 81.5],
      labelMask: 1 << 4, // LAMP spill -> BODY_PAINT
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
      labelMask: 1 << 4, // LAMP spill -> BODY_PAINT
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [62.0, 33.3], [63.1, 33.3], [65.0, 34.1], [70.0, 35.3], [75.0, 36.6], [78.5, 37.2],
        [79.4, 36.2], [79.8, 34.5], [81.0, 34.5], [81.0, 39.5], [62.0, 39.5],
      ],
    },

    // --- Exterior vehicle panel shut-line cuts (partId) ---
    // 1. Front bumper fascia, kidneys, lower intakes and chin (seam from the arch up to the headlight foot).
    {
      name: 'front-bumper',
      plane: 'XY',
      bounds: [164.5, 190.0, 0.0, 36.0, 0.0, 90.0],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.FRONT_BUMPER,
      poly: [
        [166.8, 0.0], [190.0, 0.0], [190.0, 35.6], [183.0, 35.4], [180.5, 33.0],
        [174.0, 31.0], [167.0, 30.6], [165.5, 24.0], [166.8, 16.0],
      ],
    },

    // 2. Rear bumper with the tall diffuser, reflectors and exhaust tips (seam behind the rear arch).
    {
      name: 'rear-bumper',
      plane: 'XY',
      bounds: [0.0, 26.0, 0.0, 36.0, 0.0, 90.0],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.REAR_BUMPER,
      poly: [
        [0.0, 0.0], [25.5, 0.0], [25.5, 12.5], [23.5, 19.0], [19.0, 24.5], [15.0, 30.0],
        [13.0, 35.5], [0.0, 35.5],
      ],
    },

    // 3. Front fenders (FR + mirrored FL), from the bumper seam to the door hinge shut line (x ~ 128.7).
    {
      name: 'front-fenders',
      plane: 'XY',
      bounds: [127.5, 175.0, 12.0, 46.0, 64.0, 90.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.FENDER_FR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.FENDER_FL,
      poly: [
        [128.0, 13.5], [166.5, 13.5], [165.5, 24.0], [167.0, 30.6], [174.0, 31.0],
        [171.0, 36.5], [160.0, 41.5], [140.0, 44.8], [129.0, 45.2], [128.7, 28.0],
      ],
    },

    // 4. Hood (cowl at x ~ 137 behind the windshield frit, nose above the kidneys at x ~ 183.5).
    {
      name: 'hood',
      plane: 'XZ',
      bounds: [136.0, 186.0, 35.4, 52.0, 15.0, 75.0],
      labelMask: PAINT_BADGE,
      targetType: 'part',
      target: HERO_PART_ID.HOOD,
      poly: [
        [137.0, 17.0], [150.0, 16.5], [165.0, 18.5], [175.0, 22.0], [181.0, 27.5], [183.6, 33.0],
        [183.6, 57.0], [181.0, 62.5], [175.0, 68.0], [165.0, 71.5], [150.0, 73.5], [137.0, 73.0],
      ],
    },

    // 5. Tailgate (bottom shut line y 26.75 over the plate cove up to the roof spoiler).
    {
      name: 'tailgate',
      plane: 'ZY',
      bounds: [0.0, 24.0, 26.5, 65.0, 18.0, 72.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.TAILGATE,
      poly: [
        [24.5, 26.75], [65.5, 26.75], [68.5, 28.0], [69.8, 30.5], [70.2, 36.0], [70.8, 44.5],
        [69.0, 56.0], [66.0, 63.5], [24.0, 63.5], [21.0, 56.0], [19.2, 44.5], [19.8, 36.0],
        [20.2, 30.5], [21.5, 28.0],
      ],
    },

    // 6. Front doors (FR + mirrored FL): hinge shut line x ~ 128.7, door-to-door shut line x ~ 87.
    {
      name: 'front-doors',
      plane: 'XY',
      bounds: [85.5, 130.0, 13.5, 46.5, 64.0, 90.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_FR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.DOOR_FL,
      poly: [
        [87.0, 14.0], [128.0, 14.0], [128.7, 28.0], [129.0, 45.2], [116.0, 45.6], [86.2, 46.0],
      ],
    },

    // 7. Rear doors (RR + mirrored RL), from the B-pillar shut line back around the rear arch to the C-pillar.
    {
      name: 'rear-doors',
      plane: 'XY',
      bounds: [42.5, 88.0, 13.5, 48.5, 64.0, 90.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_RR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.DOOR_RL,
      poly: [
        [55.8, 14.0], [87.0, 14.0], [86.2, 46.0], [44.0, 47.4], [43.7, 34.0], [47.0, 30.5],
        [51.5, 27.0], [54.8, 21.5],
      ],
    },

    // 8. Fixed glass, front headlamps, and rear LCI taillights (already smooth-SDF sliced; tag without re-slicing).
    {
      name: 'glass-fixed',
      plane: 'XY',
      bounds: [0.0, 190.0, 0.0, 72.0, 0.0, 90.0],
      labelMask: 1 << 1, // GLASS
      targetType: 'part',
      target: HERO_PART_ID.GLASS_FIXED,
      noSlice: true,
      poly: [[0, 0], [190, 0], [190, 72], [0, 72]],
    },
    {
      name: 'lamps-front',
      plane: 'XY',
      bounds: [94.0, 190.0, 0.0, 72.0, 0.0, 90.0],
      labelMask: 1 << 4, // LAMP
      targetType: 'part',
      target: HERO_PART_ID.LAMPS_FRONT,
      noSlice: true,
      poly: [[94, 0], [190, 0], [190, 72], [94, 72]],
    },
    {
      name: 'lamps-rear',
      plane: 'XY',
      bounds: [0.0, 94.0, 0.0, 72.0, 0.0, 90.0],
      labelMask: 1 << 4, // LAMP
      targetType: 'part',
      target: HERO_PART_ID.LAMPS_REAR,
      noSlice: true,
      poly: [[0, 0], [94, 0], [94, 72], [0, 72]],
    },
  ]),

  // Declarative parametric 3D twin-kidney grille specification (`engine/sf/hero-grille.mjs`), measured on the
  // source frame: front face x ~ 184.0 at the centre, receding 1.1 cells by |dz| = 16 and 1 cell over its height.
  // Tagged HERO_PART_ID.FRONT_BUMPER so the entire 3D grille detaches cleanly with the bumper.
  grille: GRILLE,
  exhaustTips: Object.freeze({ tips: [{ z: 22.5, y: 16.5, r: 2.95, rIn: 2.2 }], x: 1.85, depth: 1.6, mid: MID }),

  // Procedural 3D engine bay parameters (`HERO_PART_ID.ENGINE_BAY = 9`), tucked strictly beneath the hood
  // (cowl x ~ 137, nose x ~ 183.6) and between the front wheel inner faces (z 19.6 / 70.4).
  engineBay: Object.freeze({
    x0: 138.6,
    x1: 173.5,
    y0: 15.2,
    y1: 35.6,
    mid: MID,
    halfW: 23.6,
  }),

  // Wheel-house arch liners (wheels at z 14.2 / 75.4, 10.8 wide; tucked inside the fender arch lips).
  wheelArchLiners: Object.freeze({
    mid: MID,
    innerOffset: 21.0,
    outerOffset: 32.6,
    archPad: 0.95,
  }),

  // Measured real-GLB badge anchors and receiving-panel normals (fine cells of the `[188, 70, 90]` pose).
  badges: Object.freeze({
    front: Object.freeze({ centre: [182.2, 36.1, 45], normal: Object.freeze([0.38, 0.925, 0]) }),
    rear: Object.freeze({ centre: [5.6, 43.55, 45], normal: Object.freeze([-0.98, -0.2, 0]) }),
  }),

  // Localized normal-smoothing zones: the slim painted bar between the kidneys and the lower intake.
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
