// Kensho Rove (`rove`, #584; working name): a fictional compact five-door SUV, four side doors and a tailgate, black
// wheel-arch cladding and a contrasting black roof. Declarative overrides on the landmark-derived generic cutter
// (`hero-landmarks.mjs`); rest grid [188, 72, 88], +x front, +y up, mid z 44. No maker marks.
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 44

/**
 * The source's own door shut lines in fine cells (y up), traced off its pale paint with
 * `node engine/sf/hero-shut-lines.mjs ~/.cache/vw-masks/rove/stage/left-colour.png --seam <box>`: B-pillar
 * `335,360,100,216`, hinge `500,525,103,218`, C-pillar `178,200,95,158`. Below the C-pillar line the rear door's
 * edge follows the rear arch cladding's top, and both doors end on the rocker cladding's top edge (y 18.6), read off
 * a 3x grid of the raster.
 */
const B_PILLAR = [[85.5, 46], [87.5, 30.75], [87.75, 18.75]]
export const ROVE_SHUT_LINES = Object.freeze({
  door: Object.freeze({
    rear: B_PILLAR,
    bottom: [[90, 18.6], [125, 18.2]],
    front: [[128.75, 45.75], [129.25, 32.5], [127.5, 17.5]],
  }),
  rearDoor: Object.freeze({
    rear: [[46.25, 48.25], [45.5, 45.5], [45.5, 42.5], [47.25, 35.25], [48, 24.5], [54.25, 22.75], [58.25, 18.75]],
    bottom: [[62, 18.6], [84, 18.6]],
    front: B_PILLAR,
  }),
})

export const ROVE_OVERRIDES = Object.freeze({
  id: 'rove',
  mid: MID,
  // Four side doors and a tailgate; a front-engine hybrid.
  doors: 4,
  engine: 'front',
  shutLines: ROVE_SHUT_LINES,
  // Black rocker cladding between the arches up to the door bottoms at y 18.6, clearing flecks inside the cladding.
  trimBands: Object.freeze([Object.freeze({ x: [58, 132], y: [0, 18.5] })]),
  badges: false,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  reduceTarget: 42_000,
  // Recessed black valance above the silver skid plate and outer foglight bevels hidden under overhangs.
  trimBoxes: Object.freeze([
    Object.freeze({ x: [180, 187.5], y: [12.5, 18.5], z: [25, 44], maxLuma: 0.38 }),
    Object.freeze({ x: [180, 187.5], y: [23.8, 27.0], z: [22, 44], maxLuma: 0.38 }),
    Object.freeze({ x: [168, 174], y: [18, 26], z: [9, 14.5], maxLuma: 0.38 }),
    Object.freeze({ x: [171.5, 174.0], y: [14.6, 18.0], z: [11.2, 13.5], maxLuma: 0.38 }),
  ]),
  paintFairing: true,
})

/** The Kensho Rove's cut specification from its detected landmarks. */
export function buildRoveCuts(landmarks) {
  return deriveGenericVehicleCuts(landmarks, ROVE_OVERRIDES)
}
