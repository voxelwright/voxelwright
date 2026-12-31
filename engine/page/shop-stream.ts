// #1443. Manager work is synchronous. Terrain uploads can arrive many
// frames later, so callers sample World.uploadBytes on the same clock.
import type { StorePlaceMeta } from './interior-blueprint.ts'

/** A real shopfront with no way in (shop-front.ts), or the room of a shop with a name. */
export type ShopTier = 'front' | 'room'
type Action = 'load' | 'recover' | 'unload'
type Store = { place: StorePlaceMeta; tier: ShopTier }
type ShopEvent = { id: string; tier: ShopTier; action: Action; editBytes: number }

/** Read from engine.watch. Only a reader pays for a copy of the lists. */
export class ShopStream {
  readonly visible = new Set<string>()
  readonly active = new Map<string, Store>()
  readonly queued = new Map<string, Store>()
  private events: ShopEvent[] = []
  private frame = 0
  private timeMs = 0
  private gapMs = 0
  private loads = 0
  private unloads = 0
  private edits = 0
  private editBytes = 0

  begin() {
    const now = performance.now()
    this.gapMs = this.frame ? now - this.timeMs : 0
    this.timeMs = now
    this.frame++
    this.events.length = 0
  }

  scan() {
    this.visible.clear()
    this.queued.clear()
  }

  recordEdit(editBytes: number) {
    if (editBytes > 0) { this.edits++; this.editBytes += editBytes }
  }

  publish(place: StorePlaceMeta, tier: ShopTier, editBytes: number) {
    const id = place.id
    const action = this.active.has(id) ? 'recover' : 'load'
    if (action === 'load') this.loads++
    this.recordEdit(editBytes)
    this.active.set(id, { place, tier })
    this.queued.delete(id)
    this.events.push({ id, tier, action, editBytes })
  }

  unload(id: string) {
    const store = this.active.get(id)
    if (!store) return
    this.active.delete(id)
    this.unloads++
    this.events.push({ id, tier: store.tier, action: 'unload', editBytes: 0 })
  }

  snapshot(enabled: boolean, distance: (place: StorePlaceMeta) => number,
    stands: (id: string, tier: ShopTier) => boolean) {
    const describe = ({ place, tier }: Store) => ({
      id: place.id, category: place.category, tier, distanceM: distance(place),
    })
    // One taken out of the world by memory pressure stays in hand till it is let go, and does not count meanwhile.
    const active = []
    for (const [id, store] of this.active) if (stands(id, store.tier)) active.push(describe(store))
    return {
      enabled, frame: this.frame, timeMs: this.timeMs, gapMs: this.gapMs,
      visible: Array.from(this.visible), active, queued: Array.from(this.queued.values(), describe),
      fronts: active.filter(s => s.tier === 'front').length,
      rooms: active.filter(s => s.tier === 'room').length,
      loads: this.loads, unloads: this.unloads,
      edits: this.edits, editBytes: this.editBytes, events: this.events.slice(),
    }
  }
}
