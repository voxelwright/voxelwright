// Car #5, the Toro Furia (`furia`, #584; working name): a fictional mid-engine wedge supercar, two doors, pop-up
// headlamps (drawn closed: their lids are paint), amber indicators and fog lamps low in the nose, twin round tail
// lamps each side, a fixed rear wing and quad exhausts. Declarative overrides on the landmark-derived generic cutter
// (`hero-landmarks.mjs`); rest grid [182, 49, 96], +x front, +y up, mid z 48.
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 48

/**
 * The source's own shut lines in fine cells (y up; z for the lid), traced off its pale paint with
 * `node engine/sf/hero-shut-lines.mjs ~/.cache/vw-masks/furia/stage/<view>-colour.png --seam <box>`: door rear
 * `left 300,330,60,145`, front `495,520,85,155`, bottom `330,495,130,152 --axis horizontal`; the bumper's top seam
 * read off the front and side views (y 18.25 across the nose, 17.75 at the front arch); the frunk lid's side
 * `top 545,705,105,132 --axis horizontal --top` and nose `690,715,115,200 --top`, its front edge at y 18.25
 * (`front 120,260,118,128 --axis horizontal`). The pop-up lamp lids outboard of it stay body.
 */
export const FURIA_SHUT_LINES = Object.freeze({
  door: Object.freeze({
    rear: [[78.5, 32], [78, 29.5], [78.25, 25.25], [80, 19.75], [82.5, 15]],
    bottom: [[84.75, 13.75], [101.25, 13.25], [119.75, 11]],
    front: [[128.75, 26.5], [127, 22], [125.5, 19.25], [123.75, 10.25]],
  }),
  frontBumperTop: [[157, 17.75], [177.5, 18.25]],
  frontLid: Object.freeze({
    side: [[145.25, 28.5], [159.75, 29.5], [173.5, 31.5]],
    nose: [[175.25, 32.5], [176, 38.25], [176.5, 47.5]],
    floorY: 18,
  }),
})

export const FURIA_OVERRIDES = Object.freeze({
  id: 'furia',
  mid: MID,
  doors: 2,
  engine: 'mid',
  shutLines: FURIA_SHUT_LINES,
  badges: false,
  // The patrol's paint fairing (`PAINT_FAIRING` defaults): the Tripo sources' few-degree waves on broad paint.
  paintFairing: true,
  minIslandTris: 16,
  semanticPasses: 6,
  panelRecessCells: 0.0,
  reduceTarget: 42_000,
  // Recessed ceiling inside the front lower intakes (top.png sees the white chin overhang above it).
  trimBoxes: Object.freeze([
    Object.freeze({ x: [173, 179.0], y: [10.0, 12.1], z: [30, 40.5] }),
    Object.freeze({ x: [173, 181.5], y: [4.0, 7.5], z: [35, 48], maxLuma: 0.35 }),
  ]),
})

/** The Toro Furia's cut specification from its detected landmarks. */
export function buildFuriaCuts(landmarks) {
  return deriveGenericVehicleCuts(landmarks, FURIA_OVERRIDES)
}
