// The page's optional features, in the order they tick (#661, feature-registry.ts). A new one (race AI, tuning,
// the mixer) is a file in this folder and a line here; main.ts starts it with `features.start(id, ctx)`.
import { carplayFeature } from './carplay.ts'
import { deliveryFeature } from './delivery.ts'

export const FEATURES = [deliveryFeature, carplayFeature] as const
