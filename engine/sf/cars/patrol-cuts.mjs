// Car #2, the Caliber Interceptor (`patrol`, #584): a two-door V8 muscle coupe, by default in Bay Highway Patrol
// black-and-white. Declarative overrides on the landmark-derived generic cutter (`hero-landmarks.mjs`): its panel
// lines (traced from the source's own shut lines in the reviewed 5-view rasters at 4 px a fine cell, rest grid
// [195, 58, 80], +x front, +y up, mid z 40), quad exhaust tips, the honeycomb grille's intake box, the patrol
// equipment (light bar, whips, grille and rocker strobes) and the two-tone livery. No grille geometry: the source's
// upper and lower grille are trim the shader draws as honeycomb (`GRILLE_INTAKE`, livery style 1).
import { HERO_PART_ID } from '../../page/hero-limits.mjs'
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 40

const ALL_EXTERIOR = (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 6)
const BODY_PANELS = (1 << 0) | (1 << 2) | (1 << 3) | (1 << 6)
const PAINT_BADGE = (1 << 0) | (1 << 6)
const SIDE_Z0 = 56.9

/** Front door (right side, mirrored): B-pillar edge sweeping down into the rocker, hinge edge behind the arch. */
const DOOR = [
  [82.5, 9.0], [125.0, 9.0], [126.25, 16.75], [127.5, 23.0], [128.0, 30.5], [126.5, 39.6],
  [71.5, 39.9], [70.0, 30.0], [70.0, 16.75], [72.5, 13.0], [77.5, 10.5],
]

