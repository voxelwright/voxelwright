// Door Smash deliveries (delivery.ts) as a page feature (#661). `tick` moves the shift on each frame; main.ts
// still lights the stores and registers the phone app at its own points, through `ctrl` and `phoneApp`.
import { createDeliveryEngine, type DeliveryController, type DeliveryEngineOptions } from '../delivery.ts'
import { createDoorSmashApp } from '../delivery-ui.ts'
import type { Feature, FeatureFrame } from '../feature-registry.ts'

export interface DeliveryFeature extends Feature<'delivery', DeliveryEngineOptions> {
  /** The engine once started, null before. */
  readonly ctrl: DeliveryController | null
  /** The Door Smash phone app for the started engine. */
  phoneApp(): ReturnType<typeof createDoorSmashApp>
}

let ctrl: DeliveryController | null = null

export const deliveryFeature: DeliveryFeature = {
  id: 'delivery',
  get ctrl() { return ctrl },
  init(opts: DeliveryEngineOptions) {
    ctrl = createDeliveryEngine(opts)
  },
  phoneApp() {
    if (!ctrl) throw new Error('the delivery feature is not started')
    return createDoorSmashApp(ctrl)
  },
  tick(dt: number, frame: FeatureFrame) {
    ctrl?.frame(dt, frame.seconds)
  },
  destroy() {
    ctrl?.destroy()
    ctrl = null
  },
}
