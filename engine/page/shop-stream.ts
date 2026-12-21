// #1443. Manager work is synchronous. Terrain uploads can arrive many
// frames later, so callers sample World.uploadBytes on the same clock.
import type { StorePlaceMeta } from './interior-blueprint.ts'

export type ShopTier = 'bay' | 'room'
type Action = 'load' | 'upgrade' | 'recover' | 'unload'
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
  private upgrades = 0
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
    const id = place.id, previous = this.active.get(id)
    const action = !previous ? 'load' : previous.tier === 'bay' && tier === 'room' ? 'upgrade' : 'recover'
    if (action === 'load') this.loads++
    if (action === 'upgrade') this.upgrades++
    this.recordEdit(editBytes)
    if (previous?.tier !== 'room') this.active.set(id, { place, tier })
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
    liveTier: (id: string, tier: ShopTier) => ShopTier | null) {
    const describe = ({ place, tier }: Store) => ({
      id: place.id, category: place.category, tier, distanceM: distance(place),
    })
    // Keep retirement records until both groups are released, even if
    // memory pressure has already removed part of the actual footprint.
    const active = []
    for (const [id, store] of this.active) {
      const tier = liveTier(id, store.tier)
      if (tier) active.push(describe({ place: store.place, tier }))
    }
    return {
      enabled, frame: this.frame, timeMs: this.timeMs, gapMs: this.gapMs,
      visible: Array.from(this.visible), active, queued: Array.from(this.queued.values(), describe),
      bays: enabled ? active.length : 0,
      rooms: active.filter(s => s.tier === 'room').length,
      loads: this.loads, upgrades: this.upgrades, unloads: this.unloads,
      edits: this.edits, editBytes: this.editBytes, events: this.events.slice(),
    }
  }
}
