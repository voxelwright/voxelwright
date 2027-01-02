// Pure 2D marker drawing, rounded-rect ray intersection, street label placement, and glyph sprite cache (#1500).
import { projectMapPoint } from "../map-gpu.ts"
import { generalStreet } from "../hud-shell.ts"
import { BAYOS_MAP_TOKENS } from "../world-map-ui.ts"
import type { MapData } from "../nav-data.ts"
import { PIN_REACH, type DrawnTarget } from "./pick.ts"
import type { MapMarker, StreetLabel } from "./types.ts"

export const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
export const wrapAngle = (a: number) => {
  let d = (a + Math.PI) % (Math.PI * 2)
  if (d < 0) d += Math.PI * 2
  return d - Math.PI
}

const markerGlyphs = new Map<string, Path2D>()

export function drawMarkers(
  ctx: CanvasRenderingContext2D,
  markers: readonly MapMarker[],
  project: (x: number, z: number) => readonly number[] | null,
  w: number,
  h: number,
  r: number,
  edge: boolean,
  named: boolean,
  /** Each pin drawn on the map is added here, with its name where that is drawn too. */
  drawn?: DrawnTarget[],
) {
  const seen: { m: MapMarker; x: number; y: number; off: boolean; d: number }[] = []
  let nearestOff: (typeof seen)[number] | null = null
  for (const m of markers) {
    const p = project(m.x, m.z)
    if (!p) continue
    const [x, y] = p, off = x < r || y < r || x > w - r || y > h - r, d = Math.hypot(x - w / 2, y - h / 2)
    if (!off) seen.push({ m, x, y, off, d })
    else if (edge && m.kind !== 'board' && (!nearestOff || d < nearestOff.d)) nearestOff = { m, x, y, off, d }
  }
  if (nearestOff) seen.push(nearestOff)
  seen.sort((a, b) => a.d - b.d)
  // Where each pin's badge is drawn (on the full map it stands on a stem above its place). A pin whose badge would
  // cover a nearer one's is left out until the map is zoomed in far enough to part them (#733: two shops a door apart).
  const kept: { m: MapMarker; x: number; y: number; off: boolean }[] = []
  for (const { m, off, ...at } of seen) {
    let { x, y } = at
    if (off) { x = Math.max(r + 2, Math.min(w - r - 2, x)); y = Math.max(r + 2, Math.min(h - r - 2, y)) }
    const by = named ? y - (r + 7) : y
    if (named && kept.some((k) => Math.hypot(k.x - x, k.y - by) < r * 2 + 2)) continue
    kept.push({ m, x, y: by, off })
  }
  // The pins first, then their names over them all, so no pin's stem or badge is drawn across a name.
  for (const { m, x, y, off } of kept) {
    ctx.save()
    ctx.globalAlpha = off ? 0.82 : 1
    ctx.shadowColor = 'rgba(0, 0, 0, 0.45)'
    ctx.shadowBlur = 6
    // On the full map a pin stands over its place on a stem, so the player's arrow there does not hide it.
    const pinColour = named && m.colour.toLowerCase() === '#f97316' ? BAYOS_MAP_TOKENS.amber : m.colour
    if (named) {
      const foot = y + r + 7
      ctx.beginPath()
      ctx.moveTo(x - r * 0.55, foot - r - 4)
      ctx.lineTo(x + r * 0.55, foot - r - 4)
      ctx.lineTo(x, foot)
      ctx.closePath()
      ctx.fillStyle = pinColour
      ctx.fill()
    }
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fillStyle = pinColour
    ctx.fill()
    ctx.shadowBlur = 0
    ctx.lineWidth = 1.8
    ctx.strokeStyle = BAYOS_MAP_TOKENS.ink
    ctx.stroke()
    let glyph = markerGlyphs.get(m.glyph)
    if (!glyph) { glyph = new Path2D(m.glyph); markerGlyphs.set(m.glyph, glyph) }
    const s = (r * 1.25) / 24
    ctx.translate(x - 12 * s, y - 12 * s)
    ctx.scale(s, s)
    ctx.fillStyle = '#ffffff'
    ctx.fill(glyph)
    ctx.restore()
  }
  const tell = ({ m, x, y }: (typeof kept)[number], name: DrawnTarget['name']) => { drawn?.push({ target: { kind: 'marker', marker: m }, pin: { x, y, r: r + 1, reach: PIN_REACH }, name }) }
  if (!named) { for (const k of kept) if (!k.off) tell(k, null); return }
  // A name goes to the right of its pin, or to its left where the right has no room on the canvas; never over
  // another name or another pin (its badge and stem), the nearer the middle named first.
  const pins = kept.map(({ x, y }): [number, number, number, number] => [x - r, y - r, x + r, y + r * 2 + 7])
  const labels: [number, number, number, number][] = []
  const hits = (box: readonly number[], own: number) => box[0] < 2 || box[2] > w - 2 || box[1] < 2 || box[3] > h - 2
    || labels.some((b) => b[0] < box[2] && box[0] < b[2] && b[1] < box[3] && box[1] < b[3])
    || pins.some((b, i) => i !== own && b[0] < box[2] && box[0] < b[2] && b[1] < box[3] && box[1] < b[3])
  ctx.save()
  ctx.font = '700 11.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif'
  ctx.textBaseline = 'middle'
  kept.forEach((k, i) => {
    const { m, x, y, off } = k
    if (off) return
    const tw = ctx.measureText(m.name).width
    const right: [number, number, number, number] = [x + r + 3, y - 8, x + r + 7 + tw, y + 8]
    const left: [number, number, number, number] = [x - r - 7 - tw, y - 8, x - r - 3, y + 8]
    const box = !hits(right, i) ? right : !hits(left, i) ? left : null
    tell(k, box && [box[0], box[1] + 1, box[2], box[3] - 1])
    if (!box) return
    labels.push(box)
    const tx = box === right ? x + r + 5 : x - r - 5
    // (On a dark plate, so the map's own marks, a one-way arrow or a tree, never show between its words.)
    ctx.fillStyle = 'rgba(18, 18, 21, 0.84)'
    ctx.beginPath()
    ctx.roundRect(box[0], box[1] + 1, box[2] - box[0], box[3] - box[1] - 2, 5)
    ctx.fill()
    ctx.textAlign = box === right ? 'left' : 'right'
    ctx.fillStyle = BAYOS_MAP_TOKENS.ink
    ctx.fillText(m.name, tx, y)
  })
  ctx.restore()
}

