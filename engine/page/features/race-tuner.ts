// The Race Tuner (race-tuner.ts) in the running game as a feature (#661): live knobs for free-roam driving, every one
// reaching the engine. main.ts hands the appliers (grip, drift bias and steering curve to the driven car, the chase
// eye's spring, FOV, distance, height and pitch, motion blur, street neon, audio ducking); this keeps the tuner, keeps its preset in this
// browser, registers its Studio tools, and mounts the drawer the first time it is opened (F9 in main.ts).
import { createRaceTuner, mountRaceTuner, raceTunerExtension, type KnobAppliers, type RaceTuner, type RaceTunerMount } from '../race-tuner.ts'
import type { Feature } from '../feature-registry.ts'
import type { StudioExtension } from '../studio/types.ts'
import { save } from '../save.ts'

const KEY = 'vw.raceTune'

export interface RaceTunerInit {
  /** One applier for every knob (race-tuner.ts `KnobKey`). */
  readonly apply: KnobAppliers
  /** Registers the tuner's Studio tools, when the Studio is on. */
  register?(ext: StudioExtension): (() => void) | void
  /** Where the preset is kept between visits (the save's `save.prefs` by default); null keeps it for this visit. */
  readonly storage?: Pick<Storage, 'getItem' | 'setItem'> | null
}

export interface RaceTunerFeature extends Feature<'raceTuner', RaceTunerInit> {
  readonly tuner: RaceTuner | null
  readonly drawer: RaceTunerMount | null
  /** Opens or closes the drawer, mounting it the first time. */
  toggle(): void
}

let tuner: RaceTuner | null = null
let drawer: RaceTunerMount | null = null
let off: Array<() => void> = []

const store = (s: RaceTunerInit['storage']) => (s === undefined ? save.prefs : s)

export const raceTunerFeature: RaceTunerFeature = {
  id: 'raceTuner',
  get tuner() { return tuner },
  get drawer() { return drawer },
  init(init: RaceTunerInit) {
    const storage = store(init.storage)
    const t = createRaceTuner({ apply: init.apply })
    tuner = t
    // A kept preset is applied through the appliers (only the knobs it moves off their defaults run).
    try { const kept = storage?.getItem(KEY); if (kept) t.setPreset(kept) } catch { /* a bad or blocked store keeps the defaults */ }
    off.push(t.subscribe(() => { try { storage?.setItem(KEY, t.export()) } catch { /* this visit only */ } }))
    const unregister = init.register?.(raceTunerExtension(t))
    if (unregister) off.push(unregister)
  },
  toggle() {
    if (!tuner || typeof document === 'undefined') return
    if (!drawer) { drawer = mountRaceTuner({ tuner, toggleKey: null, tab: false }); drawer.open(); return }
    drawer.toggle()
  },
  destroy() {
    for (const f of off) { try { f() } catch { /* each is let go */ } }
    off = []
    drawer?.dispose()
    drawer = null
    tuner = null
  },
}
