// Car #3, the Steiner 990 Turbo (`steiner`, #584; working name): a fictional rear-engine sports coupe, two doors,
// round headlamps in upright front wings, a full-width tail lamp bar over a louvred engine lid and a deployable rear
// wing. Declarative overrides on the landmark-derived generic cutter (`hero-landmarks.mjs`); rest grid [185, 56, 82],
// +x front, +y up, mid z 41. No maker marks: the source's nose crest and tail script are masked as plain trim/paint.
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 41

/**
 * The source's own shut lines in fine cells (y up; z for the lid), traced off its pale paint with
 * `node engine/sf/hero-shut-lines.mjs ~/.cache/vw-masks/steiner/stage/<view>-colour.png --seam <box>`:
 * door rear `left 270,345,78,186`, front `470,495,78,186`, bottom `330,480,170,190 --axis horizontal`; bumper top
 * `605,662,118,140` and `600,712,118,145 --axis horizontal`; lid side `top 480,712,40,110 --axis horizontal --top`,
 * nose `top 690,725,100,230 --top`. The door's top corners take the generic beltline tops.
 */
export const STEINER_SHUT_LINES = Object.freeze({
  door: Object.freeze({
    rear: [[73.25, 36.25], [71.75, 34], [71, 31.25], [71.25, 27.75], [72.75, 23.25], [77, 16], [80.5, 13], [83.75, 11.75]],
    bottom: [[88, 11], [120, 10]],
    front: [[118.75, 35.5], [121, 31.5], [122, 27.25], [122, 21.75], [120.5, 10.25]],
  }),
  frontBumperTop: [[153, 24.5], [158.5, 24], [163.75, 22.25], [177.75, 21.75]],
  // A V from the windscreen's corners to the lamps' inboard edges, round the nose at x 178.5; down to y 20 under it.
  frontLid: Object.freeze({
    side: [[122.25, 14], [158, 19.75], [176, 24.75]],
    nose: [[178.5, 35.75], [178.5, 46.25]],
    floorY: 20,
  }),
})

export const STEINER_OVERRIDES = Object.freeze({
  id: 'steiner',
  mid: MID,
  doors: 2,
  engine: 'rear',
  shutLines: STEINER_SHUT_LINES,
  // Smooth black rocker sill between the arches (below the door bottom at y 10-11), clearing texture sawteeth.
  trimBands: Object.freeze([Object.freeze({ x: [56, 126], y: [0, 9.0] })]),
  // Recessed floors inside the outer bumper intakes and center grille (top.png sees the white bumper overhang above them).
  trimBoxes: Object.freeze([
    Object.freeze({ x: [164, 176.8], y: [8.7, 11.6], z: [10, 27] }),
    Object.freeze({ x: [164, 179.5], y: [8.2, 12.5], z: [28.6, 41] }),
  ]),
  badges: false,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  reduceTarget: 42_000,
  // Twin oval tips either side of the diffuser, drawn round and dark (the reviewed mask darkens the source's rings).
  exhaustTips: Object.freeze({ tips: [{ z: 23.75, y: 11.0, r: 3.0, rIn: 2.1 }], x: 3.2, depth: 1.6, mid: MID, finish: 'dark' }),
})

/** The Steiner 990 Turbo's cut specification from its detected landmarks. */
export function buildSteinerCuts(landmarks) {
  return deriveGenericVehicleCuts(landmarks, STEINER_OVERRIDES)
}