export function rayOnRoundedRect(ox: number, oy: number, dx: number, dy: number, w: number, h: number, r: number): [number, number] {
  const rr = Math.min(r, w * 0.45, h * 0.45)
  // First intersect axis-aligned outer box.
  const tx = dx > 1e-6 ? (w - ox) / dx : dx < -1e-6 ? -ox / dx : Infinity
  const ty = dy > 1e-6 ? (h - oy) / dy : dy < -1e-6 ? -oy / dy : Infinity
  let t = Math.min(tx, ty)
  if (!Number.isFinite(t) || t < 0) return [w * 0.5, 0]
  let px = ox + dx * t, py = oy + dy * t

  // If the hit falls inside one of the 4 corner cut-out squares, intersect with that corner's quarter circle!
  const cx = px < rr ? rr : px > w - rr ? w - rr : -1
  const cy = py < rr ? rr : py > h - rr ? h - rr : -1
  if (cx >= 0 && cy >= 0) {
    const mx = ox - cx, my = oy - cy
    const b = mx * dx + my * dy
    const c = mx * mx + my * my - rr * rr
    const disc = b * b - c
    if (disc >= 0) {
      const tc = -b + Math.sqrt(disc)
      if (tc > 0) { px = ox + dx * tc; py = oy + dy * tc }
    }
  }
  return [px, py]
}