export const PATROL_OVERRIDES = Object.freeze({
  id: 'patrol',
  mid: MID,
  doors: 2,
  badges: false,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  reduceTarget: 42_000,
  intake: Object.freeze({ minX: 173.5, maxY: 28.6 }),
  // A coupe's four panes (windscreen, backlight, two door glasses); its roof is under the Richter's D-pillar baffles,
  // and its door-card seals drop below the 39-cell beltline so they never show through the door glass.
  cabin: Object.freeze({ panes: 4, dPillarBaffles: false, doorSealTop: 38.0 }),
  replaceCuts: Object.freeze({
    'front-bumper': {
      name: 'front-bumper',
      plane: 'XY',
      bounds: [160.0, 197.0, 0.0, 36.0, 0.0, 80.0],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.FRONT_BUMPER,
      // The seam leaves the arch lip squarely at y 17 and runs back through the wheel opening: following the arch's
      // front wall (x about 169) down to the sill sliced it into slivers float16 cannot hold.
      poly: [
        [160.0, 0.0], [197.0, 0.0], [197.0, 31.0], [187.5, 31.1], [176.0, 33.2], [165.6, 34.9],
        [172.5, 22.4], [171.5, 17.0], [160.0, 17.0],
      ],
    },
    'rear-bumper': {
      name: 'rear-bumper',
      plane: 'XY',
      bounds: [0.0, 32.0, 0.0, 32.0, 0.0, 80.0],
      labelMask: ALL_EXTERIOR,
      targetType: 'part',
      target: HERO_PART_ID.REAR_BUMPER,
      poly: [[0.0, 0.0], [31.0, 0.0], [31.0, 8.0], [30.0, 16.0], [28.1, 24.6], [15.9, 31.4], [0.0, 31.4]],
    },
    'front-fenders': {
      name: 'front-fenders',
      plane: 'XY',
      bounds: [123.0, 174.0, 5.5, 40.5, SIDE_Z0, 80.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.FENDER_FR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.FENDER_FL,
      poly: [
        [124.5, 6.0], [126.25, 16.75], [127.5, 23.0], [128.0, 30.5], [126.5, 39.3], [134.4, 37.8],
        [150.0, 36.3], [165.6, 34.9], [172.5, 22.4], [171.5, 17.0], [160.0, 17.0], [160.0, 6.0],
      ],
    },
    // The clamshell hood: straight sides from the cowl to x 162, then round the nose to x 184.7 on the centreline.
    hood: {
      name: 'hood',
      plane: 'XZ',
      bounds: [134.0, 186.0, 29.5, 45.0, 7.5, 72.5],
      labelMask: PAINT_BADGE,
      targetType: 'part',
      target: HERO_PART_ID.HOOD,
      poly: [
        [135.0, 9.1], [162.0, 8.4], [170.0, 10.0], [173.75, 13.1], [179.4, 18.75], [183.1, 28.1], [184.7, 37.5],
        [184.7, 42.5], [183.1, 51.9], [179.4, 61.25], [173.75, 66.9], [170.0, 70.0], [162.0, 71.6], [135.0, 70.9],
      ],
    },
    // The decklid from the backlight's foot back over the spoiler and down the tail to the lamps' tops.
    tailgate: {
      name: 'tailgate',
      plane: 'XZ',
      bounds: [0.0, 27.5, 37.0, 48.0, 14.0, 66.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.TAILGATE,
      poly: [[2.0, 17.0], [17.8, 17.5], [23.75, 15.0], [26.25, 18.75], [26.25, 61.25], [23.75, 65.0], [17.8, 62.5], [2.0, 63.0]],
    },
    'front-doors': {
      name: 'front-doors',
      plane: 'XY',
      bounds: [69.0, 129.0, 7.0, 41.0, SIDE_Z0, 80.0],
      labelMask: BODY_PANELS,
      targetType: 'part',
      target: HERO_PART_ID.DOOR_FR,
      mirrorZ: MID,
      mirrorTarget: HERO_PART_ID.DOOR_FL,
      poly: DOOR,
    },
  }),
  // Paired dark-chrome tips, two each side of the diffuser (the reviewed mask darkens the source's own rings).
  exhaustTips: Object.freeze({ tips: [{ z: 16.9, y: 9.9, r: 2.05, rIn: 1.45 }, { z: 21.0, y: 9.9, r: 2.05, rIn: 1.45 }], x: 8.8, depth: 1.6, mid: MID, finish: 'dark' }),
  // Bay Highway Patrol equipment on the patrol livery: a slim red/amber/blue light bar over the B-pillar line, two
  // whips behind it, red/blue LED pods in the upper grille and on each rocker.
  equipment: Object.freeze({
    part: HERO_PART_ID.BOLT_ANTENNA,
    mid: MID,
    lightbar: Object.freeze({ x: [85.5, 92.5], y: 53.1, z: [19.0, 61.0], base: 0.9, height: 2.7, segments: Object.freeze(['red', 'red', 'red', 'amber', 'amber', 'blue', 'blue', 'blue']) }),
    antennas: Object.freeze([
      Object.freeze({ at: [79.0, 53.1, 35.0], height: 22.0, r: 0.28 }),
      Object.freeze({ at: [79.0, 53.1, 45.0], height: 22.0, r: 0.28 }),
    ]),
    strobes: Object.freeze([
      Object.freeze({ x: [186.6, 187.9], y: [24.9, 26.1], z: [29.0, 32.5], colour: 'red', face: '+x', mirror: true, mirrorColour: 'blue' }),
      Object.freeze({ x: [115.0, 118.5], y: [7.9, 8.9], z: [74.4, 75.4], colour: 'red', face: '+z', mirror: true, mirrorColour: 'red' }),
      Object.freeze({ x: [84.0, 87.5], y: [7.9, 8.9], z: [74.4, 75.4], colour: 'blue', face: '+z', mirror: true, mirrorColour: 'blue' }),
    ]),
  }),
  // The panda livery: black paint, white doors (their own parts on LOD0, the `doors` box on the one-part LOD1) and a
  // white roof panel between the windscreen header and the backlight. Boxes are [x0, x1, y0, y1] in fine cells.
  livery: Object.freeze({
    variant: 'patrol',
    primary: Object.freeze([0.014, 0.015, 0.018]),
    secondaryParts: Object.freeze([HERO_PART_ID.DOOR_FL, HERO_PART_ID.DOOR_FR]),
    roof: Object.freeze([53, 104, 49, 58]),
    doors: Object.freeze([71, 127, 8, 40]),
    grille: 'honeycomb',
    blankPlates: true,
  }),
})

const PATROL_DEFAULT_LANDMARKS = Object.freeze({
  size: Object.freeze([195, 58, 80]),
  midZ: MID,
  rearAxleX: 44.37,
  frontAxleX: 153.64,
  windshieldFootX: 134.75,
  beltlineY: 39,
  roofY: 53.5,
  sillY: 5.5,
  rearX: 2,
  frontX: 192.75,
  wheelRadius: 13.5,
  wheelInnerOffset: 26.25,
  wheelOuterOffset: 37.56,
})

/** The Caliber Interceptor's cut specification from its detected landmarks. */
export function buildPatrolCuts(landmarks = PATROL_DEFAULT_LANDMARKS) {
  return deriveGenericVehicleCuts(landmarks, PATROL_OVERRIDES)
}
