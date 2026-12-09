// Car #6, the Adler V8 GT (`adler`, #584; working name): a fictional front-engine GT coupe, two doors, a long bonnet
// with twin vents, swept headlamps, a wide mesh grille, a strake vent behind each front wheel, slim tail lamps and
// twin exhausts. Declarative overrides on the landmark-derived generic cutter (`hero-landmarks.mjs`); rest grid
// [186, 56, 86], +x front, +y up, mid z 43. No maker marks: the source's nose crest is masked as paint.
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 43

/**
 * The source's own shut lines in fine cells (y up; z for the lid), traced off its pale paint with
 * `node engine/sf/hero-shut-lines.mjs ~/.cache/vw-masks/adler/stage/<view>-colour.png --seam <box>`: door rear
 * `left 232,256,78,180` (its lower sweep read off a gridded side view), front `418,432,78,180`, bottom
 * `255,425,168,184 --axis horizontal`; the clamshell bonnet's side `top 400,700,38,95 --axis horizontal --top` and
 * its nose round to the centre off a gridded top view, its front edge at y 27 in the front view.
 */
export const ADLER_SHUT_LINES = Object.freeze({
  door: Object.freeze({
    rear: [[62.75, 36.5], [60.25, 34.75], [59.75, 32.75], [60, 27.25], [61.9, 18.5], [65, 13]],
    bottom: [[68.5, 12], [81.5, 10.75], [106.25, 10.25]],
    front: [[104.5, 32.75], [105.5, 30.5], [106.5, 23.75], [107, 11]],
  }),
  frontLid: Object.freeze({
    side: [[123.75, 13], [146.75, 14.25], [161, 16.25], [170, 19.25], [173, 22]],
    nose: [[175.5, 28], [177.5, 37.5], [178.25, 42.75]],
    floorY: 25,
  }),
})

export const ADLER_OVERRIDES = Object.freeze({
  id: 'adler',
  mid: MID,
  doors: 2,
  shutLines: ADLER_SHUT_LINES,
  badges: false,
  // The patrol's paint fairing (`PAINT_FAIRING` defaults): the Tripo sources' few-degree waves on broad paint.
  paintFairing: true,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  reduceTarget: 42_000,
  // Dark inner bevels around the recessed oval grille where top/side views vote paint over overhang.
  trimBoxes: Object.freeze([Object.freeze({ x: [175, 184], y: [11, 25], z: [20, 43], maxLuma: 0.38 })]),
})

/** The Adler V8 GT's cut specification from its detected landmarks. */
export function buildAdlerCuts(landmarks) {
  return deriveGenericVehicleCuts(landmarks, ADLER_OVERRIDES)
}