export function buildStreetLabels(map: MapData): StreetLabel[] {
  const { nEdges, edgeA, edgeB, edgeName, edgeFlags, nodes, names } = map
  // Group candidate segments by street name, spacing labels ~380 m apart along long arterials.
  const byName = new Map<number, { ei: number; tier: number; len: number; mx: number; mz: number; ax: number; az: number; bx: number; bz: number }[]>()
  for (let i = 0; i < nEdges; i++) {
    const ni = edgeName[i]
    if (ni >= names.length || !names[ni]) continue
    const tier = (edgeFlags[i] >> 2) & 3
    if (tier < 1) continue
    const a = edgeA[i], b = edgeB[i]
    const ax = nodes[a * 2], az = nodes[a * 2 + 1], bx = nodes[b * 2], bz = nodes[b * 2 + 1]
    const len = Math.hypot(bx - ax, bz - az)
    if (len < 22) continue
    let arr = byName.get(ni)
    if (!arr) byName.set(ni, (arr = []))
    arr.push({ ei: i, tier, len, mx: (ax + bx) * 0.5, mz: (az + bz) * 0.5, ax, az, bx, bz })
  }
  const out: StreetLabel[] = []
  for (const [ni, segs] of byName) {
    // Prefer higher-tier, longer straight segments.
    segs.sort((p, q) => (q.tier - p.tier) || (q.len - p.len))
    const chosen: typeof segs = []
    for (const s of segs) {
      const minGap = s.tier >= 2 ? 420 : 520
      if (chosen.some((c) => Math.hypot(c.mx - s.mx, c.mz - s.mz) < minGap)) continue
      chosen.push(s)
      out.push({ name: names[ni], ax: s.ax, az: s.az, bx: s.bx, bz: s.bz, mx: s.mx, mz: s.mz, tier: s.tier })
      if (chosen.length >= 6) break
    }
  }
  // Major roads first so collision culling keeps highways & avenues over side streets.
  out.sort((a, b) => b.tier - a.tier)
  return out
}

/**
 * Text drawn from sprites painted on an OffscreenCanvas (#974). Setting `font` on a canvas in the page makes the browser
 * bring the page's pending style changes up to date first, in the middle of the frame; one off the page does not. A
 * glyph is painted once for each place it falls within a device pixel (to a quarter), and drawn at whole device pixels,
 * so it lands where `fillText` with `textAlign` centre and `textBaseline` middle would put it, to an eighth of a pixel.
 * `draw` returns false where there is no OffscreenCanvas (the caller sets the font itself, as before).
 */

export function crossStreet(line: string): string | null {
  const parts = (line ?? '').split('·')
  if (parts.length < 2) return null
  const street = generalStreet(parts[0]), cross = generalStreet(parts[1])
  return cross && cross.toLowerCase() !== street.toLowerCase() ? cross : null
}

export function glyphSprites(make: ((w: number, h: number) => OffscreenCanvas) | null = typeof OffscreenCanvas === 'function' ? (w, h) => new OffscreenCanvas(w, h) : null) {
  const sprites = new Map<string, { canvas: OffscreenCanvas; half: number }>()
  /** The last glyph drawn, so a repaint of the same one looks nothing up (no string made a repaint). */
  const last: { text: string; font: string; colour: string; dpr: number; fx: number; fy: number; sprite: { canvas: OffscreenCanvas; half: number } | null } = { text: '', font: '', colour: '', dpr: 0, fx: 0, fy: 0, sprite: null }
  return {
    /** How many sprites were painted (each a font set off the page): for checks. */
    get painted() { return sprites.size },
    draw(ctx: CanvasRenderingContext2D, text: string, font: string, colour: string, x: number, y: number, dpr: number): boolean {
      if (!make) return false
      const cx = x * dpr, cy = y * dpr
      let ix = Math.floor(cx), iy = Math.floor(cy), fx = Math.round((cx - ix) * 4) / 4, fy = Math.round((cy - iy) * 4) / 4
      if (fx === 1) { ix++; fx = 0 }
      if (fy === 1) { iy++; fy = 0 }
      let s = last.sprite
      if (!s || last.text !== text || last.font !== font || last.colour !== colour || last.dpr !== dpr || last.fx !== fx || last.fy !== fy) {
        const key = `${text}|${font}|${colour}|${dpr}|${fx}|${fy}`
        s = sprites.get(key) ?? null
        Object.assign(last, { text, font, colour, dpr, fx, fy, sprite: null })
      }
      if (!s) {
        if (sprites.size >= 256) { sprites.clear(); last.sprite = null }
        const half = Math.ceil(16 * dpr), canvas = make(half * 2, half * 2), g = canvas.getContext('2d', { willReadFrequently: true })
        if (!g) return false
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        g.font = font
        g.fillStyle = colour
        g.textAlign = 'center'
        g.textBaseline = 'middle'
        g.fillText(text, (half + fx) / dpr, (half + fy) / dpr)
        s = { canvas, half }
        sprites.set(`${text}|${font}|${colour}|${dpr}|${fx}|${fy}`, s)
      }
      last.sprite = s
      ctx.save()
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.drawImage(s.canvas, ix - s.half, iy - s.half)
      ctx.restore()
      return true
    },
  }
}
