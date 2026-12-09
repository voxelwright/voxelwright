// Kensho Pious (`pious`, #584; working name): a fictional low five-door hybrid hatchback, four side doors and a
// hatch, the rear door handles hidden in the C-pillar, a thin full-width headlamp blade, a full-width tail lamp bar
// across the hatch and paper-thin blade mirrors. Declarative overrides on the landmark-derived generic cutter
// (`hero-landmarks.mjs`); rest grid [188, 62, 84], +x front, +y up, mid z 42. No maker marks.
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 42

/**
 * The source's own door shut lines in fine cells (y up), traced off its pale paint with
 * `node engine/sf/hero-shut-lines.mjs ~/.cache/vw-masks/pious/stage/left-colour.png --seam <box>`: B-pillar
 * `330,350,92,210`, hinge `500,520,95,212`, C-pillar `160,185,72,135`, bottoms `230,500,196,215 --axis horizontal`.
 * Below the C-pillar line the rear door's edge is the rear arch's moulding (centre x 39.7, y 12.8, radius 17.7
 * through both traced ends), sampled every 15-20 degrees.
 */
const B_PILLAR = [[83.75, 38.25], [85.5, 27.25], [84.75, 10.5]]
export const PIOUS_SHUT_LINES = Object.freeze({
  door: Object.freeze({
    rear: B_PILLAR,
    bottom: [[88, 10.25], [124, 10]],
    front: [[127.5, 36.5], [128.75, 30.75], [128.75, 26.25], [126, 10.25]],
  }),
  rearDoor: Object.freeze({
    rear: [[42.25, 42.25], [41.25, 39.75], [41.25, 36.75], [43.5, 30.25], [48.55, 28.1], [53.3, 24.2], [56.3, 18.85], [57.3, 14.3], [57.5, 10.5]],
    bottom: [[60, 10.4], [81, 10.4]],
    front: B_PILLAR,
  }),
  // A clamshell bonnet over the lamps to the nose: its side line traced off `top-colour.png` (`540,655,44,60
  // --axis horizontal --top`), the curve round the nose read off a 5x grid of it; down to y 29, the edge over the
  // headlamp blades in the front view.
  frontLid: Object.freeze({
    side: [[141.5, 14], [149.75, 12.5], [161.75, 13.5], [168, 16.5], [173, 22]],
    nose: [[175, 24], [178, 28], [179.5, 32.5], [180.25, 40]],
    floorY: 29,
  }),
})

export const PIOUS_OVERRIDES = Object.freeze({
  id: 'pious',
  mid: MID,
  // Four side doors and a hatch (the tailgate part); a front-engine hybrid.
  doors: 4,
  engine: 'front',
  shutLines: PIOUS_SHUT_LINES,
  badges: false,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  reduceTarget: 42_000,
  // Recessed lower chin spoiler underside and under-headlamp hammerhead shelves hidden by overhangs.
  trimBoxes: Object.freeze([
    Object.freeze({ x: [174, 179.5], y: [5.5, 9.2], z: [18, 42] }),
    Object.freeze({ x: [179, 183.4], y: [9.8, 12.2], z: [18, 42] }),
    Object.freeze({ x: [176, 186], y: [5.5, 18.0], z: [18, 42], maxLuma: 0.35 }),
    Object.freeze({ x: [174, 185.5], y: [22.0, 26.8], z: [16, 42], maxLuma: 0.38 }),
  ]),
  paintFairing: true,
})

/** The Kensho Pious's cut specification from its detected landmarks. */
export function buildPiousCuts(landmarks) {
  return deriveGenericVehicleCuts(landmarks, PIOUS_OVERRIDES)
}
