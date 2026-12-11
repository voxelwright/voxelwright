// The page's optional features, in the order each phase runs them (#661, feature-registry.ts). A new one (race AI,
// a new HUD) is a file in this folder and a line here; main.ts starts it with `features.start(id, init)` and the
// registry calls its phases (`onStep`, `onTick`, `onLights`, `onOverlay`) at their one place in the frame.
import { autoStoresFeature } from './auto-stores.ts'
import { carplayFeature } from './carplay.ts'
import { deliveryFeature } from './delivery.ts'
import { garagesFeature } from './garages.ts'
import { introFeature } from './intro.ts'
import { pacingFeature } from './pacing.ts'
import { policeFeature } from './police.ts'
import { raceTunerFeature } from './race-tuner.ts'
import { racingFeature } from './racing.ts'
import { racingMixFeature } from './racing-mix.ts'
import { tireRubberFeature } from './tire-rubber.ts'

// The race (racing.ts) ticks before the racing mix, so the mix hears the Zone it set from the world's pace.
// The garages (#711) tick after the delivery game, so a bay is cut before its work looks for the car in it. The
// intro's chase (#712) ticks before them: its escape calls the delivery the garages then route. The Auto Stores
// (#1088) tick after the garages, so a store sees a garage's work under way and stays shut.
export const FEATURES = [pacingFeature, deliveryFeature, introFeature, garagesFeature, autoStoresFeature, policeFeature, carplayFeature, tireRubberFeature, racingFeature, racingMixFeature, raceTunerFeature] as const
