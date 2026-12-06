// Declarative Richter K3 (BMW G01 LCI X3, #584) overrides layered atop the landmark-derived
// generic vehicle panel cutter (`hero-landmarks.mjs`). Base panel shut-line cuts, engine bay,
// and wheel-arch liners are synthesized automatically from detected landmarks; only K3-specific
// semantic refinements, parametric grille, exhaust tips, badges, and undertray clips live here.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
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
  // Its Tripo 3.0 source's doors and quarters wobble on black gloss in lumps 40-60 cm across, larger than the
  // patrol's, so its paint normals are faired over a wider reach (#584).
  paintFairing: Object.freeze({ radius: 20 }),
  // Its reference's black sill between the arches (richter-refs side-profile-studio, about 2.5 cells of near-black over the
  // shell's lowest side wall at y 9.5), which the source's texture paints in body colour (m10, sf/gates/parts.mjs).
  trimBands: Object.freeze([Object.freeze({ x: [58, 134], y: [0, 12] })]),
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  // Kept after the Wave 5A mirror-zebra gate (#584): off leaves QEM keeping source noise (choppy
  // bands everywhere), and half strength scored no better than this on door and hood transitions.
  fairing: Object.freeze({
    normalIters: 6,
    vertexIters: 8,
    creaseDeg: 18.0,
    maxDispCells: 0.38,
  }),
  reduceTarget: 42_000,

  // Undertray flap clip zones lifting hanging tabs flush to the belly. The front air-dam corners clip only below
  // y 7.8: lifting them from 9.3 erased the source's forward-facing lower lip under each bumper corner (it hangs to
  // y 6.6; diff-oracle front silhouette #1 and #2, 811 and 751 px), which the G01 M Sport has. The floor is fragile:
  // no clip, 7.0, 7.2, 7.5 and 8.3 each leave a triangle the bake's crash pose reverses at float16
  // (`quantizeHeroExterior` throws); 7.8 and 9.3 bake.
  undertrayClips: Object.freeze([
    [170.5, 177.0, 10.5, 25.0, 7.8, 1.6, 1.6, 2],
    [170.5, 177.0, 65.0, 79.5, 7.8, 1.6, 1.6, 2],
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
        // The lower outer corners follow the source's dark side walls down and out: the old inward slant left a
        // paint wedge on each wall that the mask tore into white shards (diff-oracle front albedo).
        [25.1, 23.05], [64.9, 23.05], [68.0, 20.1], [68.6, 19.1], [68.8, 17.0], [66.4, 13.6], [64.0, 11.0],
        [62.4, 10.5], [61.5, 8.5], [28.5, 8.5], [27.6, 10.5], [26.0, 11.0], [23.6, 13.6], [21.2, 17.0],
        [21.4, 19.1], [22.0, 20.1],
      ],
    },
    {
      name: 'front-air-curtains',
      plane: 'ZY',
      bounds: [170.0, 182.0, 13.0, 26.0, 69.0, 79.0],
      labelMask: (1 << 0) | (1 << 3),
      targetType: 'label',
      target: 2,
      mirrorZ: MID,
      mirrorTarget: 2,
      poly: [
        [78.0, 25.6], [74.4, 25.4], [73.9, 21.5], [73.25, 19.4], [70.0, 15.25], [69.4, 13.6],
        [75.0, 13.5], [77.6, 14.6], [78.1, 17.0],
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

// ── Modular GLB pack (Reset Wave 3, #584) ──
// Five reviewed image-to-3D GLBs live outside the repository. Each is used only when its file is on disk, so a
// fresh checkout or CI bakes the procedural cockpit, bay and rim. Placements are fine cells of the [188, 70, 90]
// rest grid (+x front, +y up, +z passenger). GLB axes were read from orthographic renders of each file:
// dash, wheel and seat stand on y = 0; the dash and wheel face +z, the seat faces +z, the engine's radiator is +z.
export const RICHTER_K3_MODULES_DIR = join(homedir(), '.village', 'engine', 'asset-bench', 'richter-k3-v2', 'modules', 'out')

const WHEEL_CENTRE = Object.freeze([118.32, 41.32, 33.32])
const WHEEL_TILT = 22
// Dash: 49.9 fine cells per GLB unit puts the GLB's instrument hood on the driver (z 33.32) and its display on
// the centreline (the hood-to-display spacing is 0.2345 GLB units). The hood sits low enough that the eye sees it
// through the wheel's upper opening. The cabin is shorter and narrower than the GLB's car, so the dash's front
// (past the display) folds into the 3 cells before the windscreen, its outer ends stretch to the door cards, and
// the console's foot reaches the floor.
const DASH_SCALE = 49.9
const DASH_HOOD_GLB = Object.freeze([-0.207, 0.288, -0.0067])
const DASH_HOOD = Object.freeze([125.0, 42.6, 33.32])
const DASH_DISPLAY_GLB = Object.freeze([0.0275, 0.333, 0.019])
/** A GLB point of the dash in fine cells (rotateY -90: GLB +z faces the driver, GLB +x is the passenger side). */
const dashAt = ([gx, gy, gz]) => [
  DASH_HOOD[0] - (gz - DASH_HOOD_GLB[2]) * DASH_SCALE,
  DASH_HOOD[1] + (gy - DASH_HOOD_GLB[1]) * DASH_SCALE,
  DASH_HOOD[2] + (gx - DASH_HOOD_GLB[0]) * DASH_SCALE,
]
const DASH_FLOOR = DASH_HOOD[1] - DASH_HOOD_GLB[1] * DASH_SCALE

/**
 * Live screens over the modular dash, in body cells (10 cm; fine / 4): the CarPlay display fills the GLB display's
 * glass (12.7 degree lean), the cluster fills the hood's recess, and the hub roundel sits on the wheel's airbag.
 * Each stands 0.3 fine cells proud of the surface it covers.
 */
function cockpitAnchors({ dash, wheel }) {
  const body = (p) => p.map((x) => +(x / 4).toFixed(4))
  const proud = (p, leanDeg, cells) => {
    const r = leanDeg * Math.PI / 180
    return [p[0] - Math.cos(r) * cells, p[1] + Math.sin(r) * cells, p[2]]
  }
  const out = {}
  if (dash) {
    out.screen = { center: body(proud(dashAt(DASH_DISPLAY_GLB), 12.7, 0.3)), halfW: +(0.0935 * DASH_SCALE / 4).toFixed(4), halfH: +(0.028 * DASH_SCALE / 4).toFixed(4), leanDeg: 12.7 }
    out.cluster = { center: body(proud([DASH_HOOD[0], DASH_HOOD[1] + 0.2, DASH_HOOD[2]], 2, 0.3)), halfW: +(0.07 * DASH_SCALE / 4).toFixed(4), halfH: +(0.024 * DASH_SCALE / 4).toFixed(4), leanDeg: 2 }
  }
  if (wheel) out.hub = { center: body(proud(WHEEL_CENTRE, WHEEL_TILT, 1.55)), halfW: 0.2, halfH: 0.2, leanDeg: WHEEL_TILT }
  else if (dash) out.hub = null
  return out
}

/**
 * The Richter K3's modular sub-meshes, rim and live-screen anchors for the GLBs present in `dir`, or null when
 * none is. `subs` are `bakeHeroSubMesh(file, opts)` calls; `rim` a `bakeHeroRimCenter(file, opts)` call.
 */
export function richterK3Modules(dir = RICHTER_K3_MODULES_DIR) {
  const file = (name) => {
    const path = join(dir, `${name}.glb`)
    return existsSync(path) ? path : null
  }
  const dash = file('cockpit-dash'), wheel = file('steering-wheel'), seat = file('sport-seat'), engine = file('engine-i6'), rim = file('rim-699m')
  const subs = []
  if (dash) {
    subs.push({ file: dash, opts: {
      slot: 'cockpit', id: 'cockpit-dash', part: HERO_PART_ID.COCKPIT, visibility: 'cabin', targetTris: 16_000, rotateY: -90,
      anchor: { from: [...DASH_HOOD_GLB], to: [...DASH_HOOD] }, scale: DASH_SCALE,
      warp: [
        { axis: 'x', points: [[125.6, 125.6], [141, 127.5]] },
        { axis: 'z', points: [[22.6, 15.5], [28, 28], [62, 62], [67.6, 73.5]] },
        { axis: 'y', points: [[DASH_FLOOR, 16.5], [DASH_FLOOR + 5, DASH_FLOOR + 5]], where: { axis: 'z', from: 39.5, to: 50.5, fade: 1 } },
      ],
    } })
  }
  if (wheel) {
    // The GLB's rim already leans 14.7 degrees (top toward -z, its column side); 7.3 more makes cabin.mjs's 22.
    subs.push({ file: wheel, opts: {
      slot: 'cockpit', id: 'steering-wheel', part: HERO_PART_ID.COCKPIT, visibility: 'cabin', targetTris: 12_000, rotateY: -90, rotateZ: WHEEL_TILT - 14.7,
      anchor: { from: [0, 0.505, 0.038], to: [...WHEEL_CENTRE] }, scale: 14.2,
    } })
  }
  if (seat) {
    // Seat back's front at 0.7 GLB units up stands where cabin.mjs put it; narrower than the GLB (the K3's seats
    // are 24 cells apart), and its rails reach the floor.
    const opts = {
      slot: 'cockpit', part: HERO_PART_ID.COCKPIT, visibility: 'cabin', targetTris: 7_500, rotateY: 90,
      anchor: { from: [-0.043, 0.7, -0.22], to: [93.2, 44.6, 32.92] }, scale: [38, 38, 24],
      warp: [{ axis: 'y', points: [[18, 16.2], [20, 20]] }],
    }
    subs.push({ file: seat, opts: { ...opts, id: 'seat-fl' } }, { file: seat, opts: { ...opts, id: 'seat-fr', mirrorZ: MID } })
  }
  if (engine) {
    subs.push({ file: engine, opts: {
      slot: 'engineBay', id: 'engine-i6', part: HERO_PART_ID.ENGINE_BAY, visibility: 'engineBay', targetTris: 12_000, rotateY: 90,
      box: [136.5, 180.5, 15.5, 38.5, 21.5, 68.5],
    } })
  }
  if (!subs.length && !rim) return null
  return {
    subs,
    ...(rim ? { rim: { file: rim, opts: { targetTris: 3_200, rimRadius: 0.705, faceZ0: -0.22, faceZ1: 0.45 } } } : {}),
    ...(dash || wheel ? { cockpit: cockpitAnchors({ dash, wheel }) } : {}),
  }
}
