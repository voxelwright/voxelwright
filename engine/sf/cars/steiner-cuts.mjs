// Car #3, the Steiner 990 Turbo (`steiner`, #584; working name): a fictional rear-engine sports coupe, two doors,
// round headlamps in upright front wings, a full-width tail lamp bar over a louvred engine lid and a deployable rear
// wing. Declarative overrides on the landmark-derived generic cutter (`hero-landmarks.mjs`); rest grid [185, 56, 82],
// +x front, +y up, mid z 41. No maker marks: the source's nose crest and tail script are masked as plain trim/paint.
import { deriveGenericVehicleCuts } from '../hero-landmarks.mjs'

export const MID = 41

export const STEINER_OVERRIDES = Object.freeze({
  id: 'steiner',
  mid: MID,
  doors: 2,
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
