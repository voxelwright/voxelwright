// Declarative curve-sliced multi-part cut specification for Richter K3 (BMW G01 LCI X3, #584).
// Consumed generically by `hero-bake.mjs` and Rust/Wasm `hero_preqem.rs` so Cars #2-#11 only
// author their own `*-cuts.mjs` specification with zero bespoke surface-fitter code.
import { HERO_PART_ID } from '../../page/hero-limits.mjs'

export const MID = 46

const ALL_EXTERIOR = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 6)
const BODY_PANELS = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 6)
const PAINT_BADGE = (1 << 0) | (1 << 6)

/**
 * Richter K3 cut spec in fine cells of the reviewed `[188, 70, 92]` pose
 * (`x` length rear->front, `y` height ground->roof, `z` width left->right, `MID = 46`).
 */
export const RICHTER_K3_CUTS = Object.freeze({
  id: 'suv',
  mid: MID,
  // Semantic island despeckling threshold (< 16 triangles merged into dominant neighbor).
  minIslandTris: 16,
  // Smooth-SDF semantic border Taubin passes (C1 contours eliminating raw triangle sawteeth).
  semanticPasses: 6,
  // Subtle physical panel gap recess along paint-to-paint partId boundaries (1.4 mm = 0.055 fine cells).
  panelRecessCells: 0.055,
  // Feature-preserving bilateral normal fairing: keeps > 18 deg creases crisp, hard-clamped <= 0.38 <= 0.45 cells.
  fairing: Object.freeze({
    normalIters: 6,
    vertexIters: 8,
    creaseDeg: 18.0,
    maxDispCells: 0.38,
  }),
  // Target exterior triangle budget before cabin, liners, grille, and engine bay are appended.
  reduceTarget: 21_100,

  // Undertray flap clip zones: [x0, x1, z0, z1, yFloor, featherX, featherZ, labelOverride (2 = TRIM_MATTE)].
  // Cleanly lifts the front tire air-dam tear (y=6.7..9.8) and behind-wheel mudflap (y=7.9..9.4) flush to belly.
  undertrayClips: Object.freeze([
    [164.0, 175.5, 66.0, 79.0, 9.8, 2.0, 2.0, 2],
    [164.0, 175.5, 13.0, 26.0, 9.8, 2.0, 2.0, 2],
    [128.0, 137.0, 66.0, 79.0, 9.4, 2.0, 2.0, 2],
    [128.0, 137.0, 13.0, 26.0, 9.4, 2.0, 2.0, 2],
  ]),

  // Declarative 2D-polygon + 3D-slab semantic refinements and panel shut-line cuts.
  // Executed in order inside Rust/Wasm `hero_slice_cuts`:
  //   plane: 'XY' (0), 'XZ' (1), 'ZY' (2)
  //   bounds: [x0, x1, y0, y1, z0, z1]
  //   targetType: 'part' (0) | 'label' (1)
  cuts: Object.freeze([
    // --- Semantic border refinements ---
    // Crisp symmetric rear license plate rectangle (eliminates top-left paint bite on 8VXL415).
    {
      name: 'rear-plate-rect',
      plane: 'ZY',
      bounds: [4.0, 8.5, 32.8, 38.2, 36.8, 55.2],
      labelMask: PAINT_BADGE,
      targetType: 'label',
      target: 6, // BADGE_PLATE
      poly: [
        [37.4, 33.4], [54.6, 33.4], [54.6, 37.45], [37.4, 37.45],
      ],
    },
    // Razor-straight rear window lower border & wiper pivot (eliminates white spike & under-wiper wedge).
    {
      name: 'rear-wiper-edge',
      plane: 'ZY',
      bounds: [4.0, 13.0, 45.8, 50.8, 25.5, 66.5],
      labelMask: 1 << 0, // BODY_PAINT only
      targetType: 'label',
      target: 2, // TRIM_MATTE
      poly: [
        [26.5, 45.95], [65.5, 45.95], [65.5, 50.5], [26.5, 50.5],
      ],
    },
    // Clean symmetric rear diffuser top contour (eliminates left/right corner notch).
    {
      name: 'rear-diffuser-below',
      plane: 'XY',
      bounds: [0.0, 26.5, 10.0, 25.5, 58.0, 92.0],
      labelMask: 1 << 0, // BODY_PAINT -> TRIM_MATTE below smooth diffuser line
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [0.0, 10.0], [26.0, 10.0], [26.0, 19.3], [22.0, 19.6],
        [18.0, 20.1], [14.0, 20.8], [10.0, 21.8], [6.0, 23.2], [0.0, 24.4],
      ],
    },
    {
      name: 'rear-diffuser-above',
      plane: 'XY',
      bounds: [6.0, 26.0, 18.0, 26.0, 62.0, 92.0],
      labelMask: 1 << 2, // stray TRIM_MATTE above diffuser line -> BODY_PAINT
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [6.0, 23.2], [10.0, 21.8], [14.0, 20.8], [18.0, 20.1],
        [22.0, 19.6], [26.0, 19.3], [26.0, 25.5], [6.0, 25.5],
      ],
    },
    // Clean upper windshield header outer corners (eliminates dark trim flecks on roof header).
    {
      name: 'windshield-header-corners',
      plane: 'XY',
      bounds: [106.5, 114.5, 58.6, 62.5, 64.0, 72.5],
      labelMask: 1 << 2, // TRIM_MATTE -> BODY_PAINT
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [106.5, 58.65], [114.2, 58.65], [114.2, 62.2], [106.5, 62.2],
      ],
    },
    // Smooth side daylight opening upper trim arch (eliminates white paint flecks along upper window surround).
    {
      name: 'side-dlo-upper-arch',
      plane: 'XY',
      bounds: [38.5, 110.5, 53.5, 61.0, 68.0, 82.0],
      labelMask: 1 << 0, // BODY_PAINT only (never touches GLASS)
      targetType: 'label',
      target: 2, // TRIM_MATTE
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [39.5, 53.5], [109.5, 53.5], [109.5, 55.1], [106.0, 56.6],
        [100.0, 58.3], [92.0, 59.7], [82.0, 60.2], [70.0, 60.2],
        [60.0, 59.8], [52.0, 59.1], [44.0, 57.6], [39.5, 56.2],
      ],
    },
    // Clean old AI-GLB twin-kidney cavity: clear asymmetric chrome slat stripes & stray paint behind the 3D grille.
    {
      name: 'front-grille-cavity-clean',
      plane: 'ZY',
      bounds: [179.0, 187.5, 26.2, 36.8, 30.8, 61.2],
      labelMask: (1 << 0) | (1 << 3), // BODY_PAINT & CHROME_METAL -> TRIM_MATTE
      targetType: 'label',
      target: 2,
      poly: [
        [31.4, 26.6], [60.6, 26.6], [60.8, 34.4], [58.0, 36.2],
        [46.0, 35.6], [34.0, 36.2], [31.2, 34.4],
      ],
    },
    // Clean symmetric painted bumper crossbar between twin kidneys and lower center intake.
    {
      name: 'front-lower-bar-clean',
      plane: 'ZY',
      bounds: [179.0, 187.5, 20.6, 26.5, 27.5, 64.5],
      labelMask: (1 << 2) | (1 << 3), // stray TRIM_MATTE / CHROME_METAL flecks -> BODY_PAINT
      targetType: 'label',
      target: 0,
      poly: [
        [28.0, 20.8], [64.0, 20.8], [62.5, 26.3], [29.5, 26.3],
      ],
    },
    // Clean symmetric lower M-Sport center intake contour (eliminates jagged top/bottom edges).
    {
      name: 'front-lower-center-intake',
      plane: 'ZY',
      bounds: [178.0, 187.5, 14.8, 21.0, 26.0, 66.0],
      labelMask: (1 << 0) | (1 << 3), // stray PAINT/CHROME -> TRIM_MATTE
      targetType: 'label',
      target: 2,
      poly: [
        [27.2, 15.2], [64.8, 15.2], [63.8, 20.75], [28.2, 20.75],
      ],
    },
    // Clean symmetric M-Sport corner air-curtain intakes (eliminates white corner bites & jagged lips).
    {
      name: 'front-corner-intakes',
      plane: 'ZY',
      bounds: [166.0, 187.0, 13.0, 27.0, 63.5, 80.5],
      labelMask: (1 << 0) | (1 << 3), // stray white corner bites -> TRIM_MATTE
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [64.8, 14.4], [76.8, 14.4], [78.6, 20.5], [77.6, 25.8],
        [69.4, 25.8], [65.4, 21.6], [64.2, 16.2],
      ],
    },
    // Symmetric brushed lower chin splitter strip across MID = 46.
    {
      name: 'front-chin-skid-sym',
      plane: 'ZY',
      bounds: [177.0, 187.5, 11.4, 15.4, 29.0, 63.0],
      labelMask: (1 << 0) | (1 << 2), // unify asymmetric center skid bar -> CHROME_METAL
      targetType: 'label',
      target: 3,
      poly: [
        [31.0, 12.2], [61.0, 12.2], [62.2, 14.9], [29.8, 14.9],
      ],
    },
    // Symmetric G01 LCI front headlight lower & upper bezel contours (eliminates L/R mask sag).
    {
      name: 'front-headlight-lower-clean',
      plane: 'ZY',
      bounds: [160.0, 185.0, 29.5, 34.5, 61.5, 81.5],
      labelMask: 1 << 4, // LAMP spill below lower eyelid -> BODY_PAINT
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [62.0, 29.5], [81.0, 29.5], [81.0, 34.2], [79.0, 32.3],
        [77.0, 31.1], [74.0, 30.85], [71.5, 31.2], [69.0, 31.7],
        [66.5, 32.1], [64.0, 32.4], [62.0, 32.6],
      ],
    },
    {
      name: 'front-headlight-upper-clean',
      plane: 'ZY',
      bounds: [160.0, 185.0, 35.0, 39.5, 61.5, 81.5],
      labelMask: 1 << 4, // LAMP spill above upper eyelid -> BODY_PAINT
      targetType: 'label',
      target: 0,
      mirrorZ: MID,
      mirrorTarget: 0,
      poly: [
        [62.0, 35.8], [64.0, 36.0], [66.0, 36.3], [68.0, 36.7],
        [70.0, 37.1], [72.0, 37.6], [74.0, 38.0], [76.5, 38.3],
        [78.5, 37.7], [80.5, 36.8], [80.5, 39.5], [62.0, 39.5],
      ],
    },
    // Symmetric rear lower diffuser brushed-aluminum skid trim across MID = 46.
    {
      name: 'rear-diffuser-skid-sym',
      plane: 'ZY',
      bounds: [0.0, 10.5, 14.3, 19.6, 29.0, 63.0],
      labelMask: 1 << 2, // patchy TRIM_MATTE holes in skid trim -> CHROME_METAL
      targetType: 'label',
      target: 3,
      poly: [
        [30.5, 14.7], [61.5, 14.7], [60.2, 19.1], [31.8, 19.1],
      ],
    },

    // --- Exterior vehicle panel shut-line cuts (partId) ---
    // 1. Front bumper fascia, kidneys, lower intakes, and front chin.
    {
      name: 'front-bumper',
      plane: 'XY',
      bounds: [163.5, 190.0, 0.0, 38.5, 0.0, 92.0],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.FRONT_BUMPER,
      poly: [
        [164.5, 0.0], [190.0, 0.0], [190.0, 37.2], [181.2, 36.6],
        [174.0, 34.4], [166.5, 32.5], [164.5, 22.0],
      ],
    },

    // 2. Rear bumper fascia, tall M-Sport diffuser, exhaust surrounds, and rear reflectors.
    {
      name: 'rear-bumper',
      plane: 'XY',
      bounds: [0.0, 29.0, 0.0, 28.0, 0.0, 92.0],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.REAR_BUMPER,
      poly: [
        [0.0, 0.0], [28.6, 0.0], [28.6, 21.8], [24.0, 25.8], [14.0, 26.8], [0.0, 26.8],
      ],
    },

    // 3. Front fenders (FR + mirrored FL), bounded by front bumper seam and reviewed door hinge seam (x ~ 127.8).
    {
      name: 'front-fenders',
      plane: 'XY',
      bounds: [126.5, 173.0, 12.0, 46.5, 65.0, 92.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.FENDER_FR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.FENDER_FL,
      poly: [
        [127.2, 13.8], [165.0, 13.8], [166.5, 32.5], [172.0, 36.0],
        [160.0, 41.8], [134.0, 45.8], [128.2, 44.6], [128.2, 28.0],
      ],
    },

    // 4. Hood clamshell (centered XZ contour above kidneys/headlamps, including front roundel).
    {
      name: 'hood',
      plane: 'XZ',
      bounds: [132.5, 185.5, 36.4, 52.0, 16.0, 76.0],
      labelMask: PAINT_BADGE,
      targetType: 'part',
      target: HERO_PART_ID.HOOD,
      poly: [
        [133.5, 19.2], [146.0, 18.0], [160.0, 19.0], [171.5, 22.0],
        [179.0, 28.2], [184.6, 34.0], [184.6, 58.0], [179.0, 63.8],
        [171.5, 70.0], [160.0, 73.0], [146.0, 74.0], [133.5, 72.8],
      ],
    },

    // 5. Tailgate / rear hatch (centered ZY contour from bumper top over plate cove, roundel, and spoiler).
    {
      name: 'tailgate',
      plane: 'ZY',
      bounds: [0.0, 24.0, 26.8, 65.0, 18.0, 74.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.TAILGATE,
      poly: [
        [24.5, 26.8], [67.5, 26.8], [71.2, 32.0], [71.8, 44.5],
        [69.8, 56.0], [66.8, 64.2], [25.2, 64.2], [22.2, 56.0],
        [20.2, 44.5], [20.8, 32.0],
      ],
    },

    // 6. Front doors (FR + mirrored FL), aligned to the reviewed x ~ 127.8 front hinge shut line and B-pillar x ~ 85.8.
    {
      name: 'front-doors',
      plane: 'XY',
      bounds: [84.5, 129.0, 13.8, 46.5, 65.0, 92.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_FR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.DOOR_FL,
      poly: [
        [85.6, 14.2], [127.2, 14.2], [128.2, 28.0], [128.2, 44.6],
        [116.0, 45.4], [86.0, 45.8],
      ],
    },

    // 7. Rear doors (RR + mirrored RL), from B-pillar back to rear wheel-arch wrap and C-pillar.
    {
      name: 'rear-doors',
      plane: 'XY',
      bounds: [43.0, 86.5, 13.8, 48.0, 65.0, 92.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_RR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.DOOR_RL,
      poly: [
        [56.5, 14.2], [85.6, 14.2], [86.0, 45.8], [44.2, 47.2],
        [45.2, 35.0], [51.5, 28.5], [55.5, 22.0],
      ],
    },

    // 8. Fixed glass, front headlamps, and rear LCI taillights (already smooth-SDF sliced; tag without re-slicing).
    {
      name: 'glass-fixed',
      plane: 'XY',
      bounds: [0.0, 190.0, 0.0, 72.0, 0.0, 92.0],
      labelMask: 1 << 1, // GLASS
      targetType: 'part',
      target: HERO_PART_ID.GLASS_FIXED,
      noSlice: true,
      poly: [[0, 0], [190, 0], [190, 72], [0, 72]],
    },
    {
      name: 'lamps-front',
      plane: 'XY',
      bounds: [94.0, 190.0, 0.0, 72.0, 0.0, 92.0],
      labelMask: 1 << 4, // LAMP
      targetType: 'part',
      target: HERO_PART_ID.LAMPS_FRONT,
      noSlice: true,
      poly: [[94, 0], [190, 0], [190, 72], [94, 72]],
    },
    {
      name: 'lamps-rear',
      plane: 'XY',
      bounds: [0.0, 94.0, 0.0, 72.0, 0.0, 92.0],
      labelMask: 1 << 4, // LAMP
      targetType: 'part',
      target: HERO_PART_ID.LAMPS_REAR,
      noSlice: true,
      poly: [[0, 0], [94, 0], [94, 72], [0, 72]],
    },
  ]),

  // Declarative parametric 3D twin-kidney grille specification (`engine/sf/hero-grille.mjs`).
  // Tagged HERO_PART_ID.FRONT_BUMPER so the entire 3D grille detaches cleanly with the bumper.
  grille: Object.freeze({
    style: 'twin-kidney',
    mid: MID,
    x0: 185.20,
    yRef: 31.2,
    rake: -0.085,
    zCurve: 0.0082,
    yBot: 26.6,
    yTop: 36.1,
    innerZ: 1.35,
    outerZ: 14.35,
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
  }),

  // Procedural 3D engine bay parameters (`HERO_PART_ID.ENGINE_BAY = 9`), tucked strictly
  // beneath the sculpted hood and behind the headlamp housings.
  engineBay: Object.freeze({
    x0: 138.6,
    x1: 173.5,
    y0: 15.5,
    y1: 35.8,
    mid: MID,
    halfW: 24.0,
  }),

  // Wheel-house arch liner parameters (tucked strictly inside the fender arch lips).
  wheelArchLiners: Object.freeze({
    mid: MID,
    innerOffset: 21.5,
    outerOffset: 31.8,
    archPad: 0.95,
  }),

  // Verified real-GLB badge anchors (fine cells of `[188, 70, 92]` pose).
  badges: Object.freeze({
    front: Object.freeze({ centre: [182.25, 38.4, 46] }),
    rear: Object.freeze({ centre: [3.64, 43.06, 46] }),
  }),

  // Localized normal-smoothing zones for gently fairing broad painted fascia bars
  // without softening nearby chrome or matte intake creases.
  normalSmoothZones: Object.freeze([
    Object.freeze({
      bounds: [181.5, 187.5, 14.8, 23.4, 32.0, 60.0],
      layer: 0,
      passes: 14,
      targetBlend: 0.45,
      targetNormal: [0.992, 0.055, 0.0],
      targetZSlope: 0.011,
      midZ: MID,
    }),
  ]),
})
