import { CHUTE } from "../people.ts"
import { hudZoom } from "../hud-shell.ts"
import type { Box } from "./weapons.ts"
import type { HudOptions } from "./context.ts"

export function bodyProjection(o: Pick<HudOptions, 'project' | 'vehicle' | 'me' | 'fine'>) {
  /** Boxes round what is drawn of the body (CSS px): the figure, and under a canopy its lines and its dome, each turned as it faces. */
  const parts = (): Box[] => {
    const ridden = o.vehicle?.()
    if (ridden) {
      const seen = ridden.map((c) => o.project(c))
      if (!seen.length || seen.some((p) => !p)) return []
      const xs = seen.map((p) => p![0]), ys = seen.map((p) => p![1])
      return [{ left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }]
    }
    const f = o.me.feet
    if (!f || o.me.view === 'head' || o.me.scoped) return []
    const ax = Math.cos(f.yaw), az = Math.sin(f.yaw), fx = Math.sin(f.yaw), fz = -Math.cos(f.yaw)
    /** A box about the feet (cells: 10 cm): so wide either side, so deep before and behind, from one height to another. */
    const canopied = () => {
      const hands = 22, skirt = 10.5 + CHUTE.skirt, wide = CHUTE.across / 2 + 1, deep = CHUTE.deep / 2 + 1, out = [shown(4, 3, -1, 23), shown(wide, deep, skirt, skirt + CHUTE.high + 1.5)]
      for (let k = 1; k <= 4; k++) out.push(shown(3 + (wide - 3) * k / 4, 3 + (deep - 3) * k / 4, hands + (skirt - hands) * (k - 1) / 4, hands + (skirt - hands) * k / 4))
      return out
    }
    const shown = (wide: number, deep: number, lo: number, hi: number): Box | null => {
      let box: Box | null = null
      for (const sw of [-wide, wide]) for (const dy of [lo, hi]) for (const sd of [-deep, deep]) {
        const p = o.project([(f.at[0] + ax * sw + fx * sd) * o.fine, (f.at[1] + dy) * o.fine, (f.at[2] + az * sw + fz * sd) * o.fine])
        if (!p) continue
        box = box ? { left: Math.min(box.left, p[0]), top: Math.min(box.top, p[1]), right: Math.max(box.right, p[0]), bottom: Math.max(box.bottom, p[1]) } : { left: p[0], top: p[1], right: p[0], bottom: p[1] }
      }
      return box
    }
    // Arms and legs out in a fall; under a canopy the arms up to its lines, the lines, and the dome (people.ts
    // `CHUTE`) over the chest, which hangs about 10.5 cells over the feet. The lines spread from the hands (22 cells
    // up) to the skirt: four boxes, each as wide as they are at its top, follow them closer than one would.
    // (Measured against pictures of it: standing it is 0.5 m across, in a fall 1.1 m with its arms out.)
    const boxes = o.me.canopy ? canopied() : o.me.aloft ? [shown(6, 3, -3, 20)] : [shown(3, 2, -1, 20)]
    return boxes.filter((b): b is Box => !!b)
  }
  const body = (): Box | null => {
    const all = parts()
    return all.length ? all.reduce((a, b) => ({ left: Math.min(a.left, b.left), top: Math.min(a.top, b.top), right: Math.max(a.right, b.right), bottom: Math.max(a.bottom, b.bottom) })) : null
  }
  return { parts, body }
}

export const meets = (a: Box, b: Box) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

export function hudPlacement() {
  // (Written only when it moves: a style written a frame, even the value it had, is a style the browser works out again.)
  const placed = new WeakMap<HTMLElement, string>()
  // x and y are screen px; the element draws at the HUD zoom (#1184), so its own px are screen px over that zoom.
  const place = (el: HTMLElement, x: number, y: number, zoom?: number) => { const z = zoom ?? hudZoom(el), v = `${Math.round(x / z)}px ${Math.round(y / z)}px`; if (placed.get(el) !== v) { placed.set(el, v); el.style.translate = v } }
  return place
}
