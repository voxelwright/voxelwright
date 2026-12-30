// What the page puts on `globalThis`, for the functions a check hands to the browser (page.evaluate). Only
// tsconfig.page-scripts.json reads this file: in the page itself a bare `engine` stays an error.
//
// The page attaches to `engine` from many modules (games/voxels-world/places/sf/main/compat-global.ts). What every boot
// has is typed here from its owner. Any other name is `unknown`: add its type here, from the module that attaches it.
import type { Loader } from '../../engine/page/loading.ts'
import type { GameServices } from '../../games/voxels-world/places/sf/main/services.ts'

type Env = GameServices['env']
type Gpu = GameServices['gpu']
type Camera = NonNullable<GameServices['camera']['controller']>

export interface PageEngine {
  readonly gpu: Gpu['gpu']
  readonly world: Gpu['world']
  readonly march: NonNullable<Gpu['pipelines']>['march'] | null
  readonly pose: Camera['pose']
  readonly view: Camera['view']
  readonly first: Camera['first']
  readonly input: Env['controls']
  readonly hud: Env['over']
  readonly seen: Env['seen']
  readonly off: Env['off']
  scale: number
  recoveryCount(): number
  drawnFrames(): number
  readonly [name: string]: unknown
}

declare global {
  var engine: PageEngine
  /** The loading screen (engine/page/loading.html). */
  var villageLoading: Loader
}
