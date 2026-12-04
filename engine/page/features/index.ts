// The page's optional features, in the order each phase runs them (#661, feature-registry.ts). A new one (race AI,
// a new HUD) is a file in this folder and a line here; main.ts starts it with `features.start(id, init)` and the
// registry calls its phases (`onStep`, `onTick`, `onLights`, `onOverlay`) at their one place in the frame.
import { carplayFeature } from './carplay.ts'
import { deliveryFeature } from './delivery.ts'
import { pacingFeature } from './pacing.ts'
import { raceTunerFeature } from './race-tuner.ts'
import { racingMixFeature } from './racing-mix.ts'
import { tireRubberFeature } from './tire-rubber.ts'

export const FEATURES = [pacingFeature, deliveryFeature, carplayFeature, tireRubberFeature, racingMixFeature, raceTunerFeature] as const
