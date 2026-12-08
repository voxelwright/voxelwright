// Car #4, the Marconi Polygon (`polygon`, #584; working name): a fictional angular electric pickup, four doors, a
// bare stainless body of flat panels, a full-width light bar over a flat nose, a covered bed and a full-width tail
// lamp bar. Declarative overrides on the landmark-derived generic cutter (`hero-landmarks.mjs`); rest grid
// [228, 75, 96], +x front, +y up, mid z 48. No maker marks: the source's glass and nose marks are masked over.
import { HERO_PART_ID } from '../../page/hero-limits.mjs'
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 48
const DEPTH = 96
const BODY_PANELS = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 6)

/**
 * The source's own shut lines in fine cells (y up; z for the lid), traced off its pale steel with
 * `node engine/sf/hero-shut-lines.mjs ~/.cache/vw-masks/polygon/stage/<view>-colour.png --seam <box>`: door lines
 * `left 305,345,95,235` (rear door's rear), `475,505,95,235` (between the doors), `640,665,95,235` (front door's
 * front); the lid's side `top 780,890,45,110 --axis horizontal --top` round the corner to the nose at x 223.5 (read
 * off a gridded top view). The doors stop at the paint/rocker edge, y 17.5; the bumper seam is the steel/black edge.
 */
export const POLYGON_SHUT_LINES = Object.freeze({
  door: Object.freeze({
    rear: [[122.25, 44], [123.75, 17.5]],
    bottom: [[124.5, 17.5], [161.5, 17.75]],
    front: [[161.75, 48.75], [163, 46], [162.5, 20]],
  }),
  frontBumperTop: [[213, 27.5], [224, 27.5]],
  // The frunk lid is the whole top of the nose, from the windscreen's foot round the corners to the light bar.
  frontLid: Object.freeze({
    side: [[197, 12.5], [210, 11.25], [217.5, 18.75], [222, 32.5]],
    nose: [[223.5, 40], [223.5, 47.5]],
    floorY: 40.5,
  }),
})

/** The rear door: from the C line (x 80-83) to the B line (x 122-124), the rocker edge to the beltline. */
const REAR_DOOR = [[83, 17.5], [123.75, 17.5], [122.25, 44], [121.9, 50.5], [79.2, 50.5], [80.25, 42.5], [82.75, 23.75]]

export const POLYGON_OVERRIDES = Object.freeze({
  id: 'polygon',
  mid: MID,
  doors: 4,
  shutLines: POLYGON_SHUT_LINES,
  // Black rocker skirt between the arches up to just above the rocker bevel's off-surface band (y ~17.5-18.5).
  trimBands: Object.freeze([Object.freeze({ x: [64, 169], y: [0, 18.6] })]),
  // Dark front bumper corner wheel-arch spat below the full-width lightbar.
  trimBoxes: Object.freeze([Object.freeze({ x: [204, 211], y: [20, 26], z: [8, 12] })]),
  // Smooth diagonal QEM facets across the horizontal lower grille slats so floor reflections do not fire trim-specks.
  normalSmoothZones: Object.freeze([
    Object.freeze({
      bounds: [219, 229, 8, 21, 16, 80],
      layer: 2,
      passes: 10,
      targetBlend: 0.45,
      targetNormal: [0.99, 0.14, 0],
    }),
  ]),
  replaceCuts: Object.freeze({
    'rear-doors': {
      name: 'rear-doors',
      plane: 'XY',
      bounds: [77.7, 125.25, 17.0, 51.0, 68.26, DEPTH],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_RR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.DOOR_RL,
      poly: REAR_DOOR,
    },
  }),
  badges: false,
  // The patrol's paint fairing (`PAINT_FAIRING` defaults): the Tripo sources' few-degree waves on broad paint.
  paintFairing: true,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  // The longest hero yet (224 cells, the coupes 178-191): more triangles than their 42K for the same edge length.
  reduceTarget: 48_000,
})

/** The Marconi Polygon's cut specification from its detected landmarks. */
export function buildPolygonCuts(landmarks) {
  return deriveGenericVehicleCuts(landmarks, POLYGON_OVERRIDES)
}
