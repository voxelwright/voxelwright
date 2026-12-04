// CarPlay (carplay.ts) as a page feature (#661): the head unit is made off the start (its screens load
// asynchronously) and is null until it has loaded. main.ts draws it at its own points of the frame through `unit`.
import { createCarPlay, type CarPlay, type CarPlayOptions } from '../carplay.ts'
import type { Feature, FeatureFrame } from '../feature-registry.ts'

export interface CarPlayFeature extends Feature<'carplay', CarPlayOptions> {
  /** The head unit once it has loaded, null before then or if it failed to. */
  readonly unit: CarPlay | null
}

let unit: CarPlay | null = null

export const carplayFeature: CarPlayFeature = {
  id: 'carplay',
  get unit() { return unit },
  init(opts: CarPlayOptions) {
    void createCarPlay(opts).then((cp) => { unit = cp }, (e: unknown) => { console.warn('carplay init failed:', e) })
  },
  tick(_dt: number, _frame: FeatureFrame) {},
  destroy() { unit = null },
}
