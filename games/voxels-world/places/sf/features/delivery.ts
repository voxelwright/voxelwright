// Door Smash deliveries (delivery.ts) as a page feature (#661). `onTick` moves the shift on each frame and `onLights`
// lights the stores and the pizza oven; main.ts registers the phone app at its own point, through `phoneApp`.
import { createDeliveryEngine, type DeliveryController, type DeliveryEngineOptions } from '../delivery.ts'
import { createDoorSmashApp } from '../delivery-ui.ts'
import type { EngineFrame, Feature } from '../../../../../engine/page/feature-registry.ts'
import type { LocalLightSink } from '../../../../../engine/page/lights.ts'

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
  onTick(dt: number, frame: EngineFrame) {
    ctrl?.frame(dt, frame.seconds)
  },
  onLights(lights: LocalLightSink, frame: EngineFrame) {
    ctrl?.lights(lights, frame.seconds)
  },
  destroy() {
    ctrl?.destroy()
    ctrl = null
  },
}
